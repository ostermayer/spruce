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
| Server OS | `website/bootstrap-server.sh` targets Debian 13 / Ubuntu 24.04, installs Caddy, Node.js 22, ffmpeg, ufw, fail2ban; installs `pine-notes` only. It expects the whole `notes-server/` folder staged under `/tmp/spruce-stage/notes-server/` (including `config/AppleRootCA-G3.pem`) and installs the six modules and the root certificate with the same paths, owner and modes as the deploy. Before installing, it checks the staged PEM's SHA-256 with `openssl x509 -noout -fingerprint -sha256` and stops if it is not Apple's. The new release must answer `/health` with `iap.apple: true`, or it is rolled back |
| Deploy | `SPRUCE_HOST=user@host website/deploy.sh [--caddy] [--notes-server]`; non-root SSH user; `--notes-server` copies the six `.mjs` modules (`appleIap`, `cacheStore`, `providers`, `s3Archive`, `searchExpand`, `server`), the unit, and the pinned Apple root certificate (to `/opt/pine-notes/config/AppleRootCA-G3.pem`, `root:root` `0644`, directory `0755`), runs one `node --check` per module, restarts, and probes `/api/notes/health` for up to 60 s with backoff (waits of 1, 2, 4, then 8 s; 5 s per probe), because boot recovery can wait out one 10 s notes-bucket read. Before uploading, it checks the PEM's SHA-256 locally with `openssl` and stops if it is not Apple's. The new release counts as healthy only when `/health` also reports `iap.apple: true`, so a release whose verifier failed to load rolls back; the check after a rollback accepts plain health, because an older release has no `iap` field. It keeps the running version and restores it when the install, the restart or the health check fails. The deploy never touches `/etc/pine-notes.env`. |

No file in the repo names a hosting provider for the server itself. `notes-server/README.md` and `.env.example` mention a Debian 13 Linode and Linode Object Storage as the intended setup.

## notes-server

