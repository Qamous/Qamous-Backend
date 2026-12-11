import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

test('a real vote invalidates dictionary and feed reads, and a denied personal overlay preserves the public result',async t=>{
  const built=await build({stdin:{resolveDir:fileURLToPath(new URL('..',import.meta.url)),loader:'ts',contents:`
    import api,{QamousRuntime,QamousReadBudget,QamousPublicCache} from './src/index.ts';
    import {PUBLIC_CACHE_REVISION} from './src/public-cache-keys.ts';
    import {digest} from './src/security.ts';
    export {QamousRuntime,QamousReadBudget,QamousPublicCache};
    export default {async fetch(request,env,ctx){
      const revisions=env.PUBLIC_CACHE.getByName(PUBLIC_CACHE_REVISION);
      if(new URL(request.url).pathname==='/vote'){
        const keys=['word:1','word:2','items:1','feed:0','explore:search'];
        const before=await revisions.snapshot(keys);
        const result=await env.RUNTIME.getByName('definition-1').react(2,1,1,'like');
        const after=await revisions.snapshot(keys);
        return Response.json({result,before,after});
      }
      const cookie='test-session',key=await digest(cookie+env.SESS_SECRET);
      await env.DB.prepare('INSERT OR REPLACE INTO sessions(session_id,data,expires) VALUES(?,?,?)').bind(key,JSON.stringify({userId:2}),Math.floor(Date.now()/1000)+31*86400).run();
      const real=env.READ_BUDGET.getByName('qamous-d1-account-v1');
      const filtered={getByName(){return {
        reserve:input=>input.route==='/definitions/word/:id'?{allowed:false,reason:'do_storage_budget',retryAfter:500}:real.reserve(input),
        settle:(id,reads,writes)=>real.settle(id,reads,writes)
      };}};
      return api.fetch(new Request('https://api.qamous.org/definitions/word/1',{headers:{Cookie:'qamous_session='+cookie}}),
        {...env,READ_BUDGET:filtered,PUBLIC_READ_RATE_LIMIT:{limit:async()=>({success:true})}},ctx);
    }};`},bundle:true,write:false,format:'esm',platform:'node',target:'es2022',external:['cloudflare:workers','cloudflare:sockets']});
  const day=new Date().toISOString().slice(0,10);
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:built.outputFiles[0].text,compatibilityFlags:['nodejs_compat'],compatibilityDate:'2026-10-19',d1Databases:['DB'],
    durableObjects:{PUBLIC_CACHE:{className:'QamousPublicCache',useSQLite:true},READ_BUDGET:{className:'QamousReadBudget',useSQLite:true},RUNTIME:{className:'QamousRuntime',useSQLite:true}},
    bindings:{READ_BUDGET_BOOTSTRAP_DAY:day,READ_BUDGET_BOOTSTRAP_ROWS:'0',AUXILIARY_WRITE_BOOTSTRAP_DAY:day,AUXILIARY_WRITE_BOOTSTRAP_ROWS:'0',PUBLIC_CACHE_WRITE_BOOTSTRAP_DAY:day,PUBLIC_CACHE_WRITE_BOOTSTRAP_ROWS:'0',PUBLIC_READ_ONLY:'false',PUBLIC_CARD_PAYLOADS:'true',SESS_SECRET:'fixture-secret',ALLOWED_ORIGINS:'https://qamous.org'},
    outboundService:()=>{throw Error('No external services');}}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(n=>n.endsWith('.sql')).sort())
    await db.exec((await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).split('\n').filter(line=>!line.trimStart().startsWith('--')).join(' '));
  await db.exec("INSERT INTO users(id,firstName,lastName,email,username,createdAt) VALUES(1,'Author','','a@test.invalid','author','2026-01-01'),(2,'Reader','','r@test.invalid','reader','2026-01-01');INSERT INTO words(id,userId,arabicWord,createdAt) VALUES(1,1,'one','2026-01-01'),(2,1,'two','2026-01-01');INSERT INTO definitions(id,wordId,userId,definition,isArabic) VALUES(1,1,1,'first meaning',0);");
  const vote=await mf.dispatchFetch('https://test.invalid/vote');
  assert.equal(vote.status,200,await vote.clone().text());
  const {result,before,after}=await vote.json();
  assert.equal(result.success,true);assert.equal(result.likeCount,1);
  assert.equal(after.anyPending,false);
  assert.deepEqual(after.versions.map((version,index)=>version>before.versions[index]),[true,false,true,true,true]);
  const word=await mf.dispatchFetch('https://test.invalid/word');
  assert.equal(word.status,200,await word.clone().text());
  const meanings=await word.json();
  assert.equal(meanings[0].definition,'first meaning');assert.equal(meanings[0].isLiked,false);assert.equal(word.headers.get('X-Qamous-Personalization'),'unavailable');
});
