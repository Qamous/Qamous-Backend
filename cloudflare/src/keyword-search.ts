import {ApiError,escapeLike,normalize,rankedSql,spellingColumns,text,withSpellings} from './data.ts';
import {attachProvenance} from './provenance.ts';

export function keywordSearchPage(params:URLSearchParams) {
  if(!params.has('page')&&!params.has('limit'))return null;
  const read=(name:string,fallback:number,max:number)=>{
    const values=params.getAll(name),value=values[0]??String(fallback);
    if(values.length>1||!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value))||Number(value)<1||Number(value)>max)
      throw new ApiError(400,'Invalid search '+name);
    return Number(value);
  };
  const language=params.get('language');
  if(params.getAll('language').length>1||(language!==null&&!['en','ar'].includes(language)))throw new ApiError(400,'Invalid search language');
  return {page:read('page',1,10000),limit:read('limit',20,50),...(language!==null?{language:language==='ar'?1:0}:{})};
}

function windowed(query:{sql:string;values:(string|number)[]},page?:{limit:number;offset:number;language?:number}) {
  if(!page)return query;
  if(page.language!==undefined)query={sql:`WITH SearchResults AS (${query.sql}), PreferredLanguage AS (
    SELECT r.*,ROW_NUMBER() OVER(PARTITION BY w.canonicalArabic ORDER BY CASE WHEN r.isArabic=? THEN 0 ELSE 1 END,r.definitionId) AS searchLanguageRanking
    FROM SearchResults r JOIN words w ON w.id=r.wordId
  ) SELECT * FROM PreferredLanguage WHERE searchLanguageRanking=1 ORDER BY likeDislikeDifference DESC,definitionId`,values:[...query.values,page.language]};
  return {sql:query.sql+' LIMIT ? OFFSET ?',values:[...query.values,page.limit,page.offset]};
}

// Start from the matching index entries. Combining OR predicates on different
// columns of the outer definitions table makes SQLite scan the dictionary.
export function indexedKeywordCandidates(needle:string,scope='all') {
  const literal='"'+needle.replaceAll('"','""')+'"',like='%'+escapeLike(needle)+'%';
  const selects:string[]=[],values:string[]=[];
  if(scope!=='words') {
    selects.push('SELECT rowid FROM definition_search WHERE definition_search MATCH ?');
    values.push(literal);
  }
  if(scope!=='definitions') {
    selects.push(`SELECT d.id FROM word_search f CROSS JOIN definitions d INDEXED BY definitions_word
      WHERE word_search MATCH ? AND d.wordId=f.rowid`,
    `SELECT d.id FROM word_spellings a CROSS JOIN definitions d INDEXED BY definitions_word
      WHERE a.searchText LIKE ? ESCAPE '\\' AND d.wordId=a.wordId`,
    `SELECT d.id FROM contribution_submissions s CROSS JOIN definitions d INDEXED BY definitions_submission_language
      WHERE s.francoForm LIKE ? ESCAPE '\\' AND d.submissionId=s.id`);
    values.push(literal,like,like);
  }
  return {filter:'d.id IN ('+selects.join(' UNION ')+')',values};
}

export function keywordSearchQuery(value:string,userId=0,page?:{limit:number;offset:number;language?:number}) {
  const keyword=normalize(text(value,'keyword',200)),like='%'+escapeLike(keyword)+'%';
  if([...keyword].length<3) {
    // Trigram MATCH cannot represent one/two-character substrings. Retain the
    // literal substring behavior, scanning the small alias tables only once.
    return windowed({sql:rankedSql("AND (w.searchText LIKE ? ESCAPE '\\' OR d.searchText LIKE ? ESCAPE '\\' OR w.id IN (SELECT wordId FROM word_spellings WHERE searchText LIKE ? ESCAPE '\\') OR d.submissionId IN (SELECT id FROM contribution_submissions WHERE francoForm LIKE ? ESCAPE '\\'))"),
      values:[userId,userId,userId,like,like,like,like]},page);
  }
  const candidates=indexedKeywordCandidates(keyword);
  return windowed({sql:rankedSql('AND '+candidates.filter),values:[userId,userId,userId,...candidates.values]},page);
}

export async function keywordResults(db:D1Database,term:string,user:number,page:ReturnType<typeof keywordSearchPage>) {
  const query=keywordSearchQuery(term,user,page?{limit:page.limit+1,offset:(page.page-1)*page.limit,language:page.language}:undefined);
  const {results:rows}=await db.prepare(query.sql).bind(...query.values).all();
  const results=await attachProvenance(db,(page?rows.slice(0,page.limit):rows).map(row=>{
    const {searchLanguageRanking,...visible}=row;return withSpellings(visible);
  }));
  return page?{results,...page,hasMore:rows.length>page.limit}:results;
}

export async function wordSuggestions(db:D1Database,term:string) {
  const needle=normalize(text(term,'q',200)),like='%'+escapeLike(needle)+'%';
  const trigram=[...needle].length>=3;
  const lookup=trigram?'SELECT rowid FROM word_search WHERE word_search MATCH ?':"SELECT id FROM words WHERE searchText LIKE ? ESCAPE '\\'";
  const query=`WITH candidates(id) AS MATERIALIZED (
    ${lookup}
    UNION SELECT wordId FROM word_spellings WHERE searchText LIKE ? ESCAPE '\\'
    UNION SELECT wordId FROM contribution_submissions WHERE francoForm LIKE ? ESCAPE '\\'
  ) SELECT MIN(w.id) AS id,w.canonicalArabic AS arabicWord,w.francoArabicWord,${spellingColumns()}
    FROM candidates c CROSS JOIN words w ON w.id=c.id
    WHERE w.reportCount<=5 AND EXISTS(SELECT 1 FROM public_definitions d WHERE d.wordId=w.id AND d.reportCount<=5)
    GROUP BY w.canonicalArabic ORDER BY w.canonicalArabic LIMIT 10`;
  const {results}=await db.prepare(query).bind(trigram?'"'+needle.replaceAll('"','""')+'"':like,like,like).all();
  return results.map(withSpellings);
}
