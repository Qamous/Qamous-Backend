import test from 'node:test';
import assert from 'node:assert/strict';
import {withPublicLibrary,publishedResources,publishedFeedPrefix,publishedLucky} from '../src/public-library.ts';
import {checkLibraryConfig} from '../scripts/refresh-public-library.mjs';
import {libraryLucky} from '../src/extra-library.ts';
import {readFile} from 'node:fs/promises';
const release='1234567890abcdef12345678';
function fixture({version=2,revision=4,pending=false}={}){
  const reads=[];
  let checks=0;
  const PUBLIC_LIBRARY={fetch:async url=>{
    const path=new URL(url).pathname;reads.push(path);
    if(path==='/manifest.json')return Response.json({schema:1,id:release,revision:4});
    if(path==='/'+release+'/lucky-choices.json')return Response.json([[3,4]]);
    if(path==='/'+release+'/words-0.json')return Response.json({7:{canonicalWordId:7,ids:[3]}});
    if(path==='/'+release+'/cards-0.json')return Response.json({3:{id:3,wordId:7,definitionId:3,arabicWord:'اختبار',definition:'A test',isArabic:1},4:{id:4,wordId:7,definitionId:4,definition:'Other language',isArabic:0}});
    return new Response(null,{status:404});
  }};
  const PUBLIC_CACHE={getByName:()=>({snapshot:async keys=>{
    checks++;return {revision,versions:keys.map(()=>version),pending:keys.map(()=>pending)};
  }})};
  return {env:{PUBLIC_LIBRARY,PUBLIC_CACHE},reads,checks:()=>checks};
}

test('Feeling Lucky chooses a real published word through the revision-checked reader',async()=>{
  const f=fixture();
  const rows=await withPublicLibrary(f.env,'explore:lucky',libraryLucky);
  assert.equal(rows[0].definition,'A test');
  assert.equal(f.checks(),1);
});

test('published word and cards are served under a single current scoped check',async()=>{
  const f=fixture();
  const [word,items]=await publishedResources(f.env,['word:7','items:3']);
  assert.equal(word[0].word.id,7);assert.equal(word[0].definition,'A test');
  assert.equal(items[0].definitionId,3);assert.equal(f.checks(),1);
  assert.equal(f.reads.filter(path=>path.endsWith('cards-0.json')).length,1);
});
test('missing, modified, pending, and rolled-back data defer to live readers',async()=>{
  for(const state of [{version:5,revision:5},{pending:true},{revision:3}]) {
    assert.equal(await publishedResources(fixture(state).env,['word:7']),undefined);
  }
  assert.equal(await publishedResources(fixture().env,['word:999']),undefined);
  assert.equal(await publishedResources(fixture().env,['items:3,201']),undefined);
});
test('race with removal while reading immutable data suppresses result',async()=>{
  const f=fixture();let version=4;
  f.env.PUBLIC_CACHE.getByName=()=>({snapshot:async()=>({revision:version,versions:[version],pending:[false]})});
  const result=await withPublicLibrary(f.env,'explore:search',async read=>{const value=await read('cards-0');version++;return value;});
  assert.equal(result,undefined);
});
test('a cached manifest can recover immediately when its immutable directory is retired',async()=>{
  const f=fixture();
  assert.ok(await publishedResources(f.env,['word:7']));
  const binding=f.env.PUBLIC_LIBRARY,original=binding.fetch;
  const next='abcdef0123456789abcdef01';
  binding.fetch=async url=>{
    const path=new URL(url).pathname;
    if(path==='/manifest.json')return Response.json({schema:1,id:next,revision:4});
    if(path.startsWith('/'+release+'/'))return new Response(null,{status:404});
    return original(url.replace(next,release));
  };
  assert.equal((await publishedResources(f.env,['word:7']))[0][0].definition,'A test');
});
test('library can only be deployed without a public route or executable script',async()=>{
  const config=JSON.parse(await readFile(new URL('../wrangler.library.jsonc',import.meta.url),'utf8'));
  checkLibraryConfig(config);
  for(const change of [{workers_dev:true},{preview_urls:true},{routes:['*']},{main:'src/index.ts'}])
    assert.throws(()=>checkLibraryConfig({...config,...change}));
});

test('hot immutable feed shards still check moderation on every sample',async()=>{
  const f=fixture();
  const binding=f.env.PUBLIC_LIBRARY,original=binding.fetch;
  let shardReads=0;
  binding.fetch=async url=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/feed-groups-0.json')){shardReads++;return Response.json([{weight:1,count:2}]);}
    if(path.endsWith('/feed-ids-0-0.json')){shardReads++;return Response.json([7,8]);}
    return original(url);
  };
  for(let i=0;i<2;i++){
    const result=await publishedFeedPrefix(f.env,0,1);
    assert.equal(result.hasMore,true);assert.ok([7,8].includes(result.definitionIds[0]));
  }
  assert.equal(shardReads,2);assert.equal(f.checks(),2);
  f.env.PUBLIC_CACHE.getByName=()=>({snapshot:async()=>({revision:5,versions:[5],pending:[false]})});
  assert.equal(await publishedFeedPrefix(f.env,0,1),undefined);
  assert.equal(shardReads,2);
});

test('an unrelated import preserves a current bilingual pair, while a changed or pending word cannot be served',async()=>{
  const f=fixture();
  let state={revision:9,versions:[9,4],pending:[false,false]};
  f.env.PUBLIC_CACHE.getByName=()=>({snapshot:async keys=>{assert.deepEqual(keys,['explore:lucky','word:7']);return state;}});
  const first=await publishedLucky(f.env,libraryLucky);
  assert.equal(first.poolCurrent,false);assert.deepEqual(first.rows.map(row=>row.definitionId),[3,4]);
  state.pending=[true,false];
  assert.deepEqual((await publishedLucky(f.env,libraryLucky)).rows,first.rows);
  state.pending=[false,true];
  assert.equal(await publishedLucky(f.env,libraryLucky),undefined);
  state={revision:9,versions:[9,9],pending:[false,false]};
  assert.equal(await publishedLucky(f.env,libraryLucky),undefined);
});
