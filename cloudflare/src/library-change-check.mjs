const versionUrl='https://api.qamous.org/public-library/version';
const hookPattern=/^https:\/\/api\.cloudflare\.com\/client\/v4\/workers\/builds\/deploy_hooks\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sixHours=6*60*60*1000;
const validCount=value=>Number.isSafeInteger(value)&&value>=0;
const validRevision=value=>validCount(value)&&value>=1;
const validSource=value=>validRevision(value?.revision)&&validCount(value.cursor)&&validCount(value.completedRecords)&&/^[a-f0-9]{64}$/.test(value.jobHash);
export function libraryCheckSlot(scheduledTime) {
  if(!Number.isSafeInteger(scheduledTime)||scheduledTime<0)return;
  const date=new Date(scheduledTime);
  if(date.getUTCHours()%6===0&&date.getUTCMinutes()===17)return Math.floor(scheduledTime/60000)*60000;
}

function requiresPublication(deployed,source) {
  if(!/^[a-f0-9]{24}$/.test(deployed?.id)||!validRevision(deployed.revision))return;
  if(deployed.publisherFormat!==undefined&&(!validRevision(deployed.publisherFormat)||deployed.publisherFormat>3))return;
  if(deployed.source!==undefined&&(!validSource(deployed.source)||deployed.source.revision!==deployed.revision))return;
  if(deployed.revision>source.revision)return false;
  if(deployed.source?.jobHash===source.jobHash&&(deployed.source.cursor>source.cursor||deployed.source.completedRecords>source.completedRecords))return false;
  return deployed.publisherFormat!==3||!deployed.source||deployed.revision!==source.revision||
    deployed.source.jobHash!==source.jobHash||deployed.source.cursor!==source.cursor||deployed.source.completedRecords!==source.completedRecords;
}

export async function checkLibraryPublication({hook,scheduledTime,jobHash,checkpoint,revision,verifyFree,claim,fetcher=fetch,clock=Date.now}) {
  const slot=libraryCheckSlot(scheduledTime);
  const inWindow=()=>slot!==undefined&&clock()>=slot&&clock()<slot+sixHours;
  if(!hook||!inWindow())return 'skipped';
  // The UUID in the hook URL is the credential. Require Cloudflare's exact
  // Workers Builds endpoint and reject credentials, query strings and redirects.
  if(typeof hook!=='string'||!hookPattern.test(hook)||hook.trim()!==hook)return 'invalid-hook';
  const snapshot=async()=>{
    const state=await checkpoint();
    if(state.inFlight!==false||state.jobHash!==jobHash)return;
    const source={revision:await revision(),cursor:state.cursor,completedRecords:state.completedRecords,jobHash};
    if(validSource(source))return source;
  };
  const source=await snapshot();
  if(!source)return 'waiting';
  const current=await fetcher(versionUrl,{redirect:'manual',signal:AbortSignal.timeout(20000)});
  if(!current.ok)return 'version-unavailable';
  const deployed=await current.json();
  const stale=requiresPublication(deployed,source);
  if(stale===undefined)return 'version-unverified';
  if(!stale)return 'no-change';
  await verifyFree();
  const latest=await snapshot();
  if(!latest||!requiresPublication(deployed,latest)||!inWindow())return 'waiting';
  // Claim before POST. Even a timeout after Cloudflare enqueues a build must
  // wait until the next slot before another build can be requested.
  if(!await claim(slot)||!inWindow())return 'skipped';
  const result=await fetcher(hook,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(20000)});
  return result.ok?'requested':'hook-failed';
}
