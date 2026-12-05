# Module: backend (notes-server, website)

Folders: `notes-server/`, `website/`. Both are listed in `.gitignore` ("separate private site & server infrastructure"). A public clone of the app repo does not contain them. The app runs without them: discovery falls back to Apple and fyyd, and Notes & Transcripts cannot create new notes.

Client code that talks to them: `src/engine/notes/notesModel.ts` (`getNotesApiUrl`), `src/engine/discovery/*` (directory proxy). The one-time unlock and its `unlock-server` were retired ([decisions.md](../decisions.md), ADR-021).

## Deployment, as far as the repo shows

| Item | Evidence |
|---|---|
| Domain `spruceapp.fm` | `website/Caddyfile` site block; `DEFAULT_NOTES_API_URL` |
| `www.spruceapp.fm`, `pinepod.fm`, `www.pinepod.fm` | 301 redirect to `https://spruceapp.fm` (`Caddyfile`) |
| Static site | Caddy `file_server` from `/var/www/pinepod.fm`; `website/deploy.sh` rsyncs `website/` there |
| Notes API | Caddy `handle /api/notes/*` → `reverse_proxy 127.0.0.1:3848`, request body max 256 KB, `Cache-Control: no-store` |
| Access logs | Disabled (`log { output discard }`) |
| Notes service | systemd unit `notes-server/pine-notes.service`: `node /opt/pine-notes/server.mjs`, `DynamicUser=yes`, env file `/etc/pine-notes.env`, `StateDirectory`/`CacheDirectory` `pine-notes`, `MemoryMax=768M`, `TimeoutStopSec=135` (above the 120 s shutdown drain) |
| Server OS | `website/bootstrap-server.sh` targets Debian 13 / Ubuntu 24.04, installs Caddy, Node.js 22, ffmpeg, ufw, fail2ban; installs `pine-notes` only |
| Deploy | `SPRUCE_HOST=user@host website/deploy.sh [--caddy] [--notes-server]`; non-root SSH user; `--notes-server` copies the five `.mjs` modules (`cacheStore`, `providers`, `s3Archive`, `searchExpand`, `server`) and the unit, runs one `node --check` per file, restarts, and probes `/api/notes/health` for up to 60 s with backoff (waits of 1, 2, 4, then 8 s; 5 s per probe), because boot recovery can wait out one 10 s notes-bucket read. It keeps the running version and restores it when the install, the restart or the health check fails. The deploy never touches `/etc/pine-notes.env`. |

No file in the repo names a hosting provider for the server itself. `notes-server/README.md` and `.env.example` mention a Debian 13 Linode and Linode Object Storage as the intended setup.

## notes-server

Node.js 20/22, no npm dependencies. Five modules: `server.mjs` (HTTP handler, `createNotesHandler`, `createNotesServer`, `loadConfigFromEnv`), `cacheStore.mjs` (`NotesStore`: wallets, jobs, global episode cache on disk), `providers.mjs` (speech-to-text and language-model config table and calls, pricing, SSRF guard, ffmpeg pipeline), `s3Archive.mjs` (SigV4 S3 client), `searchExpand.mjs` (free Super Search route; provider-neutral `complete` call, optional `NOTES_SEARCH_LLM_URL` / `_MODEL` / `_API_KEY` / `_EXTRA_PARAMS` search model with the notes chain as failover, own circuit breaker, 10-minute RAM cache keyed by an HMAC of the query). Config: `notes-server/.env.example`. Listens on `127.0.0.1:3848`.

### Speech-to-text and language models

Hosts and models are configuration, so they can be swapped without a code change. `INFERENCE_SLOTS` in `providers.mjs` is the one place that names them; `loadInferenceProviders` builds the chains from it.

