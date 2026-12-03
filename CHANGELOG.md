# Changelog

All notable changes to **Spruce** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-02

Initial release of **Spruce** (`spruceapp.fm`), a 100% free, open-source, privacy-first audio and video podcast player for iOS and Android built with Expo SDK 58 and React Native.

### Added

- **100% Free & Open-Source App (`GPL-3.0-or-later`)**:
  - Completely free to download and use across iOS App Store, Google Play, and Zapstore — no upfront paywall, no ads, no tracking, and no required accounts.
- **Power-User Interface, Swipe-to-Delete, Clean Typography & Appearance Studio**:
  - Clean 6-tab navigation (`Podcasts`, `Playlists`, `Notes`, `Add`, `Downloads`, `More`) with a persistent Mini-Player across tabs and detail screens (clean `Podcasts` tab with no unplayed-count badge clutter) and crisp system typography with tabular numerals (`tabular-nums`) for playback timers.
  - Native-feeling **Swipe-Left to Delete Downloads** across episodes, downloads queue, offline storage, and shows (with confirmation before bulk show deletion).
  - Built-in Smart Playlists (`Unplayed`, `Downloaded`, `In Progress`, `Recent (7 Days)`, `Starred`, `Video Podcasts`) plus a full Smart & Manual Playlist rule builder with priority sorting and auto-download matching.
  - 4-level Episode List Size density cycler and bulk `(≡)` Episode Actions (`Delete All`, `Mark All as Played/Unplayed`, `Lock/Unlock`, `Convert to Download`, `Share Media`).
  - Full-screen dark player with safe-area quick-skip bar (`>= 44px` tap targets), scrollable Show Notes with clickable links & live-highlighted timestamps, live-highlighted auto-scrolling Chapters, Queue, Bookmarks, Continuous Play HUD toggle, Sleep Timer (`End of Episode` / `End of Chapter`), touch gestures, native hardware Volume & AirPlay controls (`MPVolumeView` / `AVRoutePickerView` / `AudioManager`), and per-podcast settings overrides.
  - **Appearance & Style Changer**: 7 one-tap Style Combos, 6 Base Themes, and 8 Accent Tints applied live across the entire UI.
- **Smart Speed, Smart Skip & 2-Stage Bidirectional Voice Boost**:
  - **Smart Speed** (`Gentle | Balanced | Strong`): Real-time dead-air and silence trimming built on native PCM RMS analysis with stereo loudest-channel detection, smooth onset, zero seek-skips, instant speech recovery, and cumulative Time Saved tracking.
  - **Smart Skip (`Auto | Manual | Off`, default `Auto`)**: Automatically skips sponsor reads and ad segments using fast audio-fingerprint timestamp lookup, chapter markers, and transcript cues — showing a brief `Skipped Ad · Undo` pill in Auto mode or a floating `Skip Ad ⏭` button in Manual mode, with per-podcast overrides and rewind loop prevention.
  - **2-Stage Bidirectional Voice Boost & Leveling**: Real-time speech-gated AGC (`-16 dBFS` target, `-12 dB`..`+14 dB` with `-50 dBFS` noise freeze), Vocal EQ, and `-1.0 dBFS` limiter on iOS (CoreAudio tap) and Android (`DynamicsProcessing` + `LoudnessEnhancer`).
- **Automatic Notes & Transcripts**:
  - Optional anonymous pay-as-you-go Bitcoin Lightning top-up credits (`Add Credits` — zero user accounts, zero tracking, zero listening logs, 100% ad-free transcripts, and **all generated notes & transcripts stay permanently on your device forever** even at `$0.00` balance).
  - Dedicated top-level **Notes & Transcripts** settings screen (`More → Notes & Transcripts` and `Settings → Notes & Transcripts`) plus a per-podcast **Transcribe Episodes** toggle so you can exclude any podcast you never want transcribed.
  - **Obsidian-Ready `.md` Exports**: YAML frontmatter (`spruce-notes`), TL;DR, timestamped Key Highlights, Books/Tools/People, Links, Quotes, and ad-free Full Transcript (with remote image beacons stripped) — export directly to Obsidian (`obsidian://new`), native Share Sheet, or Copy Markdown.
  - **Privacy-Preserving Natural-Language Search ("Ask Your Notes")**: Ask natural-language questions with on-device voice dictation, offline local search fallback, timestamp jump playback, audio clip export, Bookmarks-to-Notes correlation, and instant MP3 redownload.
- **Full Audio & Video Podcast Support**:
  - Native playback for MP3/M4A/AAC audio and MP4/HLS (`.m3u8`) video podcasts with Picture-in-Picture, Fullscreen landscape mode, Fit/Fill scaling, background audio playback, lock-screen controls, and AirPlay.
  - Support for Podcasting 2.0 `podcast:alternateEnclosure` and `media:group` feeds with seamless live switching between Audio and Video variants at the current playback timestamp.
- **Podcast Index Directory, On-Device Voice Search, Fresh Artwork & Direct URL Import**:
  - Unified search and charts combining Podcast Index API v1.0 (with Keychain-stored credentials), Apple Podcasts / iTunes, and fyyd.de, plus Trending Podcasts, `All | Audio | Video` filters, and private on-device **Voice Search** (`SFSpeechRecognizer` on iOS / `SpeechRecognizer` on Android).
  - Automatic artwork refresh from `podcast:images` srcset, `media:group`, and RSS/directory lookup (strictly skipping private/tokenized feeds), cache-busting refreshes, per-show & global artwork refresh, episode-to-podcast cover fallbacks, and custom artwork overrides.
  - OPML 1.0/2.0 import & export (including iOS *"Send to Application → Spruce"*), standalone local file import, and **Direct Audio/Video URL Import** with strict MIME validation.
- **Podcasting 2.0 Value-for-Value (V4V) Lightning Zaps**:
  - One-time **Episode Zaps** and **Podcast Zaps** (with Boostagram TLV messages, BOLT11 amount verification, and transparent creator split breakdowns) for `<podcast:value>` feeds using any Lightning wallet installed on your phone — zero custody, zero accounts, zero realtime streaming.
- **Pear / Holepunch Zero-Server P2P Sync & Automatic iCloud / Google Cloud Backups**:
  - Live, end-to-end encrypted multi-device phone-to-phone sync across iOS & Android via Holepunch (`Hyperswarm` + `Corestore`), mutual keyed BLAKE2b authentication, LWW CRDT state merging, and `spruce://pair` linking — plus optional gPodder v2 / Nextcloud GPodderSync.
  - Automatic lost-phone backup & replacement-phone recovery via native iOS iCloud Device Backup and Android Auto Backup / Google Backup (`Settings`, `Episodes`, `Podcasts`, `Playlists` toggles strictly controlling `pine_cloud_backup.json`, while `pine_notes.db` / `pine_notes/` and the anonymous credit key stay backed up, and `pine_podcasts.db*`, large downloaded media, Pear storage, and Keychain/SecureStore secrets are excluded).
- **Reliable Download Manager, Adaptive Background Refresh & Siri Shortcuts**:
  - Atomic `.part` downloads, VPN / Private Relay-friendly Wi-Fi-only policy, bounded concurrency, stall watchdog, per-podcast retention rules, battery-friendly adaptive background refresh (`ETag`/`304`), notifications, OS badge sync, and full `spruce://` Siri Shortcuts.

[1.0.0]: https://github.com/ostermayer/spruce/releases/tag/v1.0.0
