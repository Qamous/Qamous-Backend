import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicCacheState } from '../src/public-cache-state.ts';
import { validatePublicSeed } from '../src/public-cache-keys.ts';
import {publicFreshMs,PUBLIC_STALE_MS} from '../src/public-cache-policy.ts';

function storage(initial=new Map()) {
  return {data:initial,async get(key){return structuredClone(initial.get(key));},async put(key,value){initial.set(key,structuredClone(value));},async delete(key){return initial.delete(key);}};
}
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};

test('987 simultaneous cold page requests share one durable country/language refresh',async()=>{
  const store=storage(),cache=new PublicCacheState(store),gate=deferred();let reads=0;
  const load=async()=>{reads++;await gate.promise;return {results:[{wordId:7,word:'test'}]};};
  const pending=Array.from({length:987},()=>cache.get(1,60_000,86400_000,load));
  await new Promise(r=>setImmediate(r));assert.equal(reads,1);
  gate.resolve();const results=await Promise.all(pending);
  assert.equal(reads,1);assert.equal(results.filter(result=>result.state==='miss').length,1);
  assert.ok(results.every(result=>result.value.results[0].wordId===7));
  // A recreated object (another lifetime, same storage) uses the saved value.
  assert.equal((await new PublicCacheState(store).get(1,60_000,86400_000,()=>{throw Error('D1 must not run');})).state,'hit');
});

test('quota failure serves an eligible public snapshot and suppresses refresh retries for one minute',async()=>{
  let now=1000,reads=0;const cache=new PublicCacheState(storage(),()=>now);
  await cache.get(1,100,10000,async()=>({word:'published'}));now=1200;
  const unavailable=async()=>{reads++;throw Error('budget closed');};
  assert.equal((await cache.get(1,100,10000,unavailable)).state,'stale');
  assert.equal((await cache.get(1,100,10000,unavailable)).value.word,'published');assert.equal(reads,1);
  now=12000;await assert.rejects(cache.get(1,100,10000,unavailable),/budget closed/);
});

test('moderation invalidation cannot fall back to an older public generation',async()=>{
  const cache=new PublicCacheState(storage());await cache.get(1,1000,86400_000,async()=>[{definition:'removed'}]);
  await assert.rejects(cache.get(2,1000,86400_000,async()=>{throw Error('quota');}),/quota/);
});

test('unchanged word pages avoid repeated D1 refreshes while edits still invalidate immediately',async()=>{
  let now=0,loads=0;const store=storage(),load=async()=>{loads++;return [{definition:'Original'}];};
  const fresh=publicFreshMs('word:2');
  await new PublicCacheState(store,()=>now).get(1,fresh,PUBLIC_STALE_MS,load);
  now=60*60_000;
  // A fresh object must use durable state, not only an in-memory cache.
  const restarted=new PublicCacheState(store,()=>now);
  assert.equal((await restarted.get(1,fresh,PUBLIC_STALE_MS,load)).state,'hit');
  assert.equal(loads,1);
  const edited=await restarted.get(2,fresh,PUBLIC_STALE_MS,async()=>[{definition:'Corrected'}]);
  assert.equal(edited.value[0].definition,'Corrected');
  await assert.rejects(restarted.get(3,fresh,PUBLIC_STALE_MS,async()=>{throw Error('quota');}),/quota/);
  assert.equal(publicFreshMs('feed:0'),24*60*60_000);
});

test('country and related-word caches survive a day of object churn while mutations stay authoritative',async()=>{
  for(const key of ['countries','related:EG:ar','related:LB:franco']){
    let now=0,loads=0;const store=storage(),fresh=publicFreshMs(key);
    const load=async()=>{loads++;return [{word:'Original'}];};
    await new PublicCacheState(store,()=>now).get(1,fresh,PUBLIC_STALE_MS,load);
    for(const hour of [1,4,12,23]){
      now=hour*3600_000;
      assert.equal((await new PublicCacheState(store,()=>now).get(1,fresh,PUBLIC_STALE_MS,load)).state,'hit');
    }
    assert.equal(loads,1,key+' must not reload on each object recreation');
    assert.equal((await new PublicCacheState(store,()=>now).get(2,fresh,PUBLIC_STALE_MS,async()=>[{word:'Edited'}])).value[0].word,'Edited');
    await assert.rejects(new PublicCacheState(store,()=>now).get(3,fresh,PUBLIC_STALE_MS,async()=>{throw Error('new revision unavailable');}),/new revision unavailable/);
  }
});

test('a long-lived cache durably upgrades and renews an unchanged short-lived entry after restart',async()=>{
  let now=0,entry,writes=0,loads=0;
  const store={async readEntry(){return structuredClone(entry);},async writeEntry(value){writes++;entry=structuredClone(value);return true;}};
  const load=async()=>{loads++;return [{countryCode:'EG'}];};
  const cache=()=>new PublicCacheState(store,()=>now,undefined,undefined,undefined,true);
  await cache().get(1,15*60_000,PUBLIC_STALE_MS,load);
  now=3600_000;
  await cache().get(1,publicFreshMs('countries'),PUBLIC_STALE_MS,load);
  assert.equal(writes,2,'an old expired deadline is replaced even when the payload is unchanged');
  now+=23*3600_000;
  assert.equal((await cache().get(1,publicFreshMs('countries'),PUBLIC_STALE_MS,load)).state,'hit');
  assert.equal(loads,2);
  now+=2*3600_000;
  await cache().get(1,publicFreshMs('countries'),PUBLIC_STALE_MS,load);
  assert.equal(writes,3,'a later daily refresh also persists its renewed deadline');
  now+=20*3600_000;
  assert.equal((await cache().get(1,publicFreshMs('countries'),PUBLIC_STALE_MS,load)).state,'hit');
  assert.equal(loads,3);
});

