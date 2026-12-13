# Changelog

All notable changes to **Spruce** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **"Added" in charts after a relaunch**: The Add tab now remembers the Apple and Podcasting 2.0 ids of shows you add from search or charts, so a chart row listed under another feed address still reads Added after you restart the app, instead of offering to subscribe to the same show twice. The ids stay on your device, and feed logins are never saved with them. Podcast Index search results and chart rows now keep their Apple and Podcasting 2.0 ids too.
- **Two shows that share an id stay two shows**: Search no longer joins two different shows into one row when directories give them the same Podcasting 2.0 id but different Apple ids, so a Zap can never go to the other show's recipients. One feed address is always one row, and a row only takes Zap recipients from a copy of its own feed. A row whose ids point to two different shows you follow no longer reads as Added.
- **Subscribing at a reused feed address**: When a show you follow has moved to a new feed address, subscribing to its old address no longer overwrites the show you follow. Spruce says it can't add that feed, and a restore skips it and says how many shows it skipped. The skipped show's play progress, stars and bookmarks go to the show that moved only when the backup holds that same show from before its move; otherwise they are not restored. gPodder sync stops retrying such a feed. A show's old address also stops reading as Added once the show moves.
- **"Added" needs a matching Apple id**: A row at the feed address you follow (over http or https, with or without a trailing slash) always reads Added, so you never subscribe to one feed twice. Any other search or chart row no longer reads Added, or opens a show you follow, when its Apple id disagrees with that show's, when its id is shared by two shows you follow, or when only an old feed address links them. A Podcasting 2.0 id links rows to a show but never splits them, as directories fill it in inconsistent ways. Chart rows never mix in a Podcast Index feed listed under another Apple id, and Zap recipients are only taken for the feed they were listed for. Podcast Index recipients are found for a feed listed there over another scheme or with a trailing slash.
- **Failed notes explain how to recover**: When a note fails for an episode that Spruce knows only by its audio link, the note now says what to do if Retry keeps failing: the episode's audio link may have changed, so delete the note and capture the episode again. VoiceOver reads the same hint in the Notes list.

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
