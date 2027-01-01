# Changelog

All notable changes to **Spruce** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Follow the transcript while you listen**: on the Transcript tab, in Notes and on the episode page, the line that plays now is highlighted and stays in view. Press Play or tap a line there and you stay on the transcript. Scroll by hand to look around, then tap Back to now. It works when the transcript's times fit your copy of the episode. In Notes it also works for many downloads that have other ads than the copy the note was made from. In other episodes the transcript works as before.

### Fixed

- **Play in Notes opens the player for streamed episodes too**: the episode played, but the player did not open. The same happened with downloads of some password-protected feeds.

## [1.0.6] - 2026-12-26

Android build 16 (1 January 2027) replaces build 13.

### Added in build 16

- **Smart Speed for each show**: a show's settings now have their own Smart Speed choice: on, off, or the same as everywhere else. It syncs and backs up with the show.

### Changed in build 16

- **Smart Speed shortens more pauses**: it now works as well at 1.5x and 2x as at normal speed, starts a little sooner, and shortens each pause more. The speed sheet tells you when your listening speed leaves no room to shorten pauses.
- **Better ad times for episodes you already have**: when you next play or download an episode whose ads Spruce found earlier, it checks once for more exact times. Until they arrive, Smart Skip keeps using the times it has.
- **Lightning on Google Play installs**: Add Credits offers Lightning below the Google Play packs, as on iPhone.

### Fixed in build 16

- **Smart Speed's saved time** no longer counts moments when Spruce could not measure the sound.
- **Smart Skip on Auto skips sure ads again**: in some downloaded episodes a pause near the start or end of an ad left only the Skip Ad button. Those ads are now skipped, also in very long episodes and before a short outro. Episodes you already have are checked once more when you next play them.
- **Your saved Recovery Key is never replaced by accident**: when Spruce cannot read the key saved on your device, it no longer makes, restores or removes one. It says so, and you can try again. It also keeps the balance and any unfinished payment of that key, and a device backup no longer replaces a key that was read late.
- **A waiting store purchase keeps its credits for your own Recovery Key**: with a store purchase waiting for a key, starting a Lightning payment no longer makes a new key that takes it. That also holds when the store does not answer: Spruce says so, and asks you to try again or restore your key. On a device where Google Play purchases cannot work at all, Lightning still works.
- **Changing your Recovery Key during a Lightning payment**: a restore now waits until the payment is saved, and warns you before it replaces a key that may receive credits. It names the balance and any payment still being confirmed, and asks again if they grew.
- **The right balance after two payments at once**: a store purchase and a Lightning payment that finish together no longer show the older balance.
- **Unfinished Lightning payments**: reopening Add Credits no longer puts an old invoice over the one you just asked for. It keeps the invoice's amount for Try Again, shows a second open invoice after the first is paid, and says when a payment is already being confirmed.
- **Lightning payments made just before Spruce restarts** are added to your top-up history, also when you open Add Credits right after the start.
- **Credits & Spending** shows a Lightning payment as soon as its credits arrive.
- **Lightning amounts** say which one is selected with VoiceOver and TalkBack, and stay inside their buttons at large Text Size.
- **Add Credits now says how private feeds work**: the screen said private feeds are skipped. In fact Notes and Archive work with them when the episode's file opens without your saved password, unless you turn on Skip Private / Authenticated Feeds, which leaves out the feeds Spruce recognizes as private. The screen now says what is sent: the episode's audio or video link, which can include your personal access code, but not your saved password. The message for a private episode that was not sent no longer promises notes for files that need a password. The screen also says that the half price for episodes other listeners already have is for public episodes.

### Added

