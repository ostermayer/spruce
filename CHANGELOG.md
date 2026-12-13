# Changelog

All notable changes to **Spruce** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Show priority levels**: Shows have a priority level: Top, High, Medium High, Medium, Normal, Low or Last (Normal by default). Set it in a show's settings, or raise and lower it in Podcasts → Edit with the Priority sort. Settings → Unplayed Order sorts Unplayed by Newest, Oldest, Alphabetical or Priority. Priority Play plays higher-priority shows first, and within a level it follows the list's order. When you tap an episode in a playlist, playback starts there, and unplayed episodes of higher-priority shows above it play next. Up Next, on your phone and in CarPlay, always shows the episode that plays next. Update Spruce on every device: reordering shows on an older version resets their levels to Normal.

### Changed

- **Continuous Play from a show**: When you play an episode from inside a show and that show has no more episodes to play, Spruce now moves on to the next episode in your Unplayed playlist instead of stopping or starting the show over. New episodes play before Loop Lists repeats old ones. Your Continuous Play setting still decides whether playback goes on. Each Unplayed episode plays once, and playback stops when nothing new is left. Episodes you skipped with Next stay skipped after Spruce restarts, and an episode another device marks played is skipped too. Files you imported yourself never play on their own after a podcast, and the end of an imported file does not move on to your podcasts.
- **Priority Play and Next**: A smart playlist with Priority Play is now queued by priority, and Next walks through every episode in that order instead of jumping back and forth between the same two. Episodes you already finished or archived are skipped, unless you placed them with Play Next or Add to Queue, or they are in a playlist you built yourself.
- **Loop Lists**: Loop Lists now plays the whole list again instead of repeating one episode, including the episodes you had already played, and the end of a show goes on to the unplayed episodes you never reached. A playlist that refreshes while Loop Lists is on keeps the episodes you already played in Up Next. When the list starts over, an episode that no longer belongs to a smart playlist (for example, a deleted download in Downloaded) is passed over, and if nothing else is left to play, playback stops instead of repeating the episode that just ended.
- **No surprise back catalogue**: Playing a new episode of a show no longer runs on into the older episodes the show already had when you subscribed. Start one of those older episodes to listen through the back catalogue.
- **Add to End of Queue**: Adding an episode you already played past moves it to the end of the queue, so it plays again. Episodes you add to the end stay at the end when a playlist with Priority Play refreshes. Adding an episode that is already coming up moves it to the end too, so an episode you already played in a playlist such as Starred plays again when its turn comes. The episode playing now no longer offers Add to End of Queue, as it does not offer Play Next.

### Fixed

- **Notes clips**: A clip that ends at the end of the episode now stops there instead of playing the next episode, and it ends a Sleep Timer set to the end of the episode. A clip that loads after you picked another episode no longer stops that episode.
- **Up Next**: Tapping an episode in Up Next keeps your Play Next choices and removed episodes.
- **Auto-advance**: Pausing, resuming, seeking, starting a clip, setting a Sleep Timer, marking the episode played, deleting it or picking another episode just as an episode ends is no longer overridden by auto-advance. The lock screen then never shows an episode Spruce does not show. This also works from the lock screen, CarPlay and headphones. Download cleanup at the end of an episode never deletes the episode that is playing or about to play, and a cleanup error no longer stops or pauses playback.
- **Next**: If Spruce cannot start the next episode (for example, on Wi-Fi-only streaming), playback pauses and the reason stays on screen.
- **CarPlay Up Next**: Picking an episode from Up Next in CarPlay keeps your queue, your Play Next choices and removed episodes. Picking an episode from a show, Unplayed or Downloads in CarPlay starts that list, as before.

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
