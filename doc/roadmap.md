# Roadmap

## Current state

- Version 1.0.0 (`app.json` `version`, `CHANGELOG.md` entry dated 2026-12-02). Bundle id and package `com.spruceapp.player`.
- Expo SDK 58, React Native 0.88, React 19.3, TypeScript 6.0 (`package.json`).
- Shipped features: subscriptions and adaptive background refresh, audio and video playback, Smart Speed, Voice Boost, Smart Skip, chapters, smart and manual playlists, downloads with retention rules, discovery (search, Top Podcasts, Browse by Category), Notes & Transcripts with Lightning credits, Archive Mode with an Archive view, Value-for-Value zaps, Pear P2P sync, optional gPodder/Nextcloud sync, OS cloud backup, Siri Shortcuts deep links, Apple CarPlay Audio, appearance themes.
- **Pricing.** The app is free on every store. Only Notes & Transcripts credits and Archive Mode charge. The one-time Zapstore unlock was removed (ADR-021).
- **Audit of 2026-12-04.** A multi-model review of the UI, engine, backend and native code ([decisions.md](decisions.md), ADR-008). Confirmed findings were fixed. Most rules moved into pure, tested modules (see [architecture.md](architecture.md)). Nine product decisions became ADR-011 to ADR-019. Tests: `npm test` 422 passing (100 suites), notes-server 109 passing (26 suites).

## Planned work

### 1.0.1 (agreed with the owner on 2026-12-09)

Found while testing the 1.0.0 TestFlight build:

