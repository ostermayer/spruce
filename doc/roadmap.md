# Roadmap

## Current state

- **Versions.** The last release is 1.0.4 (2026-12-16). `app.json` on `main` still says 1.0.4 (iOS build `2`, Android `versionCode` `12`). The next release is 1.0.6. There is no 1.0.5 release: finished work that was planned for 1.0.5 ships in 1.0.6. `release/1.0.6` sets version 1.0.6 with iOS build `14` and Android `versionCode` `14` (build 13 was the first test build). From 1.0.6 on, the iOS build number equals the Android `versionCode`. Bundle id and package `com.spruceapp.player`.
- **Where 1.0.6 is.** The GitHub release `v1.0.6` and Zapstore carry Android build 16 (2027-01-01), which replaces build 13; its source is tag `v1.0.6-vc16`. iOS build 16 is in TestFlight.
- **Where 1.0.4 is.** The GitHub release `v1.0.4` carries the Android APK, build 11. It replaced build 10, which closed at launch. Build 2 for iOS and `versionCode` 12 for Android were prepared on 2026-12-17. The Zapstore release record for 1.0.4 still names build 10 (checked on its relay, 2026-12-22). The repo does not show which iOS version after 1.0.0 (build 4) is live on the App Store (unverified).
- **Platforms.** iOS, the Android APK and Zapstore ship the same version and features together (ADR-036).
- **SDK.** Expo SDK 58, React Native 0.88, React 19.3, TypeScript 6.0 (`package.json`).
- **Released features (up to 1.0.4):** subscriptions and adaptive background refresh, audio and video playback, Smart Speed, Voice Boost, Smart Skip (with manual Skip Ad for possible ads and free ad finding for downloads), custom 0.05x playback speeds, chapters, smart and manual playlists, show priority levels, Continuous Play, downloads with retention rules, swipe-to-unsubscribe, discovery (search, Top Podcasts, Browse by Category), Watch Video with inline YouTube, clip links with a web page, Notes Library (Folders and Tree views), free My Notes editor, Notes & Transcripts with Credits & Spending history, Archive Mode with an Archive view, Value-for-Value zaps with unified Lightning wallet links and keysend amount confirmation, Pear P2P sync, optional gPodder/Nextcloud sync, OS cloud backup, Siri Shortcuts deep links, Apple CarPlay Audio (off until Apple approves the entitlement), appearance themes.
- **Pricing.** The app is free on every store. Only Notes & Transcripts credits and Archive Mode charge. The one-time Zapstore unlock was removed (ADR-021). Store packs keep their face value (ADR-045).
- **Reviews and tests.** Every change passes a multi-model review (ADR-008). Most rules live in pure, tested modules (see [architecture.md](architecture.md)). `npm test` on `main` at 01e2ec5 (2026-12-22): 3,133 passing.

## Release 1.0.6

One release on iOS, the Android APK (GitHub) and Zapstore, on the same day. `release/1.0.6` holds the version, the build numbers, the changelog and the store texts on top of `main` at 2ba441b. It is not merged. Build 13 went to TestFlight first, for the device checks. Build 14 adds Lightning on Google Play installs. The changelog lists every user-facing change.

### Merged on `main`

`main` has local merges that are not pushed. All items below are merged.

- [x] **DAI alignment, the app's half** (ADR-049, [plan](plans/2026-12-16-dai-align.md)). A downloaded file finds the show's own audio, so ad times found on the server's copy are exact in the listener's copy. The real-cuts gate (8 shows on 8 DAI hosts) passed. Streams keep the 1.0.3 length rule. Open follow-ups are under "Next".
- [x] **Full-track DAI alignment and two-tier ad detection** (ADR-051, [plan](plans/2026-12-17-dai-full-track.md)). Tier A is on. It finds ads that only the listener's copy has and offers them as exact Skip Ad buttons. Tier B is built but off (see "Tier B enablement"). The offline real-cuts gate passed on 2026-12-18. It was merged before any check on a physical phone, so that check is a release gate.
- [x] **Chapters inside downloaded and imported MP3 files**, with their pictures (ADR-050). Archive restore and feed refresh keep the right chapters.
- [x] **Chapter lines and chapter title on the scrubber**, a smaller timeline knob on iOS, larger chapter names, and a player that follows the app theme.
- [x] **Show previews** (ADR-054). Search and chart results open the full episode list. Play and Download work without subscribing.
- [x] **Text Size per area** (ADR-053, [modules/text-size.md](modules/text-size.md)).
- [x] **App Icon picker** (ADR-055, [modules/app-icons.md](modules/app-icons.md)). 5 pictures in 6 colors.
- [x] **New-episode alerts on Android when Spruce is closed.** The cold check refreshes feeds, notifies, sets the badge and queues automatic downloads. Transfers and the free ad ask start when the UI opens. Background transfers were dropped after two review rounds.
- [x] **Automatic Notes only for episodes the listener plays**, and fewer repeated requests (ADR-056).
- [x] **Performance quick wins** (ADR-057). Bigger changes are under "Performance: bigger changes".
- [x] **Polish:** the installed version in Settings, the video check when playback starts, one-tap Add with the keyboard open, correct speed ranges in Help, Mark Unplayed keeps the place (ADR-052), free space as the phone shows it, feed videos that start or say why not, and theme and artwork fixes.

### Release gates

1.0.6 does not ship until all of these pass.

- [ ] **DAI full-track check on a real iPhone and a real Android phone** (owner decision, 2026-12-18; ADR-051). Measure real Hermes and native scan time, and battery. The V8 `--jitless` and macOS Swift figures are proxies only. Use a 3-hour MP3 and a 1-hour AAC, and record wall time, memory and battery.
- [ ] **DAI alignment check on the same phones** (ADR-049; planned before merge, still open). Check latency, memory and decoder leaks. Check Android AAC speed against the 3 s budget (about 27 ms per audio second on the emulator). Check the 900 s decode budget against real episodes with long breaks (854 s in the matrix).
- [ ] The device checks below pass on both platforms.
- [ ] `npm run typecheck`, `npm run lint` and `npm test` pass on the final release commit.

### Device checks

Do these on a real iPhone and a real Android phone, with a release build of 1.0.6.

- [ ] **Smart Skip on a new download:** start playing as soon as the download starts, and check that ads are skipped (ADR-046, [plan](plans/2026-12-15-ads-every-download.md)).
- [ ] **Show previews:** preview navigation, saved episodes offline, and Add for a show that already has a download.
- [ ] **Text Size:** 200% All, and 200% for each area, with the largest phone text size. Check the player controls, the tab bar, sheets, and the rich editor's caret while the size changes.
- [ ] **App icons:**
  - iOS: switch, the system alert, reset to default, and the forced failure path. (Simulator screenshots of 2026-12-22 show the picker and a changed icon. The rest is unverified.)
  - Android: switch, one Spruce entry in "Open with" for OPML and `spruce://` links, and icons and badges on real launchers.
  - Text Size 200% with the largest phone text size.
- [ ] **Smoke test, carried over from 1.0.1 (unverified: no record that it was done on physical phones):** wallet hand-off (Wallet of Satoshi, Strike, Phoenix, Muun, Glow, Blink, Zeus keysend), background playback, rich text / Markdown My Notes editor, Markdown file sharing, swipe-to-unsubscribe while playing.
- [ ] **The release build works with the current notes API** (carried over from 1.0.1; unverified for 1.0.6).

The standing device checks are under "Open platform threads".

### Owner actions, in order

