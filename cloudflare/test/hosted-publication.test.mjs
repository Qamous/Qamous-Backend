import test from 'node:test';
import assert from 'node:assert/strict';
import {librarySource,publisherFormat,sameLibrarySource} from '../src/library-source.ts';
import {libraryVersion} from '../src/public-library.ts';
import {downloadExport,readPublisherStatus} from '../scripts/refresh-public-library.mjs';

const source={revision:4,cursor:710,completedRecords:7572,jobHash:'a'.repeat(64)};
const previous={schema:1,id:'1'.repeat(24),revision:4};
const version=manifest=>libraryVersion({PUBLIC_LIBRARY:{fetch:async()=>Response.json(manifest)}});

test('readers distinguish a legacy publication from a recorded source',async()=>{
  assert.deepEqual(await version(previous),{id:previous.id,revision:4});
  const result=await version({...previous,publisherFormat,source:{...source,internalField:'private'}});
  assert.deepEqual(result,{id:previous.id,revision:4,publisherFormat,source});
  assert.equal(sameLibrarySource(source,result.source),true);
  assert.equal(sameLibrarySource({...source,cursor:711},result.source),false);
  assert.equal(sameLibrarySource({...source,completedRecords:7573},result.source),false);
  assert.equal(sameLibrarySource({...source,jobHash:'b'.repeat(64)},result.source),false);
  assert.equal((await version({...previous,publisherFormat,source:{...source,revision:3}})).source,undefined);
  assert.equal(librarySource({...source,cursor:-1}),undefined);
});

test('publisher refuses non-storage download URLs and malformed export progress',async()=>{
  for(const reply of [{url:'https://elsewhere.example/db'},{url:'http://test.r2.cloudflarestorage.com/data'},{bookmark:''}]){
    await assert.rejects(downloadExport(async()=>reply,'unused'),/Unexpected export|Invalid export/);
  }
});

test('an intermittent poll retries the same export ticket, while a refused credential stops immediately',async()=>{
  const endpoint='https://importer.example/public-library/export',options={method:'POST',body:'{"bookmark":"opaque"}'};
  let calls=0;
  const waiting=[];
  const result=await readPublisherStatus(endpoint,options,async(url,init)=>{
    assert.equal(url,endpoint);
    assert.equal(init.body,options.body);
    return ++calls===1?new Response(null,{status:503}):Response.json({bookmark:'next'});
  },ms=>waiting.push(ms));
  assert.deepEqual(result,{bookmark:'next'});
  assert.deepEqual(waiting,[1000]);
  await assert.rejects(readPublisherStatus(endpoint,options,async()=>new Response(null,{status:401}),()=>assert.fail()),/401/);
});
