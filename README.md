# Spruce Podcast Player

**Spruce** ([spruceapp.fm](https://spruceapp.fm)) is a **100% free, open-source, privacy-first** audio and video podcast player for **iOS and Android** built with **Expo SDK 58 / React Native 0.88 / TypeScript**.

Spruce combines a clean, utilitarian power-user mobile interface with **Smart Speed** dead-air trimming, **Smart Skip** automatic ad skipping, **2-stage bidirectional Voice Boost & Leveling**, optional **Notes & Transcripts** (ad-free searchable transcripts, portable Markdown `.md` notes, and natural-language search), **full MP4/HLS video & dual Audio/Video podcast support**, **Podcast Index + Apple + fyyd discovery with on-device voice search**, **Podcasting 2.0 Value-for-Value (V4V) Lightning Zaps**, **Pear / Holepunch zero-server P2P sync**, and **automatic iCloud & Google Cloud Backups**.

- **Website**: [https://spruceapp.fm](https://spruceapp.fm)
- **Source**: [https://github.com/ostermayer/spruce](https://github.com/ostermayer/spruce)
- **Android FOSS Release (Zapstore)**: [Zapstore](https://zapstore.dev) (`zapstore.yaml`)
- **Pricing.** Spruce is free and open source on iOS, Google Play and Zapstore, with no upfront fee, unlock, subscriptions, ads or tracking. Only **Notes & Transcripts** and **Archive Mode** use prepaid credits. Add credits through the App Store or Lightning on iOS, Google Play Billing or Lightning on Play installs, or Lightning on other Android installs. Your existing notes remain available at a zero balance.
- **Changelog**: [`CHANGELOG.md`](./CHANGELOG.md)

---

## Highlights & Key Features

### 1. Smart Speed, Smart Skip & 2-Stage Bidirectional Voice Boost
- **Smart Speed (`Gentle | Balanced | Strong`)**: Raises the playback rate during long pauses and never seeks. Levels come from Expo SDK 58 `expo-audio`'s CoreAudio `MTAudioProcessingTap` on iOS (loudest channel, so a panned speaker still counts) and from the Visualizer on Android. The silence threshold adapts to each episode's room tone and speech level and is capped at the old preset level (`-45` / `-43` / `-41 dBFS`), so it never trims more than before. The first frame above the threshold restores the base rate, so soft word starts stay at normal speed. A boost needs a `550` / `450` / `360 ms` hold, waits out a cooldown after each wake, lasts at most 4 s, and also ends when the meter stalls, the stream rebuffers or playback jumps. Zero render-thread overhead when off, and a cumulative **Time Saved** total.
- **Smart Skip (`Auto | Manual | Off`, default `Auto`)**: Automatically skips sponsor reads and ad segments using fast audio-fingerprint timestamp lookup (`audioHash` + `episodeKey`), chapter markers, and local transcript cues:
  - **Auto Smart Skip**: Jumps cleanly past detected ad segments and displays a 6-second **`Skipped Ad · Undo`** pill (with manual-rewind dismiss guard so you are never trapped if you want to hear a promo code).
  - **Manual Smart Skip**: Shows a prominent floating **`Skip Ad ⏭`** button whenever playback enters an ad segment.
  - Configurable globally in `Settings → Player`, in the Player audio modal, and per-podcast.
- **2-Stage Bidirectional Voice Boost & Leveling**: Real-time speech-gated AGC (`-16 dBFS` target, `-12 dB`..`+14 dB` with `-50 dBFS` noise freeze) + Vocal EQ + `-1.0 dBFS` limiter on iOS CoreAudio (`scripts/patch-expo-audio-voice-boost.js`) and Android `DynamicsProcessing` + `LoudnessEnhancer`, so quiet guests stay clear and loud ads stay tame.

### 2. Automatic Notes & Transcripts
- **Never Forget What You Learned While Listening**: Optional pay-as-you-go service (`spruceapp.fm`) that generates ad-free searchable transcripts and structured Markdown notes for your episodes — with zero user accounts, zero tracking, and zero listening logs.
- **Permanent On-Device Ownership**: All generated notes and transcripts are stored permanently on your device (and included in iCloud / Google Device Backup). **Notes never disappear if your balance reaches `$0.00`** — existing notes, transcripts, offline local search, and Markdown `.md` exports stay available forever.
- **Per-Podcast Controls**: Dedicated top-level **Notes & Transcripts** settings screen (`More → Notes & Transcripts` and `Settings → Notes & Transcripts`) plus a per-podcast **Transcribe Episodes** toggle so you can exclude any show you never want transcribed. Private feeds work too when the episode's file opens without a saved password: Spruce sends its audio or video link, which can include your personal access code, but not the feed address or saved login. **Skip Private / Authenticated Feeds** (off by default) leaves out the feeds Spruce recognizes as private.
- **Portable Markdown `.md` Exports**: Structured YAML frontmatter (`generator: "Spruce"`, `tags: [podcast, spruce-notes, ...]`), `## My Notes`, `## TL;DR`, timestamped `## Key Highlights`, `## Books, Tools & People Mentioned`, `## Important Links & Resources`, `## Figures, Stats & Notable Quotes`, and ad-free `## Full Transcript` (with remote image tracking beacons stripped). Export via Share `.md`, Export All, or Copy Markdown.
- **Natural-Language Search ("Ask Your Notes") & Audio Clips**: Ask natural-language questions via keyboard or private on-device **Voice Search**, jump straight to `[MM:SS]` timestamps, export short audio clips, correlate Bookmarks to Notes, and redownload deleted MP3s in one tap.

### 3. Power-User Interface, Swipe-to-Delete & Appearance Studio
- **Clean 6-Tab Navigation**: `Podcasts`, `Playlists`, `Notes`, `Add`, `Downloads`, and `More` with persistent `MiniPlayerBar` across tabs and detail screens (clean `Podcasts` tab with zero unplayed-count badge clutter) and crisp native system typography with `tabular-nums` playback timers.
- **Swipe-Left to Delete Downloads**: Smooth horizontal swipe-left across downloaded episodes, active/queued/failed downloads, offline storage, and shows with downloads (`Delete`, `Cancel`, and `Delete Downloads` with confirmation).
- **Default Built-in Playlists & Smart Playlist Rule Builder**: Ships with **Unplayed** first alongside **Downloaded**, **In Progress**, **Recent (7 Days)**, **Starred**, and **Video Podcasts**, plus full AND/OR rule filtering, priority sorting, and auto-download matching.
- **Full-Screen Dark Player**: Safe-area quick-skip strip cleanly below Dynamic Island (`>= 44px` tap targets), scrollable Show Notes with clickable links & timestamps, Chapters, Queue, Bookmarks, Continuous Play toggle with HUD toast, native **AirPlay** (`AVRoutePickerView`; the phone's buttons set the volume), Sleep Timer (`End of Episode` / `End of Chapter`), and touch gestures.
- **Appearance & Style Changer (`Settings → Appearance & Style`)**: 7 one-tap Style Combos, 6 Base Themes, and 8 Accent Tints applied live across the entire UI.

### 4. Full Audio & Video Podcasts, Open Discovery, Fresh Artwork & V4V Lightning Zaps
- **Full Audio & Video Playback**: Native MP3/M4A/AAC audio + **MP4 / HLS (`.m3u8`) video podcasts** with Picture-in-Picture, Fullscreen landscape (`Force Landscape Video`), Fit/Fill scaling, background audio, AirPlay, and live seamless **Audio/Video variant switching** (`podcast:alternateEnclosure` / `media:group`).
- **Podcast Index + Apple + fyyd Discovery + On-Device Voice Search**: Unified search & **Trending Podcasts** with optional Keychain-stored Podcast Index API credentials, `All | Audio | Video` filters, `VIDEO` badges, private on-device **Voice Search** (`SFSpeechRecognizer` / Android `SpeechRecognizer`), fresh artwork refresh (skipping private feeds), OPML 1.0/2.0 (*"Send to Application → Spruce"*), local media import, and **Direct Audio/Video URL Import**.
- **Podcasting 2.0 Value-for-Value (V4V) Lightning Zaps**: Send one-time **Episode Zaps** and **Podcast Zaps** to `<podcast:value>` feeds using any Lightning wallet installed on your phone (Zeus, Phoenix, Muun, Glow, Blink, Alby Go, Wallet of Satoshi, Strike, BlueWallet, or universal `lightning:`) — with Boostagram TLV `7629169` (`app_name: "Spruce"`), BOLT11 amount verification, transparent split breakdowns, and keysend fallback copy. Zero custody, zero realtime streaming.

### 5. Reliable Downloads, Pear P2P Sync, Cloud Backups & Siri Shortcuts
- **VPN / Private Relay-Aware Download Manager**: Atomic `.part` downloads with HLS `.m3u8` guard, Wi-Fi-only policy compatible with VPN / iCloud Private Relay, bounded `1–3` concurrency, 3-minute stall watchdog, and per-podcast retention rules.
- **Pear / Holepunch Zero-Server P2P Sync**: Live, end-to-end encrypted multi-device phone-to-phone sync across iOS & Android (`Hyperswarm` + `Corestore`, keyed BLAKE2b mutual auth, deterministic LWW CRDT merge) with zero cloud servers — plus optional gPodder v2 / Nextcloud GPodderSync.
- **Automatic iCloud Backup (iOS) & Google Backup (Android)**: Dedicated `More → iCloud Backup` / `Google Backup` screen with 4 toggle rows (**Settings**, **Episodes**, **Podcasts**, **Playlists**) strictly controlling what podcast data is written into `pine_cloud_backup.json` for automatic lost-phone recovery, while permanently owned Notes & Transcripts (`pine_notes.db` / `pine_notes/`) and the anonymous credit key stay backed up, and `pine_podcasts.db*`, large downloaded media, Pear storage, and Keychain/SecureStore secrets are excluded.
- **Adaptive Background Refresh & Siri Shortcuts**: Native OS `BGTaskScheduler` / `WorkManager` refresh (`ETag`/`304`, notifications, OS badge count) and full `spruce://` Siri Shortcuts.

---

## Project Structure

```text
src/
├── app/                         # Expo Router screens
│   ├── (tabs)/                  # 6-tab shell: podcasts, playlists, notes, add, downloads, more
│   ├── player.tsx               # Full-screen Player + Video + Smart Speed + Smart Skip + Voice Boost + Episode Zap + Notes
│   ├── note/[id].tsx            # Notes & Transcripts viewer, clip jump, Markdown export
│   ├── storage.tsx              # Offline Storage & Download Library Manager (swipe-to-delete)
│   ├── podcast/[id].tsx         # Podcast detail, episode list, Refresh Artwork & Podcast Zap
│   ├── podcast/[id]/settings.tsx# Per-podcast overrides (incl. Smart Skip & Transcribe Episodes)
│   ├── playlist/[id].tsx        # Playlist detail + (≡) actions + 4-level list size
│   ├── playlist/editor.tsx      # Smart & Manual Playlist builder
│   ├── episode/[id].tsx         # Episode notes, chapters, transcripts, bookmarks, Notes & Episode Zap
│   └── settings/                # global, appearance, notes, backup (iCloud/Google), tools, sync, shortcuts, stats, about
├── components/                  # DowncastUI, EpisodeRow, SwipeToDeleteRow, swipeMath, EpisodeActionSheet, MiniPlayerBar, PodcastArtwork, PineLogo, VideoPodcastStage, VoiceSearchButton, BoostZapModal, NotesPaywallModal
├── engine/
│   ├── discovery/               # podcastIndexClient (RFC 3174 SHA-1) & directoryService (Podcast Index + Apple + fyyd)
│   ├── downloads/               # downloadManager, urlImportUtils, networkPolicy, retentionRules
│   ├── notes/                   # notesModel (pure TS SHA-256, audio fingerprint, ad-free Markdown, hybrid search, exclusions), notesStorage, notesService
│   ├── parser/                  # RSS/Atom/Podcasting 2.0/Podlove parser & OPML
│   ├── playback/                # audioController (expo-audio/video), silenceTrimmer (Smart Speed), smartSkip (Auto/Manual ad skip), voiceBoost (2-stage AGC/EQ/limiter)
│   ├── playlists/               # smartPlaylistEngine
│   ├── refresh/                 # adaptiveScheduler & backgroundTask
│   ├── storage/                 # database (expo-sqlite schema v4), secureSecrets, cloudBackup & cloudBackupModel
│   ├── sync/                    # pearSyncModel (CRDT), pearSyncClient, gpodderSync
│   ├── v4v/                     # value4value (Podcasting 2.0 V4V splits, LNURL-pay BOLT11 verification, Boostagram TLV)
│   ├── utils/                   # formatters & incomingFileBus
│   └── __tests__/               # Unit test suites (engine, v4v, notes, sync, playback, ...)
├── models/types.ts              # Core TypeScript domain models & defaults
├── store/usePineStore.ts        # Central Zustand coordinator
└── theme/                       # theme.ts & themeModel.ts (Overcast-clean typography, 7 Combos, 6 Themes, 8 Accents)
modules/pine-system-volume/      # Local Expo native module: iOS MPVolumeView/AVRoutePickerView/SFSpeechRecognizer & Android AudioManager/DynamicsProcessing/SpeechRecognizer
plugins/withCloudBackup.js       # Expo Config Plugin: Android Auto Backup, Lightning/Speech <queries>, & iOS iCloud exclusions + wallet query schemes
workers/pear-sync.js             # Holepunch Bare P2P worklet (Hyperswarm + Corestore)
scripts/                         # patch-expo-jsi-swift62.js & patch-expo-audio-voice-boost.js (postinstall)
zapstore.yaml                    # Zapstore Android release manifest
CHANGELOG.md                     # Keep a Changelog release notes
```

---

## Getting Started

Because Spruce includes custom and native modules (`modules/pine-system-volume`, `expo-bare-kit`, `expo-audio`, `expo-video`, `expo-background-task`, `expo-secure-store`), build and run as a native development or release build rather than Expo Go.

```bash
# Install dependencies (automatically runs Swift 6.2 & Voice Boost native patches)
npm install --legacy-peer-deps

# Typecheck & run unit tests
npm run typecheck
npm test

# Generate native iOS & Android projects (Continuous Native Generation)
npx expo prebuild

# Run locally on iOS or Android
npx expo run:ios
npx expo run:android
```

### Security & Privacy
- Private RSS feed passwords, Podcast Index API credentials, Pear P2P 256-bit sync keys, and gPodder/Nextcloud passwords live **exclusively** in iOS Keychain / Android Keystore (`expo-secure-store`) — never in SQLite, OPML exports, JSON/cloud backups, or P2P sync payloads.
- Private or query-tokenized RSS feed URLs are never sent to external directory artwork lookup or Notes & Transcripts endpoints.
- HTTP Basic Auth is strictly HTTPS-only and scoped to the feed's origin host (never leaked to third-party media CDNs).
- Pear P2P sync keys require a cryptographic CSPRNG (`crypto.getRandomValues` / `hypercore-crypto`) and authenticate peers with keyed BLAKE2b mutual challenge-response.

---

## Documentation & License
- Website: [https://spruceapp.fm](https://spruceapp.fm)
- Detailed architecture & full settings reference: [`doc/README.md`](./doc/README.md)
- Release notes: [`CHANGELOG.md`](./CHANGELOG.md)
- License: **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)** — see [`LICENSE`](./LICENSE).

> **Contributor & App Store Note**: All third-party forks and redistributions are strictly governed by the GNU GPL-3.0 copyleft terms. By submitting a pull request to this repository, you grant the project maintainers permission to also distribute your contribution in official Spruce builds on the Apple App Store and Google Play under those stores' standard distribution terms.
