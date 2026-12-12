import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {buildExtraLibrary} from '../scripts/build-extra-library.mjs';
import {libraryLucky,libraryWordInfo,libraryImportProfile} from '../src/extra-library.ts';
import {indexedFeedPrefix} from '../src/feed-prefix.ts';
import {feedCandidatesSql} from '../src/feed.ts';
import {publicItems} from '../src/public-data.ts';
import {attachProvenance} from '../src/provenance.ts';
import {rankedSql,withSpellings,spellingColumns} from '../src/data.ts';

test('published extra routes match public SQL, including moderation, ranking and import-only profiles',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const migrations=new URL('../migrations/',import.meta.url);
    for(const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort())
      db.exec(readFileSync(new URL(file,migrations),'utf8'));
    db.exec(`INSERT INTO users(id,firstName,lastName,email,username,createdAt,accountKind)
      VALUES (1,'Example','','member@example.invalid','Member','2026-01-01','member'),
             (2,'Importer','','private@example.invalid','Qalam02','2026-01-02','import');
      INSERT INTO words(id,userId,arabicWord,francoArabicWord,createdAt,reportCount)
      VALUES (1,1,'يلا','yalla','2026-01-01',0),(2,1,'جميل',NULL,'2026-01-01',8);
      INSERT INTO definitions(id,wordId,userId,definition,isArabic,likeCount,reportCount)
      VALUES (1,1,1,'Go!',0,2,0),(2,1,1,'هيا',1,4,0),(3,1,1,'Lower rank',0,1,0),
        (4,1,1,'Moderated',1,9,7),(5,2,1,'Nice',0,0,0),(6,2,1,'حلو',1,0,0);
      INSERT INTO word_spellings(wordId,userId,script,spelling,searchText,createdAt)
      VALUES(1,1,'franco','yala','yala','2026-01-01');`);
    const reader={prepare(sql){
      const statement=(params=[])=>({bind:(...values)=>statement(values),all:async()=>({results:db.prepare(sql).all(...params)}),
        first:async()=>db.prepare(sql).get(...params)});
      return statement();
    },batch:statements=>Promise.all(statements.map(s=>s.all()))};
    const files=new Map(),read=async key=>files.get(key);
    const cards=await publicItems(reader,[1,2,3],false);
    files.set('cards-0',Object.fromEntries(cards.map(card=>[card.id,card])));
    await buildExtraLibrary(db,async(key,value)=>{files.set(key,JSON.parse(JSON.stringify(value)));});
    for(const language of [0,1]) {
      const expected=db.prepare(feedCandidatesSql).all(language).map(row=>row.definitionId).sort();
      const {definitionIds,hasMore}=await indexedFeedPrefix(read,language,10);
      assert.deepEqual(definitionIds.sort(),expected);
      assert.equal(hasMore,false);
    }
    const expectedWord=db.prepare(`SELECT w.*,${spellingColumns()} FROM words w WHERE w.id=1`).get();
    delete expectedWord.searchText;
    assert.deepEqual(await libraryWordInfo(read,1),withSpellings(expectedWord));
    assert.equal(await libraryWordInfo(read,2),undefined);
    const ranked=await attachProvenance(reader,db.prepare(rankedSql('AND d.wordId=?')).all(0,0,0,1).map(withSpellings));
    assert.deepEqual(await libraryLucky(read,()=>0),ranked);
    assert.deepEqual(await libraryLucky(read,()=>0.99),ranked);
    assert.equal(await libraryLucky(async()=>undefined),undefined);
    assert.deepEqual(await libraryImportProfile(read,'qALAM02'),{id:2,username:'Qalam02',createdAt:'2026-01-02',
      definitions:0,description:'Vocabulary collection. Original sources are credited with each entry.',sources:[]});
    assert.equal(await libraryImportProfile(read,'Member'),undefined);
    assert.ok(!JSON.stringify([...files]).includes('@example.invalid'));
  } finally {db.close();}
});
