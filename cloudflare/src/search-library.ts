import {normalize,text,type Row} from './data.ts';
import {loadLibraryCards} from './public-library.ts';

type Read = (name:string)=>Promise<unknown>;
type Page = {page:number;limit:number;language?:number};
type Member = [rank:number,group:number,id:number,language:number];
type Leaf = [member:Member,tails:string[]][];
type IndexValue = number[][]|Leaf|string|{pages:string[][]};
export type SearchKind = 'kw'|'sg';

// Build and look up the identical bucket. Prefix keys are escaped to keep
// user text distinct from object properties and the publication audit schema.
export function searchBucket(prefix:string) {
  let hash=2166136261;
  for(let index=0;index<prefix.length;index++) hash=Math.imul(hash^prefix.charCodeAt(index),16777619);
  return (hash>>>0)%1024;
}

export function rankedSearchIds(members:Member[],language?:number):number[] {
  // Input order is the SQL ranking (score DESC, definitionId ASC), or the
  // canonical spelling and minimum matching word ID for suggestions.
  const groups=new Map<number,Member>();
  for(const member of members) {
    const key=language===undefined&&member[3]===1?-member[1]-1:member[1];
    const earlier=groups.get(key);
    if(!earlier||(language!==undefined&&earlier[3]!==language&&member[3]===language)) groups.set(key,member);
  }
  const winners=[...groups.values()];
  if(language!==undefined)winners.sort((a,b)=>a[0]-b[0]||a[2]-b[2]);
  return winners.map(member=>member[2]);
}

async function unpack<T>(encoded:string):Promise<T> {
  if(encoded[0]!=='z')return JSON.parse(encoded);
  const raw=atob(encoded.slice(1));
  const bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
  const stream=new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).json<T>();
}

async function searchPage(read:Read,kind:SearchKind,query:string,language:number|undefined,offset:number,limit:number,withTotal:boolean) {
  const needle=normalize(text(query,kind==='kw'?'keyword':'q',200));
  // SQLite LIKE with a term consisting entirely of combining marks is an
  // empty substring. The release includes the empty prefix for this case.
  const tree=await read(kind+'-tree-'+searchBucket([...needle][0]||'')%32) as Record<string,number>|undefined;
  if(!tree)return undefined;
  let prefix='';
  for(const point of needle) {
    prefix+=point;
    if(tree['~'+prefix]===undefined)break;
  }
  const variant=kind==='sg'||language===undefined?0:language+1;
  const page=await read(kind+'-index-'+searchBucket(prefix)) as Record<string,IndexValue>|undefined;
  if(!page)return undefined;
  const value=page['~'+prefix];
  if(value===undefined)return {ids:[],total:0}; // Every hash bucket is present in this release.
  if(tree['~'+prefix]!==undefined) {
    if(typeof value==='object'&&'pages' in value) {
      const start=Math.floor(offset/128),end=Math.ceil((offset+limit)/128);
      const blocks=value.pages[variant];
      const pages=await Promise.all(blocks.slice(start,end).map(part=>unpack<number[]>(part)));
      const ids=pages.flat().slice(offset%128,offset%128+limit);
      let total=0;
      if(withTotal&&blocks.length) {
        const last=pages[blocks.length-1-start]??await unpack<number[]>(blocks[blocks.length-1]);
        total=(blocks.length-1)*128+last.length;
      }
      return {ids,total};
    }
    const matches=(value as number[][])[variant];
    return {ids:matches.slice(offset,offset+limit),total:matches.length};
  }
  const rest=needle.slice(prefix.length);
  const records=typeof value==='string'?await unpack<Leaf>(value):value as Leaf;
  const matches=records.filter(([,tails])=>tails.some(tail=>tail.startsWith(rest))).map(([member])=>member);
  const ids=rankedSearchIds(matches,language);
  return {ids:ids.slice(offset,offset+limit),total:ids.length};
}

export async function indexedSearchIds(read:Read,kind:SearchKind,query:string,language?:number,offset=0,limit=Infinity) {
  return (await searchPage(read,kind,query,language,offset,limit,false))?.ids;
}

async function readRows(read:Read,ids:number[],resource:string,width:number) {
  const buckets=[...new Set(ids.map(id=>Math.floor(id/width)))];
  // Legacy unpaged callers can request the complete dictionary. Keep the
  // service-binding request budget bounded and retain the live SQL contract.
  if(buckets.length>32)return undefined;
  const loaded=await Promise.all(buckets.map(async bucket=>[bucket,await read(resource+'-'+bucket)] as const));
  const records=new Map(loaded) as Map<number,Record<string,Row>|undefined>;
  const rows=ids.map(id=>records.get(Math.floor(id/width))?.[id]);
  return rows.every((row):row is Row=>!!row)?rows:undefined;
}

