# Module: Notes API

The app uses `https://spruceapp.fm/api/notes` by default. Set `EXPO_PUBLIC_NOTES_API_URL` to select another base URL. The notes server and website are maintained separately.

The app runs without the server: discovery falls back to Apple and fyyd, and Notes & Transcripts cannot create new notes. Notes already on the device stay.

See `src/engine/notes/notesModel.ts` for `getNotesApiUrl` and notes requests, and `src/engine/discovery/` for directory lookups. ADR-021 in [decisions.md](../decisions.md) explains why the app no longer needs an unlock.

## What the server does for the app

| Feature | What the server does | Price | App doc |
|---|---|---|---|
| Notes & Transcripts | Makes a transcript and Markdown notes for an episode with hosted speech-to-text and language-model services, or uses the publisher's own transcript when the feed has one. One shared copy per episode serves every listener who asks for it. | Paid | [notes.md](notes.md) |
| Smart Skip ad timestamps | Answers ad segments by audio hash or episode key. | Free | [notes.md](notes.md) |
| AI-Enhanced Search ("Ask Your Notes") | Expands a query and reranks excerpts the app sends. | Paid | [notes.md](notes.md) |
| Super Search | Suggests related words for the typed words. | Free | [search.md](search.md) |
| Audio clips | Cuts an MP3 clip of up to 180 s. | Paid | [notes.md](notes.md) |
| Archive Mode | Keeps archived episodes available through temporary playback links. | Paid per GB per month | [notes.md](notes.md) |
| Credits | Anonymous prepaid wallets, topped up with Lightning, App Store packs or Google Play packs. | | [notes.md](notes.md) |
| Directory proxy | Signs Podcast Index requests, so no key ships in the app (ADR-003). | Free | [discovery.md](discovery.md) |