Node.js 20/22, no npm dependencies. Six modules: `server.mjs` (HTTP handler, `createNotesHandler`, `createNotesServer`, `loadConfigFromEnv`), `appleIap.mjs` (StoreKit 2 transaction verifier for App Store top-ups, see below), `cacheStore.mjs` (`NotesStore`: wallets, jobs, global episode cache on disk), `providers.mjs` (speech-to-text and language-model config table and calls, pricing, SSRF guard, ffmpeg pipeline), `s3Archive.mjs` (SigV4 S3 client), `searchExpand.mjs` (free Super Search route; provider-neutral `complete` call, optional `NOTES_SEARCH_LLM_URL` / `_MODEL` / `_API_KEY` / `_EXTRA_PARAMS` search model with the notes chain as failover, own circuit breaker, 10-minute RAM cache keyed by an HMAC of the query). Config: `notes-server/.env.example`. Listens on `127.0.0.1:3848`.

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
| `GET /api/notes/health` | None | 120/min | Readiness, pricing, `directoryAvailable`, `iap: { apple }` (true when iOS purchases can be verified) |
| `POST /api/notes/wallet/create` | None | 20/10 min | New anonymous `pine_<64hex>` wallet |
| `GET /api/notes/wallet/balance` | Bearer | 120/min | Balance and pricing |
| `POST /api/notes/topup/invoice` | Bearer | 15/10 min | BTCPay Lightning invoice ($1 to $100) |
| `GET /api/notes/topup/status/:invoiceId` | Bearer | 300/5 min | Settlement check; credits once |
| `POST /api/notes/topup/iap` | Bearer | 20/10 min | App Store top-up: `{ platform: "ios", productId, receipt }` (StoreKit 2 `jwsRepresentation`); credits once per transaction. `400` failed verification, `409` claimed by another wallet, `501` for Android |
| `POST /api/notes/estimate-backfill` | Optional | 60/min | Cost estimate for up to 100 episode keys with a known key, 10 without (`MAX_ANONYMOUS_BACKFILL_EPISODES`, also for a key whose idle, never-funded wallet was dropped; the app asks for 100 at a time with a key, 10 without; once a keyed batch is refused it asks that batch and the rest of the list 10 at a time). Each item: `episodeKey` (the key `/queue` will get: a private feed's private key), `durationSec`, `hasTranscriptUrl` (only when `/queue` will get a transcript link). Looked up, never recomputed |
| `POST /api/notes/lookup` | Bearer | 120/min | Cached note lookup |
| `POST /api/notes/queue` | Bearer | 60/min | Start transcription and notes job |
| `GET /api/notes/jobs/:jobId` | Bearer | 300/5 min | Job status and finished note |
| `POST /api/notes/search-expand` | Bearer | 60/min | LLM query expansion |
| `POST /api/notes/search/expand` | None | 30/min per network; 600 model calls/min server-wide | Super Search: `{q}` (at most 100 characters) to `{terms}` (at most 8). Free, RAM-only, never logged. `503` without a language model. See [search.md](search.md) |
| `POST /api/notes/search-rerank` | Bearer | 60/min | LLM rerank of client-sent excerpts |
| `POST /api/notes/clip` | Bearer | 20/10 min | MP3 clip (max 180 s) |
| `POST /api/notes/ad-timestamps/lookup` | None | 120/min | Ad segments by `audioHash` or `episodeKey` |
| `POST /api/notes/archive/store` | Bearer | 60/10 min | Archive Mode: store one shared copy. Body: `episodeKey`, `mediaUrl`, `feedUrl` + `guid` (the app sends them only for a public feed; a private feed sends `sourceHash` and, when the episode has a GUID, `episodeIdHash` instead, and is keyed by them and its audio address; see Episode keys), `podcastTitle`, `episodeTitle`, and optional details `publishedAtMs`, `durationMs` (older apps: `durationSec`), `artworkUrl` (see Archive details) |
| `GET /api/notes/archive/list` | Bearer | 120/min | Archived items and renewals. Each item: `episodeKey`, titles, `sizeBytes`, `contentType`, `archivedAt`, `paidThroughMs`, `graceUntilMs`, `inGrace`, `isShared`, `monthlyCostMicros`, `monthlyCostUsd`, and the kept details `feedUrl`, `guid`, `publishedAtMs`, `durationMs`, `artworkUrl` when present |
| `POST /api/notes/archive/remove` | Bearer | 120/min | Remove an archived item |
| `POST /api/notes/archive/download-url` | Bearer | 300/5 min | 15-minute presigned URL |
| `GET /api/notes/directory/search?q=&max=` | None | 120/min | Podcast Index `/search/byterm` |
| `GET /api/notes/directory/trending?max=&cat=&lang=` | None | 120/min | Podcast Index `/podcasts/trending` |
| `GET /api/notes/directory/byfeedurl?url=` | None | 120/min | Podcast Index `/podcasts/byfeedurl` |
| `GET /api/notes/directory/byitunesid?ids=` | None | 20/min (`DIRECTORY_BATCH_RATE_LIMIT`) | Up to 50 Apple ids (`MAX_DIRECTORY_BATCH_IDS`) to Podcast Index `/podcasts/byitunesid`; answers within 4.5 s (`DIRECTORY_BATCH_DEADLINE_MS`) with what has resolved |

Directory proxy details: keys come from `PODCAST_INDEX_KEY` / `PODCAST_INDEX_SECRET` and never reach the client. Without keys every directory route answers `{ available: false, feeds: [] }`. All directory routes share one upstream limit of 8 requests in flight (`DIRECTORY_UPSTREAM_MAX_IN_FLIGHT`), and identical lookups in flight are shared. Upstream calls time out after 8 s (`DIRECTORY_TIMEOUT_MS`). Responses are cached in RAM for 10 minutes (`DIRECTORY_CACHE_TTL_MS`), misses for 2 minutes (`DIRECTORY_MISS_CACHE_TTL_MS`). The caches are bounded by size, not entry count: 8 MiB for id and feed lookups (`DIRECTORY_LOOKUP_CACHE_MAX_BYTES`) and 12 MiB for search and trending (`DIRECTORY_QUERY_CACHE_MAX_BYTES`). Feeds marked `dead` are dropped. If every id in a batch fails, the route answers `{ available: false, temporarilyUnavailable: true }`.

Episode keys: `/queue` and `/archive/store` recompute the client's `episodeKey` (`computeCanonicalEpisodeKey` in `cacheStore.mjs`, checked by `checkCanonicalEpisodeKey` in `server.mjs`) and refuse a mismatch with `400 EPISODE_KEY_MISMATCH`. Both routes take the same identity fields: `feedUrl` + `guid` for a public feed, else `mediaUrl` with a private feed's `sourceHash` and optional `episodeIdHash`. The first matching rule wins:

1. `feedUrl` + `guid`: `sha256("pine-ep-v1|feed:" + canonical feed URL + "|guid:" + guid.trim())`. Any `sourceHash` or `episodeIdHash` is ignored.
2. `mediaUrl` + `sourceHash`: `sha256("pine-ep-v2|src:" + sourceHash + "|media:" + canonical audio URL + "|gid:" + episodeIdHash)`, the `|gid:` part only when `episodeIdHash` is sent (ADR-032). The app sends both only for a private feed, which sends no feed, GUID or token. `sourceHash = sha256("pine-src-v1|" + source)`, where the source is the subscriber's feed address as subscribed, with the show's saved username as its userinfo (else, with no feed, the full audio link), scheme removed, host lowercased, fragment dropped, userinfo, port, path and query exactly as given (`computePrivateSourceHash` in the app). `episodeIdHash = sha256("pine-guid-v1|" + guid.trim())` (`computeEpisodeIdHash`). The source is secret to whoever holds the feed, so a public audio path and GUID are not enough to compute the key: without it anyone could `/archive/store` the key (an existing catalog object is linked with no provenance check) and `/archive/download-url` another listener's copy, or buy the cached notes through `/lookup` and `/queue` at half price. The GUID hash keeps apart private episodes such as `download.php?episode=1` and `?episode=2`, whose canonical audio URL is one.
3. `mediaUrl` + `episodeIdHash` without `sourceHash`: `400 INVALID_EPISODE_KEY`. That form never shipped, and would be guessable from the GUID.
4. `mediaUrl` only: `sha256("pine-ep-v1|media:" + canonical audio URL)`, unchanged, so older apps keep working.

A `sourceHash` or `episodeIdHash` that is present but not 64 lowercase hex, empty and `null` included, answers `400 INVALID_EPISODE_KEY` (rules 2 to 4; rule 1 ignores both). The hashes only build the key: they are never stored or logged, never next to a wallet. The server never receives a private feed's address, GUID or token. The other routes take an `episodeKey` only as an identifier and do not recompute it: `/lookup`, `/estimate-backfill`, `/ad-timestamps/lookup`, `/search-rerank`, `/archive/remove`, `/archive/download-url`. `/clip` takes no key. Notes and archives stored under the old media-only key (and private feeds archived by 1.0.0 under their token-less feed key) stay where they are, and those older keys can still be computed from the audio path or feed and GUID; v2 episodes get their own keys.

Archive details (ADR-027): `cleanArchiveDetails` in `cacheStore.mjs` keeps `publishedAtMs` (1990-01-01 to archive time + 2 days), `durationMs` (above 0, at most 48 h) and, only for a public feed, the canonical `feedUrl`, its `guid` (at most 512 characters) and an https `artworkUrl` (at most 2048 characters, no userinfo). `publicArchiveFeedUrl` refuses userinfo, any query, membership hosts (a trailing dot on the host is ignored), `private` path segments and token-shaped path segments, both read after percent-decoding (the app's `feedPrivacy.ts` rules, stricter on queries and encoding). Invalid details are dropped; they never refuse the archive. Details sit on each wallet's own archive record, never on the shared catalog, so owners of a shared copy see only their own. Records made before 2026-12-04 have none.

### App Store top-ups (StoreKit 2)

The iOS app sells Notes credits as consumable in-app purchases next to Lightning. It sends `{ platform: 'ios', productId, receipt }` with the wallet key; `receipt` is the transaction's `jwsRepresentation`. `appleIap.mjs` (ported from K.ai `applepay.ts`, no SDK) checks:

- The `x5c` chain ends in the pinned Apple Root CA - G3 (`notes-server/config/AppleRootCA-G3.pem`). `loadAppleRootCert` refuses the file unless its SHA-256 is `63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79`.
- The leaf has the receipt-signing marker OID and the intermediate the WWDR marker OID. The `ES256` signature checks against the leaf key.
- Only then is the payload read. Its `signedDate` (milliseconds) must be a finite number and at most `SIGNED_DATE_MAX_SKEW_MS` (5 minutes) ahead of the server clock. The leaf and intermediate must be valid at `signedDate`, not at the current time, as in Apple's library without online checks: an unfinished purchase that arrives after Apple's leaf certificate expired still credits.
- Bundle id `com.spruceapp.player`; a known product; the signed `productId` equals the claimed one; no `revocationDate`; `type`, when present, is `Consumable`.

The credit comes only from `APPLE_IAP_PRODUCTS`; the client's `amountUsd` is ignored. A `quantity` above 1 (at most 10) credits the face value per unit.

| Product id | Credit |
|---|---|
| `com.spruceapp.player.credits.small` | $5 |
| `com.spruceapp.player.credits.medium` | $10 |
| `com.spruceapp.player.credits.large` | $25 |

- Crediting uses `creditWalletOnce` with `topupRef` `iap:ios:<transactionId>` and kind `topup_apple`: a replay credits nothing, and another wallet gets `409 TOPUP_ALREADY_CLAIMED` once the claim is applied.
- While another wallet's claim is still `applied: false` (in flight, or cut by a crash), the answer is `503 TOPUP_CLAIM_PENDING` with `Retry-After: 60` (`TOPUP_CLAIM_PENDING_RETRY_AFTER_SEC`), and nothing is credited. The app finishes a StoreKit transaction only on `409` (or success), so a pending claim never loses the purchase. The claim is never moved to the new wallet: a crash after the owner's wallet write also leaves `applied: false`. The owner's next replay settles it, and later claims by other wallets get `409`. Lightning (`/topup/status`) answers the same way.
- The same `503` is returned when the marker cannot be attributed: it vanished between the exclusive create's `EEXIST` and the read (another wallet's failed write rolled it back), or it names no owner for a store purchase (`iap:` refs never had ownerless legacy markers). Such a marker never counts as already credited, so the app never finishes a purchase that no wallet holds; the retry creates the marker. An ownerless Lightning marker still counts as already credited (legacy rule).
- Failures answer `400 IAP_VERIFICATION_FAILED` and log a fixed reason, never the JWS. Android answers `501 IAP_NOT_CONFIGURED` (no Play Billing yet).
- Sandbox: production transactions are always accepted. Sandbox transactions are refused unless `NOTES_IAP_APPLE_ALLOW_SANDBOX=1` (default off). App Review and TestFlight buy in sandbox, so the operator adds the variable to `/etc/pine-notes.env` and restarts `pine-notes` before submitting a build, then removes it and restarts after approval. The startup log shows `appleIapSandbox=true|false`.
- Verifier precedence: an injected `deps.verifyIapReceipt`, then the local-only dev bypass (`NOTES_IAP_DEV_ALLOW=1` with `ALLOW_LOCAL_HTTP_NOTES=1`, which trusts the client amount), then Apple. A missing or wrong root file logs `Apple IAP disabled`, `/health` reports `iap.apple: false`, and the route answers `501`; the rest of the server keeps running. Deploys and the bootstrap refuse such a release (see Deploy above).

Known limitation: refunds (deferred). The server never learns about a refund. A buyer can be credited and then get a refund from Apple. A buyer can also keep the original JWS and submit it after the refund, because that JWS was signed before the refund and has no `revocationDate`. The fix needs an In-App Purchase key that the owner must create in App Store Connect. Suggested design:

1. Add a public endpoint for App Store Server Notifications V2, for example `POST /api/notes/iap/apple/notifications`.
2. Verify its `signedPayload` with the same chain, OID and signature checks (`appleIap.mjs`), then verify the nested `signedTransactionInfo` the same way.
3. On `REFUND` (and `REVOKE`), look up the `iap:ios:<transactionId>` marker. If it was credited, debit the wallet that holds it by the credited amount (balance not below 0) and mark it refunded. If it was never claimed, create it as refunded, so a later claim of the original JWS is refused.
4. Optionally, check a JWS against the App Store Server API (transaction or refund lookup) before crediting.

Known limitation: a pending claim whose owner never replays. If the key that holds an unfinished claim is gone (for example, the app was reinstalled without restoring its recovery key), other keys keep getting `503`. The purchase is not lost, because StoreKit keeps it unfinished; restoring the original key settles it.

Known limitation (accepted): legacy-marker recovery. Two keys that share a legacy marker's 16-hex `walletHashPrefix` could both recover one legacy `applied: false` marker. This is not practical: it needs a second key matching an existing wallet's 64-bit prefix (a targeted preimage, about 2^64 work, not a 2^32 birthday collision), and a legacy marker left at `applied: false` by a crash before the 2026-12-05 upgrade. After a deploy, the operator can confirm that none exist; this lists legacy markers still at `applied: false` and prints nothing when there are none:

```bash
sudo grep -rl --include='*.json' '"applied":false' /var/lib/pine-notes/topups/ | sudo xargs -r grep -L '"ownerTag"'
```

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
- Top-up markers (`topups/<hh>/<refHash>.json`) name their owner with `ownerTag = sha256("spruce-topup-owner-v1|" + walletHash + "|" + refHash)` (`topupOwnerTag`). The tag binds the full wallet hash, so two keys whose hashes share the first 16 hex characters (about 2^32 work to grind) cannot both claim one top-up. It is salted by the top-up, so markers do not link one wallet. Markers written before 2026-12-05 hold only `walletHashPrefix`; they keep the prefix rule and are upgraded to `ownerTag` when a crash recovery completes them.

### Tests

From the repo root: `node --test notes-server/*.test.mjs` (188 tests on 2026-12-07, about 17 s). The StoreKit tests need the `openssl` CLI: `appleIapFixtures.mjs` issues a throwaway root, WWDR-style intermediate and receipt-signing leaf for each run. `appleIap.test.mjs` covers the pinned root fingerprint, chain, signature, marker OIDs, validity at `signedDate` (expired-now leaf passes; out-of-window, future, missing and unsigned dates fail), and every payload rule. `server.test.mjs` covers config (neutral and legacy env names), wallets, BTCPay top-ups, dedup and pricing, provider failover, SSRF, transcript fast path, search, clips, ad timestamps, archive (with the per-listener details round-trip and subscriber-feed refusal), the directory proxy, App Store top-ups through the default verifier (mapped amount, replay, sandbox switch, Android `501`, failure `400`, dev bypass precedence), top-up marker ownership (two wallet hashes sharing a 16-hex prefix racing one Lightning and one App Store ref; legacy prefix-only marker recovery and upgrade), pending claims (`pending` in the store, `503 TOPUP_CLAIM_PENDING` then `409` at the route, including a crash between the wallet write and phase 4, a marker removed between `EEXIST` and the read, and ownerless markers), `/health` `iap.apple` (false when the pinned root cannot load), and private-feed episode keys (exact v2 contract with `sourceHash`, query-only episodes and two subscribers kept apart, no key from the audio path and GUID alone, media-only and feed keys unchanged, a malformed, empty or `null` hash and an `episodeIdHash` without a `sourceHash` `400` on `/queue` and `/archive/store`, and one subscriber's archived copy never linked to another wallet). `providers.test.mjs` covers the review fixes in `providers.mjs` and the Pear worker: aborted requests, pathological transcripts and feeds, title injection, feed provenance, transcript caps, temp-dir cleanup, ffmpeg `PATH`, S3 upload streams, and the `workers/pear-sync.js` auth and frame limits.

## website

Static files: `index.html`, `support/index.html`, `styles.css`, icons, `robots.txt`, `sitemap.xml`, `og-image.png`. No build step and no web fonts (`--font: -apple-system, system-ui, "SF Pro Text", "Segoe UI", Verdana, sans-serif`). The Caddy CSP is `default-src 'none'` with self-hosted styles and images only.
