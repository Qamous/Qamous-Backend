// Build from a revision-fenced, private D1 export. Only public API projections
// and the indexes needed to find them enter the separately deployed service.
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {resolvePublicData,publicItems,exploreCacheKey} from '../src/public-data.ts';
import {validatePublicSeed} from '../src/public-cache-keys.ts';
import {librarySource,publisherFormat} from '../src/library-source.ts';

function localReader(db) {
  return {
    prepare(sql) {
      const query=db.prepare(sql);
      function statement(values=[]) {
        return {bind:(...args)=>statement(args),all:async()=>({success:true,results:query.all(...values)}),
          first:async(column)=>{const row=query.get(...values);return column?row?.[column]??null:row??null;}};
      }
      return statement();
    },
    batch:statements=>Promise.all(statements.map(statement=>statement.all())),
  };
}

export async function buildLibrary(sqlFile,metadataFile,output) {
  const meta=JSON.parse(await readFile(metadataFile,'utf8'));
  const revision=meta.before;
  const source=librarySource(meta.source);
  if(meta.source!==undefined&&source?.revision!==revision)throw Error('Publication source must match the verified export revision');
  if(!Number.isSafeInteger(revision)||revision<1||revision!==meta.after||meta.databaseId!=='d0587244-4f3d-4209-b246-55cefbce7555')
    throw Error('A revision-fenced Qamous export is required');
  const bytes=await readFile(sqlFile);
  const hash=createHash('sha256').update(bytes).digest('hex');
  if(hash!==meta.sha256) throw Error('Export checksum mismatch');
  const id=createHash('sha256').update(hash+':'+revision+':'+Date.now()).digest('hex').slice(0,24);
  await mkdir(output,{recursive:true});
  if((await readdir(output)).length)throw Error('Build into an empty output directory');
  const dir=join(output,id);await mkdir(dir);
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=OFF');db.exec(bytes.toString('utf8'));
    const credentials=db.prepare('SELECT email,password FROM users').all().flatMap(row=>[row.email,row.password]).filter(value=>typeof value==='string'&&value.length>=8);
    db.exec(`CREATE TEMP VIEW public_definitions AS SELECT * FROM definitions WHERE displayLanguage!='hidden';
    CREATE TEMP TABLE "definition-likes-dislikes"(definitionId INTEGER,userId INTEGER,liked INTEGER);
    CREATE TEMP TABLE "definition-reports"(definitionId INTEGER,userId INTEGER);
    CREATE INDEX IF NOT EXISTS definitions_country ON definitions(countryCode,id);
    CREATE INDEX IF NOT EXISTS words_canonical_arabic ON words(canonicalArabic,id);
    CREATE INDEX IF NOT EXISTS definitions_word ON definitions(wordId,isArabic);
    CREATE INDEX IF NOT EXISTS library_provenance ON definition_provenance(definitionId);
    CREATE INDEX IF NOT EXISTS library_examples ON definition_examples(definitionId);
    CREATE INDEX IF NOT EXISTS library_pronunciations ON import_pronunciations(recordKey);
    CREATE INDEX IF NOT EXISTS library_spellings ON word_spellings(wordId,script);
    CREATE INDEX IF NOT EXISTS library_submissions ON definitions(submissionId);
    CREATE INDEX IF NOT EXISTS library_card_word ON dictionary_cards(wordId,isArabic);
    CREATE INDEX IF NOT EXISTS dictionary_cards_seo_alphabetic ON dictionary_cards(isArabic,sortWord COLLATE NOCASE,canonicalArabic);`);
    const reader=localReader(db);let files=0;
    async function write(name,value) {
      if(!/^[a-z0-9-]+$/.test(name))throw Error('Invalid library asset name');
      const json=JSON.stringify(value);
      if(Buffer.byteLength(json)>24_000_000||++files>19998)throw Error('Library exceeds the free static asset limits');
      if(/"(?:password|session|secret|token|email|reportText|originalMetadata|payloadHash)"\s*:/i.test(json)||credentials.some(value=>json.includes(value)))throw Error('Private fields or credentials found in '+name);
      await writeFile(join(dir,name+'.json'),json,{flag:'wx'});
    }
    const words=new Map(),groups=new Map();
    for(const row of db.prepare('SELECT id,canonicalArabic FROM words WHERE reportCount<5 ORDER BY id').iterate()) {
      let group=groups.get(row.canonicalArabic);
      if(!group){group={canonicalWordId:row.id,ids:[]};groups.set(row.canonicalArabic,group);}
      words.set(row.id,group);
    }
    const visible=db.prepare(`SELECT d.id,d.wordId,d.reportCount+w.reportCount AS reports FROM public_definitions d
      JOIN words w ON w.id=d.wordId WHERE d.reportCount<=5 AND w.reportCount<=5 ORDER BY d.id`).all();
    let cardBucketSize=16;
    while(new Set(visible.map(row=>Math.floor(row.id/cardBucketSize))).size>9000)cardBucketSize*=2;
    const buckets=new Map();
    for(const row of visible) {
      if(row.reports<5)words.get(row.wordId)?.ids.push(row.id);
      const bucket=Math.floor(row.id/cardBucketSize);
      if(!buckets.has(bucket))buckets.set(bucket,[]);
      buckets.get(bucket).push(row.id);
    }
    for(const [bucket,ids] of buckets) {
      const rows=await publicItems(reader,ids,false);validatePublicSeed('cards:'+bucket,rows);
      if(rows.length!==ids.length||rows.some((r,i)=>Number(r.definitionId)!==ids[i]))throw Error('Incomplete card projection');
      // Decode only the requested cards at the edge. Source credits/examples
      // can otherwise make parsing unrelated neighboring records expensive.
      await write('cards-'+bucket,Object.fromEntries(rows.map(row=>[row.definitionId,JSON.stringify(row)])));
    }
    const wordBuckets=new Map();let aliases=0;
    for(const [wordId,group] of words) {
      if(!group.ids.length)continue;
      const bucket=Math.floor(wordId/100);
      if(!wordBuckets.has(bucket))wordBuckets.set(bucket,{});
      wordBuckets.get(bucket)[wordId]=group;aliases++;
    }
    for(const [bucket,rows] of wordBuckets)await write('words-'+bucket,rows);
    const keys=new Set(['countries','posts','sources','feed:0','feed:1','seo-index','seo-browse:en:','seo-browse:ar:']);
    for(const country of await resolvePublicData(reader,'countries')) {
      keys.add('seo-dialect:'+encodeURIComponent(country.countryName));
      for(const script of ['ar','franco']){
        keys.add('related:'+country.countryCode+':'+script);
        keys.add(exploreCacheKey(new URLSearchParams({script,scope:'all',sort:'popular',page:'1',limit:'12',country:country.countryCode})));
      }
    }
    for(const {bucket} of db.prepare('SELECT bucket FROM seo_sitemap_buckets').iterate())keys.add('seo-shard:'+bucket);
    for(const script of ['ar','franco','both'])for(const sort of ['popular','newest','az']) {
      for(const limit of ['10','12','20']) {
        keys.add(exploreCacheKey(new URLSearchParams({script,scope:'all',sort,page:'1',limit})));
      }
    }
    for(const key of keys) {
      const value=await resolvePublicData(reader,key,true);validatePublicSeed(key,value);
      const name='resource-'+createHash('sha256').update(key).digest('hex');
      await write(name,value);
      if(key.startsWith('seo-browse:')&&value.next)keys.add(key.split(':').slice(0,2).join(':')+':'+value.next);
    }
    const {buildSearchLibrary}=await import('./build-search-library.mjs');
    await buildSearchLibrary(db,write);
    const {buildExtraLibrary}=await import('./build-extra-library.mjs');
    await buildExtraLibrary(db,write);
    const manifest={schema:1,id,revision,...(source?{source,publisherFormat}:{}),cardBucketSize,exportedAt:meta.end,words:aliases,definitions:visible.length,files};
    await writeFile(join(output,'manifest.json'),JSON.stringify(manifest));
    return manifest;
  } finally {db.close();}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv.length!==5)throw Error('Use <private sql export> <private export metadata> <new asset directory>');
  console.log(await buildLibrary(...process.argv.slice(2)));
}
