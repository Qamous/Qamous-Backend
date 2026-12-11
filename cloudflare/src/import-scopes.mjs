import {ReadBudgetError} from './read-budget.ts';
import {PUBLIC_CACHE_REVISION} from './public-cache-keys.ts';
import {PUBLIC_MUTATION_LEASE_MS} from './public-cache-revision.ts';

// The immutable publisher includes the word and definition source rows even
// when an INSERT may be ignored as a duplicate. Read only the identifying
// columns, never interpret the packet's text as a selector or executable SQL.
function rowsFor(packet,table) {
  const result=[];
  for(const statement of packet.statements) {
    if(!statement.startsWith('INSERT OR IGNORE INTO "'+table+'"('))continue;
    const header=/^INSERT OR IGNORE INTO "[a-z_]+"\(("[\w]+"(?:,"[\w]+")*)\) VALUES/.exec(statement);
    if(!header)throw Error('Unknown reviewed import row layout');
    const columns=header[1].slice(1,-1).split('","');
    const token=/(?:NULL|CURRENT_TIMESTAMP|X'[0-9a-f]*'|'(?:[^']|'')*'|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/iy;
    let offset=header[0].length;
    do {
      if(statement[offset++]!=='(')throw Error('Invalid reviewed import row');
      const row={};
      for(const [index,column] of columns.entries()) {
        if(index&&statement[offset++]!==',')throw Error('Invalid reviewed import column');
        token.lastIndex=offset;
        const match=token.exec(statement);
        if(!match)throw Error('Unsupported reviewed import literal');
        offset=token.lastIndex;
        if(['id','wordId','canonicalArabic','arabicWord'].includes(column)) {
          const raw=match[0];
          row[column]=raw==='NULL'?null:raw.startsWith("'")?raw.slice(1,-1).replaceAll("''","'"):Number(raw);
        }
      }
      if(statement[offset++]!==')')throw Error('Incomplete reviewed import row');
      result.push(row);
    }while(statement[offset++]===',');
    if(offset!==statement.length||statement[offset-1]!==';')throw Error('Unexpected reviewed import tail');
  }
  return result;
}

export function packetDictionaryRows(packet) {
  const words=rowsFor(packet,'words'),definitions=rowsFor(packet,'definitions');
  const positive=value=>Number.isSafeInteger(value)&&value>0;
  const ids=new Set(words.map(row=>row.id));
  if(!ids.size||words.some(row=>!positive(row.id))||definitions.some(row=>!positive(row.id)||!ids.has(row.wordId)))throw Error('Reviewed import references an unknown word');
  const canonical=words.map(row=>row.canonicalArabic??(typeof row.arabicWord==='string'?row.arabicWord.replace(/[\u064b-\u0652\u0670\u0640]/gu,'').replace(/ {2}/g,' ').replace(/ {2}/g,' ').replace(/ {2}/g,' ').replace(/^ +| +$/g,''):null)).filter(name=>name!==null);
  return {ids:[...ids],canonical:[...new Set(canonical)],definitions:definitions.map(row=>row.id)};
}

export async function planImportScopes(db,packet) {
  const {ids,canonical,definitions}=packetDictionaryRows(packet);
  const keys=new Set(['feed:*','explore:*','related:*','seo-browse:*','seo-dialect:*','seo-index','countries']);
  for(const id of ids){keys.add('word:'+id);keys.add('seo-shard:'+Math.floor(id/1000));}
  for(const id of definitions)keys.add('cards:'+Math.floor(id/100));
  // Existing word IDs may have been renamed since preparation. Include both
  // live and incoming names, their aliases and cards (definitionLanguages).
  const rows=await db.prepare(`WITH names(name) AS (
    SELECT value FROM json_each(?) UNION SELECT w.canonicalArabic FROM json_each(?) i CROSS JOIN words w WHERE w.id=i.value
  ), aliases(id) AS MATERIALIZED (
    SELECT DISTINCT w.id FROM names n CROSS JOIN words w INDEXED BY words_canonical_arabic WHERE w.canonicalArabic=n.name
  ) SELECT 'word:'||id AS selector FROM aliases UNION SELECT 'seo-shard:'||(id/1000) FROM aliases
    UNION SELECT 'cards:'||(d.id/100) FROM aliases a CROSS JOIN definitions d INDEXED BY definitions_word WHERE d.wordId=a.id
    LIMIT 501`).bind(JSON.stringify(canonical),JSON.stringify(ids)).all();
  for(const row of rows.results)keys.add(row.selector);
  if(rows.results.length>500||keys.size>500)throw Error('Import group exceeds the bounded publication scope');
  return [...keys];
}

export async function importFence(env,db,packet) {
  const coordinator=env.PUBLIC_CACHE.getByName(PUBLIC_CACHE_REVISION);
  let revision;
  try {revision=await coordinator.revision();}
  catch {throw new ReadBudgetError('import_publication_conflict',60);}
  const selectors=await planImportScopes(db,packet);
  const id=crypto.randomUUID();
  let claimed=false,unknown=false;
  return {
    async beforeWrite(){
      const requestedAt=Date.now();
      try {claimed=await coordinator.startImport(id,selectors,revision);}
      catch {throw new ReadBudgetError('import_publication_unavailable',60);}
      // A delayed RPC acknowledgement must leave enough time for D1's
      // maximum 30-second batch. A timeout here proves SQL was never sent.
      if(!claimed||Date.now()-requestedAt>=PUBLIC_MUTATION_LEASE_MS-60_000)throw new ReadBudgetError('import_publication_conflict',60);
    },
    unknownWrite(){unknown=true;},
    async finish(){
      if(claimed&&!unknown){
        // The revision already advanced before SQL. On lost completion the
        // marker expires after D1's maximum execution time.
        try {await coordinator.endImport(id);}catch {console.log(JSON.stringify({event:'import_publication_completion_delayed'}));}
      }
    },
  };
}