1. [ ] Point the Zapstore 1.0.4 release at build 11, or let 1.0.6 replace it. Pushes and server deploys need no separate approval once the multi-model review and all tests pass (owner, 2026-12-22).
2. [ ] Run or approve the device checks above.
3. [x] **Published prices checked (2026-12-22).** `DEFAULT_NOTES_PRICING` matches `/health` for Notes, transcripts and Archive, and `NOMINAL_CREDIT_USD` matches the packs in ADR-045. `searchUsd` differs on purpose: `/health` publishes the most a search can hold at the admission limits, the listener pays the metered cost, and no screen shows the number.
4. [x] Release branch finished and merged (2026-12-26).
5. [x] Store texts updated for 1.0.6 (2026-12-26): `zapstore.yaml`, [app-store-submission.md](app-store-submission.md) (What's New, build number, and App Review notes for the new first player open, GLM F4) and [google-play-submission.md](google-play-submission.md) if Google Play is used.
6. [ ] Build and sign both platforms from the same commit. Check the Bare Kit symbols before the iOS upload ([app-store-submission.md](app-store-submission.md), section 9).
7. [ ] iOS 1.0.6 (13) is in TestFlight (2026-12-26). Submit it to App Review after the device checks. Android 1.0.6 (13) goes to GitHub and Zapstore first, on 2026-12-26 (owner decision, before the checks on physical phones).
8. [ ] **Google Play (unverified).** The console checklist still shows the closed test as open, and nothing in the repo shows an upload. The signed 1.0.1 `.aab` is out of date; any upload needs a new build. This does not hold back 1.0.6.
9. [ ] Clean up after the release: the `release/1.0.6` worktree and old build artifacts (the older worktrees went on 2026-12-26), and the unmerged `feat/dai-alignment` branch that ADR-049 replaced. Keep `feat/battery` (it holds the battery plan) and `fix/shownotes-glued-times` (see "Deferred findings") until that work is done.

## Release 1.0.7, from build 17 (Dan, 2027-01-01)

iOS build 17 and Android versionCode 17, with the same features on the App Store, Google Play, GitHub and Zapstore. Everything below passes review, all tests and an Android emulator check before the build.

- [ ] **Follow the transcript while you listen** (see its section below).
- [ ] **The zap button is orange** in every theme.
- [ ] **The player reopens on the tab you left.** Video stays the first tab only for an episode you have not opened before.
- [ ] **A failed download tries again by itself** when the connection is back, and its row says what is happening.
- [ ] **No Notes yet:** the screen says that automatic Notes start after 2 minutes of playing. Notes and transcripts are never made automatically for episodes nobody plays (ADR-056).
- [ ] **Android streams from hosts that refused it**, such as Buzzsprout.
- [ ] **A stream that cannot play says so**, and the next Play tries again.
- [ ] The privacy fix for restored episodes (item 1 under "Next").

## Planned for 1.0.8: Spruce in 20 languages (Dan, 2026-12-28)

- [ ] **A language setting:** Settings gets a Language row. It follows the phone's language until the listener picks one, and changes the app without a reinstall.
- [ ] **Every app in the top 20 languages:** iPhone, iPad and Android, all in the same release. Dan approved the list on 2027-01-01: English, Chinese (Simplified and Traditional), Hindi, Spanish, French, Bengali, Portuguese (Brazil), Indonesian, Russian, German, Japanese, Vietnamese, Turkish, Korean, Italian, Polish, Dutch, Thai and Swedish.
- [ ] Move all interface text into translation files, with English as the fallback. A test finds text left in the code and keys missing in a language.
- [ ] Plurals, dates, numbers and sizes by language. All 20 read left to right.
- [ ] **The release after 1.0.8: Arabic and Urdu**, with a right-to-left layout for the whole app and the website (Dan, 2027-01-01). The scrubber and the skip buttons keep their direction.
- [ ] Check long translations with large Text Size on small phones, and with VoiceOver and TalkBack.
- [ ] Texts the server sends (errors, notices), notifications, permission prompts, store pages and screenshots.
- [ ] **The website in the same 20 languages (Dan, 2027-01-01):** a language menu on every page changes the site at once, and each language has its own address for search engines. Support comes with it. The English text of Privacy and Terms stays the binding one.
- [ ] **A website highlight that Spruce is fully multilingual.** It goes live together with the release that has the languages, not before.
- [ ] **Show the price before making an MP3 clip (Dan, 2027-01-01):** Share Clip (.mp3) uses credits but starts at once. Show what it costs before the listener is charged. Share Link stays free.
- Notes stay in the show's language unless the listener translates them (see "Translation features").
- **Checking (Dan, 2027-01-01):** one model writes each app and website translation, and a different model checks it against the English text and its context note. Differences are settled before the text ships.

## Google Play: credits by Lightning too (Dan, 2026-12-28)

- [ ] Google Play installs offer Lightning below the Google Play packs, as on iPhone: 1.0.6 build 14 (ADR-037).
- [ ] A store purchase delivered while a new key's own creation request runs is credited to that new key, because the credit waits on the chain behind it. Fix idea: check for deliveries again before the new key is saved, and drop it unused when one came. (Top-up review round 2: DeepSeek F2.)
- [ ] A secure store read that never answers holds the wallet queue and the credit chain until a restart, because the read has no time limit. Fix idea: a time limit that throws `WalletUnreadError`, and drops a late answer. (Top-up review round 2: K3.1 F4.)
- [ ] Open: whether to join Google's alternative billing programs, which ask for enrollment, a choice screen and a report of each such purchase.

## Next (proposed order)

This order is a proposal for the owner. Nothing here is approved for a version yet.

| # | Item | Why at this place |
|---|---|---|
| 1 | Two privacy fixes from "Deferred findings" | Both have high priority. Harden restored copy identifiers and review how private media links open in other apps. |
| 2 | Battery and efficiency pass | It helps every listener, and the 1.0.6 device gate already needs phones and battery measurements. |
| 3 | Smart Speed stage 2 | It completes the fix for clipped words. It also needs an iPhone measurement, and a battery baseline first. |
| 4 | Reuse results across feed changes | It stops repeated cost for the same recording, and automatic chapters can build on it. |
| 5 | More chapter formats | Small, on the device, and no server cost. |
| 6 | Chapters for every episode | It is a clear gain for listeners, but it costs money for each new episode, so it comes after reuse. |
| 7 | "Archive All" for a podcast | It is a large feature that needs an exact cost quote and server limits first. |
| 8 | Nostr Wallet Connect | It has open App Review and privacy questions, and zaps already work through wallet links. |

### Battery and efficiency pass

The plan (`doc/plans/2026-12-14-battery.md`) is only on the branch `feat/battery`. Nothing has been measured yet. ADR-057 changed some of the audited code, so check the audit list against `main` first.

Measure first, on a real iPhone and Android phone (Xcode Instruments Power Profiler / MetricKit; Android Perfetto or Battery Historian), before and after: 60 min background playback with the screen off (download and stream), 30 min with the player screen open, 8 h backgrounded idle with background refresh on, each with Smart Speed and Pear sync on and off, beside Apple Podcasts on the same phone. Then fix what the numbers show. Code audit list: (1) the 500 ms playback status (`AUDIO_UPDATE_INTERVAL_MS`): no React re-renders while backgrounded or the screen is off, position saves at a steady low rate, held-end and Smart Skip rules kept (they use elapsed time, tests pin them); (2) every repeating timer (`podcasts.tsx` sync label, `downloads.tsx` ETA clock, paywall poll and countdown, `downloadManager` stall sweep, notes job polling) runs only while its screen is focused or its work exists; (3) Pear sync: Hyperswarm keepalives suspended while backgrounded, also during background audio, except a short sync window; (4) background refresh and feed fetches use conditional GET (ETag / If-Modified-Since) and skip unchanged feeds; (5) no network polling while backgrounded except the scheduled refresh; (6) video podcasts in the background drop video decoding; (7) store selectors: no screen subscribes to the whole playback state; (8) no console logging in release builds; (9) artwork from the disk cache, never refetched. Target: background playback of a download costs no more battery than Apple Podcasts in the same test, and an idle backgrounded app costs nothing measurable.

### Smart Speed stage 2

Goal, from the 1.0.2 item: overhaul the audio engine and the Smart Speed DSP pipeline so silence trimming never clips speech or degrades audio quality, delivering best-in-class playback fidelity on both iOS and Android. Stage 1 shipped in 1.0.2 (ADR-039). Podcast-time holds, quicker presets and a setting for each show follow in the next build (ADR-063).

- [ ] Listen on an iPhone and an Android phone: first syllables after a pause at 1x and 1.5x (list in [modules/playback.md](modules/playback.md)).

- [ ] Trim pauses in noisy recordings (video calls, cars) without touching a quiet guest. It needs more than the level, so it belongs to stage 2 (ADR-063).
- [ ] Stage 2: native lookahead ([plan](plans/2026-12-12-smart-speed-native.md)), pending the iPhone measurement spike.

### Reuse results across feed changes

A moved feed, a new GUID or different ads should not force a listener to regenerate Notes, transcripts, chapters and ad times for the same recording. Match the content before reusing results and adjust times to the current file. A materially different edit needs new results.

The server's part, for paid Notes and transcripts of the same file, is in review in the private server repo.

### Chapters

- **More chapter formats.** Read MP4 and M4A chapters from Nero `chpl` atoms and QuickTime chapter tracks.
- **Chapters for every episode (Dan, 2026-12-15):** When the publisher gives none, make them, cheapest source first, and stop at the first that answers:
  1. Publisher chapters (Podcasting 2.0 JSON, Podlove) and chapters inside the audio file (ID3 CHAP).
  2. Timestamps in the show notes, also when the host stripped the line breaks.
  3. Timestamps in the description of the episode's video, found by Watch Video (1.0.4), moved onto the audio timeline by the video alignment.
  4. Use automatic chapters if the other sources have none. Adjust the times to the listener’s audio where possible.
  - The Chapters tab marks made chapters as automatic; copy never names a model or vendor. Times snap to sentence starts in the transcript.
  - **Free chapters for downloaded episodes** (2026-12-15). For eligible public feeds, send only the episode identity and the downloaded file’s fingerprint. Exclude private and token feeds. Retry temporary failures later.
  - Status: source 1 is done (JSON and Podlove from the feed; ID3 in downloads and imports, 1.0.6). Source 2 works for lists with line breaks. The Notes view shows run-together lists line by line since 1.0.4, but they still give no chapters (see "Deferred findings", ADR-043). Sources 3 and 4 and the free chapters for downloads are not built.
- **Chapters inside a streamed MP3 (ranged reads):** needs its own design (ad-cut splicing, native buffering, cancellation, resume); 1.0.6 reads downloads and imports only (ADR-050).
- **Chapters inside the audio file, known gaps (review rounds 1 and 2 of `feat/embedded-chapters`, 2026-12-17; ADR-050):**
  - **Smart Skip across a show chapter needs its own design.** Preserve show audio between sponsors across corrected durations (Astra F1), fractional end clamps (F2), exact hash hits (F3), button-only chapters (F4) and overlapping results (F5). Keep the twelfth break without exceeding the segment limit (Astra F9, GLM F2, chapter gaps round 2).
  - Feed chapters (Podlove, JSON) still auto-skip on alternate video, as on main; only ID3 chapters wait for their own file.

### "Archive All" for a podcast

A direct server-side back-catalog archive with an upfront cost quote. Today, Archive Mode only archives episodes that enter the player and get downloaded after the user installs Spruce. "Archive All" lets a listener preserve a show's entire past catalog in perpetuity in one action — from the podcast screen or Archive view — **without downloading those back-catalog episodes to their phone or putting them into Downloads, Unplayed, or the player queue** to trigger archiving. Spruce archives the full feed catalog directly server-side into the user's cloud Archive.

- **Upfront cost preview (mandatory before queuing):** Before queuing any work, inspect the podcast's full RSS/Atom feed (or feed + archive list) and show: (1) how many episodes will be newly archived (skipping already-archived copies) and estimated total size in GB from RSS enclosure byte lengths, calling out any episodes with unknown size; (2) estimated **monthly ongoing storage cost** (accounting for shared vs. solo archived copies and any existing Archive monthly spend), plus **optional Notes & Transcripts backfill cost** if the listener also wants notes/transcripts for the archived back catalog; and (3) an explicit confirmation dialog comparing total estimated cost against current credit balance, offering **Add Credits** when the balance is too low.
- Show costs for shared and individual copies, optional Notes and any usage charges before the listener confirms.
- Let listeners track, pause or cancel the batch without downloading media to the phone or changing played state. Skip existing archive entries and respect private-feed identity (ADR-032).

### Nostr Wallet Connect

NIP-47. Owner request, 2026-12-09. Spruce would pay zaps itself through the user's connected wallet: invoices and keysend with the Boostagram TLV (7629169) and split custom records, amounts filled in, and the result known without asking the user. Keysend is the optional NWC-04 extension (`pay_keysend` with `tlv_records`) since NIP-47 was cut back on 2026-08-01: Alby Hub, Zeus and LNbits support it; Primal and Spark-based wallets do not, so they pay invoice splits only. Pair through the NWC-07 `nostrnwc[+app]://connect?appname&appicon&callback` link (Alby Go, Primal) or a pasted connection string. Open points: the connection secret lives in the Keychain/Keystore and never syncs; the privacy policy and App Privacy answers change; check App Review rules on in-app crypto payments before shipping it in the iOS build.

### Companion & Apple ecosystem apps (Dan, 2026-12-30)

All companion apps and platforms (iPhone, iPad, Android, CarPlay, Apple Watch, and Apple TV) sync library, subscriptions, playlists, priorities, playback positions, played state, and settings together via Spruce's **Pear P2P sync protocol**.

- **CarPlay Audio completion & polish:** `modules/spruce-carplay` and `plugins/withCarPlay.js` already ship the base `CPTemplateApplicationScene` integration (gated behind `com.apple.developer.carplay-audio` until Apple approves the entitlement). Complete and harden CarPlay for launch: avoid rebuilding all templates on every play/pause/speed tick so head-unit scroll position stays intact (NAT-24), prevent double-pushing the Now Playing template (NAT-25), surface a clear CarPlay alert when an Archive play requires payment, keep Up Next/priority order synced cleanly on Pear sync and restore, and verify cold-launch + playback controls on CarPlay Simulator and a real head unit.
- **Apple Watch app (watchOS):** Build a native SwiftUI watchOS companion target (configured cleanly via Expo config plugin, SF Pro typography) synced with Spruce's Pear-synced library via iPhone (`WatchConnectivity` bridge into the Pear sync state — plus direct Pear sync if watchOS runtime constraints allow): Now Playing controls (play/pause, skip intervals, speed, chapter jumps, Smart Speed), browsing Up Next / Unplayed / Downloads, transferring selected episodes for standalone offline Apple Watch playback (with `AVAudioSession` background audio), and feeding playback positions and played state straight back into the Pear sync protocol for every paired device.
- **Apple TV app (tvOS):** Build a tvOS living-room Spruce app designed for Apple TV and the Siri Remote focus engine, joined directly to the listener's **Pear P2P sync** group: full audio and video podcast playback (including chapters and Smart Skip), browsing subscriptions, playlists, and Up Next, real-time Pear sync of library/positions/played state/settings across every device, and a big-screen view for show notes and transcripts.
  - **Zaps on Apple TV (Dan, 2027-01-01):** no wallet runs on a TV, so the screen shows a QR code of the Lightning invoice and the listener scans it with the wallet on their phone. Choose the amount with the remote first. A show that splits a zap between several people needs one invoice each, so show one code at a time with a clear count. The shared clip page already makes these invoices and QR codes: reuse its rules. Show "Sent" only when the payment is confirmed, say so when a recipient gives no proof, and make a new code when one expires.

### Follow the transcript while you listen (Dan, 2027-01-01)

The transcript moves with the audio, line by line.

- It starts when you press Play on an episode's Transcript tab, and when you open the Transcript tab of the episode that is already playing.
- The current line is highlighted and stays in view. Scrolling by hand stops the following; one tap on "Back to now" starts it again. Tapping a line plays from there.
- It follows seeks, speed changes, Smart Speed and Smart Skip. Ads are not in the transcript, so the last line before an ad stays marked while an ad plays.
- Times must fit the listener's own file. When a show puts different ads into each download, use the alignment Spruce already has, and do not follow when the match is not certain.
- Only the lines near the screen are drawn (see "List virtualization"), so long episodes stay smooth and save battery. Nothing runs while the tab is closed or the screen is off.
- VoiceOver and TalkBack do not read each new line aloud. Reduce Motion turns off the smooth scrolling. It works at every Text Size.

### Ad skipping in every language (Dan, 2027-01-01)

Smart Skip should work as well for a podcast in Spanish, Hindi or Japanese as for one in English. It depends on the language spoken in the episode, not on the app's Language setting. It is free, like all ad skipping, and does not need Translation Features.

- [ ] Measure first: a test set of public episodes in the 20 app languages, with the ads marked by people who speak the language. Today's tests are mostly English, so how well other languages work is not known.
- [ ] Find ads, and a show's own promos, by how they are said in each language: sponsor phrases, offer codes, web addresses and the words that lead back to the show.
- [ ] Episodes that mix languages, such as an English ad in a Spanish show.
- [ ] Use what does not depend on words: sound changes, jingles, and audio that differs between downloads.
- [ ] Turn automatic skipping on language by language, when its test passes. Until then, a find that is not certain shows the Skip Ad button. The rule stays: never skip the show itself.
- [ ] Arabic and Urdu follow with their release.

### Translation features: one setting, off by default (Dan, 2027-01-01)

Settings gets a switch named **Translation Features**. It is off until the listener turns it on.

- **Off:** nothing about translating content shows anywhere: no buttons, menu items, prices or hints.
- **On:** two switches appear under it. Each turns on by itself, without the other:
  - **Audio Translation:** spoken audio.
  - **Notes and Transcript Translation:** Notes, transcripts and the episode's show notes.
- **Both switches can be set for the whole app or for one show.** A show's settings have the same menu with On, Off or Same as everywhere else, as Smart Speed has. The show's choice wins. With Translation Features off in the app's settings, the menu is hidden on shows too.
- **Translating all episodes of a show** covers both: the audio, and the Notes and transcript. Only the parts whose switch is on are made and charged. The price shows each part.
- **What costs credits (Dan, 2027-01-01):**
  - Free: the app's own text in every language.
  - Credits: real-time translation of a podcast's audio.
  - Credits: translating a transcript.
  - Credits: translating Notes.
  - Credits: translating the show notes an episode displays.
- **Translate any Notes, transcript or show notes at any time:** choose **Translate** on a ready set of Notes, a transcript or an episode's show notes, old or new, and pick the language. The original is kept, and **Original language** switches back.
- The price shows before the work starts, and turning on the setting alone translates nothing. Only a listener who also turns on translation for a show or for all episodes has it done in the background.
- One translation per recording and language is kept and shared for public episodes, so later listeners do not wait. Private episodes are never shared.
- Turning the setting off hides the features. Translations already made stay on the device and come back when it is on again.
- The app's own **Language** setting (20 languages, 1.0.8) is separate: it is free, always visible, and does not need this setting.

To decide: the price of a text translation, and whether a show's own transcript can be translated and shared.

### Podcasts translated into spoken audio (Dan, 2027-01-01)

Shows only when Translation Features and Audio Translation are on (see above).

Hear an episode in your own language without waiting: the translation is either ready before Play, or made in real time while the episode plays. The listener picks how much is translated:

- **One episode**, from the episode or the player.
- **Selected shows:** each new episode of the show, with its transcript when that switch is on too.
- **All episodes**, with a clear price and a spending limit before it starts.

**Ready before Play (Dan, 2027-01-01).** With all episodes (or a show) turned on, and as long as the listener has credits, Spruce translates new episodes in the background and uses credits for it. The translated audio is ready when the listener presses Play.

- Without enough credits it stops, says so once, and the episode plays in its original language. It goes on when credits are added.
- It never goes over the spending limit.
- It counts from the moment it is turned on: new episodes only, not the whole back catalog.
- An episode that is not ready yet is translated in real time, or plays in its original language.
- An episode another listener already had translated is ready at once.

It is a credits feature: a translation uses the listener's credits, like Notes (Dan, 2027-01-01). While an episode plays, the listener can switch to **Original language** and back at the same place in the show. Switching costs nothing.

One translation is made per recording and language, then shared with every listener of a public episode. The transcript follows along in both languages. Chapters, ad skipping and your place in the show move between the original and the translation.

To decide before any code:

- Price for the listener, shown before the work starts.
- The voices: neutral voices, or voices like the speakers'. The second needs the speakers' permission.
- The right to translate and share a show's audio: whether the show must agree first, and how a show can say no. Get legal advice.
- Private feeds: never shared with other listeners.
- A first test: a few episodes in two or three languages, judged by native speakers.

### Smaller open items (no order yet)

- **Annual in-app store review prompt (Dan, 2026-12-30):** Show the standard native system review popup at most once a year (365-day cooldown persisted locally on the device) on both iOS (StoreKit `requestReview`, via `expo-store-review`) and Android (Google Play In-App Review API on Google Play installs; skip cleanly on non-Play installs such as GitHub APK and Zapstore where Play In-App Review is unavailable). Trigger only at a calm, positive moment after genuine listening engagement (e.g., subscribed listener with completed episodes), never during errors, paywalls, or active scrubbing, and without custom pre-gating that violates App Store or Google Play review policies.
- **Watch Video: prove a show-notes video is this episode's (from 1.0.4 testing, 2026-12-16):** A video only one episode's show notes name can still be a clip of it or another video: Radiolab and Hidden Brain link short clips, The Bulwark Daily and Giggly Squad link other videos. Planned rule, not built yet: a show-notes video counts only when its length is close to the episode's (the server reads it from the channel feed or the video's page), or its captions or chapters match the episode's transcript; otherwise it is no source. Declared sources (alternate, item link, content links, the episode page's own embed) stay as they are. The rule that drops a video the notes of several episodes name shipped in the release after 1.0.4.
- **DAI alignment follow-ups (ADR-049):**
  - The edge scan can take the seam between two decoded tiles for a splice when their clocks differ by almost a whole fingerprint word (0.064 s). With a wrong cue near it, some show can be skipped. Seen only in a simulated decoder, never in a real file (review of ADR-062, 2026-12-31).
  - With an ad library that is there in some sessions and not in others, the failure counts of the two editions replace each other, so a failing full-track run can repeat more than three times. Tier B is off, so this cannot happen today.
  - An ad inserted inside a block (an unsold slot on the server's download) is never skipped, so the server's egress matters. (This is the ADR-049 pass. Since ADR-051, the full-track pass offers a Skip Ad button for ads that only the listener's copy has.)
  - Where the listener's break opens or closes with the server's own ad, the edge words agree to their far end and the skip stops about 1.5 s short (a longer look past the far end could find the splice).
  - A pre-roll or post-roll more than 15 s longer than the server's is the button (3 of 51 real ads).
  - On iOS an MP3 whose sample rate changes mid-file (a stitched file) reads only to the change (AVFoundation), so it does not align.
  - The full-track pass does not see audio replaced by other audio of the same length when it lies between two agreeing minute probes. It counts as show, so an ad there gets no button and hides the feed's sponsor chapter (GLM F1, ADR-062). Finding it needs more decoding.
  - A stretch of show shorter than 1 s between an ad and a second insertion inside the inset can still be skipped.
  - iOS 27 deprecates the `AVAssetReader` calls the reader uses (macOS 27 SDK warns; the iOS build does not yet).
  - The old WIP's variants, Notes pricing for re-edited cuts and `cutDivergent` stay out until data shows a need.
- **Player and Watch Video follow-ups** (from the 1.0.4 build 2 walkthrough and its reviews, 2026-12-17):
  - Pre-existing inline YouTube follow-up: leaving or backgrounding a still-loading inline video can restart a previously paused podcast (`inlineYoutube.ts`, Astra F4 round 1).
  - Track whether an episode GUID came from the feed vs a fallback item link across refreshes so a refreshed link cannot send an old link as a feed GUID (Astra F2; pre-existing on `main`).
  - Decide whether public library episodes playing via an Archive fallback (`usingArchivedMediaForGen`) should also skip automatic video discovery (Astra F3; currently follows `main`'s open-time rule).
  - Bind a scheduled play-time video warm-up to its originating play request/generation so pausing and resuming via CarPlay/remote cannot inherit an earlier in-app warm-up (Astra F4).
  - Retain play-time warm-up opt-in across an initial buffering status before playback settles (Astra F5; open-time discovery still covers it).
  - Protect active-episode shared-video refusals and alignment offsets during cache pruning so unrelated lookups cannot drop them (Astra F7). The cap was 200 entries; since ADR-056 it is 1,000, so this is rarer.
  - Keep fresh alignments over unaligned answers on concurrent Watch Video taps (Astra F8, GLM F1). Unverified: ADR-056 A7 shares identical in-flight requests and keeps a fresh saved alignment when the cache recovers, but the record does not say that this case is closed.
  - Include derived feed-URL Podcasting 2.0 GUIDs in `directoryRowsMatchShow` so concurrent adds of moved-feed search rows deduplicate before subscribing (Astra F10, Neon F3, Carbon F1).
  - Consider opting remaining secondary in-app Play/Resume surfaces (such as Archive library rows, dictation/preview resumes) into play-time video warm-up if needed (GLM F3).
- **A stream that failed to open:** the lists show no error, and a second tap plays the failed item again instead of loading it anew.
- **Loading sign, cases it misses (display only):** on iOS a stall between two status updates sends no status, so no sign shows until the next one; a Play from the lock screen into an empty buffer shows none on return to the app; a late error of the outgoing stream can hide the next episode's sign until its sound starts. Fix the first two by passing on native waiting changes, the third by tying errors to their item. Rarer: a headset Play whose stream stalls before its statuses arrive, an old paused status that arrives after a second Play in a stall, and a start whose first native Play fails and whose retry works also show none. The sign is 15 or 16 pt wide, like the glyph it replaces, so a tap during the wait can move the glyphs beside it by 1 pt; one fixed box for all of them would end that.
- **Pine to Spruce in code names:** Rename leftover "Pine" names from before the name change in comments, docs and code identifiers (`usePineStore`, `usePineNotesStore`, `PINE_TYPOGRAPHY`, "Pine Podcast Player" in comments), on its own branch. Never rename stored names: the Keychain item and Documents key file, SQLite keys, `pine_notes/`, `pine_media/`, `pine_cloud_backup.json`, `pine://imported-media`, and the episode-key prefixes `pine-ep-v`, `pine-guid-v`, `pine-src-v` that the app and server share. Renaming those needs a migration on every phone and breaks caches, Archive links and shared copies. Server ops names (`pine-notes` service, `/etc/pine-notes.env`, `/var/lib/pine-notes`) stay too.
- **Keep prices consistent.** Keep `DEFAULT_NOTES_PRICING` and `NotesPaywallModal.tsx` consistent with the public prices returned by `/health`. The app uses these fallbacks before it receives a response.
- **v2 store packs.** The [proposal](plans/2026-12-14-v2-packs.md) stays deferred. The existing pack credit amounts stay (ADR-045).
- **Tier B ad library**, **bigger performance changes** and **deferred findings** have their own sections below.

## Shipped

Details are in [CHANGELOG.md](../CHANGELOG.md) and [decisions.md](decisions.md).

- **1.0.4 (2026-12-16):** Watch Video and inline YouTube (ADR-048), free ad finding for downloads (ADR-046), clip links with a web page and Zap, public shows with private-looking feed addresses (ADR-047), run-together show notes (ADR-043). Android build 11 fixed a crash at launch.
- **1.0.3 (2026-12-16):** the Smart Skip length rule for shows with per-listener ads, current fallback prices, face-value store packs (ADR-045), swipes that never tap (ADR-044), Archive action rows without arrows.
- **1.0.2 (2026-12-14):** Smart Speed stage 1 (ADR-039), Continuous Play from a show (ADR-041), priority levels (ADR-042), Google Play Billing (ADR-037), the player's top bar, the 7-day Archive grace period.
- **1.0.1 (2026-12-10):** Notes Library, My Notes, the 0.05x speed picker, Credits & Spending, the manual Skip Ad button, swipe to unsubscribe, the unified Lightning wallet list.
- **1.0.0 (2026-12-04):** the first release.

## Open platform threads

- **CarPlay entitlement.** `plugins/withCarPlay.js` adds `com.apple.developer.carplay-audio` only when `enableEntitlement` is true or `SPRUCE_ENABLE_CARPLAY_ENTITLEMENT=1`. `app.json` sets it to `false` until Apple approves the request. **On hold (Dan, 2027-01-01): nothing was sent to Apple yet, and no release is planned.** Until then, the website, the store texts and the guides do not name CarPlay.
- **iOS App Store.** 1.0.0 (build 4) is live ([app-store-submission.md](app-store-submission.md), section 9). iOS runs Bare Kit on V8, because Apple refused build 1 for private JavaScriptCore symbols (ADR-028). iOS sells credits through StoreKit 2 consumables as well as Lightning (ADR-029). France waits for its encryption declaration (ADR-030).
- **Play Billing.** Built in 1.0.2: installs from Google Play buy credits through Google Play Billing, or by Lightning from 1.0.6 build 14, and other Android installs use Lightning (ADR-037). The Play Console steps in [google-play-submission.md](google-play-submission.md) are still open.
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
| Sync | Should gPodder and Nextcloud include private subscriptions and their listening history by default, or let listeners choose which feeds to sync? |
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

## Deferred findings

| Area | Item |
|---|---|
| Client | Ad times asked for once more (ADR-061), final check (Carbon F2, MEDIUM): a final with the same anchors as before but other possible ads or another measured length reuses the download's stored anchor alignment, because that row keeps no `timeline_digest`. The confirmed ads are the same. Fixing it needs a schema column. |
| Notes | Coordinate Markdown replacement with other apps and sync providers so an edit made during export survives. |
| Client / Backend | LLM Caching & Model-Cost Audit open items (deferred beyond Round 1 ADR-056; require paid eval or owner decision): (1) feed-move (`adoptMovedFeedUrl`) local note fallback by `episodeId`/`(podcastId, episodeGuid)` and cross-scheme `http://`/`https://` key lookup (audit #3 / #5); (2) persistent search caches, Super Search typing debounce tuning, and Add-tab directory expansion gating when direct results are abundant (audit #7 / #16); (3) Pear P2P sync and manual JSON backup support for `episode_notes`, `ad_timestamps_cache`, and `video_align_cache_v2` (audit #13); (4) moving `video_align_cache_v2`, `video_show_offsets_v1`, and `video_show_miss_v1` out of non-backed-up `pine_podcasts.db` into OS-backed-up `pine_notes.db` (audit #11 follow-up); (5) prompt-text and model-eval caching optimizations (audit #8 prompt parts, #15, #16). |
| Client | Persisted ad-free finals, persisted ad-ask holds, and `ensureAdTimestampsForEpisode` early returns (removed from ADR-056 A3, needs its own design; review round 1: Astra F6, F7, F8, F9, F10, F11; DeepSeek F3): source-provenance isolation between private-note and public episode ad finals, consistent memory/SQLite clearing on empty finals, provisional vs authoritative ad-final revalidation, duration provenance on legacy migrated rows, honoring explicit server `retryAfterSec` on `too_long`, non-blocking concurrent hash + free lookup on cold downloaded playback, and rejecting unreadable `ad_segments_json` rows from ad-free verdicts. |
| Client | Notes AI Search AbortSignal plumbing, local-day `nowIso`, and RAM `/search-expand` LRU (removed from ADR-056 A4, needs its own design; review round 1: Astra F3, F4, F12 Notes expand cache, F15; GLM F1; DeepSeek F2, F4): wallet-generation scoping and clearing across all key restore/adoption/disconnect paths so one key's cached result or 402 balance never leaks to another, decoupling UI cancellation from accepted paid request settlement and scheduler retry accounting, synchronous removal of aborted in-flight entries, and DST-safe midnight timezone offset calculation. |
| Client | Shorter `/search-rerank` excerpts omitting duplicated summary/highlights (removed from ADR-056 A5, needs its own design; review round 1: Astra F2): must enforce private-source exclusion/privacy boundaries before changing excerpt budgeting so private subscriber metadata (`peopleAndOrgs` / `booksAndTools`) cannot gain additional remote exposure. |
| Client | Player scrubber knob (knob review round 2, Astra F1 and GLM F1, MEDIUM): on iOS a fast drag (above about 500 pt/s) can paint a chapter line over the 12 pt dot for one or two frames, because the native knob moves before the next React render moves the hidden range (`knobHideRadius` gives 16 pt while dragging, `chapterMarkers.ts`). A fixed clearance cannot bound the lag. Fix: hide lines next to the knob natively (in the slider) or with a UI-thread mask driven by the native thumb position; hiding every line while dragging was rejected, as the lines are what a listener aims at. |
| Client | Show preview round 2, Astra F10 (MEDIUM). Manual Add can join an in-flight Pear Add for the same feed and miss the local login or sync delta. Reconcile differing options after the shared request completes. |
| Client | Show preview round 2, Astra F11 (MEDIUM). A failed subscription transaction after a successful Keychain write can leave the supplied login behind. Roll back only the failed attempt’s write while protecting newer edits. |
| Client | Inline YouTube progress commits on non-playing reports (review round 3, Carbon F1, HIGH; predates `fix/play-touches-backlog` on main): `showInlineVideoPosition` (`usePineStore.ts:9092`) calls `commitCurrentPositionToEpisodesList` (writing `positionMs` and `updatedAt`) even on refused covered starts, paused reports, and pre-roll synthetic seeks when `inline.isMainPlaying()` is false, which can move an untouched back-catalogue episode into Unplayed without updating the badge and stamp a Pear-exported revision. Fix: gate the periodic commit in `showInlineVideoPosition` on `inline?.isMainPlaying()`, and in `inlineYoutube.ts` do not mark `playing`/`started` or emit `showAudioPosition` when `YT_STATE.PLAYING` is refused while `visibility !== 'visible'`. |
| Client | Play-start backlog touch (review round 2 Astra F1, round 3 DeepSeek F1, MEDIUM): a delayed audio status from the previous item stamped with the new generation (`audioController.ts`) can touch an untouched incoming episode — either loaded paused at 0 before its stream error or switched while playing — when outgoing statuses pass `isStaleAudioStatus`. Fix: associate native audio status events with their originating media item or cross-check against the live player before touching. |
| Client | Play-start backlog touch (review round 2 Astra F5, round 3 DeepSeek F3, LOW): with sync off, swipe-Delete of an untouched back-catalogue episode followed by starting playback and tapping Undo after playback advances restores revision 0 while `touchedPlaybackGen` was already consumed when `isPlayed` was true, leaving the playing episode out of Unplayed until pause or the 12 s save. Fix: re-apply the local touch on Undo when restoring an unplayed episode with confirmed playback in the active generation. |
| Client | App icon badge sequencing (review round 2 DeepSeek F1, round 3 DeepSeek F2, LOW): in `setAppBadgeCount` (`backgroundTask.ts`), a queued clear-to-zero badge write can be skipped when a newer positive-count request bumps `badgeRequestSeq` and then its `getPermissionsAsync()` check throws or returns not-granted, leaving the old non-zero badge on screen. Fix: let an older clear-to-zero run or re-issue the latest count when a newer permission check fails. |
| Client | Mark Unplayed final check (Carbon F1, HIGH by the review; predates the change on main): Mark Unplayed while YouTube plays inline hands the video's place back to the podcast with an unawaited seek, then a reset seeks to 0. A status from the first seek that arrives after the reset can put the live place back near the end. main does the same on every Mark Unplayed; the keep-place change narrows it to near-end resets. Fix: when the reset applies, stop the inline video without handing its place back, and ignore statuses older than the reset seek. |
| Client | Mark Played / Mark Unplayed late gPodder actions (fix/1.0.6-polish review round 1: Astra F1, DeepSeek F1; round 2: Astra F2, Neon F2, Carbon F1, Carbon F3, DeepSeek F3; predates the branch on main): `setEpisodePlayed` changes the row at once but queues its gPodder action, releases the mark hold (`releaseGPodderMark`) and sets the holds (`gpodderMarkHold.commit`, `holdSavedEnd`) only after its SQLite write. A second, opposite mark of the same episode made during that write (a quick second tap, Mark Played & Play Next), or a sync or restore landing in it, can have its newer actions replaced by the older mark's late `play`/`new` (same `sync_play_<id>` id), or lose its hold; a kept place queued before the write (the live path, and the check box's given-back place) can outlive a newer sync. Peers can then disagree with the phone. Round 1 tried an `isPlayed` check (`markOvertaken`); round 2 showed it incomplete, so it was cut. Fix: a per-episode mark revision taken before the first await, and every late side effect (action, hold, release, saved end) applied only while that revision still owns the episode. |
| Client | Bulk Mark Unplayed after its seek (fix/1.0.6-polish round 2, DeepSeek F1; predates the branch on main): `batchMarkEpisodesPlayed` takes `now` before awaiting the current episode's reset seek and then re-applies the edit to the latest list with that older `now`, so a sync or restore that landed during the seek is overwritten locally with an older revision, and the next Pear merge can put the peer's newer state back. Fix: a fresh `Date.now()` after the seek, and skip rows whose revision is newer than the edit. |
| Client | Mark Unplayed final check (Carbon F2, MEDIUM, rare): a pause and a Mark Unplayed that keeps the place, in the same UTC second, at the same whole-second place, while the pause's gPodder upload is in flight, give two identical `play` actions; the upload's acknowledgement deletes the newer one and leaves a lone `new`, so peers reset to 0. Fix: a local queue revision on each outbox row, so an acknowledgement never deletes a row queued after the upload began. |
| Client | Android cold alerts (v3 round 2, Astra F1, Carbon F3). Opening the UI, hitting the deadline or losing the worker between reserving an alert and scheduling it can lose that alert. Spruce keeps the reservation to prevent duplicate delivery. |
| Client | Archive alerts (v3 round 2, Astra F4, Carbon F6, DeepSeek F2). A cold check can announce an episode downloaded back before its feed moved from HTTP to HTTPS. Match restored copies across feed address changes. |
| Client | Archive alerts (v3 round 2, Astra F3, Carbon F6). A restored copy in Imported Media can be announced again when the original show relists it. Check imported archive keys too. |
| Client | Archive alerts (v3 round 2, GLM F4). A legacy audio-only archive key can hide a genuinely new episode when a publisher reuses one query-free media URL. Distinguish publisher GUIDs in that case. |
| Client | Private feeds in Notes and Archive (text review, 2026-12-28, Astra F2, F3, F8-F10): AI-Enhanced Search still sends excerpts of private notes made before Skip Private Feeds went on; the first-capture price uses a transcript link that a private capture never sends, so it can quote too little; backfill quotes and bulk Archive count episodes the switch then refuses; a subscriber feed with a plain address is not recognized as private. |
| Client | Private feeds (cold refresh review, Astra F1). Review cross-host redirects for every feed refresh. Keep credentials and subscriber-specific conditional headers on the original HTTPS origin. |
| Client | Wi-Fi Only (cold refresh review, Astra F2). Feed refresh checks connectivity before dispatch. Bind requests and redirects to an eligible network or cancel on handoff so a switch to cellular cannot carry the transfer. |
| Client | Google Play gating is decided at run time from the installer (ADR-037). A build installed without the Play installer (a pre-launch test device, `adb`, `bundletool`) hides Google Play Billing and shows only Lightning, and `isInstalledFromPlayStore()` returns `false` if `reactContext` is not ready when `notesService.ts` loads. Fix: a build-time distribution flag for the Play `.aab`, and no memoized `false` before the context exists. (1.0.2 audit F2.) |
| Client | `normalizeCreditTopupMethod` (`spending.ts`) maps an unknown stored method to `'lightning'`, so Credits & Spending can label a top-up "Lightning" on iOS or a Google Play install. Fix: a neutral label for unknown methods. (1.0.2 audit F7.) |
| Client | A stale gPodder removal unsubscribes a show the listener subscribed to again later, and writes a fresh Pear tombstone. The removal path predates ADR-040. |
| Backend | Check the app’s behavior when billing, Archive or public feed verification is temporarily unavailable. |
| Client | Harden restored copy identifiers after 1.0.6 (high priority). Give all restored copies opaque episode IDs, GUIDs and transfer filenames. Keep the Archive lookup in a device-only SQLite table. Migrate existing copies without losing downloads, playback position, bookmarks, playlists, Notes matching or Archive recovery. Exclude restored copies from Pear sync, Cloud Backup and manual backups. |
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
| Client | A note recorded public stays private once it is saved while its show has a login (privacy round 2, GLM F1). If the login is removed later and the server job has expired, Retry uses the private key and can charge again. The mark is deliberate: without it, later exports of a removed show could carry a login feed's address. A fix must keep that protection, for example by recording the login apart from the note's key, for notes that are not ready too (round 3, DeepSeek F2), and when My Notes written on an Archive copy is deleted after such a show is removed (round 4, DeepSeek F1). |
| Client | Use the clip link rule (`isPublicWebMediaUrl`) for audio links in Markdown exports, clip quotes and clip requests too (privacy round 4, DeepSeek F3). Today they use the shorter list in `isPrivateEpisodeForNotes`. Decide first what happens to clips of public shows with signed audio links. |
| Native | NAT-22: the Android OPML intent filter also claims every `text/xml` and `application/xml` file. A narrower filter can hide OPML files in some file managers; needs an Android device check. |
| Native | NAT-24: every play, pause or speed change rebuilds all CarPlay lists. Needs a head unit to see whether scroll position resets. |
| Native | NAT-25: the Now Playing template can be pushed twice (native tap handler and JS `showNowPlaying`). Needs a head unit. |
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
| Client | A device whose SecureStore never works (a Keystore-less Android ROM) and that was upgraded from 1.0.0/1.0.1: the earlier key's trace (its Documents copy, or a balance row) sets the held mark (`secureKeyMayBeHeld` in `notesStorage.ts`). If SecureStore's delete also always fails there, the first key, a replacement and a removal are all refused ("Could not overwrite/remove recovery key in SecureStore"). Nothing is lost. Verify on such a device whether `deleteItemAsync` fails too; if it does, add an explicit "SecureStore unavailable" state that counts a store which never read as empty. (1.0.2 review round 3: Astra F4, DeepSeek F1, GLM F3.) |
| Client | The real-position gate in the playback status listener (`usePineStore.ts`) leaves no `lastStatus` baseline while a resumed load reports only its pending start (raw position 0). A listener's scrub, or play-on, before the app's resume-back seek lands is then no jump, so a held end survives and a pause saves the end over the listener's position. Fix: update `lastStatus` from the pending start or the real position for every status of the generation, and gate only the marker and hold decision on a real position. (1.0.2 review round 3: DeepSeek F2.) |
| Client | Archive rollback edge cases (`archiveRestoreCommit.ts`): a playback write that rejects inside `setEpisodePlayed` skips the epoch check, so an old wallet's file stays on the episode, unplayed at 0 (Astra F9; fix: take the playback snapshot before the mark and roll back on a rejection too). The rollback's playback restore can overwrite a listener's mark made while the download-state rollback awaited SQLite (Astra F10; fix: a revision or operation token). `keepLibraryDownload` saves a silent stream cache that started during the Archive write as queued; if the cache fails, SQLite stays queued while memory shows not downloaded, and a relaunch can start a download (Astra F11; fix: check `silentStreamCacheById`). (1.0.2 review round 3: Astra F9, F10, F11.) |
| Client | The startup sweep of orphan Archive transfer files (`sweepOrphanArchiveTransfers`, 250 ms after startup maintenance is scheduled) can delete the file of a fast restore that finished its transfer but has not committed: the transfer is no longer registered and no episode references the file yet. The commit then shows a downloaded episode whose file is gone, until the next launch repairs it. Fix: keep a finished Archive transfer registered until its commit or rollback ends, or sweep before a restore can start. (1.0.2 review round 3: Astra F12, DeepSeek F5.) |
| Client | Blank-feed episode states survive the backup filter: `parsePineBackup` (`gpodderSync.ts`) skips blank-feed podcast records, but an episode state whose `podcastFeedUrl` is blank becomes a pending state that can never match (key `restore::::1`), and the next JSON export carries it with an empty feed. Fix: drop episode states with a blank normalized feed before they are partitioned or kept. (1.0.2 review round 3: Astra F13.) |
| Client | Swipe rows (ADR-044): a release more than 10 pt from the landing point, with no move event past the slop before it, still counts as a tap. `TapSlopGuard` decides only on moves, and React Native sends the release without another move negotiation. A fast Android flick can do this. Fix: check the releasing finger's position against its origin before the press fires, and keep accessibility activation (no coordinates) working. (Swipe-tap review 2026-12-15: Astra F1, DeepSeek F2.) |
| Client | Swipe rows (ADR-044): an out-and-back excursion whose moves the JS thread coalesced still counts as a tap. React Native 0.88 keeps only the latest queued move per target (`TouchEventEmitter.cpp`, `EventQueue.cpp`), so with JS busy the guard can see only a final point near the landing. Fix: track travel natively, outside JS event coalescing. (Swipe-tap review 2026-12-15: Astra F2.) |
| Client | Swipe rows (ADR-044): the guard can take the responder on a row with no press (a Storage transfer title, say). With another finger resting, React Native keeps the responder on the guard until every finger lifts, so a tap on that row's Cancel is swallowed. Needs a precise sequence: drag the title more than 10 pt without scrolling, rest a second finger, lift the first, tap Cancel. Fix: claim only while a press inside the row is active, or guard only the pressable parts of mixed rows. (Swipe-tap review round 2, 2026-12-15: Astra F1.) |
| Client | Swipe rows (ADR-044): on iOS, a finger that lands on another view in the same frame as one on the row arrives in the row's start event, so the row records it. While that finger rests, it stays in the row's origins: if the row's finger dragged and lifted, the drag state stays set, and the row's next tap is eaten until the resting finger lifts. Needs a second finger resting through that precise sequence. Fix: record only fingers whose target is inside the row (`targetTouches`, or the guard's own view tag). (Swipe-tap review round 2, 2026-12-15: Neon F1.) |
| Client | 1.0.4 review round 2 (Astra F16): two subscriptions whose feed paths differ only by a trailing slash, serving different shows with the same GUID, share one Watch Video answer, because the episode key trims the slash, on the device (`videoAlignCacheKey`) and on the server. Rare. Fix: a digest of the exact feed address and GUID in both cache keys. |
| Client | 1.0.4 review round 2 (Astra F6, the rest): a GUID-less item whose GUID Spruce took from its link (with no token) still asks the video server, which cannot find it (one feed read, nothing private sent). Telling it from a feed GUID needs the GUID's origin stored with the episode (a schema change). Token-bearing GUIDs never leave the device now. |
| Client | 1.0.4 final check (Astra F17): a Watch Video tap still waiting on the server (at most 3.5 s, a device cache miss) is not cancelled by a clip of the same episode played in place (a shared clip link, or a Notes clip), because its claim compares only the listener's play count (`createLaunchClaims` in `watchVideoLaunch.ts`), and an in-place clip moves only the action count. The tap then pauses the clip and opens the video. Rare: the listener must open a clip of the playing episode (from a link or from Notes) inside that window. Comparing the whole intent mark would also cancel a launch on a pause or a skip during the wait. Fix: a counter that only clip and link plays move, checked by the claim. |
| Client | 1.0.4 final check (Astra F18): the Watch Video menu item takes its launch claim after its 60 ms menu delay (`player.tsx`), so a player dismissed inside those 60 ms can still open the video. Rare: no gesture dismisses the player within 60 ms of a menu tap. Fix: take the claim on the tap, check it after the delay, and clear the menu timers on unmount. |
| Client | 1.0.4 round 4 (Carbon F1 follow-up): a player that reports loaded with no length seeks to a checked start as asked and moves it back only when its first length comes (`loadStartGuard.ts`). Until then the store sees the real position there with the feed's duration, so the played threshold could fire for a start near the feed's end. Rare: players report the length with the load; only a stream with no length header does this, and the start must also be past the real end. Fix: treat an armed check as a pending start in the store. |
| Client | 1.0.4 final check (Astra F20): a shared link or note tap on the paused current episode returns true from `seekCurrentNoteEpisode` (and `resumeCurrentNoteEpisode`) even when its resume was superseded inside `togglePlayPause`, so `runLinkedEpisodePlay` opens the player for the obsolete link. Rare: a newer play must start during the resume's network check (a few ms), and the player then shows the newer episode the listener chose. Fix: have the resume report whether it played, and recheck the episode and the intent after it. |
| Client | 1.0.4 second final check (Astra F17, MEDIUM): a failed first read of the saved Watch Video nudges (`loadShowVideoOffsets` in `useWatchVideoAction.ts`) is kept as a loaded empty map, so the next nudge saves that one show's offset over the whole stored map and the other shows' nudges are lost. Rare: it needs a SQLite read failure while the database is up. Fix: keep a failed load apart from an empty one, and read again (or update only the one show's row) before a save. |
| Client | 1.0.4 round 8 (Astra F2): `withWatchPageLinks` (`feedParser.ts`) keeps a `podcast:contentLink` equal to an alternate page as its own entry after the alternates, but the list is capped at 10 (`MAX_CONTENT_LINKS_PER_EPISODE`). An item with a playlist alternate (which Watch Video reads as no episode video), nine other content links and then the same address as an explicit content link loses that last link to the cap, so Watch Video falls to a show-notes link (perhaps the previous episode). Rare: it needs an alternate page that carries `list=`, the same address as a content link, and ten or more links on one item. Fix: cap the alternates and the declared content links separately, or drop a playlist alternate before the cap. |
| Client | fix/video-notes review (Astra F12, MEDIUM): a Watch Video tap waiting on the server (at most 3.5 s) keeps the plan it started with, so a feed refresh in that window that adds another episode linking the same show-notes video does not stop it, and the tap opens the video the refreshed menu would hide. Rare: a refresh must land inside the wait and add such an episode. Fix: check the source against the stored notes again right before opening it. |
| Client | Inline YouTube review (agy F15, part 3, MEDIUM): a sleep timer counts only while the podcast plays, so it neither counts down nor stops an inline YouTube video. Rare: a sleep timer set and then a video watched inline. Fix: drive the sleep timer from the inline video's reports as well. |
| Client | Inline YouTube review (agy F16, LOW): the background lookup keeps no record of a question in flight, so A -> B -> A within 3.5 s can ask the same episode twice. Rare and cheap: the server answers both from cache. Fix: share an in-flight lookup per episode key. |
| Client | Inline YouTube: the lock screen's and a headset's skip buttons move the paused podcast, not the inline video; the video's next report puts the place back. A mid-roll ad that YouTube reports under the episode video's own id would still move the place (Spruce knows an ad only by its video id or by playing far from the start). AirPlay's route picker and system alerts do not count as covering the player. |
| Client | Inline YouTube round 2 (Astra F2, HIGH by the review; ROADMAP): a GUID the parser took from an item's link, kept by a refresh after the link changed, can still go with the background question. Only a public page address without a token or fragment can go (those are refused), and the server reads the same public feed. Fix: store with each episode whether the feed gave its GUID (a schema change), and ask in the background only for those. |
| Client | Inline YouTube round 2 (Astra F22, F24, Neon F6 rest): a sleep timer set before a video plays inline does not count during it, and the lock screen's skip buttons move the paused podcast (its status is ignored until the handback). Fix: drive the sleep timer from the video's reports, and route remote skips to the inline transport (or drop the remote seek handlers while a video plays inline). |
| Client | fix/video-notes review (Astra F5, the rest): the app keeps one notes field per episode (the parser's preferred one), the server reads both `description` and `content:encoded`, so a sibling that links a video only in the field the app dropped does not count on the device. Since the review the app honours the server's refusal of a proposed video as shared (`shared: true`, kept a day, the item drops it), which covers a tap once the server sends it. Fix: keep each episode's notes video keys from every notes field at parse time (the GLM F4 fix too). |
| Client | fix/video-notes review (GLM F4, LOW, partly fixed): the first plan for an episode reads its feed's other stored episodes' notes for each of its show-notes videos (a substring test first; the full parse only for a match or a percent-encoded YouTube or Spotify link). Counts are memoized per sibling list since the review, so re-renders read nothing again. A library of thousands of stored episodes with long notes still pays one scan per player open. Fix: keep each episode's notes video keys with the episode at parse time. |
| Client | 1.0.5: chapters from glued show notes, publisher-first chapter sources and the chapter-replacement guards (old branch `fix/shownotes-glued-times`, review findings in `/Volumes/WT/scratch/spruce/review-shownotes-r2`) fold into the auto-chapters work. The Notes view already shows glued timestamp lists one entry per line (ADR-043). |
| Client | Show notes (ADR-043): in every run the glued-list repair leaves alone, main's `tokenizeShowNotes` still links the tail of a clock it cannot read whole: "04:45" in "Pushback1:04:45" or "Pushback1:<b>04:45</b>", "05:00" in "Mix <b>1:</b>05:00", "58:00" in "€58:00". The repair is all or nothing per run since the final review 3 (2026-12-16), so the chained-title and prose-clock findings of the final review are gone, and these wrong reads are main's own. Fix: in the tokenizer, link a time only when no digit, colon or style edge touches it; that changes main's rendering everywhere, so it needs its own review. Also not fixed: dash-separated workout intervals ("Workout: 4x1:00 - fast, 3x2:00 - steady, 2x3:00 - easy.") pass every entry test, so the repair breaks them into three linked lines (final review 4, F2). Fix: a stricter title rule, or a lead-in word list; both risk real chapter lists. (Astra, `/Volumes/WT/scratch/spruce/review-shownotes-v2-final*`.) |

## Tier B enablement

Tier B confirmed-ad library matching ships switched OFF (`DAI_TIER_B_ENABLED = false` in `src/engine/notes/daiFlags.ts` and `NOTES_DAI_AD_LIBRARY_ENABLED = false` on the server). When off, both app and server perform zero Tier B work (no candidate collection, no snapshot/fingerprint storage, no `dai-ads` lookups/fetches, no Tier B scans, and no persisted Tier B verdicts loaded or applied). Before enabling Tier B in production, resolve every deferred Round 1 cross-repo review finding below and re-run the real-cuts gate:

| Area | Finding IDs & Requirement |
|---|---|
| Client (`daiAdLibrary.ts`) | **Astra F15**: establish continuous local verification windows, trim unmatched ends, and split internal mismatches before applying the 90% coverage and bridge rules so a partially matching spot cannot auto-skip trailing show audio. |
| Client (`daiAdLibrary.ts`) | **Astra F16, Carbon F4, Neon F6**: scan the entire candidate spot (all non-overlapping / stepped 124-word windows, not just the single most-active 8 s anchor) against all non-ad reference show words to reject contaminated spots, and yield periodically (`await reader.turn()`) inside insertion and reference-show veto scans so Hermes stays responsive and honors `maxWallMs` / cancellation. |
| Client (`daiTrackService.ts`) | **Carbon F3** (note: client session memoization and retained track cache for unavailable/deferred `adLibrary` descriptors were already landed in Round 1 alongside Neon F8 / DeepSeek F5; re-verify end-to-end when Tier B is enabled against live bucket rotation). |
| Server (`daiAdLibraryStore.mjs`, `daiAdLibrary.mjs`) | **Astra F17, Neon F3**: fix the same-show furniture guard so an episode counts toward `verifiedShowEpisodes` only after scanning its complete non-ad audio (never truncated 12,000-word snapshots) AND verifying non-presence across `adSegments` and `possibleAdSegments`. |
| Server (`daiAdLibraryStore.mjs`) | **Astra F18**: separate positive episode deduplication from negative show-audio evidence so a second capture of the same `episodeKey` still runs retroactive show-match eviction. |
| Server (`daiAdLibrary.mjs`) | **Astra F19**: replace the strided 36-word / 3-word screen in `matchesShowAudio` with a conservative zero-false-negative screen (or verify all sampling phases) so qualifying 8 s show matches cannot slip past eviction. |
| Server (`daiAdLibraryStore.mjs`) | **Astra F20, F21, F22, Carbon F5**: keep spot verification/revocation records alive as long as any active bucket includes them, index/rebuild/retire ALL `activeBuckets` atomically whenever `knownBuckets` evicts, `_runSweep` expires spots, or a spot is tombstoned, and bound `showKeys`/`daiHostKeys` without losing reverse revocation links across restart. |
| Server (`daiAdLibraryStore.mjs`, `server.mjs`) | **Astra F23, F24, Neon F9**: include `state.json`, candidate fingerprints, `obs/*.obs` snapshots, and pending deletions inside `NOTES_DAI_AD_LIBRARY_MAX_BYTES`, move per-observation candidate data out of synchronous monolithic `state.json` rewrites, and run expiration-only cleanup for existing Tier B data if Tier B is disabled after rollback. |
| Server (`daiAdLibraryStore.mjs`, `server.mjs`) | **Astra F25**: move `observeEpisode` Tier B verification off paid job settlement / wallet reservation into a bounded background worker with explicit per-episode work budgets so high spot counts never stall paid Notes jobs. |

## Known limitations

| Area | Limitation |
|---|---|
| Background refresh | iOS BGTaskScheduler and Android WorkManager decide when tasks run. Refresh on app foreground covers missed runs. |
| Free ad times | A partial answer auto-skips only if it carries the server's measured length; otherwise its ads show the Skip Ad button until the final arrives. Asks are remembered for the session only. In the Android background, polls and retries run on the player's status ticks, so a paused episode's wait for the foreground. A GUID the parser made from an item's link reads as the feed's own (episodes keep no record of where a GUID came from): it carries no listener data, and the server answers `unverified`; a stored provenance flag would skip the ask (review round 2, Astra F1). A paid Notes result that arrives after the free final replaces the episode's cached ad times on this device, as before 1.0.5; with "any stored final is final" on the server it should keep the first final (review round 2, Astra F17, a rare sequence). |
| Pear sync | Both devices must be online at the same time. There is no relay or offline mailbox. Merges use wall-clock revisions. Only the newest 2500 touched episode records sync. A feed move (`itunes:new-feed-url`) is not followed while Pear is on. |
| Listed token feeds | A feed whose path only looks like a token is public once the app finds directory evidence (a saved directory row, or a title search) and the server's copy of Podcast Index's catalog lists it at that exact address (ADR-047). A show whose title search misses its exact address stays private. The app's answers are up to a week old; new keys for a feed delisted meanwhile are refused by the server until the next answer. Before the server's first list build after deploy, every token-shaped feed stays private. |
| Smart Speed for each show | Rare sequence: restoring a backup from before this setting keeps the show's choice, but gives the show the backup's older revision. A peer that never got the choice, and whose own edit is newer than the backup, can then clear it (review, Astra R6 #6). |
| Video | Smart Speed and the JS Voice Boost fallback run on the audio backend only. |
| HLS | `.m3u8` episodes stream only; `downloadEpisodeMedia` refuses them. |
| Android free space | More and Storage show `StatFs` free space (expo-file-system's `getFreeDiskStorageAsync`), which leaves out the app cache Android clears when space runs low. Android's Settings adds that cache (`StorageStatsManager.getFreeBytes`), so Spruce can show less free space than Settings on Android. Matching it needs a small native Android module (API 26+) with the `StatFs` figure as fallback (fix/free-space review round 1, Astra F1). |
| Speed | Audio is capped at 2.0x (`AUDIO_MAX_SPEED`), video at 3.0x. |
| Volume | Volume Adjustment offers -3 to 0 only; native output cannot go above 1.0. |
| Android Voice Boost | Attaches only to the playing player's audio session. Without a known session, or after an attach failure, the JS leveler runs instead. |
| Android Smart Speed access | Rare sequence: when the permission check keeps throwing, the last known answer stays until a check answers again (review round 2, Astra F3, GLM F1). |
| Android Smart Speed access | Rare sequence: a duplicate tap delayed until after Not Now can open the explanation again (review round 2, Astra F5). |
| Android Smart Speed access | Rare sequence, older than this flow: a restore or an episode load that finishes out of order can leave the player's Smart Speed state behind the saved setting until the next settings write (review round 2, Astra F7). |
| Android Smart Speed access | Rare sequence: a restore that lands during a switch tap's save can show a stale "Smart Speed enabled" or "disabled" HUD (review round 2, Astra F8, DeepSeek F2). |
| Android Smart Speed access | The speed sheet's pacing example stops when audio access changes, not only when the setting changes (review round 2, DeepSeek F3). |
| Android Smart Speed access | Rare sequence: a quick trip to the background while a Watch Video lookup is still running clears the player covers (`clearInlineCovers()`), so the inline video can start under a Smart Speed question that is still open (final check, Carbon F3). |
| CarPlay | iOS only. Not visible in the car until the entitlement is enabled. |
| Priority levels | Update every device. Reordering shows on an older version resets their priority levels to Normal (ADR-042). |
| iPhone Duo | Layouts follow the window and its side insets (ADR-022) and were checked in the Duo simulator; the fold (reserved regions) is not handled, and nothing has run on a real iPhone Duo yet. |
| Notes & Transcripts | Needs a reachable notes server (`EXPO_PUBLIC_NOTES_API_URL`, default `https://spruceapp.fm/api/notes`). Without it there are no new notes, transcripts, ad timestamps or archive actions. Existing notes stay on the device. |
| Discovery without a key | Podcast Index search and chart data go through the notes server proxy. If the proxy is down, search uses Apple and fyyd, and Top Podcasts fills rows from iTunes Lookup and Apple's chart entries. When no source answers, the Add tab shows "Couldn't load charts" with Retry. |
| Text Size | Native-drawn text (alerts, the native header's back title, pull-to-refresh, share sheets) does not follow Text Size. Text Size raises chrome (navigation titles, tab labels, buttons, pills, the player's controls) to 135% at most and never changes the phone's own size, so at 200% chrome is smaller than the content. With every Text Size at 100% every screen is exactly as before Text Size, at every phone text size. Raised tab labels stop where "Downloads" fills its tab and shrink to fit on iOS and Android (the 50% floor is iOS-only). Lists keep their line limits (ADR-053). See "Text Size known limits" below. |
| Mark Unplayed | The check box gives back the place its Mark Played took only within the same app session (`markedPlaces.ts`, in memory, never saved or synced), and only for an episode that was not the current one (ADR-052). If Spruce restarts between the two taps, the episode starts over. So it does when, in between, a sync, a restore or a Pear merge changes the episode (even one that changes only a bookmark), a new play of it starts, or a bulk edit includes it. Bulk Mark Unplayed and Mark All Unplayed never give a place back. An episode marked played while it was the current one keeps its place on Mark Unplayed only while it stays loaded. |
| Swipe Delete Undo | With Device Sync or gPodder on, Undo of a swipe Delete stamps a new revision (`restoreDismissSnapshot`) so the swipe's synced played state cannot win the next sync. Any revision counts as a listener touch, so an untouched back-catalogue episode then shows as unplayed. A fix needs a separate listener-touch marker in the episode model, SQLite and the Pear snapshot. |
| Search | Super Search uses `POST /api/notes/search/expand` when available. Otherwise search stays local. The Add tab remembers directory rows for offline search for the app session only. Archive search does not use Super Search yet (`searchArchiveWithSuperSearch` is ready; see [modules/search.md](modules/search.md)). |

### Text Size known limits

Deferred from review round 2 of `feat/text-size` (2026-12-18), by the owner's cutoff rule. They need 200% Text Size together with a large phone text size or a very small window, or they already happen on main at the phone's largest sizes with Text Size at 100% (chrome then follows the phone alone, so Text Size adds nothing to them).

| ID | Where | Limit |
|---|---|---|
| Astra F6; final check Astra F4 | `VideoPodcastStage` | A feed video on a short stage at All 200%: the full-width video plus wrapped controls, the chapter line and a playback error can exceed the stage, which clips Audio Only. Raised chrome stops at 135%, so main shows the same at a phone size of 135% with Text Size at 100%. Fix: size the video against the measured stage and its control rows (like the YouTube frame, `videoFrameSize`). Not a quick fix: the stage is shared with the inline YouTube player, a scroll wrapper only while raised would remount the native video view (PiP, fullscreen) whenever Text Size crosses 100%, and one at every size changes main's layout. |
| Astra F8 | Tab bar badge | At phone text sizes of about 3.5x the Downloads badge text grows over the tab label, as on main (its fixed 16 pt height is main's). Fix: reserve room for the badge as it grows. |
| Astra F7 (phone only) | Chapter rows | At phone 3.1x with Text Size at 100%, chapter number and start time can squeeze the title, as on main; the number keeps main's fixed column (a two-digit number can wrap in it, as on main). With Text Size raising chapters the title keeps half the row. Fix: stack the time under the title when the row is too narrow. |
| Astra F4, DeepSeek F2 (phone only) | My Notes editor | The mode labels are chrome, so Text Size adds nothing; at phone 3.1x "Markdown" still overflows its half, as on main. Fix: stack or shrink the segments at the largest sizes. |
| Astra F9, F10 | Credits sheet | Custom amount label and balance caption are chrome; at phone 1.8x and above they crowd the field and Refresh, as on main. Fix: stack them when the row is too narrow. |
| Astra F15 | Playlist toolbar | Edit/Done is chrome; at phone 2.1x and above it can push the other toolbar buttons, as on main. Fix: reserve the icon buttons' width. |
| Astra F16 | Notes tree | The note count is chrome; at phone 3.1x it can squeeze the show title, as on main. Fix: a minimum share for the title. |
| DeepSeek F3 | Device Sync | The half-width gPodder button labels are chrome; at phone 2x "Connection" can overflow its half, as on main. Fix: stack the two buttons at large sizes. |
| Simulator 2026-12-18 (main era) | Tab bar labels | With Text Size at 100% and the phone at AXL or AX3XL, tab labels break or overflow as on main (Text Size does not touch them at 100%). Fix: the tab labels' fit rule at every size, once 100% may differ from main. |
| Simulator 2026-12-18 (main era) | Podcasts header | With Text Size at 100% and the phone at AXL or AX3XL, the two-line custom title overflows the bar as on main. Fix: drop the refresh line by measured height. |
| Final check Astra F1 (main era) | Jump to Show | With Text Size at 100% and the phone at AX3XL, Done overlaps the end of the centered title, as on main. While Text Size raises the bar the title keeps clear of Done. Fix: move Done to its own row at the largest sizes. |
| Fix check Astra F3 | Text Size screen steppers | At the phone's largest sizes, a stepper tap that changes how many lines its label takes ("Menus & Lists" from 100% to 90% at AX3XL on a 375 pt phone) moves the buttons up, so a quick second tap can miss. Fix: reserve the label's height at the largest reachable scale (as the stack decision already does for width). |
| Fix check Astra F4 | Player header | After a track change the player keeps the last full-header measurement (so the header no longer flashes full for a frame), so an episode with a shorter title can stay compact until the player opens again (documented trade-off). Fix: measure the full header offscreen for each episode. |
| Fix check Astra F5 (100%) | Directory Add button | With every Text Size at 100% and the phone at Accessibility Medium, the button's added padding makes it about 3 pt taller than main's 31 pt. Fix: pad only while Text Size raises the label. |
| Fix check Astra F6 (100%) | Transcript cue header | With every Text Size at 100%, a long speaker name beside a long cue time on a 320 pt window wraps to a second line where main ran slightly into the trailing padding. Fix: wrap only while Text Size raises transcripts. |
| Simulator 2026-12-18 (main era) | Player | With Text Size at 100% and the phone at AX3XL, the player's bars leave the stage almost no room, as on main; the player's tab pills scroll sideways. Fix: a compact player layout at the phone's largest sizes. |

## Legacy and unreachable code

- The app suite runs independently of the notes server. Its public API is documented in [modules/backend.md](modules/backend.md).

## Tech debt

| Item | Detail |
|---|---|
| File size | `/Users/Dan/AGENTS.md` asks for files under 300 lines. `src/store/usePineStore.ts` has about 7,120 lines, `notesModel.ts` about 5,300, `player.tsx` about 3,230, `notesService.ts` about 2,560, `notesStorage.ts` about 760 (its schema, migrations and rows moved to `notesSchema.ts` and `noteRows.ts`), `appStoreService.ts` about 320. `noteCapture.ts` was split into `noteCapture.ts`, `captureKeys.ts`, `captureArchiveMatch.ts` and `storedNoteCapture.ts`, each under 300. The store mixes library, playback, downloads, sync and backup; the audit moved rule decisions out into pure modules, but the orchestration is still one file. |
| Magic numbers | Inline timing values in the store: Pear push debounce 900 ms, position write every 3500 ms, notes capture after 120 000 ms. CarPlay library debounce 180 ms. |
| Untested runtime | No automated tests for `usePineStore`, `audioController`, `downloadManager`, `database`, `secureSecrets`, `cloudBackup`, `notesService` (its server step, `captureServerStep.ts`, is tested), the `notesStorage` glue (expo-sqlite, SecureStore, files; its schema, migrations and rows are tested on `node:sqlite`), `pearSyncClient`, `carplayBridge`, or the Swift and Kotlin modules. The patch scripts and `withCarPlay` have tests; `workers/pear-sync.js` is covered by `workers/__tests__/pear-sync.test.mjs`. |
| Test script | `npm test` lists sixteen test files by hand. A new TypeScript test file needs an edit to `package.json` and `tsconfig.test.json`. |
| expo-audio patch | Anchored edits fail the install when an `expo-audio` update changes an anchor. An upgrade needs new anchors and, to upgrade older markers, a new vendored pristine `AudioTapProcessor.m`. |
| Stale comments | `add.tsx` has a comment "Active Directory Badge" but renders only the filter chips. |
| Podcast Index key path | The settings UI for a user Podcast Index key was removed, but `savePodcastIndexCredentials`, `clearPodcastIndexCredentials`, `SecureSecrets.setPodcastIndexCredentials` and `testPodcastIndexCredentials` remain, and the store still reads stored credentials before the build-time key. |
| Naming | Package name `pine`, `Pine*` identifiers and `pine_*` file names predate the Spruce brand. Download requests send `PinePodcastPlayer/1.0`; feed and directory requests send `SprucePodcastPlayer/1.0`. Renaming files on disk needs a migration. |
| Lint | `eslint.config.js` exists. `npx expo lint` has a baseline of 42 errors and 57 warnings (2026-12-04), mostly `react/no-unescaped-entities`, the React Compiler rules (`react-hooks/set-state-in-effect`, `react-hooks/refs`) and `@typescript-eslint/array-type` warnings. New code should add none. |

## Performance: bigger changes (next round)

Architectural performance improvements identified in the 300-show / 40,000-episode / 2,000-download / 500-item-queue audit and intentionally deferred past the Quick Wins round (`fix/perf-quick-wins`, ADR-057):

| Area | Deferred Work |
|---|---|
| Cold-start SQLite hydration | Omit `description_html` from `PineDatabase.loadAll()`'s bulk 40,000-row query and hydrate lazily per viewed episode / Watch Video check (`loadEpisodeDescriptionHtml`); split `selectAllNotes` into header + ad-segments summary rows and lazy-load `transcript_json` / `notes_markdown` on note open, export, or full-text search (cuts 200+ MB JSI/RAM overhead). |
| Live-position & catalog-epoch indexes | Decouple live playback position commits from cloning 40,000 `s.episodes` (`usePineStore.ts`); key `BacklogIndex` on a lightweight catalog epoch rather than `episodes` array reference; maintain incremental `statefulEpisodesById` and pass a 1-episode live-position overlay into Pear Sync and Cloud Backup. |
| Batched refresh, download queueing & SQLite batch writes | Batch multi-show feed refresh state commits and reuse already-stripped `description` / show-notes `chapters` when raw `descriptionHtml` and `durationMs` are unchanged; batch download queueing; use `txn.prepareAsync` / chunked `WHERE id IN (...)` in `database.ts` batch writers; avoid pulling full `description_html` across JSI in `upsertRefreshedEpisodesBatch` (`batchMarkEpisodesPlayed` / `batchSetEpisodesLocked` are handled separately on `fix/chapter-gaps`). |
| Download tick isolation & hoisted row subscriptions | Isolate 2–6 Hz `downloadProgressById` / `downloadMetricsById` ticks inside leaf components on `DownloadsTabScreen`, `OfflineStorageScreen`, and `EpisodeRow` (mounted only while `downloadStatus === 'downloading'`), and hoist list-wide `EpisodeRow` subscriptions (`listSize`, `isBacklog`) to parent screens. |
| List virtualization & `expo-image` | Virtualize `NoteDetailScreen` and `EpisodeDetailScreen` transcripts/chapters (`FlatList` instead of `<ScrollView>`) and 300-show Settings lists (`/settings/notes`, `/settings/archive`, `/settings/shortcuts`); migrate `PodcastArtwork` from core RN `<Image>` to `expo-image` for native iOS downsampling and `recyclingKey` (requires dev/EAS native build). |
| Lazy `body` search normalization & log store | Defer `body` HTML-strip + NFKD normalization in `createSearcher` (`localSearch.ts`) until title/author scoring needs `body` (eliminating first-keystroke JS stalls and ~80 MB retained search strings); move diagnostic `logs` out of `usePineStore` into a dedicated `useDiagnosticsLogStore` with batched SQLite log writes. |
| Navigator freeze (React `<Activity>`) | Expo Router 58 `activityEnabled` on `<Tabs>` and root `<Stack>` was reverted from `fix/perf-quick-wins` (ADR-057) because React `<Activity>` tears down and re-runs effects on hide/reactivate while keeping state and refs alive, causing regressions across tabs and covered stack screens (round 1: Astra F9, F10, F11, F13, GLM F1; round 2: Astra F2, F3, F5, F6, F7, F11, GLM F1, F2). Re-enabling requires an explicit hide/reactivate effect-audit contract across every mounted screen (settled fetches, paid AI search, voice dictation ownership, open swipe rows, transient copy timers, and abortable transcript fetches). |
