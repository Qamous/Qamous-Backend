import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';

test('chat uses local dictionary retrieval and preserves guest limits, and embedding batches resume within their byte cap', async t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const bundle = await build({
    stdin: {resolveDir: root, loader: 'ts', contents: `
      import api, {QamousRuntime, QamousReadBudget, QamousPublicCache} from './src/index.ts';
      import {READ_BUDGET_OBJECT} from './src/read-budget.ts';
      export {QamousReadBudget, QamousPublicCache};
      export class TestRuntime extends QamousRuntime {
        constructor(ctx, env) {
          super(ctx, {...env, AI: {run: async (model, input) => {
            if (model === '@cf/baai/bge-m3') return {data: [[1, 0]]};
            if (model !== '@cf/google/gemma-4-26b-a4b-it') throw Error('Unexpected inference model');
            const {question, dictionary} = JSON.parse(input.messages[1].content);
            if (question.includes('quota')) throw Error('Free allocation exhausted');
            return {choices: [{message: {content: dictionary[0].definition}}]};
          }}});
        }
      }
      export default {async fetch(request, env, ctx) {
        if (new URL(request.url).pathname === '/test/exhaust-reads') {
          const observedAt = new Date().toISOString();
          return Response.json(await env.READ_BUDGET.getByName(READ_BUDGET_OBJECT).reconcile({
            day: observedAt.slice(0, 10), rowsRead: 4_900_000, observedAt,
          }));
        }
        if (new URL(request.url).pathname === '/test/sync') {
          return Response.json(await env.RUNTIME.getByName('qamous-v1:daily-budgets').syncEmbeddings(10));
        }
        return api.fetch(request, env, ctx);
      }};
    `},
    bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
    external: ['cloudflare:workers', 'cloudflare:sockets'],
  });
  const day = new Date().toISOString().slice(0, 10);
  let published = false;
  const tree = {}, index = {};
  for (const term of ['ma3lish', 'forgive']) {
    for (let i = 1; i <= term.length; i++) tree['~' + term.slice(0, i)] = 1;
    index['~' + term] = [[41], [41], [41]];
  }
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-10-16',
    compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'],
    durableObjects: {
      RUNTIME: {className: 'TestRuntime', useSQLite: true},
      READ_BUDGET: {className: 'QamousReadBudget', useSQLite: true},
      PUBLIC_CACHE: {className: 'QamousPublicCache', useSQLite: true},
    },
    ratelimits: {PUBLIC_READ_RATE_LIMIT: {namespace_id: '20261023', simple: {limit: 120, period: 60}}},
    bindings: {
      APP_URL: 'https://test.invalid', ALLOWED_ORIGINS: 'https://test.invalid',
      TURNSTILE_SECRET: 'local-test-secret', ENABLE_AI: 'true', AI_DAILY_LIMIT: '50',
      READ_BUDGET_BOOTSTRAP_DAY: day, READ_BUDGET_BOOTSTRAP_ROWS: '0',
      PUBLIC_CACHE_WRITE_BOOTSTRAP_DAY: day, PUBLIC_CACHE_WRITE_BOOTSTRAP_ROWS: '0',
      AUXILIARY_WRITE_BOOTSTRAP_DAY: day, AUXILIARY_WRITE_BOOTSTRAP_ROWS: '0',
    },
    serviceBindings: {PUBLIC_LIBRARY: request => {
      if (!published) return new Response(null, {status: 404});
      const file = new URL(request.url).pathname.split('/').at(-1);
      if (file === 'manifest.json') return Response.json({schema: 1, id: '1234567890abcdef12345678', revision: 1});
      if (file.startsWith('kw-tree-')) return Response.json(tree);
      if (file.startsWith('kw-index-')) return Response.json(index);
      if (file === 'cards-0.json') return Response.json({41: {
        definitionId: 41, wordId: 42, arabicWord: 'معلش', francoArabicWord: 'Ma3lish',
        definition: 'forgive me', sourceCredits: [], sourceExamples: [],
      }});
      return new Response(null, {status: 404});
    }},
    outboundService: request => {
      assert.equal(request.url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
      return Response.json({success: true, action: 'rag', hostname: 'test.invalid'});
    },
  }));
  t.after(() => mf.dispose());

  const db = await mf.getD1Database('DB');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of (await readdir(migrations)).filter(n => n.endsWith('.sql')).sort()) {
    const sql = await readFile(new URL(name, migrations), 'utf8');
    await db.exec(sql.split('\n').filter(line => !line.trimStart().startsWith('--')).join(' '));
  }
  await db.exec("INSERT INTO users(id,firstName,lastName,email,username,createdAt) VALUES(1,'Test','','a@test.invalid','author','2026-01-01');");
  for (const [id, word, definition] of [[1, 'دلوقتي', 'now'], [2, 'ثاني', 'ش'.repeat(5900)], [3, 'ثالث', 'ب'.repeat(5900)]]) {
    await db.prepare("INSERT INTO words(id,userId,arabicWord,searchText,createdAt) VALUES(?,1,?,?,'2026-01-01')").bind(id, word, word).run();
    await db.prepare('INSERT INTO definitions(id,wordId,userId,definition,isArabic) VALUES(?,?,1,?,1)').bind(id, id, definition).run();
  }
  const ask = (query, address = '192.0.2.1') => mf.dispatchFetch('https://test.invalid/rag', {
    method: 'POST', headers: {'Content-Type': 'application/json', Origin: 'https://test.invalid', 'CF-Connecting-IP': address},
    body: JSON.stringify({query, turnstileToken: 'local-test-token', preferredLanguage: 'franco-arabic'}),
  });
  const normal = await ask('دلوقتي');
  assert.equal(normal.status, 200, await normal.clone().text());
  const generated = await normal.json();
  assert.equal(generated.answerMode, 'generated');
  assert.deepEqual(generated.sources, ['https://qamous.org/word/1']);
  const fallback = await ask('دلوقتي quota');
  assert.equal(fallback.status, 200, await fallback.clone().text());
  assert.equal((await fallback.json()).answerMode, 'dictionary');
  const denied = await ask('دلوقتي');
  assert.equal(denied.status, 429);
  assert.equal((await denied.json()).code, 'GUEST_CHAT_LIMIT');

  const sync = async () => (await mf.dispatchFetch('https://test.invalid/test/sync')).json();
  assert.equal((await sync()).updated, 2);
  assert.equal((await sync()).updated, 1);
  assert.equal((await sync()).updated, 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM embeddings').first('n'), 3);

  published = true;
  const full = await (await mf.dispatchFetch('https://test.invalid/test/exhaust-reads')).json();
  assert.ok(full.usage.charged >= 4_900_000);
  for (const query of ['What does ma3lish mean?', 'forgive']) {
    const result = await ask(query, '192.0.2.2');
    assert.equal(result.status, 200, await result.clone().text());
    const reply = await result.json();
    assert.equal(reply.answerMode, 'generated');
    assert.deepEqual(reply.sources, ['https://qamous.org/word/42']);
    assert.match(reply.response, /forgive me/);
  }
  published = false;
  const missing = await ask('ma3lish', '192.0.2.3');
  assert.equal(missing.status, 503, 'missing assets cannot supply definitions when live SQL is closed');
});
