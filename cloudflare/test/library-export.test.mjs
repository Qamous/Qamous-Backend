import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {librarySource} from '../src/library-export.mjs';

const checkpoint={cursor:4,completedRecords:9,jobHash:'a'.repeat(64),inFlight:false,private:'local fixture only'};
test('source projects its five fields, including pending user edits and import checkpoints',async()=>{
  const source=(state,pending)=>librarySource({status:()=>state},{snapshot:()=>({revision:7,anyPending:pending})});
  const expected={revision:7,cursor:4,completedRecords:9,jobHash:checkpoint.jobHash,inFlight:false};
  assert.deepEqual(await source(checkpoint,false),expected);
  assert.deepEqual(await source(checkpoint,true),{...expected,inFlight:true});
  assert.deepEqual(await source({...checkpoint,inFlight:true},false),{...expected,inFlight:true});
  await assert.rejects(source({...checkpoint,inFlight:undefined},false));
});

test('private builder credential scopes, fixed D1 export and billing under a paused importer',async t=>{
  const app=await build({stdin:{contents:`
    import host from './src/import-host.mjs';
    export default {fetch(request,env){
      return host.fetch(request,{...env,COORDINATOR:{getByName:()=>({status:()=>env.CHECKPOINT})},
        PUBLIC_CACHE:{getByName:()=>({snapshot:()=>({revision:7,anyPending:false})})}});
    }};
  `,resolveDir:fileURLToPath(new URL('..',import.meta.url)),loader:'ts'},external:['cloudflare:workers'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
  const builder='local-builder-key',admin='local-admin-key',native='00000001-00000002-00004e2f-0a83ea2fceebc654de0640c422be4653';
  const download='https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/d1/export.sql?X-Amz-Signature=fixture';
  const calls=[];let billingOk=true,asset=download,reply;
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:app.outputFiles[0].text,compatibilityDate:'2026-10-16',compatibilityFlags:['nodejs_compat'],
    bindings:{LIBRARY_BUILD_READ_KEY:builder,LIBRARY_EXPORT_TOKEN:'native-export-test-token',CLOUDFLARE_READ_TOKEN:'billing-test-token',IMPORT_ADMIN_TOKEN:admin,FREE_PLAN_BASELINE:'{}',PUBLIC_READ_ONLY:'true',CHECKPOINT:checkpoint},
    outboundService:async req=>{
      const path=new URL(req.url).pathname;calls.push(path);
      if(path.endsWith('/subscriptions')){
        assert.equal(req.headers.get('authorization'),'Bearer billing-test-token');assert.equal(req.method,'GET');
        return billingOk?Response.json({success:true,errors:[],result:[{rate_plan:{public_name:'Workers Free'},price:0,state:'Active'}]}):new Response('private upstream error fixture',{status:403});
      }
      assert.equal(req.url,'https://api.cloudflare.com/client/v4/accounts/39292a971f28b413619657e9f2c77003/d1/database/d0587244-4f3d-4209-b246-55cefbce7555/export');
      assert.equal(req.method,'POST');assert.equal(req.headers.get('authorization'),'Bearer native-export-test-token');
      const data=await req.json();
      assert.equal(data.output_format,'polling');
      assert.deepEqual(data.dump_options.tables,['words','definitions','word_spellings','contribution_submissions','dictionary_cards','dictionary_card_totals','public_card_payloads','public_feed_candidates','definition_provenance','definition_examples','import_change_templates','import_records','import_sources','import_pronunciations','users','countries','posts','seo_sitemap_buckets']);
      if(reply)return Response.json(reply.body,{status:reply.status});
      if(!data.current_bookmark)return Response.json({success:true,result:{type:'export',success:true,status:'active',at_bookmark:native}},{status:202});
      assert.equal(data.current_bookmark,native);
      return Response.json({success:true,result:{type:'export',success:true,status:'complete',result:{signed_url:asset,filename:'private.sql'},messages:['provider-private']}});
    }}));
  t.after(()=>mf.dispose());
  const call=(path,method='GET',token=builder,body)=>mf.dispatchFetch('https://import.invalid'+path,{method,headers:token?{Authorization:'Bearer '+token}:{},body:body===undefined?undefined:JSON.stringify(body)});
  for(const [path,method] of [['/status','GET'],['/tick','POST'],['/stage/test','HEAD'],['/public-cache/revision','GET'],['/read-budget/reserve','POST'],['/public-library/source','POST'],['/public-library/export','GET'],['/public-library/billing','POST'],['/public-library/export/','POST']])
    assert.equal((await call(path,method)).status,401);
  for(const [path,method] of [['/public-library/billing','GET'],['/public-library/export','POST'],['/public-library/source','GET']])
    assert.equal((await call(path,method,'')).status,401);
  for(const token of [admin,builder]){
    const response=await call('/public-library/source','GET',token);
    assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    assert.deepEqual(await response.json(),{revision:7,cursor:4,completedRecords:9,jobHash:checkpoint.jobHash,inFlight:false});
  }
  const denied=['',null,[],{url:download},{tables:['users']},{sql:'SELECT 1'},{bookmark:'x'.repeat(3000)},{bookmark:native},{bookmark:4},{bookmark:'t',extra:true}];
  for(const body of denied)assert.equal((await call('/public-library/export','POST',builder,body)).status,400);
  assert.equal(calls.length,0);
  assert.equal((await call('/public-library/billing')).status,200);calls.length=0;
  billingOk=false;
  const blocked=await call('/public-library/export','POST',builder,{});
  assert.equal(blocked.status,503);assert.equal((await blocked.json()).error,'Publication source temporarily unavailable');assert.equal(calls.length,1);
  billingOk=true;calls.length=0;
  const started=await call('/public-library/export','POST',builder,{});
  assert.equal(started.status,200,await started.clone().text());
  const {bookmark}=await started.json();
  assert.ok(bookmark);assert.notEqual(bookmark,native);assert.equal(calls.length,2);
  assert.equal((await call('/public-library/export','POST',builder,{bookmark:bookmark.replace(native,'other')})).status,400);
  assert.equal(calls.length,2);
  const completed=await call('/public-library/export','POST',builder,{bookmark});
  assert.equal(completed.status,200);assert.deepEqual(await completed.json(),{url:download});
  assert.equal(calls.length,3);
  // D1 may omit redundant job fields or keep the original polling bookmark.
  for(const job of [{status:'complete',result:{signed_url:download}},{result:{signed_url:download}}]){
    reply={status:200,body:{success:true,result:job}};
    assert.deepEqual(await (await call('/public-library/export','POST',builder,{bookmark})).json(),{url:download});
  }
  reply={status:202,body:{success:true,result:{}}};
  assert.deepEqual(await (await call('/public-library/export','POST',builder,{bookmark})).json(),{bookmark});
  for(const bad of [
    {status:503,body:{success:false,errors:[{code:7003,message:'private provider text'}]}},
    {status:200,body:{success:true,result:{status:'error',result:{signed_url:download}}}},
    {status:200,body:{success:true,result:{type:'import',status:'complete',result:{signed_url:download}}}},
    {status:200,body:{success:false,result:{status:'complete',result:{signed_url:download}}}},
  ]){
    reply=bad;
    const failed=await call('/public-library/export','POST',builder,{bookmark});
    assert.equal(failed.status,503);
    assert.deepEqual(await failed.json(),{error:'Publication source temporarily unavailable'});
  }
  reply=undefined;
  for(const invalid of ['http://abc.r2.cloudflarestorage.com/x?X-Amz-Signature=t','https://r2.cloudflarestorage.com.other.invalid/a','https://user:pass@abc.r2.cloudflarestorage.com/a?X-Amz-Signature=t','https://abc.r2.cloudflarestorage.com/a']){
    asset=invalid;
    const result=await call('/public-library/export','POST',builder,{bookmark});
    assert.equal(result.status,503);assert.deepEqual(await result.json(),{error:'Publication source temporarily unavailable'});
  }
});
