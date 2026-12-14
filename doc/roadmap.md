# Roadmap

## Current state

- Version 1.0.2 (`app.json` `version`, iOS build `1`, Android `versionCode` `8`, `CHANGELOG.md` entry dated 2026-12-14). Bundle id and package `com.spruceapp.player`.
- Expo SDK 58, React Native 0.88, React 19.3, TypeScript 6.0 (`package.json`).
- Shipped features: subscriptions and adaptive background refresh, audio and video playback, Smart Speed, Voice Boost, Smart Skip (with manual Skip Ad for possible ads), custom 0.05x playback speeds, chapters, smart and manual playlists, downloads with retention rules, swipe-to-unsubscribe, discovery (search, Top Podcasts, Browse by Category), Notes Library (Folders and Tree views), free My Notes editor, Notes & Transcripts with Credits & Spending history, Archive Mode with an Archive view, Value-for-Value zaps with unified Lightning wallet links and keysend amount confirmation, Pear P2P sync, optional gPodder/Nextcloud sync, OS cloud backup, Siri Shortcuts deep links, Apple CarPlay Audio, appearance themes.
- **Pricing.** The app is free on every store. Only Notes & Transcripts credits and Archive Mode charge. The one-time Zapstore unlock was removed (ADR-021).
- **Audit of 2026-12-04.** A multi-model review of the UI, engine, backend and native code ([decisions.md](decisions.md), ADR-008). Confirmed findings were fixed. Most rules moved into pure, tested modules (see [architecture.md](architecture.md)). Nine product decisions became ADR-011 to ADR-019. Client tests on `release/1.0.1`: `npm test` 880 passing (197 suites); notes-server 341 passing (69 suites across server + deploy scripts).

## Handoff Checklist (2026-12-10)

### Ready to Ship / Owner Actions
- [ ] **Google Play upload:** Upload signed `.aab` at `/Volumes/WT/scratch/spruce/android-1.0.1/spruce-1.0.1-vc2-release.aab` (105 MB, `1.0.1`, `versionCode 2`, signed with `CN=Spruce, O=Null Research LLC`, `jarsigner -verify` passed).
- [ ] **Zapstore first-time proof & publish:** GitHub Release `v1.0.1` is live at `https://github.com/ostermayer/spruce/releases/tag/v1.0.1` with signed `spruce-1.0.1-arm64-v8a.apk` (58 MB). `zsp check` passes with 0 warnings. Run `cd "/Volumes/WT/worktrees/spruce/release-1.0.1" && zsp` once to register certificate ownership proof (`2f80dc08...f20b`), then run `zsp publish -q`.
- [ ] **Merge App PR #1:** `https://github.com/ostermayer/spruce/pull/1` (`release/1.0.1` -> `main`).
- [ ] **iOS 1.0.1 build & App Store Connect:** Build iOS 1.0.1 (build 1) to `/Volumes/WT/scratch/spruce/build-1.0.1-1` and submit once Apple approves 1.0.0.
- [ ] **Server PRs & live deploy (`ostermayer/spruce-server`):**
  - Merge PR #1 (`deploy-from-github`): `https://github.com/ostermayer/spruce-server/pull/1`
  - Merge PR #2 (`website-no-obsidian`): `https://github.com/ostermayer/spruce-server/pull/2`
  - Merge PR #3 (`provider-routing`, 312/312 tests): `https://github.com/ostermayer/spruce-server/pull/3`
  - Merge PR #4 (`two-model-pipeline`, 341/341 tests): `https://github.com/ostermayer/spruce-server/pull/4`
  - Open SSH session (`ssh -fN dan@spruceapp.fm` with YubiKey touch), push Groq secret (`website/set-secret.sh GROQ_API_KEY` + `NOTES_GROQ_ZDR_CONFIRMED=1`), deploy via `website/deploy.sh --notes-server dan@spruceapp.fm`, run rollback proof and `/internal/status` check, then close SSH (`ssh -O exit dan@spruceapp.fm`).
- [ ] **Paid two-model eval (`notes-server/scripts/evalPipeline.mjs`):** Run 10-episode comparison across provider orders (< $1 spend) once server PRs are merged and check whether FP4 hosts need reordering.
- [ ] **Physical device smoke tests (iOS & Android):** Wallet hand-off (Wallet of Satoshi, Strike, Phoenix, Muun, Glow, Blink, Zeus keysend), background playback, rich text / Markdown My Notes editor, Markdown file sharing, swipe-to-unsubscribe while playing.
- [ ] **Clean up worktrees after merges & deploys:** Remove `/Volumes/WT/worktrees/spruce/release-1.0.1` and `/Volumes/WT/worktrees/spruce-server/{deploy-from-github,website-no-obsidian,provider-routing,two-model-pipeline}` and scratch build artifacts once verified.

### 75% Margin Accounting Action Items (Audit of 2026-12-10)
Current `NOTES_MARGIN_MULTIPLIER = 2.0` yields only 50% gross margin on Lightning (41.2% on Apple 15% Small Business Program, 28.6% on standard 30% Apple/Google IAP), and Archive at `$0.03/GB-mo` goes negative under shared 50% discount, 30-day grace, or egress. Before scaling traffic:
- [ ] **Choose pricing option (Option A recommended):**
  - **Option A (keeps retail IAP packs at `$4.99 / $9.99 / $24.99`, fair to Lightning):** Set `NOTES_MARGIN_MULTIPLIER = 4.2` (76.2% margin; 1h two-model fresh note ~$0.069), credit net-of-fee USD on Apple IAP (`$4.20 / $8.45 / $21.20` on 15% SBP, or `$3.45 / $6.95 / $17.45` on 30% standard), and raise `ARCHIVE_STORAGE_MICROS_PER_GB_MONTH` to `120_000` (`$0.12/GB-mo`, shared `$0.06/GB-mo`).
  - **Option B (keeps full `$5 / $10 / $25` face value on IAP):** Set `NOTES_MARGIN_MULTIPLIER` to `4.8` (15% SBP) or `5.8` (30% standard) and Archive to `120_000` (SBP) or `175_000` (30% standard).