- **App icons**: in Settings > Appearance > App Icon, choose one of five pictures (Classic, Night Sky, Winter, Pixel, Retro) in one of six colors, see it in a live preview, and tap Use This Icon. iPhone shows a short notice when the icon changes. Today's icon stays the default.
- **Show previews** let you see the episodes in a search result or chart, then play or download one without subscribing. Tap Add later to keep up with the show. Your saved downloads and progress carry over.
- **Text Size**: in Settings > Appearance > Text Size you can make text bigger or smaller, from 80% to 200%. Set it for all text at once, or on its own for menus and lists, chapters, notes and transcripts. For example, keep menus as they are and read transcripts larger. Sample lines below the controls show each size as you change it. Reading text grows to twice its size at most, and buttons and small labels only a little, so words and controls keep fitting the screen. Your phone's own text size still applies. Your backups keep it, but it is not synced to your other devices.
- **Chapter marks on the progress bar**: a thin line marks where each chapter starts, and dragging the scrubber shows the chapter title.
- **Chapters inside the audio file**: Spruce now shows chapters, and their pictures, that a show keeps inside a downloaded or imported MP3 file, as Accidental Tech Podcast does. A chapter's picture shows while that chapter plays. Smart Skip skips their sponsor chapters by itself only while that downloaded file plays.
- **Version in Settings**: the bottom of Settings shows which version and build of Spruce is installed. You can copy it for a bug report.
- **New-episode alerts on Android when Spruce is closed**: Android's scheduled check now runs even after Android has closed Spruce. It looks for new episodes of the shows you get alerts for and tells you, once per episode. Downloads and ad finding start when you open Spruce.

### Changed

- **Automatic Notes only for episodes you play**: Automatic Notes now starts while you listen, never just because an episode downloaded, so credits go only to episodes you play. If you listen offline, Notes are made the next time you play the episode online.
- **A smaller timeline knob**: on iPhone the player's timeline knob is a small round dot instead of a large oval.
- **Faster with big libraries**: screens, lists, playlists, refreshes and startup do less work, so a large library opens, scrolls and refreshes faster.
- **Fewer repeated requests**: Spruce asks the server less often for ad times, video matches and search help it already has.
- **No volume slider in the player**: the phone's own volume buttons set the volume, so the player's slider and its two speaker icons are gone. The notes, chapters and queue above get the room.
- **The player follows your theme**: in light mode the player is light, like every other screen.
- **Easier-to-read chapter names**: chapter names in the player's and the episode page's chapter lists are larger.
- **Smart Skip for shows that insert their own ads**: Some shows put different ads into each download. Spruce now finds the show's own audio in your downloaded file, so ads found on the server's copy are skipped in yours too. When a match is not certain, you get the Skip Ad button instead, so show content is never skipped.
- **Feed videos start or say so**: A video version from the feed now starts at your place in the show, follows Wi-Fi Only on every way you press Play, and tells you when it cannot start within ten seconds instead of waiting silently.

### Fixed

