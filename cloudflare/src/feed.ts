import { ApiError, joinWord, type Row } from './data.ts';

interface Candidate { definitionId: number; likeCount: number; dislikeCount: number }

export function feedWeight(likes: number, dislikes: number): number {
  return 0.75 + 0.5 * (likes + 3) / (likes + dislikes + 6);
}

// Exponential races give a weighted permutation without replacement. The
// browser retains only this ID snapshot; voting never reshuffles a visit.
export function shuffledFeed(rows: Candidate[], random = Math.random): number[] {
  return rows.map(row => ({ id: row.definitionId,
    key: -Math.log(1 - random()) / feedWeight(row.likeCount, row.dislikeCount),
  })).sort((a, b) => a.key - b.key || a.id - b.id).map(row => row.id);
}

// Discovery follows definition language, independently of the headword's
// script or Franco spelling. Cross-language fallback belongs to search/details.
export const feedCandidatesSql = `WITH requested(isArabic) AS (VALUES (?)) SELECT d.id AS definitionId,d.likeCount,d.dislikeCount
 FROM dictionary_cards c JOIN public_definitions d ON d.id=c.definitionId
 JOIN words w ON w.id=d.wordId CROSS JOIN requested r WHERE c.isArabic=r.isArabic AND d.reportCount<=5 AND w.reportCount<=5`;

// Maintained alongside dictionary_cards by migration triggers. Refreshing vote
// weights reads one covering index in the requested language, without joining
// the definitions and words tables or rebuilding public cards.
export const FEED_CHUNK_SIZE=8192;
export const preparedFeedCandidatesSql = `/* qamous-read:10000 */ SELECT definitionId,likeCount,dislikeCount
 FROM public_feed_candidates WHERE isArabic=? AND definitionId>? ORDER BY definitionId LIMIT ${FEED_CHUNK_SIZE}`;

// Keyset pages keep a growing language index below the query-cost circuit.
// Keep the complete candidate pool for the established weighted permutation.
export async function preparedFeed(db:D1Database,language:number):Promise<Candidate[]> {
  const candidates:Candidate[]=[];
  let after=0;
  for(;;) {
    const {results}=await db.prepare(preparedFeedCandidatesSql).bind(language,after).all<Candidate>();
    candidates.push(...results);
    if(results.length<FEED_CHUNK_SIZE)return candidates;
    after=results[results.length-1].definitionId;
  }
}

export function feedScript(value: string | undefined): number {
  if (value !== 'ar' && value !== 'franco') throw new ApiError(400, 'Invalid feed script');
  return value === 'ar' ? 1 : 0;
}

// Hydrate an immutable slice through /word/explore so its existing public
// serialization (including source credits) and personal reaction flags apply.
export function feedItemsQuery(params: URLSearchParams) {
  const script = params.get('script') || 'both';
  if (!['ar','franco','both'].includes(script)) throw new ApiError(400, 'Invalid feed script');
  const raw = params.get('ids') || '';
  if (!/^\d+(,\d+)*$/.test(raw) || raw.length > 850) throw new ApiError(400, 'Invalid feed IDs');
  const values = raw.split(',').map(Number);
  if (values.length > 50 || new Set(values).size !== values.length || values.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw new ApiError(400, 'Invalid feed IDs');
  }
  const requested = `WITH requested(id,position) AS (VALUES ${values.map((_, i) => `(?,${i})`).join(',')})`;
  const from = `FROM (${joinWord}) d JOIN requested r ON r.id=d.id WHERE d.reportCount<=5 AND d.wordReportCount<=5${script==='both'?'':` AND d.isArabic=${script==='ar'?1:0}`}`;
  return {
    countSql: `${requested} SELECT COUNT(*) AS total ${from}`,
    resultsSql: `${requested} SELECT d.*,d.id AS definitionId,
      CASE WHEN d.isArabic=1 THEN d.arabicWord ELSE COALESCE(d.francoArabicWord,d.arabicWord) END AS word,
      d.likeCount-d.dislikeCount AS likeDislikeDifference,
      EXISTS(SELECT 1 FROM "definition-likes-dislikes" v WHERE v.definitionId=d.id AND v.userId=? AND v.liked=1) AS isLiked,
      EXISTS(SELECT 1 FROM "definition-likes-dislikes" v WHERE v.definitionId=d.id AND v.userId=? AND v.liked=0) AS isDisliked,
      EXISTS(SELECT 1 FROM "definition-reports" v WHERE v.definitionId=d.id AND v.userId=?) AS isReported
      ${from} ORDER BY r.position LIMIT ? OFFSET ?`,
    values, page: 1, limit: values.length, fastFeed: false,
  };
}

export type FeedCandidate = Candidate & Row;