- [ ] **Fix Archive billing leaks (`notes-server/cacheStore.mjs`, `server.mjs`):** Reduce `ARCHIVE_GRACE_PERIOD_DAYS` from 30 to 7, block `/archive/download-url` while in grace, advance grace renewals from `item.paidThroughMs` (fixes 29 days of free storage on renewal), and exclude unpaid-grace wallets from `getArchiveOwnerCount` (fixes solo payer receiving shared 50% off).
- [ ] **Bound Super Search & pre-debits (`searchExpand.mjs`, `server.mjs`):** Lower `SEARCH_EXPAND_MODEL_CALLS_PER_WINDOW` from 600 to 60 + add a daily spend cap, size `/search-rerank` holds to request body length, and reserve `/queue` holds from the first non-open-circuit provider.
- [ ] **Apple IAP refund defense (`appleIap.mjs`):** Implement Apple `CONSUMPTION_REQUEST` reporting and confirm `NOTES_IAP_APPLE_ALLOW_SANDBOX` is disabled after App Review.
- [ ] **Sync client pricing constants (`src/engine/notes/notesModel.ts`, `appStorePurchases.ts`):** Update `DEFAULT_NOTES_PRICING` and `NOMINAL_CREDIT_USD` to match the chosen server config.

## Planned work

### Version 1.0.1 (prepared on `release/1.0.1`)
- [x] **Notes library (Folders and Tree views):** Replaced the flat Notes tab card list with an Expo Router Stack (`src/app/(tabs)/notes/*`), shared library model (`notesLibrary.ts`), per-show artwork Folders grid (default) and expandable Tree view, per-show `.md` folders (`noteFilePaths.ts`, one-time crash-safe launch move), and Processing screen.
- [x] **My Notes (free personal notes):** Added `personal_notes` table (schema v6), Rich Text (`'use dom'` TipTap + `@tiptap/markdown`) and plain Markdown editors sharing one Markdown string with round-trip safety, autosave on pause/blur/background/close, `## My Notes` prepended on Share/Copy, full-length local search, Notes library merging, Settings Editor preference, and entry points from the note screen, episode menu, and player.
- [x] **Swipe to unsubscribe:** Podcasts tab swipe shows one red Unsubscribe action with confirmation (removing the show and its downloads); Delete All Downloads stays on the show screen.
- [x] **One speed picker everywhere (0.05x steps):** Shared `SpeedPicker` and `speedSteps.ts` across global Settings, per-show overrides (with Use Global), and the player (audio 0.5x to 2.0x, video 0.5x to 3.0x), with the player speed sheet laid out to fit 6.3-inch phones without clipping.
- [x] **Low-credits bar rule:** Notes tab shows the credits bar only when balance is $1.00 or less, or when there are no credits (`creditsDisplay.ts`).
- [x] **Credits & Spending page:** Added `src/app/credits.tsx`, `spending.ts`, and `credit_topups` (schema v7) showing balance, Add Credits, monthly Notes and Ask Your Notes spending by episode, Archive cost and renewal, and local top-ups recorded from 1.0.1 onward.
- [x] **Plain Markdown sharing:** Removed third-party note app tie-ins and custom URL queries from the app, config, and store copy; notes share and copy as standard `.md` files.
- [x] **Zap payment check says Done:** Updated both post-zap confirmation actions in `BoostZapModal.tsx` from Mark Paid to Done.
- [x] **Unified Lightning wallet list:** Single `src/engine/v4v/lightningWallets.json` source feeding `LIGHTNING_WALLETS`, iOS `LSApplicationQueriesSchemes`, and Android `<queries>`. Fixed Phoenix links, added Muun, Glow, and Blink, and removed Primal and Breez.
- [x] **Keysend guidance and amount confirmation:** Added clear wallet guidance for keysend-only shows and a pre-switch confirmation step showing the exact satoshi amount with a Copy Amount button before opening Zeus.
- [x] **Manual Skip Ad pill for possible ads:** Possible ad segments are never auto-skipped and instead surface a manual Skip Ad pill in the player.
- [x] **Version 1.0.1 bump, changelog, and Zapstore copy:** Updated `app.json` (`1.0.1`, iOS build `1`, Android `versionCode` `2`), `package.json`, `CHANGELOG.md`, and `zapstore.yaml`.
- [ ] **Three-store release (App Store, GitHub Android APK, Zapstore):** Pending Android device verification and owner approval gates (`doc/plans/2026-12-10-release-1.0.1.md`, Task 11).

### Version 1.0.2 (Audio Engine, Smart Speed, and Playback)
- **Fix Smart Speed choppiness and word clipping:** Smart Speed currently introduces noticeable choppiness and cuts off words too often. Overhaul the audio engine and Smart Speed DSP pipeline in 1.0.2 so silence trimming never clips speech or degrades audio quality, delivering best-in-class playback fidelity on both iOS and Android.
  - [x] Stage 1 (2026-12-12, ADR-039): wake on the first frame above the threshold, and an adaptive threshold from the learned room tone and speech level, capped at the old preset level (fixes NAT-23).
  - [ ] Stage 2: native lookahead ([plan](plans/2026-12-12-smart-speed-native.md)), pending the iPhone measurement spike.
- [x] **Continuous Play review:** Done (ADR-041). From inside a show, Continuous Play and the Next button go to the show's next episode. When the show runs out, the queue becomes an Unplayed snapshot and its next episode plays, before Loop Lists wraps. The session stays in show context (`showContinuation.ts`). A new episode's show queue leaves out the untouched back catalogue (`showQueue.ts`).