- **Chapters stay where they belong**: restoring an episode from the Archive keeps its chapters, chapters a feed removes now disappear while chapters inside the file or the show's chapters file stay, marking many episodes played no longer brings back older chapters, and pictures of chapters you no longer have are deleted.
- **Slow streams show that they are loading**: the episode list and the mini player show a spinner while a stream opens, instead of a Play button that looks as if your tap did nothing.
- **Private feeds stay private**: the private address of a members-only feed is now left out of exported notes, My Notes files, clip links and Zaps, also for episodes restored from the Archive. Spruce no longer opens an audio link that carries your access details in a browser, and restored Archive copies stay out of gPodder / Nextcloud sync.
- **Playing an older episode counts in Unplayed right away**: starting playback on an older back-catalogue episode now marks it touched immediately (instead of waiting until you pause or seek), so it appears in Unplayed, smart playlists, and the app badge as soon as it starts playing.
- **Scrolling and text sizing at large Text Size**: action sheets, the Zap sheet, show previews, and the queued-notes prompt now scroll reliably when text is enlarged; iOS navigation titles stay enlarged across phone text sizes; and episode duration metadata, bookmark buttons, Zap action buttons, and Smart Skip buttons fit cleanly on screen.
- **Free space and sizes match your phone**: More and Storage showed much less free space than an iPhone has, for example 11 GB when Settings showed 59 GB. They now count the space iOS frees by itself when needed, as Settings does, and update when you open them, come back to Spruce, or a download finishes or stops. All sizes in Spruce (free space, downloads, backups) now use the phone's units (1 GB is 1,000 MB).
- **Mark Unplayed keeps your place**: marking the episode you are listening to as unplayed no longer restarts it, unless you were already near its end. The same goes for another episode you marked played by mistake with its check box: tap the check box again before you close Spruce, and it keeps its place instead of starting over.
- **Status bar on light themes**: with a light Spruce theme on a phone set to dark mode (or a dark theme on a light phone), the time and battery at the top of the screen were hard to read on every screen except the player. They now follow your Spruce theme everywhere.
- **Artwork for Relay FM shows**: Upgrade and other Relay FM shows showed a letter in place of their artwork, and so did other shows whose feeds link pictures without a secure address. Spruce now loads those pictures securely, also for shows you already follow.
- **Chapter tab on the episode page**: the tab now reads "Chapters (13)" in full instead of "Chapters…", also with larger text sizes.
- **Switches on light themes**: switches that are off, such as "This show only" in the speed settings, were nearly invisible with a light Spruce theme on a phone set to dark mode. They now show clearly on every theme.
- **Video on first open**: When you tap Play or Resume on a public episode in Spruce, Spruce now checks quietly for its video right away (after playback starts, never from CarPlay, lock-screen controls, or auto-advance), so opening the player usually starts on the Video tab without ever switching tabs while you read.
- **Adding a podcast from search**: One tap on a search result or its Add button now works even with the keyboard open, and opening a show preview or subscribed show dismisses the keyboard.
- **Playback speeds in Help & Feedback**: Help now shows the ranges for audio (0.5x–2x) and feed video (0.5x–3x), noting that YouTube uses its own speed control.

## [1.0.4] - 2026-12-16

### Added

- **YouTube videos play in Spruce**: When an episode's video is on YouTube, Watch Video now plays it right in the player, at the same moment in the show, the same way a video version from the feed plays. "Audio Only" switches back to the podcast at the video's moment. A video whose owner does not allow playing it in other apps still opens in YouTube. Before the first video, Spruce asks you to agree to YouTube's terms and Google's privacy policy; nothing loads from YouTube until you do.
- **Watch Video**: When an episode has a video version, Watch Video opens it at the same moment in the show. A video file the feed provides plays inside Spruce. A YouTube or Spotify video that the feed or the episode's own page names opens there, lined up by the episode's chapters when they match, with a "Video ahead / behind" nudge that Spruce remembers for each show.
- **Ads found for new downloads**: When you download an episode of a public show with Smart Skip on, Spruce asks its server to find the ads, for free. The first ten minutes are ready in about half a minute and the rest soon after, and an ad found while it plays is skipped from where you are. Each episode is checked once and the result is shared with every listener. Shows that insert different ads for each listener keep the Skip Ad button until their ad times can be matched to your copy.
- **Share a clip as a link**: Share Link makes a web page (spruceapp.fm/clip) that plays your clip, up to 3 minutes, straight from the podcast's own audio, with the show's art. Anyone can open it, and it opens the episode in Spruce when Spruce is installed. For shows with Value for Value splits, the page lets the listener Zap the show's recipients with a Lightning wallet.

### Changed

