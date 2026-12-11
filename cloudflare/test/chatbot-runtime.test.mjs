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
  const ask = query => mf.dispatchFetch('https://test.invalid/rag', {
    method: 'POST', headers: {'Content-Type': 'application/json', Origin: 'https://test.invalid'},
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
});
