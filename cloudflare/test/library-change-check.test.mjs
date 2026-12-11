import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {checkLibraryPublication,libraryCheckSlot} from '../src/library-change-check.mjs';
import {IMPORT_MANIFEST} from '../src/import-cloud-policy.mjs';

const slot=Date.parse('2026-12-11T06:17:00Z'),period=6*60*60*1000;
const hook='https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/01234567-89ab-cdef-0123-456789abcdef';
const version='https://api.qamous.org/public-library/version';
const source={jobHash:'a'.repeat(64),cursor:300,completedRecords:10000,revision:8};
const release={id:'c'.repeat(24),revision:8,publisherFormat:3,source};
function fixture(published,extra={}) {
  const calls=[],slots=new Set();
  const options={
    hook,scheduledTime:slot,jobHash:source.jobHash,
    checkpoint:async()=>({...source,inFlight:false}),revision:async()=>source.revision,
    verifyFree:async()=>{calls.push('verify-free');},
    clock:()=>slot+50000,claim:async value=>{
      if(slots.has(value))return false;
      slots.add(value);return true;
    },
    fetcher:async(url,init)=>{
      const method=init.method||'GET';calls.push(method);
      assert.deepEqual([init.headers,init.body,init.redirect],[undefined,undefined,'manual']);
      assert.equal(url,method==='GET'?version:hook);
      return Response.json(method==='GET'?published:{success:true});
    },
    ...extra,
  };
  return {options,calls,slots,run:()=>checkLibraryPublication(options)};
}

test('only four fixed UTC minutes per day are eligible, including the 31-day maximum',()=>{
  const start=Date.parse('2026-12-01T00:00:00Z');
  const eligible=Array.from({length:31*24*60},(_,i)=>libraryCheckSlot(start+i*60000)).filter(Number.isFinite);
  assert.equal(eligible.length,124);
  assert.equal(eligible[0],start+17*60000);
  assert.ok(eligible.every((value,i)=>i===0||value-eligible[i-1]===period));
  assert.equal(libraryCheckSlot(slot+12345),slot);
  assert.equal(libraryCheckSlot(NaN),undefined);
});

test('disabled, outside-schedule, replayed, malformed and untrusted hooks never open a connection',async()=>{
  for(const extra of [{hook:''},{scheduledTime:slot+60000},{clock:()=>slot-1},{clock:()=>slot+period},
    ...[hook+'?redirect=1',hook+'#',hook+'\n',hook+'/',hook.replace('https','http'),hook.replace('api.cloudflare.com','example.com'),
      hook.replace('api.cloudflare.com','api.cloudflare.com@example.com'),hook.replace('api.cloudflare.com','api.cloudflare.com:8443'),
      hook.replace('/workers/builds/','/pages/'),hook.replace('/01234567','/%2f01234567')].map(hook=>({hook}))]){
    const f=fixture(release,extra);await f.run();assert.deepEqual(f.calls,[]);
  }
});

test('revision, cursor, completed records, job or publisher changes each independently request publication',async()=>{
  const older={...source,revision:7};
  for(const changed of [{...release,revision:7,source:older},{...release,source:{...source,cursor:299}},
    {...release,source:{...source,completedRecords:9999}},{...release,source:{...source,jobHash:'d'.repeat(64)}},
    {...release,publisherFormat:2},{id:release.id,revision:8}]){
    const f=fixture(changed);assert.equal(await f.run(),'requested');
    assert.deepEqual(f.calls,['GET','verify-free','POST']);assert.deepEqual([...f.slots],[slot]);
  }
});

test('unchanged, unverified or newer releases leave the hook untouched',async()=>{
  for(const existing of [release,{},null,{...release,publisherFormat:4},{...release,revision:9,source:{...source,revision:9}},
    {...release,source:{...source,cursor:302}},{...release,source:{...source,revision:6}},
    {...release,source:null},{...release,id:'invalid'}]){
    const f=fixture(existing);await f.run();assert.deepEqual(f.calls,['GET']);
  }
  const unavailable=fixture(null,{fetcher:async()=>new Response('',{status:503})});
  assert.equal(await unavailable.run(),'version-unavailable');assert.equal(unavailable.slots.size,0);
});

test('unverified source, active imports, a changing checkpoint and failed Free proof block dispatch',async()=>{
  const legacy={id:release.id,revision:7};
  for(const checkpoint of [{...source,inFlight:true},{...source,inFlight:false,jobHash:'e'.repeat(64)},
    {...source,inFlight:false,cursor:-1},{}]){
    const f=fixture(legacy,{checkpoint:async()=>checkpoint});assert.equal(await f.run(),'waiting');assert.deepEqual(f.calls,[]);
  }
  const pending=fixture(legacy,{revision:async()=>{throw Error('pending moderation');}});
  await assert.rejects(pending.run(),/pending moderation/);assert.deepEqual(pending.calls,[]);
  let reads=0;
  const changing=fixture(legacy,{checkpoint:async()=>({...source,inFlight:++reads>1})});
  assert.equal(await changing.run(),'waiting');assert.deepEqual(changing.calls,['GET','verify-free']);
  const billing=fixture(legacy,{verifyFree:async()=>{throw Error('unverified');}});
  await assert.rejects(billing.run(),/unverified/);assert.equal(billing.slots.size,0);assert.deepEqual(billing.calls,['GET']);
  const denied=fixture(legacy,{claim:async()=>false});
  assert.equal(await denied.run(),'skipped');assert.deepEqual(denied.calls,['GET','verify-free']);
});

