import {rankedSearchIds,searchBucket} from '../src/search-library.ts';
import {spellingColumns,withSpellings} from '../src/data.ts';
import {gzipSync} from 'node:zlib';

// A frequent substring has precomputed ranked results. Once a prefix has
// at most 64 candidate records, store just their matching suffixes. Thus a
// cold lookup can verify an arbitrary literal without scanning the corpus.
const leafSize=64;
function pack(value) {
  const json=JSON.stringify(value);
  if(json.length<256)return json;
  const compressed='z'+gzipSync(json,{level:4}).toString('base64');
  return compressed.length<Buffer.byteLength(json)*0.9?compressed:json;
}

function packedIds(ids) {
  const pages=[];
  for(let offset=0;offset<ids.length;offset+=128)pages.push(pack(ids.slice(offset,offset+128)));
  return pages;
}
function indexRows(kind,rows) {
  const trees=Array.from({length:32},()=>Object.create(null));
  const indexes=Array.from({length:1024},()=>Object.create(null));
  const keyOf=prefix=>'~'+prefix;
  const treeFor=prefix=>trees[searchBucket([...prefix][0]||'')%trees.length];

  function continuations(fields,prefix,collectTails) {
    const matches=new Set();
    for(const field of fields) {
      for(let at=field.indexOf(prefix);at!==-1&&at<field.length;at=field.indexOf(prefix,at+1)) {
        const end=at+prefix.length;
        if(collectTails)matches.add(field.slice(end,end+200-prefix.length));
        else if(end<field.length)matches.add(String.fromCodePoint(field.codePointAt(end)));
      }
    }
    return [...matches];
  }

  function add(prefix,records) {
    const key=keyOf(prefix),bucket=indexes[searchBucket(prefix)];
    if(prefix&&records.length<=leafSize) {
      bucket[key]=pack(records.map(({member,fields})=>[member,continuations(fields,prefix,true)]));
      return;
    }
    treeFor(prefix)[key]=1;
    const members=records.map(row=>row.member);
    const variants=kind==='kw'?[rankedSearchIds(members),rankedSearchIds(members,0),rankedSearchIds(members,1)]:[rankedSearchIds(members).slice(0,10)];
    bucket[key]={pages:variants.map(packedIds)};
    if(prefix.length>=200)return;
    const children=new Map();
    for(const record of records) {
      for(const point of continuations(record.fields,prefix,false)) {
        if(prefix.length+point.length>200)continue;
        if(!children.has(point)) children.set(point,[]);
        children.get(point).push(record);
      }
    }
    for(const [point,child] of children)add(prefix+point,child);
  }
  add('',rows);
  return {trees,indexes};
}

function groupId(groups,canonical,id) {
  if(!groups.has(canonical))groups.set(canonical,id);
  return groups.get(canonical);
}
const literalField=value=>String(value??'').replace(/[A-Z]/g,letter=>letter.toLowerCase());

export async function buildSearchLibrary(db,write) {
  const credentials=db.prepare('SELECT email,password FROM users').all()
    .flatMap(user=>[user.email,user.password]).filter(value=>typeof value==='string'&&value.length>=8).map(literalField);
  const spellings=new Map(),contributions=new Map(),bySubmission=new Map();
  const add=(map,id,value)=>{if(!map.has(id))map.set(id,[]);map.get(id).push(literalField(value));};
  for(const {wordId,searchText} of db.prepare('SELECT wordId,searchText FROM word_spellings').iterate()) add(spellings,wordId,searchText);
  for(const {id,wordId,francoForm} of db.prepare('SELECT id,wordId,francoForm FROM contribution_submissions WHERE francoForm IS NOT NULL').iterate()) {
    bySubmission.set(id,literalField(francoForm));add(contributions,wordId,francoForm);
  }

  async function persist(kind,rows) {
    // The outer release auditor cannot inspect compressed leaves. Check each
    // source field while it is still plain text as well as auditing the output.
    for(const row of rows) {
      if(row.fields.some(field=>credentials.some(value=>field.includes(value))))throw Error('Private account value in dictionary search projection');
    }
    const {trees,indexes}=indexRows(kind,rows);
    for(const [id,tree] of trees.entries())await write(kind+'-tree-'+id,tree);
    for(const [id,index] of indexes.entries())await write(kind+'-index-'+id,index);
  }
  const words=db.prepare(`SELECT w.id,w.canonicalArabic AS arabicWord,w.francoArabicWord,w.searchText,${spellingColumns()}
    FROM words w WHERE w.reportCount<=5 AND EXISTS(SELECT 1 FROM public_definitions d WHERE d.wordId=w.id AND d.reportCount<=5)
    ORDER BY w.canonicalArabic,w.id`).all();
  const groups=new Map(),wordText=new Map(),suggestions=new Map(),suggestRows=[];
  for(const row of words) {
    const fields=[literalField(row.searchText),...(spellings.get(row.id)||[])];
    // A new alphabetical neighbor must not renumber every later release
    // asset. The first row is the lowest visible ID for this canonical form.
    const group=groupId(groups,row.arabicWord,row.id);
    wordText.set(row.id,{group,fields});
    const {searchText,...visible}=row;
    const bucket=Math.floor(row.id/1000);
    if(!suggestions.has(bucket))suggestions.set(bucket,{});
    suggestions.get(bucket)[row.id]=withSpellings(visible);
    suggestRows.push({member:[0,group,row.id,0],fields:[...fields,...(contributions.get(row.id)||[])]});
  }
  for(const [bucket,rows] of suggestions)await write('suggestions-'+bucket,rows);
  await persist('sg',suggestRows);
  const keywordRows=[];
  for(const row of db.prepare(`SELECT d.id,d.wordId,d.isArabic,d.searchText,d.submissionId,d.dislikeCount-d.likeCount AS orderScore
    FROM public_definitions d JOIN words w ON w.id=d.wordId WHERE d.reportCount<=5 AND w.reportCount<=5
    ORDER BY d.likeCount-d.dislikeCount DESC,d.id`).iterate()) {
    const {group,fields}=wordText.get(row.wordId);
    keywordRows.push({member:[row.orderScore,group,row.id,row.isArabic],
      fields:[...fields,literalField(row.searchText),bySubmission.get(row.submissionId)||'']});
  }
  await persist('kw',keywordRows);
}