### Version 1.0.3 (Store packs, pricing, cleanup)
- **v2 store credit packs:** New Apple and Google product IDs whose credits are net of a 30% store cut (always assume 30%), so a $4.99 pack credits about $3.45. The old packs keep their face value for anyone who bought them. Server maps in `APPLE_IAP_PRODUCTS` / `GOOGLE_PLAY_IAP_PRODUCTS`; the app's `NOMINAL_CREDIT_USD` labels follow.
- **App fallback prices:** Update `DEFAULT_NOTES_PRICING` (est. per audio hour, search, Archive per GB-month) and the `NotesPaywallModal.tsx` fallback to the server's 4.2x prices (live `/health`: $0.081 per audio hour, Archive $0.12 per GB-month, $0.06 shared). The app shows these only until `/health` answers.
- **Pine to Spruce in code names:** Rename leftover "Pine" names from before the name change in comments, docs and code identifiers (`usePineStore`, `usePineNotesStore`, `PINE_TYPOGRAPHY`, "Pine Podcast Player" in comments), on its own branch. Never rename stored names: the Keychain item and Documents key file, SQLite keys, `pine_notes/`, `pine_media/`, `pine_cloud_backup.json`, `pine://imported-media`, and the episode-key prefixes `pine-ep-v`, `pine-guid-v`, `pine-src-v` that the app and server share. Renaming those needs a migration on every phone and breaks caches, Archive links and shared copies. Server ops names (`pine-notes` service, `/etc/pine-notes.env`, `/var/lib/pine-notes`) stay too.
- **Smart Skip and dynamic ads:** Without an exact `audioHash` match (a stream, or a download with another ad cut), auto-skip uses the episode-level ad times (`usePineStore.ts` ~2870), which come from a different file and are only clamped to the duration. With dynamic ad insertion they can skip real content or miss the ad. Use episode-level times for auto-skip only when the playing file's length matches the length of the file they were found in (within about 2 s; `/api/notes/ad-timestamps/lookup` already returns that length as `durationSec`); otherwise offer them only as the manual "Skip Ad" button, or not at all.
- **Battery and efficiency pass:** Measure first, on a real iPhone and Android phone (Xcode Instruments Power Profiler / MetricKit; Android Perfetto or Battery Historian), before and after: 60 min background playback with the screen off (download and stream), 30 min with the player screen open, 8 h backgrounded idle with background refresh on, each with Smart Speed and Pear sync on and off, beside Apple Podcasts on the same phone. Then fix what the numbers show. Code audit list: (1) the 500 ms playback status (`AUDIO_UPDATE_INTERVAL_MS`): no React re-renders while backgrounded or the screen is off, position saves at a steady low rate, held-end and Smart Skip rules kept (they use elapsed time, tests pin them); (2) every repeating timer (`podcasts.tsx` sync label, `downloads.tsx` ETA clock, paywall poll and countdown, `downloadManager` stall sweep, notes job polling) runs only while its screen is focused or its work exists; (3) Pear sync: Hyperswarm keepalives suspended while backgrounded, also during background audio, except a short sync window; (4) background refresh and feed fetches use conditional GET (ETag / If-Modified-Since) and skip unchanged feeds; (5) no network polling while backgrounded except the scheduled refresh; (6) video podcasts in the background drop video decoding; (7) store selectors: no screen subscribes to the whole playback state; (8) no console logging in release builds; (9) artwork from the disk cache, never refetched. Target: background playback of a download costs no more battery than Apple Podcasts in the same test, and an idle backgrounded app costs nothing measurable.
- **Archive action rows:** Drop the chevron from action rows in Archive settings ("Archive Latest Unplayed Episodes"), so they no longer look like navigation.

