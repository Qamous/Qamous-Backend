import test from 'node:test';
import assert from 'node:assert/strict';
import {buildFeedIndex,feedLimit,feedPositions,FEED_ID_CHUNK,indexedFeedPrefix,sampleFeedIndex} from '../src/feed-prefix.ts';
import {feedWeight} from '../src/feed.ts';

const lcg=(seed=7789)=>()=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296);
const candidates=[{definitionId:7,likeCount:12,dislikeCount:0},{definitionId:9,likeCount:0,dislikeCount:24},{definitionId:2,likeCount:0,dislikeCount:24}];

test('sampling matches successive weighted selection without replacement, including equal-weight slots',()=>{
  const index=buildFeedIndex(candidates),random=lcg(),pairs=new Map(),n=200000;
  for(let i=0;i<n;i++){
    const {definitionIds,hasMore}=sampleFeedIndex(index,2,random);
    assert.equal(new Set(definitionIds).size,2);assert.equal(hasMore,true);
    const key=definitionIds.join(',');
    pairs.set(key,(pairs.get(key)||0)+1);
  }
  const w=candidates.map(c=>feedWeight(c.likeCount,c.dislikeCount)),total=w.reduce((a,b)=>a+b);
  for(const [i,a] of candidates.entries())for(const [j,b] of candidates.entries())if(i!==j){
    const expected=w[i]/total*w[j]/(total-w[i]);
    assert.ok(Math.abs((pairs.get(a.definitionId+','+b.definitionId)||0)/n-expected)<0.003);
  }
  for(const random of [()=>0,()=>1-Number.EPSILON/2,lcg()]){
    assert.deepEqual(sampleFeedIndex({groups:[],ids:[]},10,random),{definitionIds:[],hasMore:false});
    const all=sampleFeedIndex(index,10,random);
    assert.equal(all.hasMore,false);assert.deepEqual(all.definitionIds.sort(),[2,7,9]);
  }
  assert.deepEqual(feedPositions([{weight:1,count:1}],1,()=>0),{positions:[0],hasMore:false});
});

test('a large release reads only selected ID shards, preserving the exact sample produced by the live index',async()=>{
  const rows=Array.from({length:31069},(_,i)=>({definitionId:2_000_000_000+i,likeCount:i<13?1:i<16?2:0,dislikeCount:i===20?1:0}));
  const index=buildFeedIndex(rows),files=new Map([['feed-groups-0',index.groups]]);
  for(let i=0;i<index.ids.length;i+=FEED_ID_CHUNK)files.set('feed-ids-0-'+i/FEED_ID_CHUNK,index.ids.slice(i,i+FEED_ID_CHUNK));
  const reads=[],read=async key=>{reads.push(key);return files.get(key);};
  const result=await indexedFeedPrefix(read,0,10,lcg());
  assert.deepEqual(result,sampleFeedIndex(index,10,lcg()));
  assert.equal(result.definitionIds.length,10);
  assert.equal(index.groups.length,4);
  assert.ok(reads.length<=11);assert.equal(new Set(reads).size,reads.length);
  assert.ok(reads.reduce((sum,name)=>sum+Buffer.byteLength(JSON.stringify(files.get(name))),0)<30000);
  assert.equal(await indexedFeedPrefix(async()=>undefined,0,10),undefined);
  assert.equal(await indexedFeedPrefix(async key=>key.startsWith('feed-groups-')?index.groups:undefined,0,10),undefined);
});
test('omitted feed limit preserves the complete permutation; malformed, duplicate or unbounded samples are rejected',()=>{
  assert.equal(feedLimit(new URLSearchParams()),undefined);
  for(const valid of ['1','10','050'])assert.equal(feedLimit(new URLSearchParams({limit:valid})),Number(valid));
  for(const invalid of ['','-1','0','1.5','51','+10',' 10','1e1'])assert.throws(()=>feedLimit(new URLSearchParams({limit:invalid})),{status:400});
  assert.throws(()=>feedLimit(new URLSearchParams('limit=10&limit=10')),{status:400});
});
