import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

test('Feeling Lucky serves exactly two visible same-word forms through a stale release, a closed ledger and moderation',async t=>{
  const worker=await build({stdin:{resolveDir:fileURLToPath(new URL('..',import.meta.url)),loader:'ts',contents:`
    import api from './src/index.ts';
    export default {fetch(request,env,ctx){
      const mode=request.headers.get('x-test-mode');
      Math.random=()=>0.99; // Force the live discovery draw even when an old pair is still current.
      const publicCache={getByName:()=>({snapshot:async keys=>({revision:5,
        versions:keys.map(k=>k==='explore:lucky'||mode==='changed'&&k==='word:7'?5:4),
        pending:keys.map(k=>mode==='pending'&&k==='word:7')})})};
      const card=(id,wordId,language)=>({id,definitionId:id,wordId,isArabic:language,definition:'Visible definition '+id});
      const library={async fetch(url){
        const path=new URL(url).pathname;
        if(path==='/manifest.json')return Response.json({id:'a'.repeat(24),schema:1,revision:4});
        if(path.endsWith('/lucky-choices.json'))return Response.json([[3,4],[],[3]]);
        if(path.endsWith('/cards-0.json'))return Response.json({3:card(3,7,1),4:card(4,7,0),81:card(81,9,1),82:card(82,9,0)});
        return new Response(null,{status:404});
      }};
      const budgets={getByName:()=>({reserve:async()=>mode==='changed'?{allowed:true}:{allowed:false,reason:'do_storage_budget',retryAfter:10},settle:async()=>({})})};
      return api.fetch(request,{...env,PUBLIC_CACHE:publicCache,PUBLIC_LIBRARY:library,READ_BUDGET:budgets,PUBLIC_READ_RATE_LIMIT:{limit:async()=>({success:true})}},ctx);
    }};
  `},bundle:true,write:false,format:'esm',platform:'node',target:'es2022',external:['cloudflare:workers','cloudflare:sockets']});
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:worker.outputFiles[0].text,compatibilityDate:'2026-10-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],bindings:{ALLOWED_ORIGINS:'https://qamous.org'},outboundService:()=>{throw Error('Network unavailable in local test');}}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  await db.exec(`CREATE TABLE seo_sitemap_buckets(bucket INTEGER PRIMARY KEY); CREATE TABLE dictionary_card_totals(isArabic INTEGER PRIMARY KEY,total INTEGER); INSERT INTO dictionary_card_totals VALUES(0,1),(1,1);
    CREATE TABLE definitions(id INTEGER PRIMARY KEY,wordId INTEGER);
    CREATE TABLE words(id INTEGER PRIMARY KEY,canonicalArabic TEXT,reportCount INTEGER);
    CREATE TABLE dictionary_cards(canonicalArabic TEXT,isArabic INTEGER,wordId INTEGER,definitionId INTEGER,score INTEGER,PRIMARY KEY(canonicalArabic,isArabic));
    INSERT INTO seo_sitemap_buckets VALUES(0);INSERT INTO words VALUES(9,'word',0);
    INSERT INTO dictionary_cards VALUES('word',1,9,81,1),('word',0,9,82,2);`.replaceAll('\n',' '));
  const get=mode=>mf.dispatchFetch('https://api.qamous.org/definitions/random-matching',{headers:{'x-test-mode':mode}});
  for(const [mode,ids] of [['denied',[3,4]],['changed',[82,81]]]){
    const response=await get(mode);assert.equal(response.status,200,mode+' '+await response.clone().text());
    const rows=await response.json();assert.deepEqual(rows.map(row=>row.definitionId),ids);
    assert.equal(rows[0].wordId,rows[1].wordId);assert.notEqual(rows[0].isArabic,rows[1].isArabic);
  }
  const pending=await get('pending');assert.equal(pending.status,503);
});