- **A Video tab in place of the Artwork tab**: The player shows a Video tab only when the episode has a video, and opens on it. Tap the artwork at the top right to see the full artwork.
- **Smart Speed on Android asks first**: Android no longer asks for audio access when you press Play. Spruce asks only when you turn Smart Speed on, and explains why first. Smart Speed stays off until you allow it.
- **Watch Video shows only when there is a video**: The Watch Video item appears when the feed names the episode's video, or when Spruce's server has found one, which it checks quietly when the player opens a public episode. It no longer appears just to look and then say it is still looking. The quiet check sends only the feed's own episode ID, and it never starts paid work on the server.
- **Public shows with private-looking feed addresses**: Some public shows give every listener a feed address that looks like a private one. When the public podcast directory lists that exact address, Spruce now treats the show as public, so it gets free ad finding, Watch Video and clip links.
- **Show notes with run-together timestamps**: Some podcast hosts remove every line break, so a chapter list ran together ("0:00 — Intro2:25 — Market Update…"). Spruce now puts each entry on its own line when the list is unmistakable; anything less clear shows as before.
- **Links open the episode**: A shared Spruce link opens the episode at its moment; it never opens a Zap sheet by itself.

### Fixed

- **Android: Spruce opens again**: Spruce 1.0.4 for Android closed as soon as it opened, on every launch. The release build had removed a part that Android's background-task service needs when the app starts. The build now keeps it.
- **Wrong videos from show notes**: A video or Spotify episode that a show links in the notes of several episodes, such as its music video or a trailer, is no longer offered as the video of each episode.
- **Switching to a shorter video**: Switching from audio to a video version that is shorter than your place no longer jumps past the video's end.
- **Feed links with encoded characters**: Audio and video links that a feed writes with encoded characters (common in WordPress feeds) now open the right address.

## [1.0.3] - 2026-12-16

### Changed

- **Smart Skip and per-listener ads**: Some shows insert different ads for each listener, so your copy of an episode can have its ads at other times than the copy the ad times were found on. Smart Skip now skips automatically only when your copy is the same length as that copy; otherwise it shows the Skip Ad button, so it never skips part of the show.
- **Rewinding into an ad**: When you go back into an ad that Smart Skip skipped, from the app, the lock screen, CarPlay or headphones, it no longer skips it again. The Skip Ad button stays, so you can still skip it. Undo returns you to the start of the ad, also when the episode runs longer than the feed says.
- **Credit packs show their credit**: Each App Store and Google Play credit pack now shows the credit it adds in US dollars (for example "US$5.00 credit") beside the store price.
- **Current prices before you connect**: Notes and Archive prices shown before Spruce reaches the server now match today's prices. Archive sizes and costs use the same gigabytes the bill uses.

### Fixed

- **Swiping no longer plays an episode**: Swiping an episode row to delete it, or dragging across a row in a playlist, no longer starts that episode or stops the one playing. A drag that starts on the red Delete button no longer deletes. Buttons inside rows ignore a touch that moves more than a few points.
- **Storage screen**: The top of the Storage list no longer resets while downloads progress.
- **Archive settings**: Action rows no longer show arrows, since they do not open another screen.

## [1.0.2] - 2026-12-14

### Added

- **Google Play credit packs on Android**: Installs from Google Play now buy Notes and Archive credits through Google Play Billing and list them in Credits & Spending, while direct APK and Zapstore installs keep Lightning top-ups.
- **Show priority levels**: Shows have a priority level: Top, High, Medium High, Medium, Normal, Low or Last (Normal by default). Set it in a show's settings, or raise and lower it in Podcasts → Edit with the Priority sort. Settings → Unplayed Order sorts Unplayed by Newest, Oldest, Alphabetical or Priority. Priority Play plays higher-priority shows first, and within a level it follows the list's order. When you tap an episode in a playlist, playback starts there, and unplayed episodes of higher-priority shows above it play next. Up Next, on your phone and in CarPlay, always shows the episode that plays next. Update Spruce on every device: reordering shows on an older version resets their levels to Normal.

### Changed