- Slots, in failover order: `primary`, `fallback`, and `backup` (speech-to-text only). Each slot has its own circuit breaker (`stt:<slot>`, `llm:<slot>`).
- Each setting is read from `NOTES_<SLOT>_<KIND>_<FIELD>` (for example `NOTES_PRIMARY_LLM_MODEL`), then from the legacy `NOTES_<PREFIX>_<KIND>_<FIELD>`, then from the default. `<KIND>` is `STT` or `LLM`. Fields: `URL`, `MODEL`, `MICRO_PER_SEC` (STT), `IN_PRICE`, `CACHED_IN_PRICE`, `OUT_PRICE`, `EXTRA_PARAMS` (LLM, a JSON object).
- Keys: `NOTES_<SLOT>_<KIND>_API_KEY`, then `NOTES_<SLOT>_API_KEY`, then the legacy `<PREFIX>_API_KEY`. The first usable key wins, so a placeholder never hides a real key. A slot without a key is off.
- The `backup` slot also needs `NOTES_BACKUP_ZDR_CONFIRMED=1` (legacy `NOTES_GROQ_ZDR_CONFIRMED`).
- A default model's extra request fields are sent only while that slot's URL and model are the defaults. Set `NOTES_<SLOT>_LLM_EXTRA_PARAMS` for another model.
- The legacy names keep the live `/etc/pine-notes.env` working. Do not remove them from the code until that file uses the neutral names.
- Responses never name a host or model. A note's `provider` is `{ stt: 'speech-to-text' | 'podcast-transcript', llm: 'language-model' }`. Job and paid search responses name only the slot (for example `fallback+fallback`); a job label stored before the slot names reads `speech-to-text+language-model` (`publicJobProvider`). The stored episode keeps the slot and the model id (`provider.llmModel`) for the operator.
- Published prices (`/health`, `/wallet/balance`) use the first configured slot's prices (`primaryPricingConfig`).

Current defaults (2026-12-04). This table is the only doc that lists them:

| Slot | Legacy prefix | Speech-to-text | Language model |
|---|---|---|---|
| `primary` | `DEEPINFRA` | `openai/whisper-large-v3-turbo` at `api.deepinfra.com`; 3.33 µ$ per audio second | `deepseek-ai/DeepSeek-V4.1-Flash-1017` at `api.deepinfra.com`; $0.098 in, $0.00294 cached in, $0.294 out per million tokens |
| `fallback` | `FIREWORKS` | `whisper-v3-turbo` at `audio-turbo.us-virginia-1.direct.fireworks.ai`; 6.67 µ$ per audio second | `accounts/fireworks/models/deepseek-v4p1-flash` at `api.fireworks.ai`; $0.30 in, $0.006 cached in, $1.20 out; sends `reasoning_effort: "none"` |
| `backup` | `GROQ` | `whisper-large-v3-turbo` at `api.groq.com`; 11.11 µ$ per audio second, at least 10 s per request | None |

### Endpoints

