# Qamous Cloudflare API

This directory contains the public Cloudflare Worker API for Qamous. The private vocabulary ingestion service and its data operations are maintained separately.

## Develop

1. Install dependencies with npm ci.
2. Run npm run dev to start a local Worker. Local requests use only local bindings.
3. Run npm run check, npm test, and npm run test:integration before an API change.
4. Deploy with npm run deploy. The deploy script validates the configured account, database, quota limits, and allowed bindings.

Production API: https://api.qamous.org. Public website: https://qamous.org.

See SECURITY.md for runtime protections and the edge policy.

## Chat on Workers Free

The chatbot runs Gemma 4 26B A4B IT on the existing Workers AI binding.
It shares the account's daily allowance with BGE-M3, the multilingual model
used for retrieval. Each of the 50 admitted chats can make one generation
request with up to 12,000 UTF-8 bytes of message content and 512 output tokens.
Reasoning is disabled. A failed or empty completion returns the retrieved
definitions with their original links and credits. An empty result skips
generation. Guest, member and verification limits apply to both answer modes.
Exact headwords can use the same revision-checked library as dictionary
search. For open-ended questions, the chatbot tries live retrieval and can
use matching published entries when the SQL budget is exhausted.

Background indexing admits 100 batches per UTC day, each with up to 10 changed
member entries and 18,000 UTF-8 bytes in total. Remaining entries can be
processed on a subsequent batch. At the December 2026 model rates, even
budgeting one input token per byte gives roughly 8,500 neurons per day across
generation, query embeddings and background embeddings, including room for
message framing. This is an estimate for these Qamous calls. Cloudflare enforces
the account-wide 10,000-neuron Free limit and resets it at midnight UTC.
[Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)

## Daily storage allocation

The read ledger and public cache share their existing 84,000-row write partition.
Interactive search, suggestions and homepage feed reads can use up to 2,000 ledger
units beyond the crawl ceiling. Account operations retain 8,000 dedicated ledger
units and 4,000 cache units. All admissions count against the same total. The 12,000-row auxiliary pool,
4,000-row startup margin, D1 read ceilings, import limits and rate limits remain
unchanged. The authenticated budget status exposes the effective ceilings under
`storageBudget`; the old policy values describe the baseline partition.
The upgrade preserves every previous charge and adds a counter for newly
reserved essential cache writes. It does not reset a day's accounting.

## Search discovery

Apply `migrations/0008_seo_discovery.sql` before deploying the SEO API and
frontend. The migration creates a small registry of occupied 1,000-word ID
ranges. Triggers keep it current as future imports and deletions run. The web
Worker serves a sitemap index and bounded word shards from public, moderation
eligible definitions. `/seo/browse/:language` uses an indexed keyset cursor to
expose every eligible word through ordinary alphabetical links without static
word files. The API's SEO JSON remains `noindex`; the web Worker renders HTML
and XML. Public word payloads, the sitemap index and word sitemap shards remain
fresh for 24 hours while their scoped content revision is unchanged. Country
metadata and related-word lists use the same interval. Expired daily deadlines
are renewed durably even when the payload is unchanged, so object restarts do
not repeatedly reload the same content. Every API
read checks that revision; edits and moderation invalidate it immediately.
The homepage requests `/definitions/feed?script=franco&limit=10` (or `script=ar`).
A limit from 1 through 50 returns `{definitionIds,hasMore}` with a fresh,
vote-weighted sample without replacement. The private release groups IDs by
their exact vote weight and serves only the selected ID shards. Omitting the
limit returns the complete weighted order in `{definitionIds}`.

The private `qamous-public-library` Worker stores the published dictionary as
static files. Its Cloudflare Builds deployment runs
`node --max-old-space-size=6144 scripts/refresh-public-library.mjs` from
`cloudflare` on the backend's `master` branch. The importer compares its
checkpoint with `https://api.qamous.org/public-library/version` every six
hours. It triggers a build when the source or publication format changes.
An unchanged build exits before exporting D1. The deployed version records
the import checkpoint and content revision so a fresh build can make this
decision without files from an earlier machine.

The build uses the encrypted `QAMOUS_LIBRARY_READ_KEY` to request a fixed
dictionary export from the importer. The importer stores the matching
`LIBRARY_BUILD_READ_KEY`, the D1 export credential `LIBRARY_EXPORT_TOKEN`,
and the Cloudflare Builds deploy-hook URL `QAMOUS_LIBRARY_DEPLOY_HOOK`.
Cloudflare Builds requires a user-owned token for its runner identity.
The encrypted `QAMOUS_ASSET_PUBLISH_TOKEN` used by Wrangler has the
Individual Workers Editor role on `qamous-public-library`. The export stays
in the temporary build directory.
The publisher checks the source around the export, validates each generated
public projection, and verifies the live release after uploading it.

Feeling Lucky returns the visible Arabic and English definitions of one word.
During an import or edit, each unchanged published word can still be selected
under its own revision. One eighth of draws against an outdated pool also try
live ID ranges and previously published IDs as hints. The bounded live search
can ask for a retry if every sampled word changed or lacks a visible pair.
The next publication restores uniform selection across the full current pool.

Feed candidates are fresh for 24 hours under their scoped revision. A refresh reads the
language index in keyset pages of 8,192 candidates. Votes and import packets invalidate
the affected word and card groups plus discovery before submitting their D1 write.
An uncertain import blocks its affected data until its two-minute lease expires.
Other public payloads retain their 15-minute refresh interval, and the web
Worker's HTML cache lasts 60 seconds.

An eligible cached resource is served while one refresh runs in the background.
Cold loads share two loader slots and a FIFO queue of at most 64 waiting loads,
with a five-second queue deadline. Hot reads bypass the queue, and duplicate
loads stay coalesced even when their hot-memory cache entry is evicted. Every
SQL operation still requires the existing read-budget admission. Small public
reads can wait up to 750 ms for a temporary reservation to settle; hard quota
denials and uncertain acknowledgements are never retried.

Set the same high-entropy `SEO_INTERNAL_SECRET` with `wrangler secret put` on
both `qamous-web` and `qamous-api`. The website passes it only to SEO API reads
through its service binding. Those reads bypass the API's per-IP read limit so
large sitemap crawls do not make word pages unavailable; direct public API
requests retain the limit. Rotate the two secrets together.

Run `npm run check` and `npm test`, then use the frontend's
`node cloudflare/verify-seo.mjs` and `node cloudflare/audit-sitemap.mjs` against
production. Google Search Console must separately confirm sitemap processing,
indexing, and traffic.