const searchFields=['wordId','definitionId','definition','likeCount','dislikeCount','likeDislikeDifference','isArabic','countryCode','word',
  'wordReportCount','isLiked','isDisliked','isReported','example','arabicExample','arabicWord','francoArabicWord','arabicSpellings','francoSpellings',
  'canonicalWordId','meaningForms','definitionLanguages','dialect','originalDefinition','sourceDefinitionMarkers','sourceCredits','sourceExamples','sourcePronunciations'];

// Only this filter combination uses the same matching, language preference
// and stable ranking as keyword search. Country/example/scope/sort filters
// must be applied before choosing the winning meaning and remain live.
export function indexedExploreEligible(params:URLSearchParams) {
  return Boolean(params.get('q')?.trim())&&(!params.get('scope')||params.get('scope')==='all')
    &&(!params.get('sort')||params.get('sort')==='popular')&&!params.has('country')&&params.get('examples')!=='1';
}

export async function libraryExplorePage(read:Read,params:URLSearchParams) {
  const script=params.get('script')||'both',page=Number(params.get('page')||1),limit=Number(params.get('limit')||12);
  const found=await searchPage(read,'kw',params.get('q')!,script==='both'?undefined:script==='ar'?1:0,(page-1)*limit,limit,true);
  if(!found)return;
  const rows=await loadLibraryCards(found.ids,read);
  if(!rows)return;
  const results=rows.map(row=>Object.fromEntries(searchFields.filter(field=>field!=='wordReportCount'&&Object.hasOwn(row,field)).map(field=>[field,row[field]])));
  return {results,total:found.total,page,limit};
}

export function rankedLibraryCard(card:Row) {
  return {...Object.fromEntries(searchFields.filter(field=>Object.hasOwn(card,field)).map(field=>[field,card[field]])),
    definitionReportCount:card.reportCount};
}

export async function libraryKeywordPage(read:Read,query:string,page:Page|null) {
  const ids=await indexedSearchIds(read,'kw',query,page?.language,page?(page.page-1)*page.limit:0,page?page.limit+1:Infinity);
  if(!ids)return undefined;
  // Keep large, unpaginated legacy responses on their existing SQL path.
  if(!page&&ids.length>100)return undefined;
  const cards=await loadLibraryCards(page?ids.slice(0,page.limit):ids,read);
  if(!cards)return undefined;
  const results=cards.map(rankedLibraryCard);
  return page?{results,...page,hasMore:ids.length>page.limit}:results;
}

export async function librarySuggestions(read:Read,query:string) {
  const ids=await indexedSearchIds(read,'sg',query);
  return ids?readRows(read,ids.slice(0,10),'suggestions',1000):undefined;
}

const questionWords = new Set('what whats does do is a an the mean means meaning of in arabic how say you كلمة كلمه ما معنى معني يعني ايه إيه شو شنو ماذا تعني في بالعربي ya3ni eh'.split(' ').map(normalize));

export async function libraryChatContext(read: Read, query: string) {
  const words = normalize(query).match(/[\p{L}\p{N}]+/gu) || [];
  const phrase = words.join(' ');
  const terms = [...new Set([phrase, ...words.filter(word => !questionWords.has(word))])]
    .filter(term => term.length > 0 && term.length <= 200).slice(0, 4);
  if (!terms.length) return;
  // One release, at most four index lookups and twenty definition cards.
  // The caller checks the shared search revision after all asset reads.
  const matches = await Promise.all(terms.map(term => indexedSearchIds(read, 'kw', term, undefined, 0, 5)));
  if (matches.some(ids => ids === undefined)) return;
  const ids = [...new Set(matches.flatMap(group => group || []))];
  const cards = await loadLibraryCards(ids, read);
  if (!cards || cards.some(card => typeof card.definition !== 'string' || !Array.isArray(card.sourceCredits))) return;
  const exact = cards.filter(card => [
    card.arabicWord, card.francoArabicWord,
    ...(Array.isArray(card.arabicSpellings) ? card.arabicSpellings : []),
    ...(Array.isArray(card.francoSpellings) ? card.francoSpellings : []),
  ].some(form => typeof form === 'string' && terms.includes(normalize(form))));
  return {exact: exact.length > 0, rows: (exact.length ? exact : cards).slice(0, 6)};
}
