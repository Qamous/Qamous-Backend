import {ApiError} from './data.ts';
import {feedWeight,type FeedCandidate} from './feed.ts';

export const FEED_ID_CHUNK=256;
export const MAX_PREFIX=50;
export interface FeedGroup {weight:number;count:number;}
export interface FeedIndex {groups:FeedGroup[];ids:number[];}
export interface FeedPrefix {definitionIds:number[];hasMore:boolean;}

export function feedLimit(params:URLSearchParams):number|undefined {
  const values=params.getAll('limit');
  if(!values.length)return;
  const limit=Number(values[0]);
  if(values.length!==1||!/^\d+$/.test(values[0])||!Number.isSafeInteger(limit)||limit<1||limit>MAX_PREFIX)
    throw new ApiError(400,'Invalid feed limit');
  return limit;
}

export function buildFeedIndex(candidates:Iterable<Pick<FeedCandidate,'definitionId'|'likeCount'|'dislikeCount'>>):FeedIndex {
  const byWeight=new Map<number,number[]>();
  for(const row of candidates) {
    const weight=feedWeight(row.likeCount,row.dislikeCount);
    let ids=byWeight.get(weight);
    if(!ids){ids=[];byWeight.set(weight,ids);}
    ids.push(row.definitionId);
  }
  const groups:FeedGroup[]=[],ids:number[]=[];
  for(const [weight,members] of byWeight) {
    groups.push({weight,count:members.length});
    for(const id of members)ids.push(id);
  }
  return {groups,ids};
}

// A group's interval has its remaining count times its exact vote weight.
// One uniform point selects both a group and a slot in it. A sparse swap
// with that group's last slot removes the winner for the rest of this draw.
export function feedPositions(groups:FeedGroup[],limit:number,random=Math.random) {
  const remaining=groups.map(group=>group.count);
  const count=remaining.reduce((sum,n)=>sum+n,0);
  const swaps=new Map<number,number>(),positions:number[]=[];
  for(let draw=0;draw<Math.min(limit,count);draw++){
    const mass=groups.reduce((sum,group,index)=>sum+group.weight*remaining[index],0);
    const lastGroup=remaining.reduce((last,n,i)=>n?i:last,-1);
    let point=random()*mass,offset=0;
    for(let index=0;index<groups.length;index++){
      const {weight,count:original}=groups[index],size=remaining[index],width=size*weight;
      if(size&&(point<width||index===lastGroup)){
        const slot=offset+Math.min(size-1,Math.floor(point/weight)),last=offset+size-1;
        positions.push(swaps.get(slot)??slot);
        swaps.set(slot,swaps.get(last)??last);swaps.delete(last);
        remaining[index]--;break;
      }
      point-=width;offset+=original;
    }
  }
  return {positions,hasMore:count>limit};
}

export function sampleFeedIndex(index:FeedIndex,limit:number,random=Math.random):FeedPrefix {
  const {positions,hasMore}=feedPositions(index.groups,limit,random);
  return {definitionIds:positions.map(position=>index.ids[position]),hasMore};
}

type Reader=(name:string)=>Promise<unknown>;
export async function indexedFeedPrefix(read:Reader,language:number,limit:number,random=Math.random):Promise<FeedPrefix|undefined> {
  const groups=await read('feed-groups-'+language) as FeedGroup[]|undefined;
  if(!Array.isArray(groups)||!groups.every(g=>g&&Number.isFinite(g.weight)&&g.weight>0&&Number.isSafeInteger(g.count)&&g.count>0))return;
  const {positions,hasMore}=feedPositions(groups,limit,random);
  const partNumbers=[...new Set(positions.map(p=>Math.floor(p/FEED_ID_CHUNK)))];
  // Leave room for service coordination on the free plan. Large samples
  // spread across too many shards can use the single legacy candidate file.
  if(partNumbers.length>40)return;
  const parts=await Promise.all(partNumbers.map(async part=>[part,await read('feed-ids-'+language+'-'+part)] as const));
  const byPart=new Map(parts);
  const definitionIds:number[]=[];
  for(const position of positions){
    const part=byPart.get(Math.floor(position/FEED_ID_CHUNK));
    if(!Array.isArray(part))return;
    const id=part[position%FEED_ID_CHUNK];
    if(!Number.isSafeInteger(id)||id<1)return;
    definitionIds.push(id);
  }
  return {definitionIds,hasMore};
}