### Version 1.0.4 (Sharing and video)
- **Share clip page:** A page on spruceapp.fm for a shared clip. It plays the clip from the publisher's own audio URL with a start and end time (no copy stored: no storage cost, no copyright exposure from hosting), shows the show art and episode title, and has an "Open in Spruce at 12:34" button. Share links from the clip export point to it.
- **Watch the video version:** A "Watch video" option at the current playhead, when the episode has a video version:
  1. Video in the RSS feed (`podcast:alternateEnclosure` with `video/mp4` or HLS): switch inside Spruce at the same time. Rare.
  2. A YouTube link in the show notes or `podcast:contentLink`: open `youtu.be/<id>?t=<seconds>`, which opens the YouTube app there. On the phone only, no cost, nothing sent to us. A Spotify link in the notes can open with `?t=<seconds>` (a convention, not an official Spotify spec).
  - **Time alignment:** Audio and video often run on different timelines (dynamic ads in the audio, a different intro in the video), so the same second can be minutes off. When the RSS chapters and the YouTube chapters have matching titles, use the offset of the chapter around the playhead. When only YouTube has chapters and the episode already has a transcript (Notes), the server finds each YouTube chapter title in the transcript by text matching (BM25 / token overlap, no model); only when that fails does the server's Flash model map the titles, at most once per episode and video. Code checks every result (offsets in order, small jumps between chapters), and every answer, failures included, is cached once per episode for everyone. YouTube chapters are cached per video (one API quota unit, ever). Without either, open a few seconds early, with a "video is ahead / behind" nudge whose offset is remembered per show. Matching our transcript to YouTube captions is out: the captions API only downloads tracks you are authorized for, and the developer policies forbid scraping.
  - **Later (server matching):** For shows without a link, the server finds the video once per episode from public data (the channel's video feed: title, date, length) and caches it for all users. The Flash model breaks ties between close candidates; code accepts its pick only when the length is within a few percent and the date within a few days, else no video button is shown. The YouTube search API is too costly for this (100 of 10,000 daily units per search).
  - Free feature, no credits. App copy never names a model or vendor.

### Version 1.0.5 (Smart Skip for every ad cut)
- **Line up ad times to the listener's own cut:** Dynamic ad insertion gives listeners different cuts of the same episode: the show audio is the same in every cut, only the ad blocks differ. The model runs once per episode on the server's cut; re-running it per cut would cost a full transcription per listener. Instead, the server stores a small audio fingerprint at the start and end of each content block of its cut (no model call, no listener data), and the app finds those points in its own file and shifts the ad times to match, giving exact times for every cut. Streams (no local file) keep the 1.0.3 length rule until the file is downloaded. Needs native audio decoding on the device (a module in modules/, iOS and Android), a fingerprint format and lookup route on the server, and tests against real DAI cuts of the same episode.

### Archive & Library
- **"Archive All" for a podcast (direct server-side back-catalog archive with upfront cost quote):** Today, Archive Mode only archives episodes that enter the player and get downloaded after the user installs Spruce. "Archive All" lets a listener preserve a show's entire past catalog in perpetuity in one action — from the podcast screen or Archive view — **without downloading those back-catalog episodes to their phone or putting them into Downloads, Unplayed, or the player queue** to trigger archiving. Spruce archives the full feed catalog directly server-side into the user's cloud Archive.
  - **Upfront cost preview (mandatory before queuing):** Before queuing any work, inspect the podcast's full RSS/Atom feed (or feed + archive list) and show: (1) how many episodes will be newly archived (skipping already-archived copies) and estimated total size in GB from RSS enclosure byte lengths, calling out any episodes with unknown size; (2) estimated **monthly ongoing storage cost** (accounting for shared vs. solo archived copies and any existing Archive monthly spend), plus **optional Notes & Transcripts backfill cost** if the listener also wants notes/transcripts for the archived back catalog; and (3) an explicit confirmation dialog comparing total estimated cost against current credit balance, offering **Add Credits** when the balance is too low.
  - **Pricing & 75% margin pass-through:** Pass through **all storage, egress, STT, and LLM costs** in line with the **75% Margin Accounting Action Items (Audit of 2026-12-10)** above — never lose money on solo vs. shared archive copies, egress, or grace periods (requires landing the Archive billing leak fixes first). Before finalizing rates, confirm whether "75% markup" means **75% gross margin** (~4× cost; `4.2×`–`5.8×` after Apple 15% SBP / 30% IAP fees, as in Options A/B above) vs. a literal `1.75×` markup.
  - **Execution & safety:** Server-side / background resumable, cancellable batch job with progress UI (zero device media downloads, zero changes to Unplayed/played state), private-feed v2 source-hash support (ADR-032), idempotent deduplication against existing Archive entries, and server-side per-wallet concurrency caps (see Deferred findings below) so a large back-catalog archive cannot starve other listeners' `/archive/store` uploads.

### Later

- **Nostr Wallet Connect (NIP-47).** Owner request, 2026-12-09. Spruce would pay zaps itself through the user's connected wallet: invoices and keysend with the Boostagram TLV (7629169) and split custom records, amounts filled in, and the result known without asking the user. Keysend is the optional NWC-04 extension (`pay_keysend` with `tlv_records`) since NIP-47 was cut back on 2026-08-01: Alby Hub, Zeus and LNbits support it; Primal and Spark-based wallets do not, so they pay invoice splits only. Pair through the NWC-07 `nostrnwc[+app]://connect?appname&appicon&callback` link (Alby Go, Primal) or a pasted connection string. Open points: the connection secret lives in the Keychain/Keystore and never syncs; the privacy policy and App Privacy answers change; check App Review rules on in-app crypto payments before shipping it in the iOS build.

### Open platform threads

- **CarPlay entitlement.** `plugins/withCarPlay.js` adds `com.apple.developer.carplay-audio` only when `enableEntitlement` is true or `SPRUCE_ENABLE_CARPLAY_ENTITLEMENT=1`. `app.json` sets it to `false` until Apple approves the request. See NAT-26 below.
- **iOS App Store submission (1.0.0 build 2).** Build 1 was refused for private JavaScriptCore symbols in Bare Kit; iOS now runs Bare Kit on V8 (ADR-028). iOS sells credits through StoreKit 2 consumables as well as Lightning (ADR-029). France waits for its encryption declaration (ADR-030). The App Store Connect steps are in [app-store-submission.md](app-store-submission.md).
- **Play Billing.** `POST /api/notes/topup/iap` answers `501` for Android. Add Google Play Billing only if Spruce ships on Google Play.
- **Device checks** (no automated test can cover them):
  - iOS tap under AddressSanitizer and ThreadSanitizer while pausing and switching episodes quickly.
  - Voice Boost AGC level stays steady across pauses (the tap now stays installed).
  - Android: no audio effect on session 0 while Voice Boost runs, for audio and video.
  - Voice search while Music plays: Music resumes after the search.
  - Hermes parses feed dates with named zones and two-digit years (E73).
  - iPhone Duo on a real device: fold and unfold while playing, CarPlay, and the Duo layouts below. The Duo simulator (Xcode 27.2, Duo-only runtime 24B91016s, see [setup.md](setup.md)) was checked on 2026-12-06: side insets on the outer display, fold, unfold and rotate on the tab screens, the player on both displays, native-stack bars. Store screenshots are in `assets/app-store/screenshots/duo-outer/` and `duo-inner/`.

## Open user decisions

| Id | Question |
|---|---|
| E17 | Restore: an authoritative replace (current) or a newest-wins merge? Should restored states spread to Pear peers as the newest revision? |
| E20 | Cloud backup with every category off: delete the existing snapshot (privacy, current) or keep it until the user deletes it (recovery)? |
| E32 | Must a URL import obey Wi-Fi Only Downloads with a confirm, like Download Now? Today it skips the Wi-Fi check, the download slots and Cancel. |
| E37 | Wi-Fi Only treats `VPN` and `UNKNOWN` network types as allowed. Add native "expensive network" detection, or keep this and say so in the setting's subtitle? |
| E40 | With cellular downloads allowed, a cellular stream also caches the whole file. Keep, skip on cellular, or add a setting that defaults to off? |
| E56 | A speed change during video (above 2x) saves 2.0 as the global audio default. Should video speed change the audio default at all? |
| E80 | Should prepaid-credit recovery rely on OS backups that carry the bearer key (`pine_notes_credit_key_v1.json`, the cloud snapshot), or only on the user-saved recovery key? |
| UI-52 | Playlist "Left" counts played episodes at full length. Does "Left" mean unplayed time, or time to play the whole list? |
| D02 | STT spend is charged when the LLM step fails, and Retry pays STT again. Refund fully, or keep the transcript so a retry pays only the LLM part? |
| D03 | Does a wallet pay again for an episode it already received, and for how long is re-delivery free? |
| D04 | Should a feed that cannot be verified (entry past the 64 MB read cap or over 2 MB (ADR-035), item dropped, datacenter-blocked) fall back to a media-keyed job? Better coverage, weaker defense against feed-key poisoning. |
| D05 | Should URL-caused failures (bad media, drip feeds, out-of-range clips) keep a small fee? |
| EAS | There is no `eas.json` and no EAS project id in `app.json`. Run `npx eas-cli@latest build:configure` before the first EAS build. |
| NAT-26 | Is CarPlay in the first App Store release? If yes, get Apple's approval and set the entitlement in a production build profile. If no, consider turning the bridge off until then. |

## Deferred findings

| Area | Item |
|---|---|
| Client | Google Play gating is decided at run time from the installer (ADR-037). A build installed without the Play installer (a pre-launch test device, `adb`, `bundletool`) shows Lightning top-ups and hides Google Play Billing, and `isInstalledFromPlayStore()` returns `false` if `reactContext` is not ready when `notesService.ts` loads. Fix: a build-time distribution flag for the Play `.aab`, and no memoized `false` before the context exists. (1.0.2 audit F2.) |
| Client | `normalizeCreditTopupMethod` (`spending.ts`) maps an unknown stored method to `'lightning'`, so Credits & Spending can label a top-up "Lightning" on iOS or a Google Play install. Fix: a neutral label for unknown methods. (1.0.2 audit F7.) |
| Tooling | `package-lock.json` is out of step with `package.json` (`npm ci` refuses it: missing `react-native-reanimated`, `react-native-worklets`, `@react-native/*` 0.89 entries). Release builds use the installed `node_modules`. Fix: regenerate the lock file with `npm install`, rebuild, and test before the next release. |
| Client | A stale gPodder removal unsubscribes a show the listener subscribed to again later, and writes a fresh Pear tombstone. The removal path predates ADR-040. |
| Backend | Smart Skip sampled audio hashes can be poisoned through an attacker-owned feed (needs a full-file hash, v2). |
| Backend | App Store refunds (handled since 2026-12-09, ADR-033, ordered by `signedDate`): the debit stops at the balance, so credit held by a running job can come back; a purchase refunded before any claim and later reversed is claimable, but the app already finished it. |
| Backend | BTCPay invoice metadata matches the wallet by a 16-hex `walletHashPrefix`. A key ground to collide with a victim's prefix could claim that victim's invoice if its id leaked. Top-up markers now use a full owner tag; invoices do not. |
| Backend | Media-only episode keys drop the query string. New private-feed captures use the source-hashed v2 key (ADR-032), and since 2026-12-09 `/queue` and `/archive/store` refuse a v1 feed key of a private feed (`400 PRIVATE_FEED_NEEDS_UPDATE`, ADR-033). Data app 1.0.0 already stored for private feeds still sits under v1 keys anyone can compute; `/lookup` and the `/queue` cache hit serve a cached note by key alone, and 1.0.0's media-only private keys and query-token-only or login-only feeds cannot be told apart. Fix: verify provenance before serving a v1-keyed entry to a new wallet. |
| Backend | An archive catalog entry can lose its owner after a link failure (needs a catalog sweep). |
| Backend | `sharedBaseCostMicros` subtracts the failover extra in floating point before `applyMarginMicros` rounds up, so a total like 1257.0000000000002 bills one micro more to followers and cached deliveries after a Notes failover. Fix: round the repriced total to the metering precision before the margin. |
| Backend | A paid Super Search debits its hold before the model call and settles or refunds it after. If the server stops between the two, the hold stays debited (at most a few thousand micros, about one search). Fix: record open search holds in the store and refund any left open at start-up. |
| Backend | Feed verification reads markup without an XML parser (review of 2026-12-09; unchanged by ADR-035, the whole-document parser behaves the same): `<item>`, `<guid>` and enclosure tags inside CDATA or comments count as live markup; `</item >` (white space before `>`) is not an end tag; a `>` or `/>` inside a quoted attribute of a start tag cuts the tag there; Atom `<source>` children count as the entry's own `<id>`/`<link>`; CDATA guids have entities expanded. Each lets a feed's own content pair a guid with a media URL a real XML parser would not, so only the feed's publisher (who can list any media anyway) or text a host embeds in show notes can use it. Fix with CDATA/comment-aware scanning and depth-aware entry fields. |
| Backend | `/archive/store` has no per-wallet concurrency limit: one funded wallet can hold both upload slots with slow media (300 s download timeout) or all 8 feed-check slots with slow feeds (15 s each), so other listeners get `ARCHIVE_BUSY`. Add a per-wallet cap (1–2) for uploads and feed checks together. |
| Backend | Two concurrent archive uploads can both pass the affordability check (wasted upload, no money lost). |
| Backend | `text/plain` transcripts are not checked for a plausible length. Follower charge tokens are trimmed at 1000. Ad detection is not chunked past about 110k characters. |
| Client | Privacy, high priority, separate fix: a restored private copy puts the full archive key in its episode GUID (`buildRestoredEpisode` in `archiveRestore.ts`, via `restoredEpisodeGuid`), and the GUID reaches Pear sync, Cloud Backup and the gPodder play payload. |
| Client | Mid-play archive recovery (the playback status listener in `usePineStore`) can resume a stream after the listener paused from the lock screen, CarPlay or a headset: those pauses reach the player, not the store, so a recovery started before them still loads and plays the archived copy. An in-app Pause cancels it. |
| Client | CarPlay shows no message when an archive play is refused for payment. |
| Client | A backup restore rechecks the local wallet's live balance just before it adopts the backup key. Today it checks once before the server check, so a purchase or top-up that credits the local key meanwhile is still replaced by a verified backup key. |
| Client | The Archive show menu captures the wallet when it opens. Today an action chosen after a key change runs under the new key. |
| Client | The cached Archive list (`NotesStorage.saveArchivedEpisodes`) goes into OS backups. |
| Client | Two shows whose podcast ids collide after a feed move: a show keeps the id derived from the address it was first subscribed at, so a new show at that old address is refused (`isReusedFeedAddress`), and a restore skips it. The next cloud snapshot then no longer holds the skipped show. Restored playlists keep the id, which is right for a moved show and wrong for a different show at the old address. The real fix is an id migration for moved shows. |
| Client | Same-feed directory rows: rows at one feed address (the loose key) are always merged, whatever their ids, as on main; the first row's values and payment recipients win, even when a later row names another show. A refresh of a show whose RSS has no value block drops its directory recipients when the lookup gets no authoritative answer, until one comes (as on main). A subscription should take payment recipients from its own RSS whenever the RSS has them. |
| Client | Directory merges can depend on source order: when the kept row's own Apple id arrives only after a row at another feed joined it by GUID, rows merged in between were checked against the borrowed Apple id. Main merged by GUID with no Apple id check, so this is no regression. |
| Client | Retention cleanups shield only the current and the loading episode, not Up Next. A queued auto-downloaded episode can lose its file, and then streams, or fails under Wi-Fi Only (round 6 review, Hy4 F1, F2). It predates Continuous Play, for any queue. |
| Client | A lock-screen, CarPlay or headset pause during a load is dropped, and the loaded episode plays (round 6 review, DeepSeek F1). It predates Continuous Play. |
| Client | **Privacy, high priority (separate fix).** The Notes last-resort fallback (`playOrRedownloadFromNote` in `notesService.ts`, episode aged off its feed) opens `note.mediaUrl` in an external app with no private-source check (`isPrivateSourceForSharing`), so a subscriber token in a private feed's media link can reach the browser (round 5 review, Hy4 F1). It predates Continuous Play. Fix: refuse the external open for a private source and say why. |
| Client | A note keyed locally by its audio path (no GUID, or no feed) still cannot follow a changed audio path on its own: a new path is another note, so Retry and backfill keep the old link (never a double charge). The failed note now tells the listener to delete it and capture the episode again if Retry keeps failing (`failedNoteRecaptureHint`); Retry itself is unchanged. |
| Native | NAT-22: the Android OPML intent filter also claims every `text/xml` and `application/xml` file. A narrower filter can hide OPML files in some file managers; needs an Android device check. |
| Native | NAT-24: every play, pause or speed change rebuilds all CarPlay lists. Needs a head unit to see whether scroll position resets. |
| Native | NAT-25: the Now Playing template can be pushed twice (native tap handler and JS `showNowPlaying`). Needs a head unit. |
| Backend | Archive billing: shared-price accuracy under races. A new link racing a grace recovery, or a grace recovery rolled back by a failed wallet commit, can bill one period at the wrong rate. |
| Backend | Archive billing: an ownerless catalog left after a failed first link (B28) is no longer cleaned up by an unlisted holder's removal. |
| Backend | Archive billing: a playback link signed from a reconcile snapshot that bucket deletions have since made old. |
| Backend | Archive billing: catalog loss and stray-owner cleanup need an operator check (see the "catalog damaged" and stray-owner logs). |
| Backend | Archive billing: a d64c346 expiry interrupted between the catalog removal and the wallet write, followed by the upgrade and a top-up before the first sweep, can renew and charge for an episode whose audio was already deleted. |
| Backend | Archive billing: a renewal that spends the balance during an upload, together with a one-off EIO in the cleanup catalog read, can leave the fresh upload in the bucket unowned (needs a persisted cleanup request). |
| Backend | Archive billing: a bulk expiry does quadratic work on the event loop. |
| Backend | Archive billing: items still in the old 30-day grace can renew a few hours past one full period once at migration; those hours are free. |
| Backend | Archive billing: the price uses floating point, so some sizes round up by 1 micro (17 MB at 30,000 micros/GB gives 511, not 510). An exact integer formula needs BigInt at high rates. |
| Backend | Archive billing: the store route's 1-micro credit gate answers 402 with requiredMicros 1 for an empty wallet, not the episode's real price (as before). |
| Backend | Archive billing: the store route reconciles before its private-feed 400; the 402 ARCHIVE_PAYMENT_DUE body has no USD fields; a held item whose stored object key is another episode's gets 200. |
| Backend | Archive billing: a full cache disk can leave an untracked upload, and a lost bucket PUT acknowledgment can leave an object no catalog takes. |
| Backend | Notes: Super Search and Notes job hold estimates ignore transcript tokens and prompt-cache misses, so a hold can be low. |
| Backend | Notes: a settlement error after the note is stored leaves the hold to its expiry. |
| Client | gPodder and Pear subscription changes share no clock; a Pear re-subscription can leave an older queued gPodder removal. |
| Client | Notes: a fallback note keyed by its audio link keeps the old `mediaUrl` when the link changes. |
| Client | A video episode replaced in its feed does not resume at the old position. |
| Client | The retention shield can delete an episode that Up Next or the Unplayed fallback will play next. |
| Client | A lock-screen pause during a load can be lost. |
| Client | A cloud restore that joins an in-flight subscribe of the same feed can queue a second initial download. |
| Client | A second restore after an offline restore can trigger the first-refresh downloads before its own settings and played states apply. |
| Client | A directory search cross-feed GUID merge can keep another feed in a row's alternate feeds when the kept feed's own Apple id arrives later. |
| Client | A second feed move of a show during a restore can queue a skipped show's progress under the intermediate address. |
| Client | A restore whose backup lists a different show at another spelling of the moved show's new address can still move the skipped show's states. |
| Client | A restore skips show A because it moved to Y. If the listener then unsubscribes from A during the restore and later subscribes to a different show at Y, that show can receive A's states. |
| Client | A failed feed URL patch can keep the old directory alias. Malformed saved aliases can slow the Add tab. |
| Client | A feed move drops a saved GUID that equals the old address's derived UUID, even when it is the show's real Podcasting 2.0 GUID; a mirror-feed row can then read "+ Add". The cross-host identity guard ignores the port. |
| Client | A transient failure of the second SQLite feed check after a successful fetch is treated as a fetch failure, so the restore installs the backup record (old Zap recipients, no episodes). |
| Client | A backup with two records for the same old feed, one without an id and one with the moved show's id, decides by record order. |
| Client | The pending-state key joins feed and GUID with "::", so a contrived feed URL ending "::x" plus a GUID can collide with another feed's key. |
| Client | Continuous Play: A Notes clip covering a whole very short episode can have its final periodic progress write store the stale unplayed flag after the threshold mark, when the finish status lands on the 12 s save tick. |
| Client | Continuous Play: An Unplayed fallback episode whose load fails (dead enclosure) is picked again by every Next; remember failed fallback targets so Next moves past them. |
| Client | Continuous Play: A Notes clip that ends at the episode end: if the played threshold mark and the periodic progress write fall on the final statuses, the stale periodic write can save isPlayed=false. The clip-end branch skips the completion write that healed this on base. |
| Client | Continuous Play: A Notes clip ending within 10 s of the episode end, plus one queued pre-pause playing status, can turn the clip's own pause into an external pause. The episode then completes (marked played, Notes capture, advance), as it always did on base. |
| Client | Continuous Play: A completion write that is delayed until after a replay of the same episode can overwrite the replay's saved position. This needs a delayed write, Play Now on the same episode, then a switch. |
| Client | Continuous Play: A Loop Lists wrap to an unplayed episode that is in progress starts it from 0 (`startPositionMs: 0` on every loop step). Same as before Continuous Play. |
| Client | Continuous Play: After a Loop Lists wrap, the Unplayed fallback is not consulted again, so an episode that arrives during the loop waits until a new queue starts. Same as before Continuous Play. |
| Client | Continuous Play: A Loop Lists wrap target sits before the current episode, so a dropped wrap advance (pause during its load) does not shield its file; under Auto-Delete Played = Immediately a played, downloaded wrap target loses its file. |
| Client | Continuous Play: A seek gesture's 45 ms delay can span an advance's commit, so the seek lands on the next episode. Register the gesture's episode when it begins. |
| Client | Continuous Play: An expired duration sleep timer meeting a Playable Downloads refusal shows a sticky error; a Notes clip ending at the episode end with End of Episode armed pauses without immediate audio-session deactivation. |
| Client | Continuous Play: A recovery-key change that cancels an Archive stream request still loading leaves its pending-play slot held, so a library episode that finishes meanwhile yields to it and Continuous Play stops. |
| Client | Continuous Play: A longer Archive length learned after Skip Outro is not written by the background flush (no position change seen). |
| Client | Continuous Play: A dead Archive source reload that resolves after a newer Notes tap (feed refresh in flight) plays the stream and cancels the tap. |
| Client | Continuous Play: A dead-source retry of a restored copy reads the Notes clip when it starts; a scrub during its link fetch clears the clip, but the retry still commits it. |
| Client | Continuous Play: A refused replay made while a manual played mark's database write is still pending moves the saved end to generation 0, so the mark's hold commit no longer matches and a later switch sends the live point. |
| Client | Continuous Play: A Notes clip tapped on an unpaid dead source is refused and clears the generation; Play after a top-up then loads without the clip end. |
| Client | Continuous Play: `playEpisodeClip` paused mid-seek can leave a saved end after heldEnd is gone; a failed Archive play leaves a stale archiveStreamReqId that a later key change matches. |
| Client | Priority levels: With Loop Lists replaying a fully played smart list, an order change during the loop does not reorder the kept entries (the empty evaluation skips the refresh). |
| Client | Priority levels: After the upgrade, a saved session's queue keeps the old priority order until the first play commits the refreshed queue. |
| Client | Priority levels: In a smart list that keeps played entries (Starred), an order change during play can show a played entry next; Next skips it, and Previous then goes to it. |
| Client | Priority levels: Undo of a swipe-delete within 5 s after tapping a later row puts the episode back into the passed history, so it does not play in this pass. |
| Client | Priority levels: When a smart list evaluates empty, the refresh keeps the stored queue; after an order change committed an episode whose download was then deleted, Continuous Play can stream it instead of stopping. |
| Client | Priority levels: Loop Lists can keep a played, now-ineligible stream ahead of the next pick in the committed Up Next (display only; Next skips it). |
| Client | Priority levels: An Unplayed Order or level change made while Continuous Play plays an appended Unplayed snapshot takes effect at the next run-out, not inside the current snapshot. |
| Client | Priority levels: A backup restore during playback that changes Priority Play and show levels refreshes the queue with the old levels; Up Next and CarPlay show the old order until the next play commits it (Next plays the right episode). |
| Client | Priority levels: With Loop Lists, Previous can show a played entry first in Up Next before the queue wraps (Next skips it). |
| Client | `persistBalanceUpdate` (`notesService.ts`) puts a stale response's balance in memory, and stamps `lastSyncedAt` / `lastDepletedAt`, even when it does not save it. Example: an older clip export's `402` that lands after a top-up shows $0 until the next refresh. Fix: drop a superseded response before it changes memory. (1.0.2 review round 2: Astra F7.) |
| Client | A backup restore canceled after a show's transfer but before the show resolves can still subscribe to it: `subscribeToFeed`'s RSS fetch has no cancel hook, and `inFlightSubscribeByUrl` is shared with other callers. Fix: a cancel check after the fetch, before the show is saved. (1.0.2 review round 2: Astra F11.) |
| Client | A superseded Archive fallback link answer can overwrite the new wallet's signed link when the recovery key changes during the load (`rememberArchiveLink` in the load's Archive fallback, `usePineStore.ts`). Fix: check the wallet epoch before the link is kept. (1.0.2 review round 2: Astra F12.) |

