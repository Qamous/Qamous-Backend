import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {buildLibrary} from './build-library.mjs';

// Rebuild older publications once to install the weighted homepage index.
const publisherSchema=2;
const root=fileURLToPath(new URL('..',import.meta.url));
const privateRoot=join(root,'private');
const cli=join(root,'node_modules/wrangler/bin/wrangler.js');
const account='39292a971f28b413619657e9f2c77003';
const database='d0587244-4f3d-4209-b246-55cefbce7555';
const tables=['words','definitions','word_spellings','contribution_submissions','dictionary_cards','dictionary_card_totals','public_card_payloads','public_feed_candidates','definition_provenance','definition_examples','import_change_templates','import_records','import_sources','import_pronunciations','users','countries','posts','seo_sitemap_buckets'];

function wrangler(args,operation) {
  const result=spawnSync(process.execPath,[cli,...args],{cwd:root,encoding:'utf8',windowsHide:true,maxBuffer:16*1024*1024,env:{...process.env,CLOUDFLARE_ACCOUNT_ID:account}});
  // D1 export can print a signed download URL. Neither subprocess's raw output belongs in automation logs.
  if(result.status!==0)throw Error(operation+' failed (Wrangler exit '+result.status+')');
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
  const access=JSON.parse(await readFile(process.env.QAMOUS_IMPORT_ACCESS_FILE||join(privateRoot,'cloud-import/access.json'),'utf8'));
  if(access.url!=='https://qamous-import.anthonyyoussef01.workers.dev'||typeof access.adminToken!=='string'||access.adminToken.length<32)throw Error('Verified importer access required');
  const get=async path=>{
    const r=await fetch(access.url+path,{headers:{Authorization:'Bearer '+access.adminToken},redirect:'error',signal:AbortSignal.timeout(20_000)});
    if(!r.ok)throw Error('Publisher status '+path+' returned HTTP '+r.status);
    return r.json();
  };
  async function capture() {
    const [state,{revision}]=await Promise.all([get('/status'),get('/public-cache/revision')]);
    if(state.inFlight!==false||!Number.isSafeInteger(revision)||revision<1||!Number.isSafeInteger(state.completedRecords)||
      !Number.isSafeInteger(state.cursor)||!/^[a-f0-9]{64}$/.test(state.jobHash))throw Error('Import is in progress or revision is unavailable');
    return {revision,cursor:state.cursor,completedRecords:state.completedRecords,jobHash:state.jobHash};
  }
  const configPath=join(root,'wrangler.library.jsonc');
  checkLibraryConfig(JSON.parse(await readFile(configPath,'utf8')));
  const before=await capture();
  const marker=join(privateRoot,'published-library-state.json');
  let last;
  try {last=JSON.parse(await readFile(marker,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
  const liveVersion=async()=>{
    const r=await fetch('https://api.qamous.org/public-library/version',{redirect:'error',signal:AbortSignal.timeout(20_000)});
    if(!r.ok)throw Error('Could not verify the live publication');
    const version=await r.json();
    if(!/^[a-f0-9]{24}$/.test(version.id)||!Number.isSafeInteger(version.revision))throw Error('Invalid live publication');
    return version;
  };
  const deployed=await liveVersion();
  if(JSON.stringify(before)===JSON.stringify(last?.source)&&last?.schema===publisherSchema&&last.release?.id===deployed.id) {console.log('Published dictionary is current');return;}
  const billing=await get('/public-library/billing');
  const age=Date.now()-Date.parse(billing.observedAt);
  if(billing.accountId!==account||billing.plan!=='Workers Free'||billing.status!=='Active'||!Number.isFinite(age)||age< -60000||age>900000)throw Error('Publisher could not verify active Workers Free');
  const work=await mkdtemp(join(privateRoot,'library-build-'));
  try {
    const sql=join(work,'source.sql'),metadata=join(work,'source.json'),output=join(work,'assets');
    const start=new Date().toISOString();
    wrangler(['d1','export','qamous','--remote','--output',sql,...tables.flatMap(t=>['--table',t])],'D1 export');
    const after=await capture();
    if(JSON.stringify(before)!==JSON.stringify(after))throw Error('Content changed during export; retry at next check');
    const sha256=createHash('sha256').update(await readFile(sql)).digest('hex');
    await writeFile(metadata,JSON.stringify({before:before.revision,after:after.revision,start,end:new Date().toISOString(),databaseId:database,sha256}));
    const manifest=await buildLibrary(sql,metadata,output);
    if((await liveVersion()).revision>before.revision)throw Error('A newer publication already exists');
    wrangler(['deploy','--config',configPath,'--assets',output],'Library publication');
    let confirmed=false;
    for(let attempt=0;attempt<6&&!confirmed;attempt++){
      if(attempt)await new Promise(done=>setTimeout(done,5000));
      confirmed=(await liveVersion()).id===manifest.id;
    }
    if(!confirmed)throw Error('Library upload completed but version could not be confirmed');
    const temporary=join(work,'published.json');
    await writeFile(temporary,JSON.stringify({schema:publisherSchema,source:before,release:manifest}));
    await rename(temporary,marker);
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
