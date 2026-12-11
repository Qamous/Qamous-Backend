import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {PUBLIC_CACHE_REVISION} from '../src/public-cache-keys.ts';

test('feed route selects from a current release or live language index and suppresses a pending change',async t=>{
  const built=await build({stdin:{resolveDir:fileURLToPath(new URL('..',import.meta.url)),loader:'ts',contents:`
    import api from './src/index.ts';
    export {QamousReadBudget,QamousPublicCache} from './src/index.ts';
    export default {fetch(request,env,ctx){
      const legacy=request.headers.has('x-legacy');
      const old=[71,72,73].map(definitionId=>({definitionId,likeCount:0,dislikeCount:0}));
      const library={async fetch(url){
        const path=new URL(url).pathname;
        if(path==='/manifest.json')return Response.json({schema:1,id:'a'.repeat(24),revision:1});
        if(!legacy&&path.endsWith('/feed-groups-0.json'))return Response.json([{weight:1,count:3}]);
        if(!legacy&&path.endsWith('/feed-ids-0-0.json'))return Response.json([101,102,103]);
        if(path.includes('/resource-'))return Response.json(old);
        return new Response(null,{status:404});
      }};
      return api.fetch(request,{...env,PUBLIC_LIBRARY:library,PUBLIC_READ_RATE_LIMIT:{limit:async()=>({success:true})}},ctx);
    }};
  `},bundle:true,write:false,format:'esm',platform:'node',target:'es2022',external:['cloudflare:workers','cloudflare:sockets']});
  const day=new Date().toISOString().slice(0,10);
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:built.outputFiles[0].text,compatibilityFlags:['nodejs_compat'],compatibilityDate:'2026-10-19',d1Databases:['DB'],
    durableObjects:{PUBLIC_CACHE:{className:'QamousPublicCache',useSQLite:true},READ_BUDGET:{className:'QamousReadBudget',useSQLite:true}},
    bindings:{READ_BUDGET_BOOTSTRAP_DAY:day,READ_BUDGET_BOOTSTRAP_ROWS:'0',AUXILIARY_WRITE_BOOTSTRAP_DAY:day,AUXILIARY_WRITE_BOOTSTRAP_ROWS:'0',PUBLIC_CACHE_WRITE_BOOTSTRAP_DAY:day,PUBLIC_CACHE_WRITE_BOOTSTRAP_ROWS:'0',PUBLIC_CARD_PAYLOADS:'true',ALLOWED_ORIGINS:'https://qamous.org'},
    outboundService:()=>{throw Error('Local feed tests cannot call external services');}}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  await db.exec('CREATE TABLE public_feed_candidates(definitionId INTEGER PRIMARY KEY,isArabic INTEGER,likeCount INTEGER,dislikeCount INTEGER); INSERT INTO public_feed_candidates VALUES(201,0,0,0),(202,0,3,0),(203,0,0,1),(204,1,0,0);');
  const feed=(query,legacy=false)=>mf.dispatchFetch('https://api.qamous.org/definitions/feed?script=franco'+query,{headers:legacy?{'x-legacy':'yes'}:{}});
  async function read(query,legacy) {
    const response=await feed(query,legacy);
    assert.equal(response.status,200,await response.clone().text());
    return response.json();
  }
  const first=await read('&limit=2');
  assert.equal(first.hasMore,true);assert.equal(new Set(first.definitionIds).size,2);
  assert.ok(first.definitionIds.every(id=>[101,102,103].includes(id)));
  const old=await read('&limit=10',true);
  assert.deepEqual({...old,definitionIds:old.definitionIds.sort()},{definitionIds:[71,72,73],hasMore:false});
  const full=await read('');
  assert.deepEqual({...full,definitionIds:full.definitionIds.sort()},{definitionIds:[71,72,73]});
  assert.equal((await feed('&limit=4&limit=4')).status,400);
  const env=await mf.getBindings(),coordinator=env.PUBLIC_CACHE.getByName(PUBLIC_CACHE_REVISION);
  const ticket='feed-test-change';
  assert.equal(await coordinator.claimScoped(ticket,['feed:0']),true);
  const busy=await feed('&limit=10');
  assert.equal(busy.status,503);assert.ok(Number(busy.headers.get('retry-after'))>0);
  await coordinator.finishScoped(ticket);
  const live=await read('&limit=10');
  assert.deepEqual({...live,definitionIds:live.definitionIds.sort()},{definitionIds:[201,202,203],hasMore:false});
  const budget=env.READ_BUDGET.getByName('qamous-d1-account-v1');
  const before=(await budget.status()).usage;
  const warm=await read('&limit=1');
  assert.equal(warm.hasMore,true);assert.ok([201,202,203].includes(warm.definitionIds[0]));
  assert.deepEqual((await budget.status()).usage,before);
});
