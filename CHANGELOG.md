# Changelog

All notable changes to **Spruce** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **Now-playing bar**: The now-playing bar no longer shows twice when you go back from a playlist or show, and it now sits above a screen's bottom toolbar, as it does above the tab bar.
- **Smart Speed word clipping**: Smart Speed now returns to normal speed on the first sound louder than the pause, so soft word starts and quiet speakers are no longer sped up. The silence level now adapts to each episode's room tone and speech level, and never trims more than before. Speech also returns to normal speed if Smart Speed stops getting audio levels, the player refuses a speed change, the stream buffers, or playback stops.
- **"Newest only" keeps episodes you queue**: An older episode you add with Play Next or Add to Queue now stays in Unplayed, even after you take it out of Up Next. This applies on the device where you queued it.
- **Device Sync no longer moves your Newest only start**: When you subscribe again to a show on another device, this device keeps its own start point for older episodes. Start points that sync already moved stay as they are.
- **gPodder shows start at your last sync**: A show added on another gPodder or Nextcloud client now starts Newest only at your previous sync, so episodes published since then count as unplayed. Your first sync still imports your library with only each show's newest episode unplayed.
- **Restored shows stay quiet**: A show restored without its episodes no longer archives or announces its whole back catalogue on its first refresh. A cloud restore no longer downloads episodes you already played.

## [1.0.1] - 2026-12-10

### Added

- **Notes Library**: Browse your episode notes by podcast in a show-artwork Folders grid (default) or an expandable Tree view. Notes are saved as plain Markdown `.md` files inside per-show folders, with a dedicated Processing screen for active jobs.
- **My Notes (free personal notes)**: Write your own notes for any episode in a rich-text editor or plain Markdown, both backed by one Markdown document. My Notes saves automatically offline, shows up in search and `.md` exports, and opens from the note screen, episode menu, or player.
- **0.05x playback speed picker**: One speed picker with a slider, - and + step buttons in 0.05x increments, and one-tap presets across global Settings, per-show overrides (with Use Global), and the player (0.5x to 2.0x for audio, 0.5x to 3.0x for video).
- **Credits & Spending page**: Open from the Notes gear menu or More to view your balance, add credits, browse monthly Notes and Ask Your Notes spending by episode, check Archive cost and next renewal, and see top-ups recorded from 1.0.1 onward (kept on your device only).
- **Manual Skip Ad pill for possible ads**: Uncertain ad reads are never skipped automatically. Instead, the player shows a manual Skip Ad button while playback is inside a possible ad segment.
- **More Lightning wallets**: Added Muun, Glow, and Blink to the Lightning wallet list.

### Changed

- **Swipe to unsubscribe**: On the Podcasts tab, swiping left on any show now offers Unsubscribe (with confirmation, removing the show and its downloads). Delete All Downloads stays inside each show's screen.
- **Quiet credits bar**: The Notes tab shows the credit balance bar only when your balance is $1.00 or less, or when you have no credits.
- **Plain Markdown sharing**: Notes share and copy as standard Markdown `.md` files through your phone's share sheet, with no third-party note app tie-ins.
- **Cleaner zap flow**: The post-payment check now says Done instead of Mark Paid. Keysend-only shows explain which wallets support keysend, and Spruce shows the exact satoshi amount with a Copy Amount button before opening Zeus.
- **Player speed sheet**: Moved the show-only switch under the presets so the full speed sheet fits cleanly on 6.3-inch phones without clipping.
- **Updated Lightning wallet list**: Removed Primal and Breez from the direct wallet buttons.

### Fixed

- **Phoenix wallet links**: Fixed Phoenix payment links so invoices open cleanly in Phoenix.
- **Android catch-up and release polish**: Brings all cross-platform improvements shipped since the 1.0.0 Android APK, including private-feed notes fixes, credit refund handling, release hardening, menu and readability polish, Smart Speed pacing preview, and quiet notification defaults.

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

[1.0.1]: https://github.com/ostermayer/spruce/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/ostermayer/spruce/releases/tag/v1.0.0
