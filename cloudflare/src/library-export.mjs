import {BILLING_ACCOUNT} from '../scripts/import-billing.mjs';
import {fetchHostedFreeGuard} from '../scripts/hosted-free-guard.mjs';

const database='d0587244-4f3d-4209-b246-55cefbce7555';
const endpoint='https://api.cloudflare.com/client/v4/accounts/'+BILLING_ACCOUNT+'/d1/database/'+database+'/export';
const tables=['words','definitions','word_spellings','contribution_submissions','dictionary_cards','dictionary_card_totals','public_card_payloads','public_feed_candidates','definition_provenance','definition_examples','import_change_templates','import_records','import_sources','import_pronunciations','users','countries','posts','seo_sitemap_buckets'];
const encoder=new TextEncoder();
const ticketLife=60*60_000;
const validBookmark=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,256}$/.test(value);

export class LibraryRequestError extends Error {}

export function libraryRoute(path,method) {
  if(method==='GET'&&path==='/public-library/source')return 'source';
  if(method==='GET'&&path==='/public-library/billing')return 'billing';
  if(method==='POST'&&path==='/public-library/export')return 'export';
}

export async function libraryBilling(env,fetcher=fetch) {
  const {accountId,plan,status,observedAt}=await fetchHostedFreeGuard(env.CLOUDFLARE_READ_TOKEN,JSON.parse(env.FREE_PLAN_BASELINE),
    (url,options)=>fetcher(url,{...options,redirect:'manual'}));
  return {accountId,plan,status,observedAt};
}

export async function librarySource(importer,revisions) {
  const [state,snapshot]=await Promise.all([importer.status(),revisions.snapshot([])]);
  const {cursor,completedRecords,jobHash}=state,{revision,anyPending}=snapshot;
  if(!Number.isSafeInteger(cursor)||cursor<0||!Number.isSafeInteger(completedRecords)||completedRecords<0||
    !/^[a-f0-9]{64}$/.test(jobHash)||!Number.isSafeInteger(revision)||revision<1||
    typeof state.inFlight!=='boolean'||typeof anyPending!=='boolean')throw Error('Source checkpoint unavailable');
  return {revision,cursor,completedRecords,jobHash,inFlight:state.inFlight||anyPending};
}

function exportInput(input){
  if(!input||typeof input!=='object'||Array.isArray(input)||
    Object.keys(input).some(key=>key!=='bookmark')||('bookmark' in input&&typeof input.bookmark!=='string'))throw new LibraryRequestError();
}

// A poll is bound to a bookmark issued by this broker's fixed-table export.
// A caller cannot submit a separate job's native bookmark or skip the billing check.
async function signedTicket(key,expires,bookmark){
  const payload=expires+'.'+bookmark;
  const signature=await crypto.subtle.sign('HMAC',key,encoder.encode('qamous-library-v1:'+payload));
  return payload+'.'+Array.from(new Uint8Array(signature),b=>b.toString(16).padStart(2,'0')).join('');
}

async function openTicket(key,ticket){
  const match=/^(\d{13})\.([a-zA-Z0-9_-]{1,256})\.([0-9a-f]{64})$/.exec(ticket);
  if(!match||Number(match[1])<=Date.now())throw new LibraryRequestError();
  const [,expires,bookmark,hex]=match;
  const signature=Uint8Array.from(hex.match(/../g),pair=>parseInt(pair,16));
  if(!await crypto.subtle.verify('HMAC',key,signature,encoder.encode('qamous-library-v1:'+expires+'.'+bookmark)))throw new LibraryRequestError();
  return {expires:Number(expires),bookmark};
}

function downloadUrl(value){
  if(typeof value!=='string')throw Error('Missing download');
  const url=new URL(value);
  if(url.protocol!=='https:'||url.port||url.username||url.password||url.hash||
    !/^[a-z0-9.-]+\.r2\.cloudflarestorage\.com$/.test(url.hostname)||!url.searchParams.has('X-Amz-Signature'))throw Error('Invalid download');
  return url.href;
}

export async function libraryExport(env,input,fetcher=fetch){
  exportInput(input);
  if(!env.LIBRARY_EXPORT_TOKEN)throw Error('Export unavailable');
  const key=await crypto.subtle.importKey('raw',encoder.encode(env.LIBRARY_EXPORT_TOKEN),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
  const poll='bookmark' in input?await openTicket(key,input.bookmark):undefined;
  if(!poll)await libraryBilling(env,fetcher);
  const result=await fetcher(endpoint,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(30_000),
    headers:{Authorization:'Bearer '+env.LIBRARY_EXPORT_TOKEN,'Content-Type':'application/json'},
    body:JSON.stringify({output_format:'polling',dump_options:{tables},current_bookmark:poll?.bookmark})});
  if(!result.ok){await result.body?.cancel();throw Error('Export unavailable');}
  const body=await result.json(),job=body?.result;
  if(body?.success!==true||body.errors?.length||job?.success!==true||job.type!=='export')throw Error('Export unavailable');
  if(job.status==='complete')return {url:downloadUrl(job.result?.signed_url)};
  if(job.status==='active'&&validBookmark(job.at_bookmark))
    return {bookmark:await signedTicket(key,poll?.expires??Date.now()+ticketLife,job.at_bookmark)};
  throw Error('Export unavailable');
}