## Known limitations

| Area | Limitation |
|---|---|
| Background refresh | iOS BGTaskScheduler and Android WorkManager decide when tasks run. Refresh on app foreground covers missed runs. |
| Pear sync | Both devices must be online at the same time. There is no relay or offline mailbox. Merges use wall-clock revisions. Only the newest 2500 touched episode records sync. A feed move (`itunes:new-feed-url`) is not followed while Pear is on. |
| Video | Smart Speed and the JS Voice Boost fallback run on the audio backend only. |
| HLS | `.m3u8` episodes stream only; `downloadEpisodeMedia` refuses them. |
| Speed | Audio is capped at 2.0x (`AUDIO_MAX_SPEED`), video at 3.0x. |
| Volume | Volume Adjustment offers -3 to 0 only; native output cannot go above 1.0. |
| Android Voice Boost | Attaches only to the playing player's audio session. Without a known session, or after an attach failure, the JS leveler runs instead. |
| CarPlay | iOS only. Not visible in the car until the entitlement is enabled. |
| Priority levels | Update every device. Reordering shows on an older version resets their priority levels to Normal (ADR-042). |
| iPhone Duo | Layouts follow the window and its side insets (ADR-022) and were checked in the Duo simulator; the fold (reserved regions) is not handled, and nothing has run on a real iPhone Duo yet. |
| Notes & Transcripts | Needs a reachable notes-server (`EXPO_PUBLIC_NOTES_API_URL`, default `https://spruceapp.fm/api/notes`). Without it there are no new notes, transcripts, ad timestamps or archive actions. Existing notes stay on the device. |
| Discovery without a key | Podcast Index search and chart data go through the notes-server proxy. If the proxy is down, search uses Apple and fyyd, and Top Podcasts fills rows from iTunes Lookup and Apple's chart entries. When no source answers, the Add tab shows "Couldn't load charts" with Retry. |
| Swipe Delete Undo | With Device Sync or gPodder on, Undo of a swipe Delete stamps a new revision (`restoreDismissSnapshot`) so the swipe's synced played state cannot win the next sync. Any revision counts as a listener touch, so an untouched back-catalogue episode then shows as unplayed. A fix needs a separate listener-touch marker in the episode model, SQLite and the Pear snapshot. |
| Search | Super Search needs the `POST /api/notes/search/expand` route deployed; until then search is local only. The Add tab remembers directory rows for offline search for the app session only. Archive search does not use Super Search yet (`searchArchiveWithSuperSearch` is ready; see [modules/search.md](modules/search.md)). |

