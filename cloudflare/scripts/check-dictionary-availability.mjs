import assert from 'node:assert/strict';

// Word 2 has both Arabic and Franco-Arabic spellings and definitions.
const wordId = 2;
const terms = { en: 'ma3lish', ar: 'معلش' };
const base = process.argv[2] || 'https://qamous.org';

async function pageData(path, language) {
  const response = await fetch(new URL(path, base), {
    redirect: 'error',
    headers: { 'Accept-Language': language, 'User-Agent': 'Qamous-Availability/1.0' },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200, `HTTP ${response.status}`);
  assert.match(response.headers.get('content-type') || '', /text\/html/i);
  const html = await response.text();
  assert.match(html, /data-ssr="true"/, 'missing server render');
  const match = html.match(/<script\b[^>]*\bid="qamous-state"[^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(match, 'missing dictionary data');
  const state = JSON.parse(match[1]);
  assert.ok(!state.notFoundPath, 'rendered a not-found page');
  assert.equal(state.language, language, 'unexpected page language');
  return state.queries.queries;
}

function queryData(queries, key) {
  const query = queries.find(entry => entry.queryKey[0] === key);
  assert.equal(query?.state.status, 'success', `missing completed ${key} query`);
  return query.state.data;
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

const checks = [{
  path: '/', language: 'en',
  verify(queries) {
    const cards = queryData(queries, 'homeContent').pages[0];
    assert.ok(cards.some(row => row.wordId > 0 && hasText(row.word) && hasText(row.definition)), 'empty home feed');
  },
}];

for (const [language, term] of Object.entries(terms)) {
  checks.push({
    path: '/word/' + wordId + (language === 'ar' ? '/ar' : ''), language,
    verify(queries) {
      const meanings = queryData(queries, 'homeContent');
      assert.ok(meanings.some(row => row.wordId === wordId && row.lang === language &&
        hasText(row.item?.definition) && row.item.word.toLowerCase() === term), 'expected definition missing');
    },
  }, {
    path: '/search/' + term, language,
    verify(queries) {
      const rows = queryData(queries, 'searchResults').pages[0].results;
      assert.ok(rows.some(row => (row.canonicalWordId === wordId || row.wordId === wordId) &&
        hasText(row.definition)), 'search did not find the known word');
    },
  });
}

for (const { path, language, verify } of checks) {
  try {
    verify(await pageData(path, language));
    console.log(`OK ${path} (${language})`);
  } catch (error) {
    console.error(`FAILED ${path} (${language}): ${error.message}`);
    process.exitCode = 1;
  }
}

// Feeling Lucky loads its word after the HTML renders. Exercise the same-origin
// API used by the browser so a healthy page shell cannot hide a failed lookup.
try {
  const path = '/api/definitions/random-matching';
  const response = await fetch(new URL(path,base), {
    redirect:'error', signal:AbortSignal.timeout(15_000),
    headers:{'User-Agent':'Qamous-Availability/1.0'},
  });
  assert.equal(response.status,200,`HTTP ${response.status}`);
  const rows=await response.json();
  assert.ok(Array.isArray(rows) && rows.every(row=>row.wordId>0 && hasText(row.definition)), 'invalid random word');
  console.log(`OK ${path}`);
} catch(error) {
  console.error(`FAILED Feeling Lucky: ${error.message}`);
  process.exitCode=1;
}