- **Swipe to unsubscribe.** On the Podcasts tab, the swipe shows one red **Unsubscribe** button for every show (full swipe allowed), with the existing confirmation. It removes the show and its downloads. **Delete Downloads** leaves the swipe; the show screen keeps **Delete All Downloads**. Today the swipe only deletes downloads, and only for shows that have some.
- **Custom playback speeds.** One speed picker (slider, − and + in 0.05x steps, one-tap presets) for Settings → Playback Speed, a show's Playback Speed Override (with **Use Global**), and the player. Audio stays 0.5x–2x (expo-audio's ceiling), video up to 3x. Today Settings and show settings offer only fixed presets.
- **Speed sheet fits.** The player's speed sheet clips its last row on a 6.3-inch iPhone. Move the **this show only** switch under the speed presets, show and flash the scroll bar, and fit the sheet without scrolling on that size.
- **Credits bar.** The Notes tab shows the balance bar only at $1.00 or less, or with no credits.
- **Credits & Spending page.** Reached from the Notes tab gear and More. Balance and **Add Credits**; Notes spending by month from each note's stored cost (tap a month for each episode); Archive's monthly cost, size and next renewal; top-ups saved on the device from 1.0.1. Built on the device only: the server keeps no charge history (privacy). Check whether paid "Ask Your Notes" answers return their cost to the app.
- **No "Obsidian" in the app.** Notes are plain Markdown: the note screen keeps one **Share** button (the iOS share sheet with the `.md` file, where Obsidian, Files and Notes appear) and **Copy**; the **Obsidian** button and its `obsidian://new` link go, and so does `obsidian` in `LSApplicationQueriesSchemes`. Also reword the Notes tab "Obsidian Export Ready" alert and "Obsidian-ready .md files" copy, the Charcoal Dark theme subtitle ("obsidian surfaces"), and the website's "export to Obsidian".
- **Zap payment check.** "Did the payment go through?" offers **Done** and **Try Again** (today **Mark Paid** and **Try Again**).
- **Wallet buttons** (research of 2026-12-09, wallets' own source where open). Fix Phoenix: it strips `phoenix:` and parses the rest, so today's `phoenix:pay?invoice=<inv>` fails; use `phoenix:lightning:<inv>` (checked in ACINQ/phoenix `SceneDelegate.handleExternalURL`). Add Muun `muun:<inv>`, Glow (Breez, Spark) `glow:<inv>` and Blink `blink://<inv>`, plus their schemes in `LSApplicationQueriesSchemes` (at most 25 entries for apps linked on iOS 27). Remove Primal (its iOS app has no URL route that takes an invoice; reach it through NWC) and Breez (the legacy app is gone from the App Store; Breez on iOS is now Glow). Wallet of Satoshi `walletofsatoshi:lightning:<inv>` and Strike are confirmed only by other apps' code: test both on a device. "Spark" is a protocol, not an app; Wallet of Satoshi, Glow, Primal and Blink run on it. Bare `lightning:` opens an undefined wallet when several are installed, so it stays the fallback.
- **Keysend zaps and amounts.** None of Phoenix, Muun, Glow, Wallet of Satoshi, Blink, Alby Go, Primal or Strike can send keysend from a link. For a show that lists only keysend recipients, say plainly that it needs Zeus or a wallet connected through NWC that supports keysend. A keysend link cannot carry an amount, message or TLV record: ZEUS's `handleAnything` opens Send with only the pubkey, and rejects `lightning:<pubkey>?amount=`. Show the amount to enter before Spruce switches to the wallet, not only as a flash during the switch.

**Release 1.0.1 on all three stores** (owner, 2026-12-09): App Store, Android APK on GitHub releases, and Zapstore.

- The live Android build is `v1.0.0` (GitHub release of 2026-12-05, `spruce-1.0.0-arm64-v8a.apk`, `versionCode` 1). It predates the App Store work (82b5e24, 1dce483, f44f6c5), so 1.0.1 brings those cross-platform fixes to Android too (private notes, refunds handling, release hardening).
- Bump `version` to 1.0.1, `android.versionCode` to 2, and reset `ios.buildNumber` to 1. Add a `CHANGELOG.md` 1.0.1 entry (Zapstore reads its release notes from it).
- Each 1.0.1 feature must work on Android: the notes editor library, the notes folders and file layout, swipe actions, the speed picker, the Credits & Spending page (Lightning top-ups only; StoreKit stays iOS-only).
- The wallet list lives in three places: `LIGHTNING_WALLETS` (`value4value.ts`), iOS `LSApplicationQueriesSchemes` (`app.json`) and Android package-visibility queries (`APP_QUERY_SCHEMES` in `plugins/withCloudBackup.js`). Change all three together, ideally from one list. Android's `lightning:` chooser lets the user pick the wallet, so only iOS needs the named buttons to pick one.
- `zapstore.yaml` copy: drop "Obsidian-ready" and keep Lightning wording (fine on Zapstore; the App Store copy stays free of it).
- Build the arm64 release APK, sign it with the Spruce release key (see setup notes; never print the password), publish GitHub release `v1.0.1`, then `zsp publish` with the Spruce Nostr key (never print the nsec).
- Test on a real Android device: wallet hand-off, background playback, notes editor, file sharing.

### Later

- **Nostr Wallet Connect (NIP-47).** Owner request, 2026-12-09. Spruce would pay zaps itself through the user's connected wallet: invoices and keysend with the Boostagram TLV (7629169) and split custom records, amounts filled in, and the result known without asking the user. Keysend is the optional NWC-04 extension (`pay_keysend` with `tlv_records`) since NIP-47 was cut back on 2026-08-01: Alby Hub, Zeus and LNbits support it; Primal and Spark-based wallets do not, so they pay invoice splits only. Pair through the NWC-07 `nostrnwc[+app]://connect?appname&appicon&callback` link (Alby Go, Primal) or a pasted connection string. Open points: the connection secret lives in the Keychain/Keystore and never syncs; the privacy policy and App Privacy answers change; check App Review rules on in-app crypto payments before shipping it in the iOS build.

### Open threads that the code shows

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
| Backend | Smart Skip sampled audio hashes can be poisoned through an attacker-owned feed (needs a full-file hash, v2). |
| Backend | App Store refunds (handled since 2026-12-09, ADR-033, ordered by `signedDate`): the debit stops at the balance, so credit held by a running job can come back; a purchase refunded before any claim and later reversed is claimable, but the app already finished it. |
| Backend | BTCPay invoice metadata matches the wallet by a 16-hex `walletHashPrefix`. A key ground to collide with a victim's prefix could claim that victim's invoice if its id leaked. Top-up markers now use a full owner tag; invoices do not. |
| Backend | Media-only episode keys drop the query string. New private-feed captures use the source-hashed v2 key (ADR-032), and since 2026-12-09 `/queue` and `/archive/store` refuse a v1 feed key of a private feed (`400 PRIVATE_FEED_NEEDS_UPDATE`, ADR-033). Data app 1.0.0 already stored for private feeds still sits under v1 keys anyone can compute; `/lookup` and the `/queue` cache hit serve a cached note by key alone, and 1.0.0's media-only private keys and query-token-only or login-only feeds cannot be told apart. Fix: verify provenance before serving a v1-keyed entry to a new wallet. |
| Backend | An archive catalog entry can lose its owner after a link failure (needs a catalog sweep). |
| Backend | Feed verification reads markup without an XML parser (review of 2026-12-09; unchanged by ADR-035, the whole-document parser behaves the same): `<item>`, `<guid>` and enclosure tags inside CDATA or comments count as live markup; `</item >` (white space before `>`) is not an end tag; a `>` or `/>` inside a quoted attribute of a start tag cuts the tag there; Atom `<source>` children count as the entry's own `<id>`/`<link>`; CDATA guids have entities expanded. Each lets a feed's own content pair a guid with a media URL a real XML parser would not, so only the feed's publisher (who can list any media anyway) or text a host embeds in show notes can use it. Fix with CDATA/comment-aware scanning and depth-aware entry fields. |
| Backend | `/archive/store` has no per-wallet concurrency limit: one funded wallet can hold both upload slots with slow media (300 s download timeout) or all 8 feed-check slots with slow feeds (15 s each), so other listeners get `ARCHIVE_BUSY`. Add a per-wallet cap (1–2) for uploads and feed checks together. |
| Backend | Two concurrent archive uploads can both pass the affordability check (wasted upload, no money lost). |
| Backend | `text/plain` transcripts are not checked for a plausible length. Follower charge tokens are trimmed at 1000. Ad detection is not chunked past about 110k characters. |
| Client | Queuing a backlog episode does not count as a touch ("Newest only"). |
| Client | The iTunes-id "Added" match on the Add tab lasts only for the session (component state). |
| Client | A Pear peer can move `subscribedAt` forward, which moves the backlog line. |
| Client | Subscriptions added by gPodder and by a full JSON backup restore start their backlog at "now". |
| Client | Session-only archive playback saves no progress across launches. |
| Client | A private note keyed locally by its audio path (no GUID, or no feed) whose audio link changes path keeps its old link, as a new path is another note: Retry and backfill fail until the listener deletes the note and captures the episode again (never a double charge). A note with a feed and GUID now takes such a link after a definite `/lookup` miss (ADR-034). Say in the failed note that deleting and capturing again helps. |
| Native | NAT-22: the Android OPML intent filter also claims every `text/xml` and `application/xml` file. A narrower filter can hide OPML files in some file managers; needs an Android device check. |
| Native | NAT-23: the Smart Speed "adaptive room-noise floor" can never change the threshold (dead code). |
| Native | NAT-24: every play, pause or speed change rebuilds all CarPlay lists. Needs a head unit to see whether scroll position resets. |
| Native | NAT-25: the Now Playing template can be pushed twice (native tap handler and JS `showNowPlaying`). Needs a head unit. |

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
