import {buildFeedIndex,indexedFeedPrefix,sampleFeedIndex} from './feed-prefix.ts';
import type {FeedCandidate} from './feed.ts';
import {librarySource, type LibrarySource} from './library-source.ts';
import {withWord,type Row} from './data.ts';
import {publicItemIds,PUBLIC_CACHE_REVISION} from './public-cache-keys.ts';

type AssetBinding={fetch(input:Request|string):Promise<Response>};
type LibraryEnvironment=Pick<Env,'PUBLIC_CACHE'>&{PUBLIC_LIBRARY?:AssetBinding};
type Manifest={schema:number;id:string;revision:number;cardBucketSize?:number;publisherFormat?:number;source?:LibrarySource};
type Reader=((name:string)=>Promise<unknown>)&{cardBucketSize?:number};
const feedShards=new WeakMap<AssetBinding,{id:string;values:Map<string,unknown>}>();
const manifests=new WeakMap<AssetBinding,{until:number;value:Promise<Manifest|undefined>}>();

async function manifest(binding:AssetBinding,fresh=false):Promise<Manifest|undefined> {
  const saved=manifests.get(binding);
  if(!fresh&&saved&&saved.until>Date.now())return saved.value;
  const value=(async()=>{
    const response=await binding.fetch('https://library.internal/manifest.json');
    if(!response.ok){await response.body?.cancel();return;}
    const result=await response.json<Manifest>();
    if(result.schema===1&&/^[a-f0-9]{24}$/.test(result.id)&&Number.isSafeInteger(result.revision)&&result.revision>=1)return result;
  })();
  manifests.set(binding,{until:Date.now()+30_000,value});
  try {
    const result=await value;
    if(!result&&manifests.get(binding)?.value===value)manifests.delete(binding);
    return result;
  } catch(error) {
    if(manifests.get(binding)?.value===value)manifests.delete(binding);
    throw error;
  }
}

export async function libraryVersion(env:LibraryEnvironment) {
  const release=env.PUBLIC_LIBRARY&&await manifest(env.PUBLIC_LIBRARY,true);
  if(!release)return;
  const source=librarySource(release.source);
  return {id:release.id,revision:release.revision,...(source?.revision===release.revision&&Number.isSafeInteger(release.publisherFormat)
    ? {publisherFormat:release.publisherFormat,source} : {})};
}

function reader(binding:AssetBinding,release:Manifest):Reader {
  const files=new Map<string,Promise<unknown>>();
  const read:Reader=name=>{
    if(!/^[a-z0-9-]+$/.test(name))throw Error('Invalid library file');
    let value=files.get(name);
    if(!value) {
      value=(async()=>{
        const response=await binding.fetch('https://library.internal/'+release.id+'/'+name+'.json');
        if(!response.ok){await response.body?.cancel();return;}
        return response.json();
      })();
      files.set(name,value);
    }
    return value;
  };
  read.cardBucketSize=release.cardBucketSize??100;
  return read;
}

export async function loadLibraryCards(ids:number[],read:Reader):Promise<Row[]|undefined> {
  const width=read.cardBucketSize??100;
  if(!Number.isSafeInteger(width)||width<1||width>10000)return;
  const bucketIds=[...new Set(ids.map(id=>Math.floor(id/width)))];
  if(bucketIds.length>45)return;
  const buckets=await Promise.all(bucketIds.map(bucket=>read('cards-'+bucket) as Promise<Record<string,Row|string>|undefined>));
  const byBucket=new Map(bucketIds.map((bucket,i)=>[bucket,buckets[i]]));
  const rows:Row[]=[];
  for(const id of ids){
    const packed=byBucket.get(Math.floor(id/width))?.[id];
    const row=typeof packed==='string'?JSON.parse(packed) as Row:packed;
    if(!row||Number(row.definitionId)!==id)return;
    rows.push(row);
  }
  return rows;
}

async function publishedValue(key:string,read:Reader):Promise<unknown|undefined> {
  if(/^word:[1-9]\d*$/.test(key)){
    const id=Number(key.slice(5));
    const bucket=await read('words-'+Math.floor(id/100)) as Record<string,{canonicalWordId:number;ids:number[]}>|undefined;
    const group=bucket?.[id];if(!group)return;
    const cards=await loadLibraryCards(group.ids,read);
    return cards?.map(card=>{
      const {likeDislikeDifference,...row}=card;
      return {...withWord({...row,canonicalWordId:group.canonicalWordId,isLiked:false,isDisliked:false,isReported:false}),
        arabicWord:card.arabicWord,francoArabicWord:card.francoArabicWord};
    });
  }
  const ids=publicItemIds(key);
  if(ids)return loadLibraryCards(ids,read);
  if(/^cards:\d+$/.test(key)) {
    // The cache API uses fixed 100-ID buckets. A library's physical layout
    // is independent; unsupported shapes take the existing live path.
    if(read.cardBucketSize!==100)return;
    const bucket=await read('cards-'+key.slice(6)) as Record<string,Row|string>|undefined;
    return bucket&&Object.values(bucket).map(value=>typeof value==='string'?JSON.parse(value):value);
  }
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
  return read('resource-'+Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join(''));
}

