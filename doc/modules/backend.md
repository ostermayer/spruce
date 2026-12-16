# Module: backend (the private server)

The app talks to one HTTPS service, the Spruce notes server, at `https://spruceapp.fm/api/notes` (`EXPO_PUBLIC_NOTES_API_URL`). The server and the website are closed source. They live in the private repo `ostermayer/spruce-server` (on the owner's Mac, the sibling folder `spruce podcast server`). This repo still lists `notes-server/` and `website/` in `.gitignore`, so they can never be committed here by mistake. A public clone does not contain them.

The app runs without the server: discovery falls back to Apple and fyyd, and Notes & Transcripts cannot create new notes. Notes already on the device stay.

Client code that talks to the server: `src/engine/notes/notesModel.ts` (`getNotesApiUrl` and the API calls), `src/engine/discovery/*` (directory proxy). The one-time unlock and its `unlock-server` were retired ([decisions.md](../decisions.md), ADR-021).

This page covers what the app can see: the API, what the app sends, prices and retention. Implementation and operations (deploy, hosting, configuration, AI providers, server tests): private server repo.

## What the server does for the app

| Feature | What the server does | Price | App doc |
|---|---|---|---|
| Notes & Transcripts | Makes a transcript and Markdown notes for an episode with hosted speech-to-text and language-model services, or uses the publisher's own transcript when the feed has one. One shared copy per episode serves every listener who asks for it. | Paid | [notes.md](notes.md) |
| Smart Skip ad timestamps | Answers ad segments by audio hash or episode key. | Free | [notes.md](notes.md) |
| AI-Enhanced Search ("Ask Your Notes") | Expands a query and reranks excerpts the app sends. | Paid | [notes.md](notes.md) |
| Super Search | Suggests related words for the typed words. | Free | [search.md](search.md) |
| Audio clips | Cuts an MP3 clip of up to 180 s. | Paid | [notes.md](notes.md) |
| Archive Mode | Keeps one private copy of an episode in object storage, shared by every listener who archives it, and signs short playback links. | Paid per GB per month | [notes.md](notes.md) |
| Credits | Anonymous prepaid wallets, topped up with Lightning, App Store packs or Google Play packs. | | [notes.md](notes.md) |
| Directory proxy | Signs Podcast Index requests, so no key ships in the app (ADR-003). | Free | [discovery.md](discovery.md) |

## Endpoints

| Method and path | Auth | Rate limit (per network) | Purpose |
|---|---|---|---|
| `GET /api/notes/health` | None | 120/min | Readiness, pricing, `directoryAvailable`, `iap` (`apple: true` when iOS purchases can be verified; `google` since ADR-037) |
| `POST /api/notes/wallet/create` | None | 20/10 min | New anonymous `pine_<64hex>` wallet |
| `GET /api/notes/wallet/balance` | Bearer | 120/min | Balance and pricing |
| `POST /api/notes/topup/invoice` | Bearer | 15/10 min | BTCPay Lightning invoice ($1 to $100) |
| `GET /api/notes/topup/status/:invoiceId` | Bearer | 300/5 min | Settlement check; credits once |
| `POST /api/notes/topup/iap` | Bearer | 20/10 min | Store top-up: `{ platform, productId, receipt, amountUsd }`. iOS sends `platform: "ios"` and the StoreKit 2 `jwsRepresentation` as `receipt`; a Google Play install sends `platform: "android"` and its Play purchase (ADR-037). Credits once per transaction. `400 IAP_VERIFICATION_FAILED` failed verification (permanent), `400 IAP_UNKNOWN_PRODUCT` a trusted purchase of a pack this server does not sell (the app keeps it for a later server), `409 TOPUP_ALREADY_CLAIMED` claimed by another wallet, `409 TOPUP_REFUNDED` refunded, `503` with `Retry-After` while a claim or a store purchase is pending (see Credits) |
| `POST /api/notes/iap/apple/notifications` | None (Apple-signed) | 300/min | Called by Apple, not the app: App Store Server Notifications V2 (`{ signedPayload }`, at most 64 KiB). `REFUND` / `REVOKE` take a pack's credit back, `REFUND_REVERSED` returns it (ADR-033) |
| `POST /api/notes/iap/google/notifications` | Shared token | — | Called by Google, not the app: Real-Time Developer Notifications by Pub/Sub push. A voided or canceled pack's credit is taken back (ADR-037) |
| `POST /api/notes/estimate-backfill` | Optional | 60/min | Cost estimate for up to 100 episode keys with a known key, 10 without (also for a key whose idle, never-funded wallet was dropped; the app asks for 100 at a time with a key, 10 without; once a keyed batch is refused it asks that batch and the rest of the list 10 at a time). Each item: `episodeKey` (the key `/queue` will get: a private feed's private key), `durationSec`, `hasTranscriptUrl` (only when `/queue` will get a transcript link). Looked up, never recomputed |
| `POST /api/notes/lookup` | Bearer | 120/min | Cached note lookup |
| `POST /api/notes/queue` | Bearer | 60/min | Start transcription and notes job. A v1 feed key of a subscriber feed is `400 PRIVATE_FEED_NEEDS_UPDATE` (see Episode keys) |
| `GET /api/notes/jobs/:jobId` | Bearer | 300/5 min | Job status and finished note |
| `POST /api/notes/search-expand` | Bearer | 60/min | LLM query expansion |
| `POST /api/notes/search/expand` | None | 30/min | Super Search: `{q}` (at most 100 characters) to `{terms}` (at most 8). Free, RAM-only, never logged. `429 RATE_LIMITED` above the server-wide per-minute cap; `503` without a language model, or `503 SEARCH_UNAVAILABLE` once the server's daily budget is spent (cached answers are still served). See [search.md](search.md) |
| `POST /api/notes/video/align` | None | Rate-limited per network | Watch Video: the server finds the episode's video (feed item, episode page, the show's public YouTube channel feed) and aligns chapters. `{ episodeKey, feedUrl, guid, videoId? }` (the feed and guid that make `episodeKey`; a private feed gets `400 INVALID_FEED`; a proposed `videoId` counts only if the server found it too) -> `{ available: true, videoId, offsets: [{ audioStartSec, videoStartSec }], youtubeChapters? }`, `{ available: false, youtubeChapters? }`, or `{ available: false, pending: true }` after 2.5 s while the work goes on. The app never caches a pending or failed answer, keeps a miss for `NEGATIVE_ALIGN_TTL_MS` (1 day) and a found alignment for `FOUND_ALIGN_TTL_MS` (7 days), then asks again. Free; never called for private, authenticated, local-network, token-link, imported or Archive episodes, nor for an episode whose feed has no `<guid>` (the server could not find it) |
| `POST /api/notes/search-rerank` | Bearer | 60/min | LLM rerank of client-sent excerpts |
| `POST /api/notes/clip` | Bearer | 20/10 min | MP3 clip (max 180 s) |
| `POST /api/notes/ad-timestamps/lookup` | None | 120/min | Ad segments by `audioHash` or `episodeKey`, with `durationSec`: the length the server measured on the cut they came from, absent when it measured none (never a client's claim) |
| `POST /api/notes/archive/store` | Bearer | 60/10 min | Archive Mode: store one shared copy. Body: `episodeKey`, `mediaUrl`, `feedUrl` + `guid` (the app sends them only for a public feed; a private feed sends `sourceHash` and, when the episode has a GUID, `episodeIdHash` instead, and is keyed by them and its audio address; see Episode keys), `podcastTitle`, `episodeTitle`, and optional details `publishedAtMs`, `durationMs` (older apps: `durationSec`), `artworkUrl` (see Archive details). `503 ARCHIVE_BUSY` with `Retry-After` when the server is busy |
| `GET /api/notes/archive/list` | Bearer | 120/min | Archived items and renewals. Each item: `episodeKey`, titles, `sizeBytes`, `contentType`, `archivedAt`, `paidThroughMs`, `graceUntilMs`, `inGrace`, `isShared`, `monthlyCostMicros`, `monthlyCostUsd`, and the kept details `feedUrl`, `guid`, `publishedAtMs`, `durationMs`, `artworkUrl` when present |
| `POST /api/notes/archive/remove` | Bearer | 120/min | Remove an archived item |
| `POST /api/notes/archive/download-url` | Bearer | 300/5 min | 15-minute presigned URL. An item in grace (unpaid) is refused with `402 ARCHIVE_PAYMENT_DUE` (`message`, `graceUntilMs`, `balanceMicros`, `requiredMicros`); the app then asks the listener to add credits |
| `GET /api/notes/directory/search?q=&max=` | None | 120/min | Podcast Index `/search/byterm` |
| `GET /api/notes/directory/trending?max=&cat=&lang=` | None | 120/min | Podcast Index `/podcasts/trending` |
| `GET /api/notes/directory/byfeedurl?url=` | None | 120/min | Podcast Index `/podcasts/byfeedurl` |
| `POST /api/notes/directory/listed` | None | 20/min | Which feed address hashes (`{ hashes }`, 1–100 sha256) the server's copy of Podcast Index's catalog lists: `{ listed: [bool] }`, `503` before its first build (ADR-047) |
| `GET /api/notes/directory/byitunesid?ids=` | None | 20/min | Up to 50 Apple ids to Podcast Index `/podcasts/byitunesid`; answers within 4.5 s with what has resolved |

`/queue`, `/search-expand` and `/search-rerank` hold credit before they call a provider, then settle the hold to the metered cost. A wallet that cannot cover a hold gets `402 INSUFFICIENT_CREDITS` with `requiredMicros` (the hold).

Directory proxy: the Podcast Index key and secret stay on the server and never reach the client. Without them every directory route answers `{ available: false, feeds: [] }`. Identical lookups in flight are shared. Responses are cached in RAM for 10 minutes, misses for 2 minutes. Feeds marked `dead` are dropped. If every id in a batch fails, the route answers `{ available: false, temporarilyUnavailable: true }`.

## What the app sends

- Paid routes carry the credit key as a bearer token. The server stores only a SHA-256 hash of it.
- A public feed's episode sends its feed address and GUID, its audio link, its transcript link (only with the feed and GUID) and its titles.
- A private feed (token URL, private host, or a show saved with a username or password) never sends its feed address, GUID, token, transcript link, artwork link or saved login. It sends the audio link plus `sourceHash` and, with a GUID, `episodeIdHash` (ADR-031, ADR-032). The server never stores or logs the hashes, never next to a wallet.
- Super Search sends only the typed words (`{q}`), with no credential.
- AI-Enhanced Search sends the query and at most 12 excerpts.
- The app never sends its library, listening history, notes, device ids or a feed's login.

## Episode keys

`/queue` and `/archive/store` recompute the client's `episodeKey` and refuse a mismatch with `400 EPISODE_KEY_MISMATCH`. Both routes take the same identity fields: `feedUrl` + `guid` for a public feed, else `mediaUrl` with a private feed's `sourceHash` and optional `episodeIdHash`. The first matching rule wins:

1. `feedUrl` + `guid`: `sha256("pine-ep-v1|feed:" + canonical feed URL + "|guid:" + guid.trim())`. Any `sourceHash` or `episodeIdHash` is ignored.
2. `mediaUrl` + `sourceHash`: `sha256("pine-ep-v2|src:" + sourceHash + "|media:" + canonical audio URL + "|gid:" + episodeIdHash)`, the `|gid:` part only when `episodeIdHash` is sent (ADR-032). The app sends both only for a private feed, which sends no feed, GUID or token. `sourceHash = sha256("pine-src-v1|" + source)`, where the source is the subscriber's feed address as subscribed, with the show's saved username as its userinfo (else, with no feed, the full audio link), scheme removed, host lowercased, fragment dropped, userinfo, port, path and query exactly as given (`computePrivateSourceHash` in the app). `episodeIdHash = sha256("pine-guid-v1|" + guid.trim())` (`computeEpisodeIdHash`). The source is secret to whoever holds the feed, so a public audio path and GUID are not enough to compute the key: without it anyone could `/archive/store` the key (an existing catalog object is linked with no provenance check) and `/archive/download-url` another listener's copy, or buy the cached notes through `/lookup` and `/queue` at half price. The GUID hash keeps apart private episodes such as `download.php?episode=1` and `?episode=2`, whose canonical audio URL is one.
3. `mediaUrl` + `episodeIdHash` without `sourceHash`: `400 INVALID_EPISODE_KEY`. That form never shipped, and would be guessable from the GUID.
4. `mediaUrl` only: `sha256("pine-ep-v1|media:" + canonical audio URL)`, unchanged, so older apps keep working.

A `sourceHash` or `episodeIdHash` that is present but not 64 lowercase hex, empty and `null` included, answers `400 INVALID_EPISODE_KEY` (rules 2 to 4; rule 1 ignores both). The other routes take an `episodeKey` only as an identifier and do not recompute it: `/lookup`, `/estimate-backfill`, `/ad-timestamps/lookup`, `/search-rerank`, `/archive/remove`, `/archive/download-url`. `/clip` takes no key. Notes and archives stored under the old media-only key (and private feeds archived by 1.0.0 under their token-less feed key) stay where they are, and those older keys can still be computed from the audio path or feed and GUID; v2 episodes get their own keys.

v1 feed keys of private feeds (ADR-033): `/queue` and `/archive/store` refuse a request that sends `feedUrl` + `guid` when the feed address is private by the app's rule (`classifyFeedPrivacy` in `feedPrivacy.ts`), with `400 PRIVATE_FEED_NEEDS_UPDATE` ("Update Spruce to use notes and archives with this private feed."). Only app 1.0.0 sends such a request. The server's rule is narrower than the app's, never wider, so it never refuses what the current app sends. A wallet that already holds such an archive keeps it (re-store, list, download link and remove all work); only new links are refused. A media-only key is never refused: the server does not see the feed. The gate stops new v1 entries, not old ones: notes that app 1.0.0 stored under a private feed's v1 key stay readable by anyone who works out the key (ADR-033).

## Feed check

`/queue` and `/archive/store` accept a feed key (`feedUrl` + `guid`) only after the server finds the episode in the show's public RSS or Atom feed, listing the submitted audio and transcript links. Otherwise the answer is `FEED_VERIFICATION_FAILED` ("Could not confirm this episode in the podcast's public feed."). Both routes check the wallet balance before the feed is fetched. A notes job under a feed key takes its titles from the feed item; client titles are used only for media-only keys. The server reads at most 64 MB of a feed and 2 MB per entry, so an episode past either limit cannot be checked (ADR-035, roadmap D04).

## Archive details

ADR-027. `/archive/store` keeps `publishedAtMs` (1990-01-01 to archive time + 2 days), `durationMs` (above 0, at most 48 h) and, only for a public feed, the canonical `feedUrl`, its `guid` (at most 512 characters) and an https `artworkUrl` (at most 2048 characters, no userinfo). A feed counts as public only by the app's subscriber-feed rules (`feedPrivacy.ts`), stricter on queries and encoding: userinfo, any query, a membership host (a trailing dot on the host is ignored), a `private` path segment or a token-shaped path segment, both read after percent-decoding, keep nothing. Invalid details are dropped; they never refuse the archive. Details sit on each wallet's own archive record, never on the shared catalog, so owners of a shared copy see only their own. Records made before 2026-12-04 have none.

## Credits

Credits are micro-dollars ($1.00 = 1,000,000 micros) in an anonymous wallet, identified only by its bearer key `pine_<64hex>`.

- **Lightning.** `/topup/invoice` makes a BTCPay invoice of $1 to $100; `/topup/status` credits it once, when the app polls.
- **App Store packs** (ADR-029). The server verifies Apple's signed transaction and takes the credit from its own product table; the client's `amountUsd` is ignored. A `quantity` above 1 (at most 10) credits the face value per unit.

  | Product id | Price | Credit |
  |---|---|---|
  | `com.spruceapp.player.credits.small` | $4.99 | $5 |
  | `com.spruceapp.player.credits.medium` | $9.99 | $10 |
  | `com.spruceapp.player.credits.large` | $24.99 | $25 |

- **Google Play packs** (ADR-037). The same three product ids and credits, verified with Google Play. A pending purchase or a transient Google failure answers `503` (`Retry-After: 5`), so the app keeps the purchase unconsumed and retries; a canceled one answers `409 TOPUP_REFUNDED`.
- **One claim per purchase.** A replay credits nothing, and another wallet gets `409 TOPUP_ALREADY_CLAIMED`. While another wallet's claim was cut by a crash, the answer is `503 TOPUP_CLAIM_PENDING` with `Retry-After: 60` and nothing is credited; after 15 minutes another wallet's claim settles it (ADR-033). Lightning (`/topup/status`) answers the same way. The app finishes a store transaction only on success or `409`, so a pending claim never loses the purchase.
- **Refunds.** A refunded App Store or Google Play pack takes its credit back from the wallet that claimed it, never below 0. A reversed App Store refund returns exactly what was taken. Every later claim of a refunded purchase answers `409 TOPUP_REFUNDED` ("This purchase was refunded."), and the app finishes the transaction. Credit held by a running job at refund time can come back to the wallet when the job releases it.
- **Store review.** The server accepts App Store sandbox and Google Play test purchases only while a store review or a test window is open (ADR-029, ADR-037). If the server cannot verify App Store purchases, `/health` reports `iap.apple: false` and `/topup/iap` answers `501`; the rest of the server keeps running.

## Prices

The server publishes its prices in `/health` and `/wallet/balance` (`pricing`). The app shows them, and uses `DEFAULT_NOTES_PRICING` (`notesModel.ts`) until it has them.

- **Notes & Transcripts.** A fresh episode is priced per hour of audio, and costs less when the feed has its own transcript. An episode already in the shared cache costs half its original fresh price. Private episodes are never shared, so they always pay the full price (ADR-032).
- **Failures.** A paid job stores the finished note before it charges the wallet. A storage failure is the server's fault and is refunded in full. When notes fail after transcription, the transcription is charged up to the hold (open decision D02 in [roadmap.md](../roadmap.md)).
- **Archive Mode.** A price per GB per month (`pricing.archiveUsdPerGbMonth`), billed per 30-day period. A copy held by 2 or more paying wallets costs each holder half, checked again at each renewal.
- **Free.** Super Search, ad timestamps and the directory proxy.

## Retention and logs

- **Wallets.** The server keeps only a SHA-256 hash of the key, with the balance, payment records, running reservations and the Archive list. A wallet that never held credit (zero balance, nothing reserved or archived) is deleted after 7 idle days; paying with its key re-creates it. Funded wallets and top-up records have no expiry.
- **Notes jobs.** A job record links a wallet-hash prefix to an episode key for about a day. A job that never finishes is then pruned, and polling gets `404`.
- **Shared notes.** The shared episode cache holds transcripts and notes only, never wallet data.
- **Archive.** An unpaid archive gets a 7-day grace period from its due date. It stays listed, but gets no playback link (`402 ARCHIVE_PAYMENT_DUE`). A top-up renews unpaid episodes oldest first, skipping any the balance cannot cover yet. After the grace period the archive is deleted. The stored copy is deleted after the last holder removes it or lets it expire.
- **Episode audio.** Audio fetched for a job is staged on disk and deleted when the job ends, with a sweep for leftovers.
- **Search.** Super Search keeps an HMAC of the words and the related words in RAM for up to 10 minutes, never on disk. The directory proxy keeps search URLs as RAM cache keys, reused for up to 10 minutes.
- **Logs.** No IPs, `Authorization` headers, media URLs, episode keys or search queries are logged. Rate limits key on an HMAC of the network with a per-boot secret; IPv6 clients share one budget per /64.
