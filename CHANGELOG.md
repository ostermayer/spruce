# Changelog

All notable changes to **Spruce** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-04

First release of **Spruce** (`spruceapp.fm`), a free, open-source, privacy-first audio and video podcast player for iOS and Android.

Spruce is free on every store, with no account, no ads and no tracking. The only charges are two optional services, Notes & Transcripts and Archive, paid with anonymous Bitcoin Lightning credits. Your notes stay on your device even at a $0.00 balance.

### Added

- **Your library**
  - Tabs: Podcasts, Playlists, Add, Downloads, Notes and More, with a mini player on every screen.
  - Smart playlists (Unplayed, Downloaded, In Progress, Recent, Starred, Video) and your own smart or manual playlists.
  - "Newest only" for new subscriptions: older episodes wait in the show's list instead of filling Unplayed.
  - Swipe left to delete a download, with Undo.
  - Episode list density, bulk episode actions, per-show settings and an Appearance screen with style combos, themes and accent tints.
- **Listening**
  - Smart Speed trims silence and keeps a Time Saved total.
  - Smart Skip skips ad breaks found by chapter titles, transcript cues and Notes, with Undo.
  - Voice Boost levels quiet and loud speakers.
  - Chapters, bookmarks, a sleep timer, the queue with Play Next, and Continuous Play.
  - Show notes keep the show's own layout, including nested lists, links and tappable timestamps.
  - Video podcasts (MP4 and HLS) with Picture in Picture, and switching between audio and video versions of an episode.
  - Apple CarPlay, AirPlay and lock-screen controls.
- **Finding shows**
  - Top Podcasts follows Apple's chart for your region, with show details from Podcast Index.
  - Search across Podcast Index, Apple Podcasts and fyyd, with on-device voice search.
  - OPML import and export, and import of an audio or video file by URL.
- **Search that works offline**
  - Every search box searches your library on the device first, with or without a network.
  - Super Search, when you are online, adds related shows and episodes. Only the words you type leave your phone, and they are not stored. You can turn it off in Settings.
- **Notes & Transcripts (optional, paid with credits)**
  - Transcripts and Markdown notes for the episodes you choose, ready for Obsidian, with search and "Ask Your Notes".
  - Per-show control over which podcasts are transcribed. Private feeds are never sent.
- **Archive (optional, paid with credits)**
  - Keeps a copy of every episode you download, for the podcasts you choose (all of them by default).
  - Browse the Archive by show, collapse shows, jump to a show and search it offline.
  - Download an archived episode back. It returns as unplayed with its original publish date.
  - Deleting from the Archive always asks twice.
- **Your data**
  - Device Sync: end-to-end encrypted sync between your phones and tablets with no server (Pear / Holepunch).
  - Optional gPodder and Nextcloud sync.
  - Automatic device backup (iCloud Backup on iOS, Android device backup on Android) plus full backup and restore to a file.
- **Value for Value**
  - Send Lightning zaps and boostagrams to Podcasting 2.0 creators with any Lightning wallet on your phone.
- Layouts follow the window, so Spruce fits iPad and resizable displays.

[1.0.0]: https://github.com/ostermayer/spruce/releases/tag/v1.0.0