test('concurrent invocations and uncertain hook failures wait for the following window',async()=>{
  const f=fixture({id:release.id,revision:7});
  const fetcher=f.options.fetcher;let posts=0;
  f.options.fetcher=async(url,init)=>{
    if(url===hook&&++posts===1)throw Error('connection reset after receipt');
    return fetcher(url,init);
  };
  const outcomes=await Promise.allSettled([f.run(),f.run()]);
  assert.equal(outcomes.filter(o=>o.status==='rejected').length,1);
  assert.equal(posts,1);assert.equal(await f.run(),'skipped');assert.equal(posts,1);
  f.options.scheduledTime+=period;f.options.clock=()=>slot+period+60000;
  assert.equal(await f.run(),'requested');assert.equal(posts,2);
});

test('a redirect from the hook is a failed build request for that window',async()=>{
  const f=fixture({id:release.id,revision:7});
  const fetcher=f.options.fetcher;
  f.options.fetcher=(url,init)=>{
    assert.equal(init.redirect,'manual');
    return url===hook?Response.redirect('https://example.invalid/'):fetcher(url,init);
  };
  assert.equal(await f.run(),'hook-failed');assert.equal(await f.run(),'skipped');
});

test('real scheduled events share one durable hook claim and manual import routes cannot dispatch',async()=>{
  const bundled=await build({stdin:{contents:`
    export {default,QamousImportState} from './src/import-host.mjs';
    import {DurableObject} from 'cloudflare:workers';
    export class FixtureResource extends DurableObject {
      reserveAuxiliaryWrites(){return true;}
      revision(){return 8;}
    }`,resolveDir:fileURLToPath(new URL('..',import.meta.url)),loader:'ts'},external:['cloudflare:workers'],
    bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
  const job=JSON.stringify({packetCount:0,totalRecords:0,pages:[]});
  const jobHash=createHash('sha256').update(job).digest('hex');
  const hookRequests=[];
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundled.outputFiles[0].text,compatibilityDate:'2026-10-19',
    compatibilityFlags:['nodejs_compat'],unsafeTriggerHandlers:true,
    durableObjects:{COORDINATOR:{className:'QamousImportState',useSQLite:true},READ_BUDGET:{className:'FixtureResource',useSQLite:true},PUBLIC_CACHE:{className:'FixtureResource',useSQLite:true}},
    bindings:{IMPORT_JOB_HASH:jobHash,IMPORT_ADMIN_TOKEN:'private-admin',CLOUDFLARE_READ_TOKEN:'billing-read',QAMOUS_LIBRARY_DEPLOY_HOOK:hook},
    outboundService:async request=>{
      if(request.url===version)return Response.json({id:release.id,revision:7});
      if(request.url===hook){hookRequests.push({method:request.method,auth:request.headers.get('Authorization'),body:await request.text()});return new Response(null,{status:204});}
      assert.ok(request.url.endsWith('/subscriptions'));
      assert.equal(request.headers.get('Authorization'),'Bearer billing-read');
      return Response.json({success:true,result:[{state:'Provisioned',price:0,rate_plan:{id:'workers_free',public_name:'Workers Free'}}]});
    }}));
  const call=(path,method='GET',body,headers={})=>mf.dispatchFetch('https://local'+path,{method,body,headers:{Authorization:'Bearer private-admin',...headers}});
  try {
    assert.equal((await call('/stage/job.json','PUT',job,{'Content-Length':String(job.length),'X-Object-Sha256':jobHash})).status,201);
    const state={jobHash,manifestHash:IMPORT_MANIFEST,cursor:0,completedRecords:0,totalRecords:0,packetCount:0,status:'complete'};
    assert.equal((await call('/arm','POST',JSON.stringify(state))).status,200);
    assert.equal((await call('/tick','POST')).status,200);
    assert.equal((await call('/public-library/refresh','POST')).status,404);
    assert.deepEqual(hookRequests,[]);
    const minute17=17*60000;
    const latestSlot=Math.floor((Date.now()-minute17)/period)*period+minute17;
    const cron='/cdn-cgi/local/scheduled?time='+latestSlot+'&cron=*+*+*+*+*';
    const deliveries=await Promise.all([call(cron),call(cron)]);
    assert.deepEqual(deliveries.map(r=>r.status),[200,200]);
    assert.equal((await call(cron)).status,200);
    assert.deepEqual(hookRequests,[{method:'POST',auth:null,body:''}]);
  } finally {await mf.dispose();}
});
