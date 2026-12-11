import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {buildSearchLibrary} from '../scripts/build-search-library.mjs';
import {indexedExploreEligible,indexedSearchIds,libraryExplorePage,libraryKeywordPage,librarySuggestions} from '../src/search-library.ts';
import {exploreQuery} from '../src/explore.ts';
import {keywordSearchQuery,wordSuggestions} from '../src/keyword-search.ts';
import {normalize} from '../src/data.ts';

test('published search preserves ranked bilingual substring results, suggestions, visibility, attribution and paging',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort())
      db.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
    db.exec("INSERT INTO countries VALUES('EG','Egypt'); INSERT INTO users(id,firstName,lastName,email,username,createdAt) VALUES(1,'Me','','a@example.invalid','test','2026-01-01')");
    const insertWord=db.prepare("INSERT INTO words(id,userId,arabicWord,francoArabicWord,searchText,createdAt) VALUES(?,1,?,?,?,'2026-01-01')");
    const insertDefinition=db.prepare("INSERT INTO definitions(id,wordId,userId,countryCode,definition,searchText,isArabic,likeCount) VALUES(?,?,1,'EG',?,?,?,?)");
    const assets=new Map(),cards={};
    for(let id=1;id<=90;id++) {
      const word=id===1?'قَلْب':id===2?'قلب':'حب'+id,franco=id<=2?'qalb':'7ob'+id;
      insertWord.run(id,word,franco,normalize(word+' '+franco));
      const meaning=id%2?'a common phrase 😁 '+id:'عبارة مشتركة '+id;
      insertDefinition.run(id,id,meaning,normalize(meaning),id%2===0?1:0,90-id);
      cards[id]={definitionId:id,wordId:id,definition:meaning,reportCount:0,sourceCredits:[{credit:'Attribution'}],searchText:'internal',userId:1};
    }
    db.exec("UPDATE definitions SET displayLanguage='hidden' WHERE id=4; UPDATE words SET reportCount=10 WHERE id=7; INSERT INTO word_spellings(wordId,userId,script,spelling,searchText,createdAt) VALUES(1,1,'franco','heart-%_','heart-%_','2026-01-01'); INSERT INTO contribution_submissions(id,userId,payloadHash,wordId,createdAt,francoForm) VALUES('s',1,'hash',2,'2026-01-01','love-token'); UPDATE definitions SET submissionId='s' WHERE id=2;");
    await buildSearchLibrary(db,async(name,value)=>assets.set(name,value));
    assets.set('cards-0',cards);
    const read=async name=>assets.get(name);
    for(const term of ['ح','حب','7','7o','7ob','7ob1','قلب','qalb','heart-%_','%_','LOVE-TOKEN','a common','phrase 😁','مشتركة','never found','zz','َ','" OR *']) {
      for(const language of [undefined,0,1]) {
        const query=keywordSearchQuery(term,0,language===undefined?undefined:{limit:100,offset:0,language});
        const expected=db.prepare(query.sql).all(...query.values).map(row=>row.definitionId);
        assert.deepEqual(await indexedSearchIds(read,'kw',term,language),expected,[term,language].join('/'));
        const paged=await libraryKeywordPage(read,term,{page:2,limit:3,language});
        assert.deepEqual(paged.results.map(row=>row.definitionId),expected.slice(3,6));assert.equal(paged.hasMore,expected.length>6);
      }
    }
    const [card]=await libraryKeywordPage(read,'heart-%_',null);
    assert.deepEqual(card.sourceCredits,[{credit:'Attribution'}]);assert.ok(!('userId' in card)&&!('searchText' in card));
    assert.deepEqual((await librarySuggestions(read,'qalb')).map(row=>row.id),[1]);
    assert.deepEqual((await librarySuggestions(read,'love-token')).map(row=>row.id),[2]);
    assert.equal((await librarySuggestions(read,'7ob')).length,10);
    const live={prepare:sql=>({bind:(...args)=>({all:async()=>({results:db.prepare(sql).all(...args)})})})};
    for(const term of ['q','qA','qalb','قلب','7ob','%_','love-token','never found','" OR *']) {
      assert.deepEqual(await librarySuggestions(read,term),await wordSuggestions(live,term),'The current SQL and published suggestion paths agree: '+term);
    }
    assert.deepEqual(await librarySuggestions(read,'7ob4-absent'),[]);
    for(const term of ['7ob','قلب','never found','َ'])for(const script of ['ar','franco','both']) {
      const params=new URLSearchParams({q:term,script,scope:'all',sort:'popular',page:'2',limit:'3'});
      assert.equal(indexedExploreEligible(params),true);
      const query=exploreQuery(params),offset=(query.page-1)*query.limit;
      const expected=db.prepare(query.resultsSql).all(...query.values,0,0,0,query.limit,offset);
      const data=await libraryExplorePage(read,params);
      assert.equal(data.total,db.prepare(query.countSql).get(...query.values).total);
      assert.deepEqual(data.results.map(row=>row.definitionId),expected.map(row=>row.definitionId));
    }
    for(const params of ['country=EG','examples=1','sort=az','sort=newest','scope=words','scope=definitions'])
      assert.equal(indexedExploreEligible(new URLSearchParams('q=love&'+params)),false);
    assert.equal(await libraryKeywordPage(async()=>undefined,'qalb',null),undefined);
    assert.equal(await libraryKeywordPage(name=>name.startsWith('cards-')?undefined:read(name),'qalb',null),undefined);
    db.exec("UPDATE users SET password='private-test-credential' WHERE id=1; UPDATE definitions SET searchText='contains private-test-credential' WHERE id=1;");
    await assert.rejects(buildSearchLibrary(db,async()=>{}),/Private account value/);
  } finally {db.close();}
});
