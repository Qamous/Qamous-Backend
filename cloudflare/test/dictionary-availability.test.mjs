import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDictionary, dictionaryChecks } from '../src/availability.mjs';

test('the monitor detects a blank bilingual page even if the API returns HTTP 200', async () => {
  const lucky = dictionaryChecks.find(check => check.json);
  const en = { wordId: 5, isArabic: 0, definition: 'okay' };
  const ar = { wordId: 5, isArabic: 1, definition: 'ماشي' };
  const probe = rows => checkDictionary(lucky, 'https://example.test', async () => Response.json(rows));
  for (const rows of [[], [en], [en, { ...ar, wordId: 6 }]]) await assert.rejects(probe(rows), /random word/);
  await probe([en, ar]);
});

test('a successful HTML shell and a redirect both fail the scheduled dictionary check', async () => {
  const home = dictionaryChecks[0];
  await assert.rejects(checkDictionary(home, undefined, async () =>
    new Response('<main></main>', { headers: { 'Content-Type': 'text/html' } })), /missing server render/);
  await assert.rejects(checkDictionary(home, undefined, async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302 });
  }), /HTTP 302/);
});
