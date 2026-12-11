import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {spawnSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {buildLibrary} from './build-library.mjs';
import {fileSha256} from './library-sql-export.mjs';
import {librarySource,publisherFormat,sameLibrarySource} from '../src/library-source.ts';

const importer='https://qamous-import.anthonyyoussef01.workers.dev';
const root=fileURLToPath(new URL('..',import.meta.url));
const privateRoot=join(root,'private');
const cli=join(root,'node_modules/wrangler/bin/wrangler.js');
const account='39292a971f28b413619657e9f2c77003';
const database='d0587244-4f3d-4209-b246-55cefbce7555';

async function publisherCredential() {
  if(process.env.QAMOUS_LIBRARY_READ_KEY)return process.env.QAMOUS_LIBRARY_READ_KEY;
  const access=JSON.parse(await readFile(process.env.QAMOUS_IMPORT_ACCESS_FILE||join(privateRoot,'cloud-import/access.json'),'utf8'));
  if(access.url!==importer)throw Error('Unexpected importer address');
  return access.adminToken;
}

export async function downloadExport(request,output) {
  let bookmark;
  for(let poll=0;poll<90;poll++){
    const state=await request('/public-library/export',bookmark?{bookmark}:{});
    if(state.url){
      const url=new URL(state.url);
      if(url.protocol!=='https:'||url.username||url.password||url.port||!url.hostname.endsWith('.r2.cloudflarestorage.com'))throw Error('Unexpected export download location');
      // The short-lived storage URL authenticates this download. Never forward the importer credential.
      try {
        const file=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(180_000)});
        if(!file.ok||!file.body)throw Error();
        await pipeline(file.body,createWriteStream(output,{flags:'wx',mode:0o600}));
      }catch{throw Error('Private dictionary export download failed');}
      return;
    }
    if(typeof state.bookmark!=='string'||!state.bookmark.length||state.bookmark.length>1024)throw Error('Invalid export progress');
    bookmark=state.bookmark;
    await new Promise(done=>setTimeout(done,1000));
  }
  throw Error('Private dictionary export timed out');
}

export async function readPublisherStatus(url,options,fetcher=fetch,delay=ms=>new Promise(done=>setTimeout(done,ms))) {
  for(let attempt=0;;attempt++){
    let response;
    try {response=await fetcher(url,{...options,redirect:'error',signal:AbortSignal.timeout(60_000)});}
    catch {
      if(attempt>=3)throw Error('Publisher service could not be reached');
    }
    if(response?.ok)return response.json();
    if(response){
      await response.body?.cancel();
      if(attempt>=3||![408,429,500,502,503,504].includes(response.status))
        throw Error('Publisher status '+new URL(url).pathname+' returned HTTP '+response.status);
    }
    // All operations through this broker are read-only. Poll the same ticket
    // after an intermittent provider error, with a bounded delay.
    await delay(1000*(2**attempt));
  }
}

function wrangler(args,operation) {
  const env={...process.env,CLOUDFLARE_ACCOUNT_ID:account};
  // Builds authenticates its runner with a user token. Only the dedicated
  // single-Worker account token authorizes an actual hosted deployment.
  if(env.WORKERS_CI){
    if(!env.QAMOUS_ASSET_PUBLISH_TOKEN)throw Error('Missing private library deployment token');
    env.CLOUDFLARE_API_TOKEN=env.QAMOUS_ASSET_PUBLISH_TOKEN;
  }
  delete env.QAMOUS_LIBRARY_READ_KEY;
  delete env.QAMOUS_ASSET_PUBLISH_TOKEN;
  const result=spawnSync(process.execPath,[cli,...args],{cwd:root,encoding:'utf8',windowsHide:true,maxBuffer:16*1024*1024,env});
  if(result.status!==0){
    const output=String(result.stderr)+String(result.stdout);
    const endpoint=output.match(/Cloudflare API \((\/accounts\/[a-z0-9_/-]+)\)/i)?.[1];
    const code=output.match(/\[code:\s*(\d+)\]/i)?.[1];
    // Only allow-list the provider path and numeric code in hosted logs.
    throw Error(operation+' failed (Wrangler exit '+result.status+(endpoint?', '+endpoint:'')+(code?', Cloudflare '+code:'')+')');
  }
  return result.stdout;
}

