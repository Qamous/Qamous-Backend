import assert from 'node:assert/strict';
import test from 'node:test';
import {chatbotReply} from '../src/chatbot.ts';

const credit = {
  sourceId: 'dictionary', sourceEntryId: '42', attributionRequired: true,
  credit: 'Example dictionary project', sourceUrl: 'https://example.org/entry/42',
  license: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
  notice: '', changes: ['Transliterated by Qamous.'],
};
const entry = {
  wordId: 42, arabicWord: 'دلوقتي', francoArabicWord: 'delwa2ti', definition: 'now',
  example: 'دلوقتي أحسن', sourceCredits: [credit], sourceExamples: [],
};

test('chat uses the free Gemma model with bounded, complete JSON and cites every supplied entry', async () => {
  const rows = Array.from({length: 10}, (_, i) => ({
    ...entry, wordId: i + 1, definition: 'معنى "الكلمة" 🌍 '.repeat(100),
  }));
  const question = 'ماذا تعني كلمة "دلوقتي"؟';
  let supplied;
  const ai = {run: async (model, options) => {
    assert.equal(model, '@cf/google/gemma-4-26b-a4b-it');
    assert.equal(options.max_completion_tokens, 512);
    assert.equal(options.chat_template_kwargs.enable_thinking, false);
    assert.match(options.messages[0].content, /Arabic script/);
    assert.ok(Buffer.byteLength(options.messages.map(m => m.content).join('')) <= 12_000);
    const payload = JSON.parse(options.messages[1].content);
    assert.equal(payload.question, question);
    supplied = payload.dictionary.map(row => row.wordId);
    assert.ok(supplied.length > 0 && supplied.length < rows.length);
    return {choices: [{message: {content: '<think>internal</think>معناها الآن.'}}]};
  }};
  const reply = await chatbotReply(ai, question, 'arabic', rows);
  assert.equal(reply.answerMode, 'generated');
  assert.match(reply.response, /^معناها الآن\./);
  assert.doesNotMatch(reply.response, /internal/);
  assert.deepEqual(reply.sources, supplied.map(id => 'https://qamous.org/word/' + id));
  assert.equal(reply.definitions.length, supplied.length);
  assert.equal(reply.response.split(credit.credit).length - 1, 1);
});

test('unavailable, empty or reasoning-only completions return credited entries without a second inference', async () => {
  for (const result of [new Error('free allowance reached'), {}, {choices: [{message: {content: '<think>unfinished'}}]}]) {
    let count = 0;
    const ai = {run: async () => { count++; if (result instanceof Error) throw result; return result; }};
    const reply = await chatbotReply(ai, 'delwa2ti', 'franco-arabic', [entry]);
    assert.equal(count, 1);
    assert.equal(reply.answerMode, 'dictionary');
    assert.match(reply.response, /^Here are the closest entries in Qamous\./);
    assert.match(reply.response, /now/);
    assert.ok(reply.response.includes(credit.sourceUrl) && reply.response.includes(credit.licenseUrl));
    assert.deepEqual(reply.definitions[0].sourceCredits, [credit]);
    assert.deepEqual(reply.sources, ['https://qamous.org/word/42']);
  }
});

test('empty dictionary results cost no generation and offer an answer in the requested language', async () => {
  let calls = 0;
  const ai = {run: async () => { calls++; }};
  for (const [language, message] of [['arabic', 'تهجئة أخرى'], ['franco-arabic', 'another spelling']]) {
    const reply = await chatbotReply(ai, 'unknown', language, []);
    assert.equal(reply.answerMode, 'dictionary');
    assert.ok(reply.response.includes(message));
    assert.deepEqual(reply.sources, []);
  }
  assert.equal(calls, 0);
});
