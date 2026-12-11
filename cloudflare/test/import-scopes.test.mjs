import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {importFence,packetDictionaryRows,planImportScopes} from '../src/import-scopes.mjs';

const packet={statements:[
  'INSERT OR IGNORE INTO "words"("id","arabicWord","canonicalArabic","createdAt") VALUES(1,\'can\'\'t,),\',\'new\',CURRENT_TIMESTAMP),(2,\'beta\',\'beta\',CURRENT_TIMESTAMP);',
  'INSERT OR IGNORE INTO "definitions"("id","wordId","definition") VALUES(901,1,\'x\'),(902,2,\'y\');'
]};

test('insert-only packets account for renamed groups, existing aliases and all affected card buckets',async()=>{
  assert.deepEqual(packetDictionaryRows(packet),{ids:[1,2],canonical:['new','beta'],definitions:[901,902]});
  const sqlite=new DatabaseSync(':memory:');
  try {
    sqlite.exec(`CREATE TABLE words(id INTEGER PRIMARY KEY,canonicalArabic TEXT);
      CREATE INDEX words_canonical_arabic ON words(canonicalArabic,id);
      CREATE TABLE definitions(id INTEGER PRIMARY KEY,wordId INTEGER);
      CREATE INDEX definitions_word ON definitions(wordId);
      INSERT INTO words VALUES (1,'renamed'),(2001,'renamed'),(3001,'new'),(9001,'unrelated');
      INSERT INTO definitions VALUES (101,2001),(801,3001),(30001,9001);`);
    const db={prepare:sql=>({bind:(...values)=>({all:()=>({results:sqlite.prepare(sql).all(...values)})})})};
    const keys=await planImportScopes(db,packet);
    for(const key of ['word:1','word:2','word:2001','word:3001','cards:1','cards:8','cards:9','seo-shard:2','seo-shard:3','feed:*','explore:*'])assert.ok(keys.includes(key),key);
    assert.ok(!keys.includes('word:9001'));assert.ok(!keys.includes('cards:300'));
    const calls=[];
    const coordinator={revision:async()=>5,startImport:async(_id,selectors,expected)=>{assert.equal(expected,5);assert.deepEqual(selectors,keys);calls.push('start');return true;},endImport:async()=>calls.push('finish')};
    const fence=await importFence({PUBLIC_CACHE:{getByName:()=>coordinator}},db,packet);
    await fence.beforeWrite();fence.unknownWrite();await fence.finish();
    assert.deepEqual(calls,['start'],'a lost D1 receipt must retain the durable barrier');
    coordinator.startImport=async()=>false;
    const conflict=await importFence({PUBLIC_CACHE:{getByName:()=>coordinator}},db,packet);
    await assert.rejects(conflict.beforeWrite(),{reason:'import_publication_conflict',sqlSubmitted:false});
  }finally{sqlite.close();}
});
