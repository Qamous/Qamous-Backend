import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

test('actual import RPCs charge just the changed scopes to the import pool and release the fence',async t=>{
  const built=await build({stdin:{resolveDir:fileURLToPath(new URL('..',import.meta.url)),loader:'ts',contents:`
    export {QamousPublicCache} from './src/public-cache.ts';
    export {QamousReadBudget} from './src/read-budget-object.ts';
    import {PUBLIC_CACHE_REVISION} from './src/public-cache-keys.ts';
    export default {async fetch(request,env){
      const revision=env.PUBLIC_CACHE.getByName(PUBLIC_CACHE_REVISION), budget=env.READ_BUDGET.getByName('qamous-d1-account-v1');
      const baseline=await revision.revision();
      const selectors=['word:1','word:3','cards:5','explore:*','feed:*'];
      const ok=await revision.startImport('actual-packet-123',selectors,baseline);
      const keys=['word:1','word:2','items:501,810','explore:search'];
      const before=await revision.snapshot(keys),conflict=await revision.claimScoped('competing-123',['word:2']);
      await revision.endImport('actual-packet-123');
      const after=await revision.snapshot(keys),status=await budget.status();
      return Response.json({ok,before,after,conflict,usage:status.auxiliaryWrites,operations:status.usage.operations});
    }};`},bundle:true,write:false,format:'esm',platform:'node',target:'es2022',external:['cloudflare:workers','cloudflare:sockets']});
  const day=new Date().toISOString().slice(0,10);
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:built.outputFiles[0].text,compatibilityDate:'2026-10-19',
    durableObjects:{PUBLIC_CACHE:{className:'QamousPublicCache',useSQLite:true},READ_BUDGET:{className:'QamousReadBudget',useSQLite:true}},
    bindings:{READ_BUDGET_BOOTSTRAP_DAY:day,READ_BUDGET_BOOTSTRAP_ROWS:'0',AUXILIARY_WRITE_BOOTSTRAP_DAY:day,AUXILIARY_WRITE_BOOTSTRAP_ROWS:'0'},
    outboundService:()=>{throw Error('No external services');}}));
  t.after(()=>mf.dispose());
  const response=await mf.dispatchFetch('https://test.invalid/');
  assert.equal(response.status,200,await response.clone().text());
  const {ok,before,after,conflict,usage,operations}=await response.json();
  assert.ok(ok);
  assert.deepEqual(before.pending,[true,false,true,true]);
  assert.deepEqual(before.versions,[2,1,2,2]);
  assert.equal(conflict,false);
  assert.deepEqual(after.pending,[false,false,false,false]);
  assert.deepEqual(after.versions,before.versions);
  assert.equal(usage.import,10,'seven row writes for publication and one for completion plus two quota receipts');
  assert.equal(operations,0);
});
