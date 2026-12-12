import {spellingColumns,withSpellings} from '../src/data.ts';
import {buildFeedIndex,FEED_ID_CHUNK} from '../src/feed-prefix.ts';

export async function buildExtraLibrary(db,write) {
  for(const language of [0,1]){
    const rows=db.prepare('SELECT definitionId,likeCount,dislikeCount FROM public_feed_candidates WHERE isArabic=? ORDER BY definitionId').iterate(language);
    const {ids,groups}=buildFeedIndex(rows);
    await write('feed-groups-'+language,groups);
    for(let start=0;start<ids.length;start+=FEED_ID_CHUNK){
      await write('feed-ids-'+language+'-'+(start/FEED_ID_CHUNK),ids.slice(start,start+FEED_ID_CHUNK));
    }
  }

  // The raw word resource preserves the original spelling and creation fields.
  // Limit publication to publicly visible dictionary entries.
  const words=db.prepare(`SELECT w.id,w.userId,w.arabicWord,w.francoArabicWord,w.createdAt,w.reportCount,w.canonicalArabic,
    ${spellingColumns()} FROM words w WHERE w.reportCount<=5 AND EXISTS (
    SELECT 1 FROM public_definitions d WHERE d.wordId=w.id AND d.reportCount<=5) ORDER BY w.id`);
  let bucket,wordRows={};
  for(const row of words.iterate()) {
    const next=Math.floor(row.id/1000);
    if(bucket!==undefined&&bucket!==next){await write('word-info-'+bucket,wordRows);wordRows={};}
    bucket=next;wordRows[row.id]=withSpellings(row);
  }
  if(bucket!==undefined)await write('word-info-'+bucket,wordRows);

  // The existing random endpoint samples a bilingual word uniformly, then
  // picks the highest-scoring visible definition in each script. Only publish
  // words that still have a visible result in both languages.
  const bilingual=db.prepare(`SELECT wordId FROM public_definitions GROUP BY wordId
    HAVING SUM(isArabic=1)>0 AND SUM(isArabic=0)>0 ORDER BY wordId`).all();
  const candidates=new Map(bilingual.map(({wordId})=>[wordId,[]]));
  const ranked=db.prepare(`SELECT d.id,d.wordId,ROW_NUMBER() OVER (PARTITION BY d.wordId,d.isArabic
    ORDER BY d.likeCount-d.dislikeCount DESC,d.id) AS ranking FROM public_definitions d JOIN words w ON w.id=d.wordId
    WHERE w.reportCount<=5 AND d.reportCount<=5 ORDER BY d.likeCount-d.dislikeCount DESC,d.id`);
  for(const {id,wordId,ranking} of ranked.iterate())if(ranking===1)candidates.get(wordId)?.push(id);
  await write('lucky-choices',[...candidates.values()].filter(ids=>ids.length===2));

  const profiles={};
  const counts=db.prepare(`SELECT u.id,u.username,u.createdAt,COUNT(DISTINCT p.definitionId) AS definitions
    FROM users u LEFT JOIN import_records r ON r.importerUserId=u.id
    LEFT JOIN definition_provenance p ON p.recordKey=r.recordKey
    WHERE u.accountKind='import' GROUP BY u.id`);
  const sources=db.prepare(`SELECT DISTINCT s.id,s.name FROM import_sources s JOIN import_records r ON r.sourceId=s.id
    WHERE r.importerUserId=? ORDER BY s.name`);
  for(const row of counts.iterate()) {
    // SQLite NOCASE only folds ASCII letters.
    const key='~'+row.username.replace(/[A-Z]/g,c=>c.toLowerCase());
    profiles[key]={...row,description:'Vocabulary collection. Original sources are credited with each entry.',sources:sources.all(row.id)};
  }
  await write('import-profiles',profiles);
}