## Legacy and unreachable code

- **Private infrastructure is git-ignored.** `.gitignore` lists `website/` and `notes-server/`. A public clone has no server code, and `npm test` does not run notes-server tests. Deployment facts in the repo: Caddy serves `spruceapp.fm` from `/var/www/pinepod.fm` and proxies `/api/notes/*` to `127.0.0.1:3848`; `pinepod.fm` and `www.*` redirect to `spruceapp.fm`; `deploy.sh` deploys over SSH as a non-root sudo user. See [modules/backend.md](modules/backend.md).

## Tech debt

| Item | Detail |
|---|---|
| File size | `/Users/Dan/AGENTS.md` asks for files under 300 lines. `src/store/usePineStore.ts` has about 7,120 lines, `notesModel.ts` about 5,300, `player.tsx` about 3,230, `notesService.ts` about 2,560, `notes-server/server.mjs` about 4,390, `notesStorage.ts` about 760 (its schema, migrations and rows moved to `notesSchema.ts` and `noteRows.ts`), `appStoreService.ts` about 320. `noteCapture.ts` was split into `noteCapture.ts`, `captureKeys.ts`, `captureArchiveMatch.ts` and `storedNoteCapture.ts`, each under 300. The store mixes library, playback, downloads, sync and backup; the audit moved rule decisions out into pure modules, but the orchestration is still one file. |
| Magic numbers | Inline timing values in the store: Pear push debounce 900 ms, position write every 3500 ms, notes capture after 120 000 ms. CarPlay library debounce 180 ms. |
| Untested runtime | No automated tests for `usePineStore`, `audioController`, `downloadManager`, `database`, `secureSecrets`, `cloudBackup`, `notesService` (its server step, `captureServerStep.ts`, is tested), the `notesStorage` glue (expo-sqlite, SecureStore, files; its schema, migrations and rows are tested on `node:sqlite`), `pearSyncClient`, `carplayBridge`, or the Swift and Kotlin modules. The patch scripts and `withCarPlay` have tests; `workers/pear-sync.js` is covered only by the server-side `providers.test.mjs`. |
| Test script | `npm test` lists sixteen test files by hand. A new TypeScript test file needs an edit to `package.json` and `tsconfig.test.json`. |
| expo-audio patch | Anchored edits fail the install when an `expo-audio` update changes an anchor. An upgrade needs new anchors and, to upgrade older markers, a new vendored pristine `AudioTapProcessor.m`. |
| Stale comments | `add.tsx` has a comment "Active Directory Badge" but renders only the filter chips. |
| Podcast Index key path | The settings UI for a user Podcast Index key was removed, but `savePodcastIndexCredentials`, `clearPodcastIndexCredentials`, `SecureSecrets.setPodcastIndexCredentials` and `testPodcastIndexCredentials` remain, and the store still reads stored credentials before the build-time key. |
| Naming | Package name `pine`, `Pine*` identifiers and `pine_*` file names predate the Spruce brand. Download requests send `PinePodcastPlayer/1.0`; feed and directory requests send `SprucePodcastPlayer/1.0`. Renaming files on disk needs a migration. |
| Lint | `eslint.config.js` exists. `npx expo lint` has a baseline of 42 errors and 57 warnings (2026-12-04), mostly `react/no-unescaped-entities`, the React Compiler rules (`react-hooks/set-state-in-effect`, `react-hooks/refs`) and `@typescript-eslint/array-type` warnings. New code should add none. |