// Check the resource versions AFTER reading immutable, version-addressed files.
// This one coordinator call also detects edits that finished during the read.
// A missing asset is never authoritative evidence that a word was deleted.
async function readRelease<T,R>(env:LibraryEnvironment,load:(read:Reader,release:Manifest)=>Promise<T|undefined>,
  verify:(result:T,release:Manifest)=>Promise<R|undefined>):Promise<R|undefined> {
  if(!env.PUBLIC_LIBRARY)return;
  try {
    let release=await manifest(env.PUBLIC_LIBRARY);if(!release)return;
    let result=await load(reader(env.PUBLIC_LIBRARY,release),release);
    if(result===undefined) {
      // A deployment can retire the old immutable directory while this
      // isolate still holds its manifest. Try the new release exactly once.
      const current=await manifest(env.PUBLIC_LIBRARY,true);
      if(!current||current.id===release.id)return;
      release=current;result=await load(reader(env.PUBLIC_LIBRARY,release),release);
      if(result===undefined)return;
    }
    return await verify(result,release);
  }catch{return;}
}

async function currentScopes(env:LibraryEnvironment,release:Manifest,keys:string[]):Promise<boolean[]> {
  const state=await env.PUBLIC_CACHE.getByName(PUBLIC_CACHE_REVISION).snapshot(keys);
  if(!Number.isSafeInteger(state.revision)||state.revision<release.revision||
    state.versions.length!==keys.length||state.pending.length!==keys.length)return keys.map(()=>false);
  return state.versions.map((version,i)=>state.pending[i]===false&&Number.isSafeInteger(version)&&version>=1&&version<=release.revision);
}

function checkedLibrary<T>(env:LibraryEnvironment,keys:string[],load:(read:Reader,release:Manifest)=>Promise<T|undefined>) {
  return readRelease(env,load,async(result,release)=>(await currentScopes(env,release,keys)).every(Boolean)?result:undefined);
}

// New words can change the size of the random pool without changing the
// selected word. An exact-word check is sufficient to retain that *pair*
// while the global search index is rebuilding, including during an import.
export function publishedLucky(env:LibraryEnvironment,load:(read:Reader)=>Promise<Row[]|undefined>) {
  return readRelease(env,read=>load(read),async(rows,release)=>{
    const keys=['explore:lucky'];
    if(rows.length)keys.push('word:'+rows[0].wordId);
    const [poolCurrent,wordCurrent]=await currentScopes(env,release,keys);
    if(rows.length?!wordCurrent:!poolCurrent)return;
    return {rows,poolCurrent,recheck:async()=>{
      const key=rows.length?'word:'+rows[0].wordId:'explore:lucky';
      return (await currentScopes(env,release,[key]))[0];
    }};
  });
}

export function withPublicLibrary<T>(env:LibraryEnvironment,key:string,load:(read:Reader)=>Promise<T|undefined>){
  return checkedLibrary(env,[key],read=>load(read));
}

export function publishedResources<T>(env:LibraryEnvironment,keys:string[]){
  return checkedLibrary(env,keys,async read=>{
    const results=await Promise.all(keys.map(key=>publishedValue(key,read)));
    return results.every(value=>value!==undefined)?results as T[]:undefined;
  });
}

export function publishedFeedPrefix(env:LibraryEnvironment,language:number,limit:number) {
  const key='feed:'+language;
  const binding=env.PUBLIC_LIBRARY;
  if(!binding)return;
  return checkedLibrary(env,[key],async (read,release)=>{
    // Cache only resolved, immutable ID shards within a release. The scoped
    // coordinator check still runs after every draw, including hot reads.
    let cache=feedShards.get(binding);
    if(cache?.id!==release.id){
      cache={id:release.id,values:new Map()};
      feedShards.set(binding,cache);
    }
    const values=cache.values;
    const sampled=await indexedFeedPrefix(async name=>{
      if(values.has(name))return values.get(name);
      const value=await read(name);
      if(Array.isArray(value)&&value.length<=512){
        values.set(name,value);
        if(values.size>256)values.delete(values.keys().next().value!);
      }
      return value;
    },language,limit);
    if(sampled)return sampled;
    // Earlier published releases carry the candidate pool but no compact
    // sample index. Keep those usable when the dynamic read budget is closed.
    const rows=await publishedValue(key,read) as FeedCandidate[]|undefined;
    if(Array.isArray(rows))return sampleFeedIndex(buildFeedIndex(rows),limit);
  });
}