test('an older in-flight load cannot replace a newer generation',async()=>{
  const store=storage(),cache=new PublicCacheState(store),gate=deferred();
  const before=cache.get(1,1000,86400_000,async()=>{await gate.promise;return {word:'old'};});
  await new Promise(r=>setImmediate(r));
  await cache.get(2,1000,86400_000,async()=>({word:'new'}));gate.resolve();await before;
  assert.equal((await new PublicCacheState(store).get(2,1000,86400_000,async()=>{throw Error('D1');})).value.word,'new');
});

test('chunked values survive restart and a failed replacement never corrupts the prior commit',async()=>{
  let now=0;const store=storage(),cache=new PublicCacheState(store,()=>now);
  const old={text:'ع'.repeat(180000)};await cache.prime(1,old,10,1000);now=20;
  const originalPut=store.put;let writes=0;store.put=async(k,v)=>{if(++writes===2)throw Error('storage write failed');return originalPut(k,v);};
  assert.equal((await cache.get(1,10,1000,async()=>({text:'ب'.repeat(180000)}))).value.text,old.text);
  store.put=originalPut;
  assert.equal((await new PublicCacheState(store,()=>now).get(1,10,1000,async()=>{throw Error('D1');})).value.text,old.text);
});

test('public recovery rejects credentials, private reactions, invalid resources and oversized data',()=>{
  for(const value of [[{password:'x'}],[{email:'private@example.invalid'}],[{nested:{sessionId:'x'}}],[{isLiked:true}],[{reportText:'private'}]]) {
    assert.throws(()=>validatePublicSeed('word:1',value),{status:400});
  }
  assert.throws(()=>validatePublicSeed('users:1',[]),{status:400});
  assert.throws(()=>validatePublicSeed('word:1',{}),{status:400});
  assert.doesNotThrow(()=>validatePublicSeed('word:1',[{id:1,isLiked:false,isDisliked:false,isReported:false,word:{id:1,arabicWord:'كلمة'}}]));
});

test('eligible cached pages respond during one background refresh and adopt its completed value',{timeout:2000},async()=>{
  let now=0,loads=0;const background=[],gate=deferred();
  const cache=new PublicCacheState(storage(),()=>now,undefined,undefined,work=>background.push(work));
  await cache.prime(1,{word:'Published'},10,100_000);now=20;
  const load=async()=>{loads++;await gate.promise;return {word:'Refreshed'};};
  const first=await cache.get(1,10,100_000,load);
  assert.equal(first.state,'stale');assert.equal(first.value.word,'Published');
  assert.equal((await cache.get(1,10,100_000,load)).value.word,'Published');
  assert.equal(loads,1);assert.equal(background.length,1);
  gate.resolve();await Promise.all(background);
  assert.equal((await cache.get(1,10,100_000,load)).value.word,'Refreshed');assert.equal(loads,1);
});

test('background refreshes cannot serve or overwrite a newer moderation revision',{timeout:2000},async()=>{
  let now=0;const background=[],older=deferred();
  const cache=new PublicCacheState(storage(),()=>now,undefined,undefined,work=>background.push(work));
  await cache.prime(1,{word:'Before edit'},10,100_000);now=20;
  assert.equal((await cache.get(1,10,100_000,async()=>{await older.promise;return {word:'Older refresh'};})).state,'stale');
  await assert.rejects(cache.get(2,10,100_000,async()=>{throw Error('budget refused');}),/budget refused/);
  assert.equal(background.length,1,'the invalidated old copy cannot authorize a background-only read');
  assert.equal((await cache.get(2,10,100_000,async()=>({word:'Moderated'}))).value.word,'Moderated');
  older.resolve();await Promise.all(background);
  assert.equal((await cache.get(2,10,100_000,()=>{throw Error('must use current cache');})).value.word,'Moderated');
});

test('sitemaps and feed candidates remain warm for a day but a changed revision still requires fresh data',async()=>{
  for(const key of ['seo-index','seo-shard:1000094','feed:0','feed:1']) {
    let now=0,loads=0;const store=storage(),fresh=publicFreshMs(key);
    assert.equal(fresh,24*60*60_000);
    await new PublicCacheState(store,()=>now).get(1,fresh,PUBLIC_STALE_MS,async()=>{loads++;return [{id:1}];});
    now=6*60*60_000;
    assert.equal((await new PublicCacheState(store,()=>now).get(1,fresh,PUBLIC_STALE_MS,()=>{throw Error('D1 should stay cold');})).state,'hit');
    assert.equal(loads,1);
    await assert.rejects(new PublicCacheState(store,()=>now).get(2,fresh,PUBLIC_STALE_MS,async()=>{throw Error('new revision unavailable');}),/new revision unavailable/);
  }
  assert.equal(publicFreshMs('seo-browse:en:'),15*60_000);
});
