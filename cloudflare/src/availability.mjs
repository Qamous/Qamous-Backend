const knownWordId = 2;
const terms = { en: 'ma3lish', ar: 'معلش' };

function requireResult(condition, message) {
  if (!condition) throw new Error(message);
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function queryData(queries, key) {
  const query = queries?.find(entry => entry.queryKey[0] === key);
  requireResult(query?.state.status === 'success', 'missing completed ' + key + ' query');
  return query.state.data;
}

function verifyWord(queries, language, term) {
  const meanings = queryData(queries, 'homeContent');
  requireResult(meanings.some(row => row.wordId === knownWordId && row.lang === language &&
    hasText(row.item?.definition) && row.item.word.toLowerCase() === term), 'expected definition missing');
}

function verifySearch(queries) {
  const rows = queryData(queries, 'searchResults').pages[0].results;
  requireResult(rows.some(row => (row.canonicalWordId === knownWordId || row.wordId === knownWordId) &&
    hasText(row.definition)), 'search did not find the known word');
}

export const dictionaryChecks = [{
  path: '/', language: 'en',
  verify(queries) {
    const cards = queryData(queries, 'homeContent').pages[0];
    requireResult(cards.some(row => row.wordId > 0 && hasText(row.word) && hasText(row.definition)), 'empty home feed');
  },
}];

for (const [language,term] of Object.entries(terms)) {
  dictionaryChecks.push({
    path: '/word/' + knownWordId + (language === 'ar' ? '/ar' : ''), language,
    verify: queries => verifyWord(queries, language, term),
  }, { path: '/search/' + term, language, verify: verifySearch });
}

dictionaryChecks.push({
  path: '/api/definitions/random-matching', language: 'en', json: true,
  verify(rows) {
    requireResult(Array.isArray(rows) && rows.length > 0 &&
      rows.every(row => row.wordId > 0 && hasText(row.definition)), 'empty or invalid random word');
    requireResult([0,1].every(script => rows.some(row => row.isArabic === script && row.wordId === rows[0].wordId)),
      'random word is missing a meaning shown by the bilingual page');
  },
});

export async function checkDictionary(check, base = 'https://qamous.org', fetcher = fetch) {
  const response = await fetcher(new URL(check.path, base), {
    redirect: 'manual', headers: { 'Accept-Language': check.language, 'User-Agent': 'Qamous-Availability/1.0' },
    signal: AbortSignal.timeout(15_000),
  });
  requireResult(response.status === 200, 'HTTP ' + response.status);
  if (check.json) {
    requireResult(/application\/json/i.test(response.headers.get('content-type') || ''), 'unexpected API content type');
    check.verify(await response.json());
    return;
  }
  requireResult(/text\/html/i.test(response.headers.get('content-type') || ''), 'unexpected page content type');
  const html = await response.text();
  requireResult(/data-ssr="true"/.test(html), 'missing server render');
  const match = html.match(/<script\b[^>]*\bid="qamous-state"[^>]*>([\s\S]*?)<\/script>/i);
  requireResult(match, 'missing dictionary data');
  const state = JSON.parse(match[1]);
  requireResult(!state.notFoundPath && state.language === check.language, 'wrong page or language');
  check.verify(state.queries.queries);
}

// One real visitor path every five minutes. Six invocations cover both
// languages, browse-from-home, search, and the random-word API in half an hour.
export default {
  async scheduled(event) {
    const slot = Math.floor(event.scheduledTime / 300_000);
    const check = dictionaryChecks[slot % dictionaryChecks.length];
    try {
      await checkDictionary(check);
      console.log({ event: 'dictionary_availability', path: check.path, ok: true });
    } catch (error) {
      console.error({ event: 'dictionary_availability', path: check.path, ok: false, reason: error.message });
      throw error;
    }
  },
};
