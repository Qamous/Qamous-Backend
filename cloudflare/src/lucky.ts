import {ApiError} from './data.ts';

// Each range contains at most 1,000 physical word IDs. Sample a successor
// within its range so even a bucket containing a single sparse ID contributes.
const bucketsSql=`/* qamous-read:1040 */ SELECT bucket FROM (
  SELECT bucket FROM (SELECT bucket FROM seo_sitemap_buckets ORDER BY bucket LIMIT 256)
  UNION ALL SELECT bucket FROM (SELECT bucket FROM seo_sitemap_buckets ORDER BY bucket DESC LIMIT 256)
) WHERE EXISTS (SELECT 1 FROM dictionary_card_totals WHERE isArabic=0 AND total>0)
    AND EXISTS (SELECT 1 FROM dictionary_card_totals WHERE isArabic=1 AND total>0)`;
const probesSql=`WITH probes(id) AS MATERIALIZED (
  SELECT CASE WHEN j.value<0 THEN (SELECT wordId FROM definitions WHERE id=-j.value)
    ELSE COALESCE(
      (SELECT id FROM words WHERE id>=j.value AND id<(j.value/1000+1)*1000 ORDER BY id LIMIT 1),
      (SELECT id FROM words WHERE id>=(j.value/1000)*1000 AND id<(j.value/1000+1)*1000 ORDER BY id LIMIT 1)
    ) END FROM json_each(?) j
)`;
const pickSql=`/* qamous-read:1024 */ ${probesSql}
SELECT a.definitionId AS arabic,f.definitionId AS franco,a.score AS arabicScore,f.score AS francoScore
FROM probes p CROSS JOIN words w CROSS JOIN dictionary_cards a CROSS JOIN dictionary_cards f
WHERE w.id=p.id AND w.reportCount<=5 AND a.canonicalArabic=w.canonicalArabic AND a.isArabic=1
  AND f.canonicalArabic=w.canonicalArabic AND f.isArabic=0 AND a.wordId=f.wordId
LIMIT 1`;

// Canonical winners may belong to different aliases. Try the current top
// two meanings for up to eight physical words. The indexed OFFSET probe
// proves the sort can examine at most 24 rows per word and language.
function meaning(language:0|1){
  return `CASE WHEN NOT EXISTS(SELECT 1 FROM definitions WHERE wordId=w.id AND isArabic=${language} LIMIT 1 OFFSET 24)
    THEN (SELECT id FROM public_definitions WHERE wordId=w.id AND isArabic=${language} AND reportCount<=5
      ORDER BY likeCount-dislikeCount DESC,id LIMIT 1) END`;
}
const aliasSql=`/* qamous-read:2048 */ ${probesSql}, targets AS MATERIALIZED (
  SELECT DISTINCT w.id FROM probes p CROSS JOIN words w WHERE w.id=p.id AND w.reportCount<=5 LIMIT 8
), pairs AS MATERIALIZED (
  SELECT ${meaning(1)} arabic,${meaning(0)} franco FROM targets w
)
SELECT a.id arabic,f.id franco,a.likeCount-a.dislikeCount arabicScore,f.likeCount-f.dislikeCount francoScore
FROM pairs p CROSS JOIN definitions a CROSS JOIN definitions f WHERE a.id=p.arabic AND f.id=p.franco LIMIT 1`;
type Pair={arabic:number;franco:number;arabicScore:number;francoScore:number};

// The normal sample comes from the complete, revision-fenced published list.
// During a delayed release, include live word ranges as well as old definition
// IDs used solely as untrusted hints. Return only current, same-word winners.
export async function liveLuckyIds(db:D1Database,hintIds:number[],random=Math.random):Promise<number[]> {
  const {results}=await db.prepare(bucketsSql).all<{bucket:number}>();
  if(!results.length)return [];
  const buckets=[...new Set(results.map(row=>row.bucket))];
  const probes:number[]=[];
  for(let i=0;i<36;i++){
    const bucket=buckets[Math.floor(random()*buckets.length)];
    probes.push(bucket*1000+Math.floor(random()*1000));
  }
  const hints=hintIds.slice(0,16).filter(id=>Number.isSafeInteger(id)&&id>0).map(id=>-id);
  const row=await db.prepare(pickSql).bind(JSON.stringify([...probes,...hints])).first<Pair>()
    ??await db.prepare(aliasSql).bind(JSON.stringify([...hints,...probes])).first<Pair>();
  if(!row)throw new ApiError(503,'No current bilingual sample was available. Please try again.');
  return row.arabicScore>row.francoScore||row.arabicScore===row.francoScore&&row.arabic<row.franco
    ?[row.arabic,row.franco]:[row.franco,row.arabic];
}