- **More room in the player**: The player's back button now sits beside the show and episode titles, and the empty row above them is gone, so notes, chapters and the queue get more room.
- **Shorter Archive grace period**: Unpaid archived episodes now wait 7 days for credits (was 30) before they are deleted. While they wait, their archived copies can't be streamed or downloaded, and the Archive says so on the banner and on each episode. The Archive now shows the grace period the server sends, and reloads each time you open it, so a top-up clears the warning.
- **Continuous Play from a show**: When you play an episode from inside a show and that show has no more episodes to play, Spruce now moves on to the next episode in your Unplayed playlist instead of stopping or starting the show over. New episodes play before Loop Lists repeats old ones. Your Continuous Play setting still decides whether playback goes on. Each Unplayed episode plays once, and playback stops when nothing new is left. Episodes you skipped with Next stay skipped after Spruce restarts, and an episode another device marks played is skipped too. Files you imported yourself never play on their own after a podcast, and the end of an imported file does not move on to your podcasts.
- **Priority Play and Next**: A smart playlist with Priority Play is now queued by priority, and Next walks through every episode in that order instead of jumping back and forth between the same two. Episodes you already finished or archived are skipped, unless you placed them with Play Next or Add to Queue, or they are in a playlist you built yourself.
- **Loop Lists**: Loop Lists now plays the whole list again instead of repeating one episode, including the episodes you had already played, and the end of a show goes on to the unplayed episodes you never reached. A playlist that refreshes while Loop Lists is on keeps the episodes you already played in Up Next. When the list starts over, an episode that no longer belongs to a smart playlist (for example, a deleted download in Downloaded) is passed over, and if nothing else is left to play, playback stops instead of repeating the episode that just ended.
- **No surprise back catalogue**: Playing a new episode of a show no longer runs on into the older episodes the show already had when you subscribed. Start one of those older episodes to listen through the back catalogue.
- **Add to End of Queue**: Adding an episode you already played past moves it to the end of the queue, so it plays again. Episodes you add to the end stay at the end when a playlist with Priority Play refreshes. Adding an episode that is already coming up moves it to the end too, so an episode you already played in a playlist such as Starred plays again when its turn comes. The episode playing now no longer offers Add to End of Queue, as it does not offer Play Next.

### Fixed