| Method and path | Auth | Rate limit (per source) | Purpose |
|---|---|---|---|
| `GET /api/notes/health` | None | 120/min | Readiness, pricing, `directoryAvailable` |
| `POST /api/notes/wallet/create` | None | 20/10 min | New anonymous `pine_<64hex>` wallet |
| `GET /api/notes/wallet/balance` | Bearer | 120/min | Balance and pricing |
| `POST /api/notes/topup/invoice` | Bearer | 15/10 min | BTCPay Lightning invoice ($1 to $100) |
| `GET /api/notes/topup/status/:invoiceId` | Bearer | 300/5 min | Settlement check; credits once |
| `POST /api/notes/topup/iap` | Bearer | 20/10 min | Store purchase verifier; `501` unless configured |
| `POST /api/notes/estimate-backfill` | Optional | 60/min | Cost estimate for up to 100 episode keys |
| `POST /api/notes/lookup` | Bearer | 120/min | Cached note lookup |
| `POST /api/notes/queue` | Bearer | 60/min | Start transcription and notes job |
| `GET /api/notes/jobs/:jobId` | Bearer | 300/5 min | Job status and finished note |
| `POST /api/notes/search-expand` | Bearer | 60/min | LLM query expansion |
| `POST /api/notes/search/expand` | None | 30/min per network; 600 model calls/min server-wide | Super Search: `{q}` (at most 100 characters) to `{terms}` (at most 8). Free, RAM-only, never logged. `503` without a language model. See [search.md](search.md) |
| `POST /api/notes/search-rerank` | Bearer | 60/min | LLM rerank of client-sent excerpts |
| `POST /api/notes/clip` | Bearer | 20/10 min | MP3 clip (max 180 s) |
| `POST /api/notes/ad-timestamps/lookup` | None | 120/min | Ad segments by `audioHash` or `episodeKey` |
| `POST /api/notes/archive/store` | Bearer | 60/10 min | Archive Mode: store one shared copy. Body: `episodeKey`, `mediaUrl`, `feedUrl` + `guid`, `podcastTitle`, `episodeTitle`, and optional details `publishedAtMs`, `durationMs` (older apps: `durationSec`), `artworkUrl` (see Archive details) |
| `GET /api/notes/archive/list` | Bearer | 120/min | Archived items and renewals. Each item: `episodeKey`, titles, `sizeBytes`, `contentType`, `archivedAt`, `paidThroughMs`, `graceUntilMs`, `inGrace`, `isShared`, `monthlyCostMicros`, `monthlyCostUsd`, and the kept details `feedUrl`, `guid`, `publishedAtMs`, `durationMs`, `artworkUrl` when present |
| `POST /api/notes/archive/remove` | Bearer | 120/min | Remove an archived item |
| `POST /api/notes/archive/download-url` | Bearer | 300/5 min | 15-minute presigned URL |
| `GET /api/notes/directory/search?q=&max=` | None | 120/min | Podcast Index `/search/byterm` |
| `GET /api/notes/directory/trending?max=&cat=&lang=` | None | 120/min | Podcast Index `/podcasts/trending` |
| `GET /api/notes/directory/byfeedurl?url=` | None | 120/min | Podcast Index `/podcasts/byfeedurl` |
| `GET /api/notes/directory/byitunesid?ids=` | None | 20/min (`DIRECTORY_BATCH_RATE_LIMIT`) | Up to 50 Apple ids (`MAX_DIRECTORY_BATCH_IDS`) to Podcast Index `/podcasts/byitunesid`; answers within 4.5 s (`DIRECTORY_BATCH_DEADLINE_MS`) with what has resolved |

Directory proxy details: keys come from `PODCAST_INDEX_KEY` / `PODCAST_INDEX_SECRET` and never reach the client. Without keys every directory route answers `{ available: false, feeds: [] }`. All directory routes share one upstream limit of 8 requests in flight (`DIRECTORY_UPSTREAM_MAX_IN_FLIGHT`), and identical lookups in flight are shared. Upstream calls time out after 8 s (`DIRECTORY_TIMEOUT_MS`). Responses are cached in RAM for 10 minutes (`DIRECTORY_CACHE_TTL_MS`), misses for 2 minutes (`DIRECTORY_MISS_CACHE_TTL_MS`). The caches are bounded by size, not entry count: 8 MiB for id and feed lookups (`DIRECTORY_LOOKUP_CACHE_MAX_BYTES`) and 12 MiB for search and trending (`DIRECTORY_QUERY_CACHE_MAX_BYTES`). Feeds marked `dead` are dropped. If every id in a batch fails, the route answers `{ available: false, temporarilyUnavailable: true }`.

