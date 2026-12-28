# Spruce Podcast Player — Architecture & Reference

100% free, open-source (`GPL-3.0-or-later`) mobile podcast player for iOS and Android ([spruceapp.fm](https://spruceapp.fm), bundle ID `com.spruceapp.player`, URL scheme `spruce://`) built with **Expo SDK 58 / React Native 0.88 / React 19 / TypeScript**. The app is free on every store; only Notes & Transcripts and Archive Mode charge, from prepaid Lightning credits (ADR-021 in [decisions.md](decisions.md)).

Spruce pairs a modular open-source podcast engine with a utilitarian power-user mobile layout, **Smart Speed** dead-air trimming, **Smart Skip** automatic ad skipping, **2-stage bidirectional Voice Boost & Leveling**, optional **Notes & Transcripts** (ad-free searchable transcripts, portable Markdown `.md` notes, and natural-language search), **full MP4/HLS video & dual Audio/Video switching**, **Podcast Index + Apple + fyyd discovery with on-device voice search**, **Podcasting 2.0 Value-for-Value (V4V) Lightning Zaps**, **Pear / Holepunch zero-server P2P sync**, **automatic iCloud & Google Cloud Backups**, and an **adaptive, battery-friendly background refresh scheduler**.

---

## Documentation map

| File | Contents |
|---|---|
| [architecture.md](architecture.md) | System design, module map, startup, data flows, on-device data, key abstractions |
| [modules/discovery.md](modules/discovery.md) | Podcast Index, Apple, fyyd search; Top Podcasts chart; directory proxy client |
| [modules/feeds.md](modules/feeds.md) | RSS/Atom parser, chapters, refresh scheduler and background task |
| [modules/playback.md](modules/playback.md) | `audioController`, Smart Speed, Smart Skip, Voice Boost, chapters |
| [modules/downloads.md](modules/downloads.md) | `downloadManager`, retention rules |
| [modules/storage.md](modules/storage.md) | SQLite `database`, `cloudBackup`, `secureSecrets` |
| [modules/store.md](modules/store.md) | `usePineStore` (zustand) state and actions |
| [modules/library.md](modules/library.md) | "Newest only" backlog rule, swipe Delete and Undo, bulk edits |
| [modules/sync.md](modules/sync.md) | Pear P2P sync and gPodder/Nextcloud sync |
| [modules/notes.md](modules/notes.md) | Notes & Transcripts client, credits, Archive Mode |
| [modules/search.md](modules/search.md) | Offline matcher for every search box; Super Search (related words when online) |
| [modules/v4v.md](modules/v4v.md) | Value-for-Value Lightning zaps |
| [modules/carplay.md](modules/carplay.md) | Apple CarPlay Audio module, bridge and plugin |
| [modules/layout.md](modules/layout.md) | Resizable windows and iPhone Duo: side safe-area insets, readable width, reactive sizes |
| [modules/native-modules.md](modules/native-modules.md) | `modules/`, config plugins, postinstall patches |
| [modules/backend.md](modules/backend.md) | The private server: what it does for the app, its API, prices and retention |
| [roadmap.md](roadmap.md) | Current state, known limitations, unused code, tech debt |
| [decisions.md](decisions.md) | Architecture Decision Records |
| [setup.md](setup.md) | Install, build, test, environment variables, release |

---

## Key Capabilities

### Navigation, Power-User UI, Swipe-to-Delete & Appearance Studio
- **6-Tab Bar (`src/app/(tabs)/_layout.tsx`)**, in this order: Podcasts, Playlists, Add, Downloads, Notes, More.
  - **Podcasts**: Sectioned into `Unplayed` and `Played/Empty`, live search filter, pull-to-refresh, relative refreshed subtitle, `Edit` mode with unsubscribe & priority level up/down buttons (Priority sort), `Sort`, clean tab icon with no unplayed-count badge, and swipe-left `Delete Downloads` (with confirmation) on shows with local files.
  - **Playlists**: Ships with default **Unplayed** playlist first, plus **Downloaded**, **In Progress**, **Recent (7 Days)**, **Starred**, and **Video Podcasts**. Shows `PLAYABLE` and collapsible `EMPTY` sections, Edit/reorder mode, and `Create New Playlist`.
  - **Add**: `Top Podcasts` (the overall chart for `discoveryRegion`: Apple's rank order resolved to Podcast Index data, see [decisions.md](decisions.md) ADR-007), `Add Podcast Manually`, `Search for Podcasts` (with `All | Audio | Video` filter chips and on-device `<VoiceSearchButton />`), `Import OPML or Media Files` (OPML file or pasted XML, local media, or a direct audio/video URL), and a `Browse by Category` list (`Video Podcasts` plus 19 Apple genres) that opens per-genre charts with `VIDEO` badges.
  - **Downloads**: Tab badge shows the active download count. Active transfer cards with 66px artwork, live progress bar, percentage, bytes written/total, ETA, Pause/Resume toggle, swipe-left `Cancel` on active/queued/failed items, inline Downloaded Episodes with swipe-left `Delete`, and link to **Offline Storage** (`/storage`).
  - **Notes (`src/app/(tabs)/notes.tsx`)**: Dedicated **Notes & Transcripts** screen with "Ask Your Notes" natural-language AI search bar + private on-device `<VoiceSearchButton />`, calm credit balance + `Add Credits` strip (quiet `Add credits to start transcribing` notice at `$0.00`), `All | Ready | Processing | Export All (.md)` filters (queued episodes appear inside `Processing`), gear shortcut to `/settings/notes`, and tappable cards opening `/note/[id]`.
  - **More**: `Siri Shortcuts`, `Appearance & Style`, `Settings` (`/settings/global`), `Tools` (OPML export, media and direct URL import, full JSON backup and restore, Refresh All Podcast Artwork, storage and listening statistics), `iCloud Backup` (iOS) / `Google Backup` (Android), `Device Sync` (`/settings/sync`), `Notes & Transcripts` (`/settings/notes`), `Archive` (`/settings/archive`: archived shows to open, search or jump to; play, download back or delete each episode; settings below), `Help & Feedback`, `spruceapp.fm` website link, plus centered `Storage Summary` footer (`Spruce v1.0.2 • Free & Open-Source`).
- **Swipe-Left to Delete Downloads (`src/components/SwipeToDeleteRow.tsx`, `swipeMath.ts`)**: Horizontal-only RNGH 3 pan gesture (`activeOffsetX([-14, 14])`, `failOffsetY([-10, 10])`) preserving smooth vertical scroll, single-open-row coordination, haptics, and full-swipe deletion across `EpisodeRow`, `Downloads`, `Offline Storage`, and `Podcasts`.
- **Typography & Appearance Studio (`src/app/settings/appearance.tsx`, `src/theme/themeModel.ts`)**: Native Apple **San Francisco (`SF Pro`)** typography on iOS (native system sans on Android, zero custom fonts, iOS HIG scale/weights via `PINE_TYPOGRAPHY`, zero manual negative `letterSpacing`, `tabular-nums` timers), plus 7 one-tap Style Combos, 6 Base Themes (`Spruce Forest`, etc.), and 8 Accent Tints (`Spruce Green`, etc.) applied live across `usePineTheme()` and `player.tsx`.
- **Persistent MiniPlayerBar**: Visible above the tab bar on tab screens, and inside every pushed detail screen (`/podcast/[id]`, `/playlist/[id]`, `/episode/[id]`, `/note/[id]`, `/storage`, `/credits`, `/settings/*`), so it moves with the screen on push, pop and swipe-back. On screens with a bottom toolbar (`/podcast/[id]`, `/playlist/[id]`) it sits directly above the toolbar, as on the tabs. See [modules/layout.md](modules/layout.md#now-playing-bar). Honoring `showRemainingTime`, `end_of_chapter` sleep label, active Smart Speed `⚡` indicator, and episode-to-podcast artwork fallback.

### Full-Screen Player (`src/app/player.tsx`), Video Podcasts, Smart Speed, Smart Skip & Voice Boost
- **Top Skip Bar**: Safe-area inset cleanly below Dynamic Island (`zIndex: 30`, `>= 44px` tap targets, high-contrast `#F2F5F2`) for both audio & video: `<` dismiss | `◀ 30s` | `◀ 15s` | `30s ▶` | `2m ▶` (plus optional `(≡)` actions button).
- **Compact Metadata Header & Main Stage**: Tappable 56px artwork thumbnail, scrollable Show Notes with clickable links & live-highlighted timestamps, live-highlighted auto-scrolling `Chapters` (tracking playback & scrubbing position with drag cool-down), `Artwork / Video`, `Queue`, `Marks` (with Bookmarks → Notes & Transcripts correlation banner), and direct **Notes** access.
- **Full Video & Dual Audio/Video Switching (`VideoPodcastStage.tsx`)**: MP4 & HLS (`.m3u8`) via `expo-video` with Picture-in-Picture, Fullscreen landscape (`forceLandscapeVideo`), Fit/Fill toggle, background playback, AirPlay, and live **Switch to Audio / Switch to Video** (`podcast:alternateEnclosure` / `media:group`).
- **Smart Speed DSP (`src/engine/playback/silenceTrimmer.ts`)**: Real-time PCM RMS sampling via native CoreAudio `MTAudioProcessingTap` (loudest-channel planar stereo scan, zero render-thread Swift allocation when OFF) and Android `setSamplingEnabled` (`Gentle | Balanced | Strong`, adaptive threshold from the learned room tone and speech level capped at `-45 dBFS` on Gentle, wake on the first frame above it, `550ms` onset, `650ms` dwell cooldown, zero `seekTo` skips, exact wall-time saved formula; see [modules/playback.md](modules/playback.md)).
- **Smart Skip (`src/engine/playback/smartSkip.ts`)**:
  - Three modes: **`Auto`** (default — automatically seeks past detected ad segments and shows a 6-second `Skipped Ad · Undo` pill with manual-rewind dismiss guard), **`Manual`** (shows a floating `Skip Ad ⏭` button whenever playback enters an ad segment), and **`Off`**.
  - Resolves ad segments from O(1) audio-fingerprint timestamp lookup (`audioHash` + `episodeKey`), episode chapters, and local transcript cues, configurable globally and per-podcast.
- **2-Stage Bidirectional Voice Boost & Leveling (`scripts/patch-expo-audio-voice-boost.js`, `src/engine/playback/voiceBoost.ts`)**:
  - iOS (`PINE_VOICE_BOOST_DSP_V6` in `AudioTapProcessor.m`, real-time-safe C tap): real-time speech-gated AGC (`-16 dBFS` target, `-12 dB`..`+14 dB` range with `-50 dBFS` noise freeze) + Vocal EQ + `-1.0 dBFS` limiter on audio tracks (`AVMediaTypeAudio`, atomic teardown).
  - Android (`PineSystemVolumeModule.kt`): native `DynamicsProcessing` (API 28+), falling back to `LoudnessEnhancer`, attached only to the active player's own audio session (never the global session 0; falls back to the JS leveler).
- **Native AirPlay (`modules/pine-system-volume/`)**: native `AVRoutePickerView` AirPlay route picker. The player has no volume slider since 1.0.6: the phone's own buttons set the volume (the module's system-volume functions remain, unused by the player).

### Notes & Transcripts (`src/engine/notes/`, `src/app/(tabs)/notes.tsx`, `src/app/note/[id].tsx`, `src/app/settings/notes.tsx`)
- **Optional pay-as-you-go service.** Notes uses `EXPO_PUBLIC_NOTES_API_URL` (default `https://spruceapp.fm/api/notes`). Add Credits funds the same anonymous wallet via the App Store or Lightning on iOS, Google Play Billing or Lightning on Play installs, and Lightning on other Android installs. See [Store packs](modules/notes.md#store-packs).
- **Per-Podcast Exclusions (`/settings/notes` & `/podcast/[id]/settings`)**: Toggle `Transcribe Episodes` off for any podcast you never want transcribed; excluded shows are never auto-transcribed or queued while keeping already-completed notes.
- **Permanent On-Device Ownership & Markdown Export**: Generated notes & transcripts stay on-device forever even at `$0.00` balance, with `/note/[id]` segmented `Notes | Transcript` views, tappable `[MM:SS]` clip playback (`playEpisodeClip`), audio clip export, **Redownload MP3**, **Share `.md`**, and **Copy Markdown** (with remote image beacons stripped).

### Podcasting 2.0 Value-for-Value (V4V) Lightning Zaps
- **One-Time Episode & Podcast Zaps (`src/engine/v4v/value4value.ts`, `src/components/BoostZapModal.tsx`)**: Parses `<podcast:value type="lightning">` + `<podcast:valueRecipient>` blocks (episode overrides podcast). Strictly one-time **Episode Zap** and **Podcast Zap** — zero realtime streaming, auto-detected Lightning wallets, BigInt BOLT11 amount verification, fee-first Largest Remainder splits, Boostagram TLV `7629169` (`app_name: "Spruce"`), Copy BOLT11 & Keysend fallbacks.

### Cloud Backup (iCloud / Google Backup) vs Pear P2P Sync
- **Automatic iCloud Backup (iOS) & Google Backup (Android)** (`src/app/settings/backup.tsx`, `plugins/withCloudBackup.js`, `src/engine/storage/cloudBackup.ts`): Automatic lost-phone backup & replacement-phone recovery with 4 toggle rows (**Settings**, **Episodes**, **Podcasts**, **Playlists**) strictly controlling what podcast data is written into `pine_cloud_backup.json`, while `pine_notes.db` / `pine_notes/` and the anonymous credit key stay backed up, and `pine_podcasts.db*`, downloaded media, Pear storage, and `SecureStore` are excluded.
- **Pear / Holepunch P2P Sync** (`workers/pear-sync.js`, `src/app/settings/sync.tsx`): Live multi-device sync across iOS & Android (`spruce://pair?key=...` + legacy `pine://pair`) with zero servers.

### Complete Settings Reference (`src/app/settings/global.tsx`)
- **Notes & Transcripts**: `Notes & Transcripts` and `Archive Podcasts` rows. `/settings/notes` has the credits balance + `Add Credits`, auto-transcribe, AI search, skip private feeds, and per-podcast `Podcasts to Transcribe` toggles.
- **Automatic Feed Refreshing**: `Wi-Fi Only`, `Scheduled` (`Manual`, `15m`–`Daily`), `Adaptive Smart Cadence`.
- **New Episodes Action**: `Download All New` (capped to latest 1 on initial subscribe), `Download Latest 1/3/5`, `Do Nothing (Manual)`, `Playable Downloads`.
- **Episodes to Keep**: `All Unplayed`, `Keep 1–20 Episodes`, `Auto-Delete Played` (`Never`..`30 Days`).
- **Automatic Downloading**: `Wi-Fi Only` (VPN/Private Relay friendly), `Concurrent Downloads` (`1–3`).
- **Player**: `Stream On Wi-Fi Only`, `Continuous Play`, `Loop Lists`, `Priority Play`, `Playback Speed`, `Trim Silence (Smart Speed)` + strength (`Gentle | Balanced | Strong`), `Smart Skip` (`Auto | Manual | Off`), `Voice Boost`, `Resume-Back on Unpause`, `Mark Played Threshold`, `Start at` (Skip Intro), `Finish early` (Skip Outro), `Force Landscape Video`, `Lock Screen Artwork`, `Show Actions Button`, `Gestures`, `Single-Finger Swipe Skip`, `Media-Skip Intervals`, `Remote Media Skip`.
- **Volume Adjustment**: `-3` to `+3` slider with live readout (`0` = unity `1.0`).
- **Local Episodes Sort**: `Sort by Date Ascending` / `Descending`.
- **Miscellaneous**: `Appearance & Style`, `List Density`, `Show Episode Descriptions`, `Show Remaining Time`, `Local Notifications`, `Icon Badge`, `Podcast Discovery Region`, `Haptic Feedback`. There is no Podcast Index key setting; the app uses the notes server directory proxy or a build-time key.
- **Search**: `Super Search` (default on): when online, only the typed words go to spruceapp.fm for related words, and related shows, episodes and notes appear below the direct matches. All search works offline ([modules/search.md](modules/search.md)).

---

## Brand Typography

Spruce uses **Apple San Francisco (`SF Pro`)** as its sole brand typeface across the app, website, and marketing assets. Do not substitute Inter, Helvetica, Arial, Roboto, Google Fonts, or custom third-party display fonts.

- **Mobile App (`src/theme/themeModel.ts`)**: Zero bundled custom fonts — standard UI text leaves `fontFamily` unset so iOS renders native **San Francisco (`SF Pro`)** through CoreText and Android falls back cleanly to its native system sans. `PINE_TYPOGRAPHY` defines iOS HIG sizes/weights (`screenHeader`, `sectionHeading`, `rowTitle`, `displayTitle`) with `tabular-nums` for timers/durations/counts and zero manual negative `letterSpacing` so CoreText preserves San Francisco's optical tracking tables. Monospace (`Menlo` on iOS / `monospace` on Android) is reserved for invoices, keys, and code.
- **Website**: `--font: -apple-system, system-ui, "SF Pro Text", "Segoe UI", Verdana, sans-serif` (Apple San Francisco on Apple devices with native system fallbacks elsewhere; zero external webfont loads).
- **App Store Connect & Marketing Graphics (`assets/app-store/`)**: Render all creative text with authentic Apple **San Francisco** (`SF Pro Display` / `SF Pro Text` via macOS `/System/Library/Fonts/SFNS.ttf` or `-apple-system` in WebKit/Safari/CoreText).

---

## Native Build Notes (Xcode 26.2 / Swift 6.2, CNG & Zapstore)

- `postinstall` automatically runs `scripts/patch-expo-jsi-swift62.js` (Xcode 26.2 / Swift 6.2 fix) AND `scripts/patch-expo-audio-voice-boost.js` (`PINE_VOICE_BOOST_DSP_V6` CoreAudio Voice Boost + Smart Speed stereo tap; anchored, idempotent, and exits non-zero when an anchor no longer matches).
- `modules/pine-system-volume/` is autolinked via `expo-modules-autolinking` on both iOS and Android (hardware volume, AirPlay, Android DynamicsProcessing/LoudnessEnhancer, and on-device voice search).
- `plugins/withCloudBackup.js` configures Android Auto Backup (`allowBackup`, `pine_backup_rules.xml`, `pine_data_extraction_rules.xml` backing up `pine_cloud_backup.json`, `pine_notes.db*`, `pine_notes/`, and the anonymous credit key while excluding `pine_podcasts.db*`, downloaded media, Pear storage, and `SecureStore`), Android 11+ `<queries>` (11 wallet/payment schemes from `lightningWallets.json` + `RecognitionService`), iOS `LSApplicationQueriesSchemes` (generated from `lightningWallets.json`, 11 schemes), and iOS `AppDelegate.swift` `isExcludedFromBackup = true` for `pine_podcasts.db*`, downloaded media, and Pear storage.
- `app.json` configures `name: "Spruce"`, `slug: "spruce"`, `scheme: ["spruce", "pine"]`, bundle/package `com.spruceapp.player`, `expo-notifications` (`enableRemoteNotifications: false`), iOS `NSMicrophoneUsageDescription`, `NSSpeechRecognitionUsageDescription`, `NSPhotoLibraryUsageDescription` (required by Photos references in ExpoFileSystem and ExpoVideo; Spruce never asks for it), and `CFBundleDocumentTypes` / `UTImportedTypeDeclarations` for `.opml` / `.xml` / `.json` / audio & video handoff.
- `modules/spruce-carplay/` (iOS only) and `plugins/withCarPlay.js` add Apple CarPlay Audio. The `com.apple.developer.carplay-audio` entitlement is added only with `SPRUCE_ENABLE_CARPLAY_ENTITLEMENT=1` or `enableEntitlement: true` (see [modules/carplay.md](modules/carplay.md)).
- `zapstore.yaml` & `CHANGELOG.md` drive Zapstore Android release publishing (`zsp publish -q`; the repo does not script this step, see [setup.md](setup.md)).

```bash
npm install --legacy-peer-deps
npm run typecheck
npm test
npx expo prebuild
npx expo run:ios
npx expo run:android
```