## Endpoints

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /api/notes/health` | None | Readiness, pricing, `directoryAvailable`, `iap` (`apple: true` when iOS purchases can be verified; `google` since ADR-037) |
| `POST /api/notes/wallet/create` | None | New anonymous `pine_<64hex>` wallet |
| `GET /api/notes/wallet/balance` | Bearer | Balance and pricing |
| `POST /api/notes/topup/invoice` | Bearer | Lightning invoice ($1 to $100) |
| `GET /api/notes/topup/status/:invoiceId` | Bearer | Settlement check; credits once |
| `POST /api/notes/topup/iap` | Bearer | Store top-up: `{ platform, productId, receipt, amountUsd }`. iOS sends `platform: "ios"` and the StoreKit 2 `jwsRepresentation` as `receipt`; a Google Play install sends `platform: "android"` and its Play purchase (ADR-037). Credits once per transaction. `400 IAP_VERIFICATION_FAILED` failed verification (permanent), `400 IAP_UNKNOWN_PRODUCT` an unrecognized product (keep for retry), `409 TOPUP_ALREADY_CLAIMED` claimed by another wallet, `409 TOPUP_REFUNDED` refunded, `503` with `Retry-After` while a claim or a store purchase is pending (see Credits) |
| `POST /api/notes/estimate-backfill` | Optional | Estimate the cost of a batch of episodes. Send `episodeKey`, `durationSec` and `hasTranscriptUrl` consistent with the planned capture. The app retries a refused keyed batch in smaller groups. |
| `POST /api/notes/lookup` | Bearer | Cached note lookup |
| `POST /api/notes/queue` | Bearer | Start transcription and notes job. A v1 feed key of a subscriber feed is `400 PRIVATE_FEED_NEEDS_UPDATE` (see Episode keys) |
| `GET /api/notes/jobs/:jobId` | Bearer | Job status and finished note |
| `POST /api/notes/search-expand` | Bearer | LLM query expansion |
| `POST /api/notes/search/expand` | None | Super Search sends `{q}` and receives `{terms}`. Use local results when rate-limited or unavailable. See [search.md](search.md). |
| `POST /api/notes/video/align` | None | Watch Video sends `episodeKey`, `feedUrl`, `guid` and optionally `videoId` for eligible public episodes. Read `available`, `videoId`, `offsets` (`audioStartSec`, `videoStartSec`) and `youtubeChapters` when present. Never cache `pending: true` or a failed answer. The app retries a miss after one day and refreshes a match after seven days. See [playback.md](playback.md). |
| `POST /api/notes/search-rerank` | Bearer | LLM rerank of client-sent excerpts |
| `POST /api/notes/clip` | Bearer | MP3 clip (max 180 s) |
| `POST /api/notes/ad-timestamps/lookup` | None | Ad segments by `audioHash` or `episodeKey`, with `durationSec`: the length the server measured on the cut they came from, absent when it measured none (never a client's claim) |
| `POST /api/notes/ad-timestamps/request` | None | Request free Smart Skip timings for a public episode. See [notes.md](notes.md). |
| `POST /api/notes/archive/store` | Bearer | Archive Mode: store one shared copy. Body: `episodeKey`, `mediaUrl`, `feedUrl` + `guid` (the app sends them only for a public feed; a private feed sends `sourceHash` and, when the episode has a GUID, `episodeIdHash` instead, and is keyed by them and its audio address; see Episode keys), `podcastTitle`, `episodeTitle`, and optional details `publishedAtMs`, `durationMs` (older apps: `durationSec`), `artworkUrl` (see Archive details). `503 ARCHIVE_BUSY` with `Retry-After` when the server is busy |
| `GET /api/notes/archive/list` | Bearer | Archived items and renewals. Each item: `episodeKey`, titles, `sizeBytes`, `contentType`, `archivedAt`, `paidThroughMs`, `graceUntilMs`, `inGrace`, `isShared`, `monthlyCostMicros`, `monthlyCostUsd`, and the kept details `feedUrl`, `guid`, `publishedAtMs`, `durationMs`, `artworkUrl` when present |
| `POST /api/notes/archive/remove` | Bearer | Remove an archived item |
| `POST /api/notes/archive/download-url` | Bearer | 15-minute presigned URL. An item in grace (unpaid) is refused with `402 ARCHIVE_PAYMENT_DUE` (`message`, `graceUntilMs`, `balanceMicros`, `requiredMicros`); the app then asks the listener to add credits |
| `GET /api/notes/directory/search?q=&max=` | None | Podcast Index `/search/byterm` |
| `GET /api/notes/directory/trending?max=&cat=&lang=` | None | Podcast Index `/podcasts/trending` |
| `GET /api/notes/directory/byfeedurl?url=` | None | Podcast Index `/podcasts/byfeedurl` |
| `POST /api/notes/directory/listed` | None | Which feed address hashes (`{ hashes }`, 1–100 sha256) the server's copy of Podcast Index's catalog lists: `{ listed: [bool] }`; `503` before its first build (ADR-047) |
| `GET /api/notes/directory/byitunesid?ids=` | None | Resolve a batch of Apple IDs. Results can be partial. |

A rate-limited request can return `429`. Use `Retry-After` when present and follow the feature’s retry rules.

`/queue`, `/search-expand` and `/search-rerank` hold credit before they call a provider, then settle the hold to the metered cost. A wallet that cannot cover a hold gets `402 INSUFFICIENT_CREDITS` with `requiredMicros` (the hold).

The directory proxy keeps Podcast Index credentials off the device. Treat `{ available: false, feeds: [] }` as unavailable and `temporarilyUnavailable: true` as a temporary failure. Use Apple and fyyd as fallbacks.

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
2. `mediaUrl` + `sourceHash` uses `sha256("pine-ep-v2|src:" + sourceHash + "|media:" + canonical audio URL + "|gid:" + episodeIdHash)`. Omit the final `|gid:` field without a GUID. For private feeds, `computePrivateSourceHash` identifies the subscription without sending its address. `computeEpisodeIdHash` distinguishes episodes that share a canonical media URL (ADR-032).
3. `mediaUrl` + `episodeIdHash` without `sourceHash`: `400 INVALID_EPISODE_KEY`. That form never shipped, and would be guessable from the GUID.
4. `mediaUrl` only: `sha256("pine-ep-v1|media:" + canonical audio URL)`, unchanged, so older apps keep working.

Send hashes as 64 lowercase hex digits. Invalid values can return `400 INVALID_EPISODE_KEY`. For private feeds, use the v2 key and omit `feedUrl` and `guid`. Older clients may receive `400 PRIVATE_FEED_NEEDS_UPDATE`. Existing notes and archives retain their original keys and privacy limitations (ADR-033).

## Feed check

For public feeds, send the episode’s matching feed, GUID, audio and transcript links. If the episode cannot be confirmed, `/queue` and `/archive/store` may return `FEED_VERIFICATION_FAILED` (“Could not confirm this episode in the podcast's public feed.”). See ADR-035.

## Archive details

Send `publishedAtMs` and `durationMs` when available. Only public episodes can include `feedUrl`, `guid` and `artworkUrl`. Details belong to the wallet that provided them. Older entries may omit all of them. The app falls back to local details and then the archive date (ADR-027).

## Credits

Credits are micro-dollars ($1.00 = 1,000,000 micros) in an anonymous wallet, identified only by its bearer key `pine_<64hex>`.

- Lightning invoices (`/topup/invoice`) support $1 to $100. Poll `/topup/status` to check settlement.
- iOS supports StoreKit 2 and Lightning. Android supports Lightning on every install, and Play Billing too on Google Play installs. Both stores sell the same three credit amounts (ADR-029, ADR-037, ADR-045).
- Replaying a purchase does not add credit twice. Finish or consume a credited purchase and final rejections. Keep pending claims, unknown products and temporary errors available for retry. See [store packs](notes.md#store-packs).
- A refund can remove the credit from the original wallet down to zero. A reversed App Store refund returns the amount removed (ADR-033).

## Prices

The server publishes its prices in `/health` and `/wallet/balance` (`pricing`). The app shows them, and uses `DEFAULT_NOTES_PRICING` (`notesModel.ts`) until it has them.

- **Notes & Transcripts.** A fresh episode is priced per hour of audio, and costs less when the feed has its own transcript. An episode already in the shared cache costs half its original fresh price. Private episodes are never shared, so they always pay the full price (ADR-032).
- **Failures.** A storage failure is refunded in full. When notes fail after transcription, the listener can still be charged for transcription up to the amount held.
- **Archive Mode.** A price per GB per month (`pricing.archiveUsdPerGbMonth`), billed per 30-day period. A copy held by 2 or more paying wallets costs each holder half, checked again at each renewal.
- **Free.** Super Search, ad timestamps and the directory proxy.

## Retention and logs

- **Wallets.** The server keeps only a SHA-256 hash of the key, with the balance, payment records, running reservations and the Archive list. A wallet that never held credit (zero balance, nothing reserved or archived) is deleted after 7 idle days; paying with its key re-creates it. Funded wallets and top-up records have no expiry.
- **Notes jobs.** A job associates a pseudonymous wallet reference with an episode for about a day. A `404` during polling means the job is no longer available.
- **Shared notes.** The shared episode cache holds transcripts and notes only, never wallet data.
- **Archive.** An unpaid archive gets a 7-day grace period from its due date. It stays listed, but gets no playback link (`402 ARCHIVE_PAYMENT_DUE`). A top-up renews unpaid episodes oldest first, skipping any the balance cannot cover yet. After the grace period the archive is deleted. The stored copy is deleted after the last holder removes it or lets it expire.
- **Episode audio.** Temporary job audio is deleted after processing.
- **Search.** Super Search discards raw query text after answering. Related terms and directory lookups may be reused from memory for up to 10 minutes.
- **Logs.** The service does not log IPs, `Authorization` headers, media URLs, episode keys or search queries.