Archive details (ADR-027): `cleanArchiveDetails` in `cacheStore.mjs` keeps `publishedAtMs` (1990-01-01 to archive time + 2 days), `durationMs` (above 0, at most 48 h) and, only for a public feed, the canonical `feedUrl`, its `guid` (at most 512 characters) and an https `artworkUrl` (at most 2048 characters, no userinfo). `publicArchiveFeedUrl` refuses userinfo, any query, membership hosts (a trailing dot on the host is ignored), `private` path segments and token-shaped path segments, both read after percent-decoding (the app's `feedPrivacy.ts` rules, stricter on queries and encoding). Invalid details are dropped; they never refuse the archive. Details sit on each wallet's own archive record, never on the shared catalog, so owners of a shared copy see only their own. Records made before 2026-12-04 have none.

### Privacy and safety (from `notes-server/README.md` and code)

- Wallets are stored only as a SHA-256 hash of the key. The episode cache holds no wallet data. A wallet's archive records hold titles, dates and, for public feeds only, the feed address, guid and artwork; never a subscriber feed.
- No IPs, `Authorization` headers, media URLs, episode keys or queries are logged. Rate limiting keys on a startup-random HMAC of the source.
- Media URLs are checked against private, loopback, link-local, CGNAT and metadata ranges at every redirect hop, and sockets are pinned to the checked address.
- Audio is staged under `NOTES_AUDIO_TMP_DIR` and deleted in `finally`, with a janitor sweep (`sweepStaleAudioTmp`).
- Rate limits key IPv6 clients per /64, the smallest block an ISP gives one subscriber.

### Reliability and billing rules (audit 2026-12-04)

- A paid job stores the finished note before it charges the wallet. A storage failure is the server's fault and is refunded in full; STT spend for a failed generation is charged up to the hold.
- Boot recovery (interrupted jobs, orphaned reservations) finishes before the server listens, so it never touches a job from live traffic.
- Graceful shutdown: on SIGTERM the server stops starting queued jobs, refuses new ones, and waits up to 120 s (`SHUTDOWN_DRAIN_BUDGET_MS`) for running jobs.
- Queue admission is claimed before any await, so two requests cannot both pass the same check.
- A feed-verified episode key is shared by every listener, so only the feed item names it (`episodeMetadataForJob`); client titles are used only for media-only keys.
- Feed XML and VTT are read by linear scanners with size caps (`MAX_XML_TAG_CHARS`, `MAX_XML_TEXT_CHARS`), with no backtracking regular expressions.
- With the `NOTES_S3_*` bucket, `episodes/` and `ad-timestamps/` are bounded local hot caches (`NOTES_LOCAL_EPISODE_CACHE_MAX`, default 500; `NOTES_LOCAL_AD_TIMESTAMPS_CACHE_MAX`, default 5000; `0` keeps no local copy). A `.pending-upload` marker flags a local file that is the only copy until the bucket upload succeeds.
- Bucket objects whose catalog entry is gone get a tombstone in `archive-deletions/`, and their deletion is retried.
- Idle wallets that were never funded are garbage-collected after 7 days (`WALLET_IDLE_GC_MS`). Paying an invoice for a collected wallet re-creates it.

### Tests

From the repo root: `node --test notes-server/server.test.mjs notes-server/providers.test.mjs notes-server/searchExpand.test.mjs` (140 tests on 2026-12-04, about 35 s). `server.test.mjs` covers config (neutral and legacy env names), wallets, BTCPay top-ups, dedup and pricing, provider failover, SSRF, transcript fast path, search, clips, ad timestamps, archive (with the per-listener details round-trip and subscriber-feed refusal), and the directory proxy. `providers.test.mjs` covers the review fixes in `providers.mjs` and the Pear worker: aborted requests, pathological transcripts and feeds, title injection, feed provenance, transcript caps, temp-dir cleanup, ffmpeg `PATH`, S3 upload streams, and the `workers/pear-sync.js` auth and frame limits.

## website

Static files: `index.html`, `support/index.html`, `styles.css`, icons, `robots.txt`, `sitemap.xml`, `og-image.png`. No build step and no web fonts (`--font: -apple-system, system-ui, "SF Pro Text", "Segoe UI", Verdana, sans-serif`). The Caddy CSP is `default-src 'none'` with self-hosted styles and images only.
