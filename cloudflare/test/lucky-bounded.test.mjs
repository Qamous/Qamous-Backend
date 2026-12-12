import test from 'node:test';
import assert from 'node:assert/strict';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {liveLuckyIds} from '../src/lucky.ts';
import {queryReservation} from '../src/read-budget.ts';

test('live random discovery stays within its small admissions on a sparse 46k-word dictionary',async t=>{
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response()}}',compatibilityDate:'2026-10-16',d1Databases:['DB']}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  await db.exec(`CREATE TABLE words(id INTEGER PRIMARY KEY,canonicalArabic TEXT,reportCount INTEGER DEFAULT 0);
    CREATE TABLE definitions(id INTEGER PRIMARY KEY,wordId INTEGER,isArabic INTEGER,displayLanguage TEXT,reportCount INTEGER DEFAULT 0,likeCount INTEGER DEFAULT 0,dislikeCount INTEGER DEFAULT 0);
    CREATE VIEW public_definitions AS SELECT * FROM definitions WHERE displayLanguage!='hidden';
    CREATE INDEX definitions_word ON definitions(wordId,isArabic);
    CREATE TABLE dictionary_cards(canonicalArabic TEXT,isArabic INTEGER,wordId INTEGER,definitionId INTEGER,score INTEGER,PRIMARY KEY(canonicalArabic,isArabic)) WITHOUT ROWID;
    CREATE TABLE seo_sitemap_buckets(bucket INTEGER PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE dictionary_card_totals(isArabic INTEGER PRIMARY KEY,total INTEGER);
    INSERT INTO dictionary_card_totals VALUES(0,0),(1,0);`.replaceAll('\n',' '));
  const metrics=[];
  const measured={prepare(sql){return {bind:(...args)=>({first:async()=>{const r=await db.prepare(sql).bind(...args).all();metrics.push({rows:r.meta.rows_read,reserve:queryReservation(sql)});return r.results[0]??null;}}),
    all:async()=>{const r=await db.prepare(sql).all();metrics.push({rows:r.meta.rows_read,reserve:queryReservation(sql)});return r;}};}};
  assert.deepEqual(await liveLuckyIds(measured,[]),[]);
  await db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<46000)
    INSERT INTO words(id,canonicalArabic) SELECT 2000000000+x,CAST(x AS TEXT) FROM n;
    INSERT INTO seo_sitemap_buckets SELECT DISTINCT id/1000 FROM words;
    INSERT INTO definitions(id,wordId,isArabic,displayLanguage) SELECT id,id,0,'en' FROM words;
    INSERT INTO dictionary_cards SELECT canonicalArabic,0,id,id,0 FROM words;
    INSERT INTO definitions(id,wordId,isArabic,displayLanguage,likeCount) VALUES(999,2000000123,1,'ar',5);
    INSERT INTO dictionary_cards VALUES('123',1,2000000123,999,5);
    UPDATE dictionary_card_totals SET total=CASE isArabic WHEN 0 THEN 46000 ELSE 1 END;`.replaceAll('\n',' '));
  // All 36 probes land on a monolingual word; the old ID is used only to find
  // the current survivor at its real, sparse primary key.
  const sample=()=>liveLuckyIds(measured,[2000000123,999],()=>0);
  assert.deepEqual(await sample(),[999,2000000123]);
  const fast=metrics.slice(-2);
  const old=await db.prepare('SELECT wordId FROM public_definitions GROUP BY wordId HAVING SUM(isArabic=1)>0 AND SUM(isArabic=0)>0 ORDER BY random() LIMIT 1').all();
  assert.ok(old.meta.rows_read>46000);
  // Another physical alias wins the canonical Arabic ranking; both current
  // meanings on the original word remain eligible together.
  await db.exec("INSERT INTO words VALUES(4000000000,'123',0); INSERT INTO definitions(id,wordId,isArabic,displayLanguage,likeCount) VALUES(998,4000000000,1,'ar',10); UPDATE dictionary_cards SET wordId=4000000000,definitionId=998,score=10 WHERE canonicalArabic='123' AND isArabic=1;");
  assert.deepEqual(await sample(),[999,2000000123]);
  const alias=metrics.slice(-3);
  await db.exec("UPDATE definitions SET displayLanguage='hidden' WHERE id=999;");
  await assert.rejects(sample(),{status:503});
  await db.exec("UPDATE definitions SET displayLanguage='ar' WHERE id=999; UPDATE words SET reportCount=8 WHERE id=2000000123;");
  await assert.rejects(sample(),{status:503});
  // Many meanings on one identity cannot turn a failed sample into a scan.
  await db.exec(`UPDATE words SET reportCount=0 WHERE id=2000000123;
    WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<2000)
    INSERT INTO definitions(id,wordId,isArabic,displayLanguage) SELECT 6000000000+x,2000000123,1,'hidden' FROM n;`.replaceAll('\n',' '));
  await assert.rejects(sample(),{status:503});
  await db.exec('UPDATE dictionary_card_totals SET total=0 WHERE isArabic=1');
  const before=metrics.length;
  assert.deepEqual(await sample(),[]);
  assert.equal(metrics.length,before+1);
  for(const m of metrics)assert.ok(m.rows<=m.reserve,JSON.stringify(m));
  t.diagnostic(JSON.stringify({previous:old.meta.rows_read,normal:fast,alias,overfilledWord:metrics.slice(-4,-1),monolingual:metrics.at(-1)}));
});