export function checkLibraryConfig(config) {
  if(config.account_id!==account||config.name!=='qamous-public-library'||config.workers_dev!==false||config.preview_urls!==false||
    Object.keys(config).some(k=>!['$schema','name','account_id','compatibility_date','workers_dev','preview_urls','assets'].includes(k))||
    config.assets?.directory!=='./private/library-assets'||config.assets?.not_found_handling!=='none'||config.assets?.html_handling!=='none'||
    Object.keys(config.assets).some(k=>!['directory','html_handling','not_found_handling'].includes(k)))throw Error('Expected the private assets-only Qamous library');
}

async function publishChanges() {
  await mkdir(privateRoot,{recursive:true});
  const credential=await publisherCredential();
  if(typeof credential!=='string'||credential.length<32)throw Error('Verified publisher access required');
  const get=(path,body)=>readPublisherStatus(importer+path,{method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
    headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json'}});
  async function capture() {
    const state=await get('/public-library/source');
    const source=librarySource(state);
    if(state.inFlight!==false||!source)throw Error('Import is in progress or revision is unavailable');
    return source;
  }
  const configPath=join(root,'wrangler.library.jsonc');
  checkLibraryConfig(JSON.parse(await readFile(configPath,'utf8')));
  const before=await capture();
  const liveVersion=async()=>{
    const r=await fetch('https://api.qamous.org/public-library/version',{redirect:'error',signal:AbortSignal.timeout(20_000)});
    if(!r.ok)throw Error('Could not verify the live publication');
    const version=await r.json();
    if(!/^[a-f0-9]{24}$/.test(version.id)||!Number.isSafeInteger(version.revision))throw Error('Invalid live publication');
    return version;
  };
  const deployed=await liveVersion();
  if(deployed.publisherFormat>publisherFormat)throw Error('A newer publisher format is deployed');
  if(deployed.publisherFormat===publisherFormat&&sameLibrarySource(before,deployed.source)) {console.log('Published dictionary is current');return;}
  const billing=await get('/public-library/billing');
  const age=Date.now()-Date.parse(billing.observedAt);
  if(billing.accountId!==account||billing.plan!=='Workers Free'||billing.status!=='Active'||!Number.isFinite(age)||age< -60000||age>900000)throw Error('Publisher could not verify active Workers Free');
  const work=await mkdtemp(join(privateRoot,'library-build-'));
  try {
    const sql=join(work,'source.sql'),metadata=join(work,'source.json'),output=join(work,'assets');
    const start=new Date().toISOString();
    console.log('Exporting the verified dictionary source');
    await downloadExport(get,sql);
    const after=await capture();
    if(!sameLibrarySource(before,after))throw Error('Content changed during export; retry at next check');
    const sha256=await fileSha256(sql);
    await writeFile(metadata,JSON.stringify({source:before,before:before.revision,after:after.revision,start,end:new Date().toISOString(),databaseId:database,sha256}));
    console.log('Generating and auditing public dictionary files');
    const manifest=await buildLibrary(sql,metadata,output);
    const [current,latestSource]=await Promise.all([liveVersion(),capture()]);
    if(current.id!==deployed.id||!sameLibrarySource(before,latestSource))throw Error('Publication or dictionary changed during build; retry at next check');
    await mkdir(join(privateRoot,'library-assets'),{recursive:true});
    console.log('Publishing '+manifest.files+' verified files to the private library');
    wrangler(['deploy','--config',configPath,'--assets',output],'Library publication');
    let confirmed=false;
    for(let attempt=0;attempt<6&&!confirmed;attempt++){
      if(attempt)await new Promise(done=>setTimeout(done,5000));
      const version=await liveVersion();
      confirmed=version.id===manifest.id&&version.publisherFormat===publisherFormat&&sameLibrarySource(version.source,before);
    }
    if(!confirmed)throw Error('Library upload completed but version could not be confirmed');
    console.log(JSON.stringify({published:manifest.id,words:manifest.words,definitions:manifest.definitions}));
  } finally {await rm(work,{force:true,recursive:true});}
}

export async function refresh() {
  // Same user, same lock across checkouts. SQLite releases it if the process
  // exits midway. The retained file contains no dictionary or credentials.
  const lock=new DatabaseSync(join(tmpdir(),'qamous-library-publisher.lock.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    await publishChanges();
  } finally {lock.close();}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await refresh();