- **Now-playing bar**: The now-playing bar no longer shows twice when you go back from a playlist or show, and it now sits above a screen's bottom toolbar, as it does above the tab bar.
- **Smart Speed word clipping**: Smart Speed now returns to normal speed on the first sound louder than the pause, so soft word starts and quiet speakers are no longer sped up. The silence level now adapts to each episode's room tone and speech level, and never trims more than before. Speech also returns to normal speed if Smart Speed stops getting audio levels, the player refuses a speed change, the stream buffers, or playback stops.
- **"Newest only" keeps episodes you queue**: An older episode you add with Play Next or Add to Queue now stays in Unplayed, even after you take it out of Up Next. This applies on the device where you queued it.
- **Device Sync no longer moves your Newest only start**: When you subscribe again to a show on another device, this device keeps its own start point for older episodes. Start points that sync already moved stay as they are.
- **gPodder shows start at your last sync**: A show added on another gPodder or Nextcloud client now starts Newest only at your previous sync, so episodes published since then count as unplayed. Your first sync still imports your library with only each show's newest episode unplayed.
- **Restored shows stay quiet**: A show restored without its episodes no longer archives or announces its whole back catalogue on its first refresh. A cloud restore no longer downloads episodes you already played.
- **Archive playback resumes after relaunch**: Episodes you play from the Archive that are no longer in your library now remember where you stopped and whether you finished them, even after the app quits. This progress stays on your device only, and is removed when you delete the episode from the Archive or disconnect your recovery key. Restoring a different recovery key never shows the previous key's progress, even when the previous key could not be read at launch. An episode you delete from the Archive and archive again saves its progress again.
- **Switching recovery keys leaves the old Archive behind**: An answer from the server for the previous key (its list, a link, a refusal, or a delete) no longer changes what the Archive shows for the new key, and no longer shows an error. A delete confirmed for one key is never sent for another, and Archive Latest Unplayed stops, so the new key is never billed for the old key's run, also when the key changes while its prompt is open. Mark Unplayed on an archived episode now stays unplayed. If a restored key can't be saved, the app keeps the old key and its Archive, and never shows the other key's Archive list after a relaunch.
- **Archive keeps your place**: An archived episode whose link expired no longer saves its position as 0, and a seek made before a resumed episode reached its place is kept if the player fails to get there. A deleted episode no longer comes back in the Archive list when an older refresh finishes after the delete. An archived episode you mark played while it keeps playing now stays finished, and no longer reopens mid-episode, also when you marked it before its length was known. It also stays finished when another episode fails to start, and when its link expired before the player knew its length. Dragging back or ahead from the lock screen or CarPlay after marking it played keeps your new place, also while paused. A resume point is no longer lost when the app could not read saved progress at the moment you opened the episode.
- **Clear message for unpaid archived episodes**: Playing or downloading an archived episode that is waiting for credits now says "Add credits to play archived episodes." with an Add Credits button, instead of asking you to check your connection. Download asks before it offers to add the show back. If the link runs out mid-play and the server asks for credits, the player keeps that message, and Play tries again from where you stopped. If credits are still due, the player shows that message again instead of a "Playing" notice. Playing an unpaid archived copy with nothing loaded, or trying it again, now shows the same message; another episode that is playing or paused stays as it was. An old refusal no longer pauses the episode you just started, and a restored episode keeps playing past 15 minutes when the Archive list on this device is out of date.
- **"Added" in charts after a relaunch**: The Add tab now remembers the Apple and Podcasting 2.0 ids of shows you add from search or charts, so a chart row listed under another feed address still reads Added after you restart the app, instead of offering to subscribe to the same show twice. The ids stay on your device, and feed logins are never saved with them. Podcast Index search results and chart rows now keep their Apple and Podcasting 2.0 ids too.
- **Two shows that share an id stay two shows**: Search no longer joins two different shows into one row when directories give them the same Podcasting 2.0 id but different Apple ids, so a Zap can never go to the other show's recipients. One feed address is always one row, and a row only takes Zap recipients from a copy of its own feed. A row whose ids point to two different shows you follow no longer reads as Added.
- **Subscribing at a reused feed address**: When a show you follow has moved to a new feed address, subscribing to its old address no longer overwrites the show you follow. Spruce says it can't add that feed, and a restore skips it and says how many shows it skipped. The skipped show's play progress, stars and bookmarks go to the show that moved only when the backup holds that same show from before its move; otherwise they are not restored. gPodder sync stops retrying such a feed. A show's old address also stops reading as Added once the show moves.
- **"Added" needs a matching Apple id**: A row at the feed address you follow (over http or https, with or without a trailing slash) always reads Added, so you never subscribe to one feed twice. Any other search or chart row no longer reads Added, or opens a show you follow, when its Apple id disagrees with that show's, when its id is shared by two shows you follow, or when only an old feed address links them. A Podcasting 2.0 id links rows to a show but never splits them, as directories fill it in inconsistent ways. Chart rows never mix in a Podcast Index feed listed under another Apple id, and Zap recipients are only taken for the feed they were listed for. Podcast Index recipients are found for a feed listed there over another scheme or with a trailing slash.
- **Failed notes explain how to recover**: When a note fails for an episode that Spruce knows only by its audio link, the note now says what to do if Retry keeps failing: the episode's audio link may have changed, so delete the note and capture the episode again. VoiceOver reads the same hint in the Notes list.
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

[Unreleased]: https://github.com/ostermayer/spruce/compare/v1.0.2...HEAD
[1.0.2]: https://github.com/ostermayer/spruce/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/ostermayer/spruce/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/ostermayer/spruce/releases/tag/v1.0.0
