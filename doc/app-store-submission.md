# App Store submission checklist (iOS 1.0.6, build 16; 1.0.4–1.0.0 history)

The App Store Connect steps are done by hand. This list covers Spruce 1.0.6 (16) on `release/1.0.6` and preserves the 1.0.4 (build 2), 1.0.2 (build 1), 1.0.1 (build 2), and 1.0.0 (build 4) checklist history below. Background: [decisions.md](decisions.md) ADR-028 (Bare Kit on V8), ADR-029 (In-App Purchase credits), ADR-030 (France and encryption), ADR-047 (public feed listing).

## 0. Release 1.0.6 (build 16)

| App Store Connect field | Value |
|---|---|
| Version | `1.0.6` (`app.json` `expo.version`). There is no 1.0.5. |
| Build number | `16` (`app.json` `expo.ios.buildNumber`), the same as the Android `versionCode` |
| Bundle ID | `com.spruceapp.player` |
| Status | For TestFlight first. The release gates and device checks in [roadmap.md](roadmap.md) must pass before it goes to App Review. |
| Native build required | **Yes**: `expo-alternate-app-icons` and changed native modules. Run `npx expo prebuild --clean` before archiving. |

### TestFlight: What to Test (1.0.6)

```text
Please try these in Spruce 1.0.6:

• Smart Skip: download a new episode and start it right away. Are the ads skipped, and does the show itself stay whole?
• Slow streams: tap Play on an episode you have not downloaded. A loading sign should show until you hear sound.
• Show previews: open a show from Search or Top Podcasts, and play or download an episode without adding the show.
• Text Size: Settings > Appearance > Text Size. Try 200% for all text, and for one area.
• App icons: Settings > Appearance > App Icon. Pick one, then go back to the default.
• Chapters: play a downloaded episode with chapters. Look for the lines on the progress bar, and the chapter title while you drag.
• Background playback, long downloads and battery use on a normal day.

Settings shows the version at the bottom: 1.0.6 (16).
```

### What's New (1.0.6)

```text
New
• App icons: choose from five pictures in six colors.
• Show previews: see a show's episodes from Search or Top Podcasts, and play or download one before you add the show.
• Text Size: make text bigger or smaller, from 80% to 200%, for the whole app or only for menus, chapters, notes or transcripts.
• Smart Speed for each show: turn it on or off for one show, or keep your usual setting.
• Chapter marks on the progress bar. Drag to see each chapter's title.
• Chapters and pictures stored inside downloaded and imported MP3 files now show in Spruce.

Improved
• Smart Skip finds ads in more shows, including shows that put different ads in each download. When Spruce is not sure, you get a Skip Ad button instead.
• Better ad times for episodes you already have. Spruce checks them once more when you next play them.
• Smart Speed shortens more pauses, also at 1.5x and 2x.
• The player follows your theme and has more room for notes, chapters and the queue.
• Automatic Notes are made only for episodes you play, so your credits go further.
• Large libraries open, scroll and refresh faster.

Fixed
• Some known ads showed only the Skip Ad button. They now skip automatically when Smart Skip is set to Auto.
• Slow streams now show that they are loading.
• Mark as Unplayed keeps your place in the episode that is playing.
• Free space in Spruce now matches what your iPhone shows.
• Private feed addresses stay out of exported notes and shared links.
• Your credit balance and Recovery Key are better protected during purchases and restores.
```

## 0a. Previous release: 1.0.4 (build 2)

| App Store Connect field | Value |
|---|---|
| Version | `1.0.4` (`app.json` `expo.version`) |
| Build number | `2` (`app.json` `expo.ios.buildNumber`; archive `Spruce-1.0.4-2.xcarchive`, 2026-12-17) |
| Bundle ID | `com.spruceapp.player` |
| Release date | `2026-12-17` (planned) |
| Terms of Use URL (linked in app) | `https://spruceapp.fm/terms/` (verify live before submission) |
| Age Rating — Advertising | **No** (Dan, 2026-12-17): Spruce itself has no ads or ad SDK. Unmodified YouTube embeds can show YouTube's own ads after opt-in; the Advertising paragraph in the review notes (section 8) explains this. |
| Native build required | **Yes** — `react-native-webview` (`14.0.1`) was added for the inline YouTube player; run `npx expo prebuild --clean` before archiving in Xcode. |

### What's New (1.0.4)

```text
What's New in Spruce 1.0.4:

• Watch Video Right in the Player: Switch between podcast audio and video at the exact same moment in the show. Both feed videos and YouTube videos now play inside Spruce's player. Tap Audio Only to return to the podcast right where you left off. Before your first YouTube video, Spruce asks you to agree to YouTube's Terms of Service and Google's Privacy Policy — nothing loads from YouTube until you agree, and you can always open a video in YouTube instead.
• Video Tab & Cleaner Video Detection: The player now shows a Video tab only when an episode has a video, and opens on it. Tap the episode artwork in the top right anytime to view full artwork. Watch Video now appears only when a video is available, and repeated show-wide promo videos in show notes are filtered out. If a video opens outside Spruce, a quick sync nudge remembers any timing adjustment per show.
• Free Ad Finding for Downloads: When you download an episode of a public show with Smart Skip on, Spruce automatically asks its server to find the ad breaks for free. The first ten minutes are ready in about half a minute and the rest soon after, and results are shared across listeners. Shows that insert different ads for each listener keep the manual Skip Ad button so show content is never skipped.
• Share a Clip as a Link: Share Link creates a web page (spruceapp.fm/clip) that plays a clip up to 3 minutes long straight from the podcast's own audio with the show's artwork, and opens the episode in Spruce when installed.
• Show Notes, Links & Playback Fixes: Run-together chapter timestamp lists in show notes now split onto separate lines when clear. Some public shows whose feed addresses look private now get free ad finding, Watch Video and clip links. Shared links open straight to the episode at its timestamp, switching to a shorter video no longer jumps past the end, and feed links with encoded characters now open properly.
```

> Previous releases: **1.0.2 (build 1)** (`release/1.0.2`, 2026-12-14), **1.0.1 (build 2)** (`b172abd`), and **1.0.0 (build 4)** history is preserved below.

### Previous: What's New (1.0.2)

```text
What's New in Spruce 1.0.2:

• Show Priority Levels & Unplayed Order: Assign each show a priority level (Top, High, Medium High, Medium, Normal, Low, or Last) in show settings or Podcasts → Edit, and choose your Unplayed Order (Newest, Oldest, Alphabetical, or Priority) in Settings.
• Smoother Smart Speed: Smart Speed now returns to normal speed on the first sound after a pause and adapts to each episode's room tone and speech level, so soft word starts and quiet voices stay clear.
• Smarter Continuous Play & Queues: Finishing a show's episodes now continues smoothly into your Unplayed list before Loop Lists repeats played episodes, without spilling into untouched back-catalogue episodes. Priority Play, Next, Add to End of Queue, Up Next, and auto-advance all stay consistent and respect your manual actions.
• More Room in the Player: The back button now sits beside the episode title, so notes and chapters get more space.
• Cleaner Now-Playing Bar: Fixed duplicate now-playing bars during back navigation and aligned the bar neatly above screen toolbars.
• Archive Improvements: Episodes played from the Archive now remember your playback position across relaunches on your device. Unpaid archived episodes now have a 7-day grace period with clear status messages, and switching recovery keys cleanly resets the Archive view.
• Library, Discovery & Sync Fixes: Shows added from Search and Top Podcasts stay marked as Added after relaunch, duplicate directory matches no longer merge different shows, moved feed addresses are handled safely, "Newest only" keeps queued episodes and stays steady across sync and restores, and failed notes explain how to recover if an audio link changed.
```

## 1. URLs

| App Store Connect field | Value |
|---|---|
| Privacy Policy URL (App Privacy) | `https://spruceapp.fm/privacy/` |
| Support URL (version page) | `https://spruceapp.fm/support/` |
| Terms of Use URL (linked inside app) | `https://spruceapp.fm/terms/` |

Open the privacy, terms, and support URLs before submission. Check the public policy against the data flows in section 5 and update both together.

## 2. Agreements, tax and banking

In **Business**, the Paid Apps Agreement must be **Active**, with the tax forms and a bank account done. In-App Purchases cannot be submitted before that.

## 3. In-App Purchases

**Monetization → In-App Purchases → +**, type **Consumable**. Create three:

| Product ID | Reference name | Display name | Description | Price (USD) | Credit added |
|---|---|---|---|---|---|
| `com.spruceapp.player.credits.small` | Small Credit Pack | Small Credit Pack | Credits for Notes, Transcripts and Archive | 4.99 | 5 |
| `com.spruceapp.player.credits.medium` | Medium Credit Pack | Medium Credit Pack | Credits for Notes, Transcripts and Archive | 9.99 | 10 |
| `com.spruceapp.player.credits.large` | Large Credit Pack | Large Credit Pack | Credits for Notes, Transcripts and Archive | 24.99 | 25 |

- Never put a currency symbol or amount in a display name or description. Apple rejected the developer's other app for that under guideline 1.1.6.
- Match the product IDs to `APP_STORE_CREDIT_PRODUCT_IDS`. Before offering a new pack, verify that checkout adds the expected wallet credit. An unknown product stays unfinished for retry (ADR-029, ADR-045).
- **Review screenshot:** each purchase needs one. Use a screenshot of the in-app credits sheet that shows the three packs (More → Notes & Transcripts → Add Credits). One screenshot can serve all three.
- Availability: the same countries as the app (France stays off, see section 6).
- When all three show **Ready to Submit**, open the 1.0.0 version page and select them under **In-App Purchases and Subscriptions**. The first purchases must go out with an app version.
- Test a refund and confirm the wallet adjustment appears once (ADR-033).

## 4. Purchase checks for App Review

Test the three packs in the App Store sandbox before submission. Confirm the expected credit, retry an interrupted purchase and verify the resulting balance. Limit testing to invited testers and close the test window after review.

## 5. App Privacy questionnaire

**Decision (Dan, 2026-12-17):** no change to the App Privacy answers or to `app.json` `ios.privacyManifests` for the embedded YouTube player. Spruce serves no advertising; Dan accepts the risk that App Review asks for the YouTube player's data to be declared. If it does, add the three rows marked "New in 1.0.4 (build 2)" below (all Not Linked, Not Tracking) in App Store Connect and the same three entries in `ios.privacyManifests`.

Apple's definitions ([App Privacy Details](https://developer.apple.com/app-store/app-privacy-details/)):
- **Collect:** *"transmitting data off the device in a way that allows you and/or your third-party partners to access it for a period longer than what is necessary to service the transmitted request in real time."*
- **Third-party partners:** *"analytics tools, advertising networks, third-party SDKs, or other external vendors whose code you’ve added to your app."*
- **Web views:** *"Data collected via web traffic must be declared, unless you are enabling the user to navigate the open web."*
- **Linked to the user:** tied to the user's identity (*"via their account, device, or other details"*).
- **Tracking:** *"linking data collected from your app about a particular end-user or device, such as a user ID, device ID, or profile, with Third-Party Data for targeted advertising or advertising measurement purposes, or sharing data collected from your app about a particular end-user or device with a data broker."*

### 1.0.4 (build 2) YouTube WebView & Privacy Policy check

Embedding YouTube's official IFrame Player API (`https://www.youtube.com/iframe_api` and `https://www.youtube-nocookie.com`) inside a `WKWebView` (`InlineYoutubeStage.tsx`, `inlineYoutubePage.ts`) **does change App Privacy answers and `ios.privacyManifests`**:

- **Why it counts under Apple's rules:** Spruce's WebView is not an open-web browser — it specifically loads Google/YouTube's external player script and ad/consent frames (`googlevideo.com`, `googlesyndication.com`, `doubleclick.net`, `2mdn.net`, `ytimg.com`, `gstatic.com`, `googleapis.com`). Apple's Web Views rule (*"Data collected via web traffic must be declared, unless you are enabling the user to navigate the open web"*) requires declaring data collected through that embedded player. It also fails Apple's Optional Disclosure exemption because optional disclosure excludes data used for **Third-Party Advertising** and explicitly states *"data collected on an ongoing basis after an initial request for permission must be disclosed."*
- **Why Tracking stays No (`NSPrivacyTracking: false`):** Spruce loads `youtube-nocookie.com` inside an `incognito` (non-persistent `WKWebsiteDataStore`) WebView (`InlineYoutubeStage.tsx:99`), passes no IDFA, no IDFV, and no signed-in Google session, and wipes ephemeral storage when the player unmounts. Do **not** add YouTube domains to `NSPrivacyTrackingDomains` (iOS would block embeds without ATT permission).
- **YouTube Developer Policies ([Section III.A](https://developers.google.com/youtube/terms/developer-policies)):**
  - *III.A.1:* *"API Clients must display a link to YouTube's Terms of Service (https://www.youtube.com/t/terms), and they must also state in their own terms of use that, by using those API Clients, users are agreeing to be bound by the YouTube Terms of Service."* — Covered by `YoutubeNoticeCard.tsx`, `Settings → About`, the Video tab `YouTube Terms & Privacy` sheet, and `spruceapp.fm/terms/`.
  - *III.A.2.a–h:* Requires user agreement before access, prominent ongoing access to the privacy policy, stating the client uses *"YouTube API Services"*, linking Google's Privacy Policy (`https://policies.google.com/privacy`), disclosing what data is shared externally, disclosing *"third parties to serve content, including advertisements"*, and disclosing *"cookies or similar technology on users' devices or browsers."* — Covered in `YoutubeNoticeCard.tsx` and `spruceapp.fm/privacy/#watch-video` (see `/Volumes/WT/scratch/spruce/store-1.0.4/report.md` for minor wording gaps).
- **Action required in App Store Connect and `app.json` for 1.0.4 (build 2):**
  1. **App Store Connect → App Privacy:** Add **Location → Coarse Location** (Not Linked, Not Tracking; Purposes: App Functionality, Third-Party Advertising), **Usage Data → Advertising Data** (Not Linked, Not Tracking; Purpose: Third-Party Advertising), and **Diagnostics → Performance Data** (Not Linked, Not Tracking; Purpose: App Functionality) for YouTube's unmodified embedded player. On existing **Usage Data → Product Interaction**, keep **App Functionality** and note the Linked/Not-Linked trade-off below (Note D).
  2. **`app.json` → `ios.privacyManifests`:** Mirror the exact same additions in `NSPrivacyCollectedDataTypes` (keeping `NSPrivacyTracking: false`; `react-native-webview` 14.0.1 does not bundle its own `PrivacyInfo.xcprivacy`).

Answer **Yes, we collect data**. None is used for tracking. Verify these answers against the published privacy policy.

| Data type | Collected | Linked | Purposes | Evidence | Sure? |
|---|---|---|---|---|---|
| Identifiers → User ID | Yes | Yes | App Functionality | The server keeps a SHA-256 hash of the recovery key while it holds credit or archive items. | **Unsure (A)** |
| Purchases → Purchase History | Yes | Yes | App Functionality | Top-ups retain a hashed payment reference, method, amount and date associated with the wallet. Lightning invoices include an amount and a pseudonymous wallet reference. | **Unsure (A)** |
| Usage Data → Product Interaction | Yes | Yes | App Functionality (see Note D re Third-Party Advertising) | Archive Mode keeps episode titles, dates and sizes with each wallet. Public episodes can include feed address, GUID and artwork. Notes jobs associate a pseudonymous wallet reference with an episode for about a day. For inline YouTube (1.0.4), YouTube's embedded player also receives the video ID, start second, and playback interactions in an incognito WebView (not linked to any Spruce wallet). | **Unsure (A, B, D)** |
| Usage Data → Advertising Data | Yes | No | Third-Party Advertising | **New in 1.0.4 (build 2):** After opt-in, YouTube's unmodified embedded IFrame player may display YouTube's own ads and log ad impressions/views (never from Spruce; ephemeral `incognito` WebView). | **Recommended (E)** |
| Location → Coarse Location | Yes | No | App Functionality, Third-Party Advertising | **New in 1.0.4 (build 2):** Google/YouTube receives the device IP address when loading the inline YouTube player (`youtube.com/iframe_api`, `youtube-nocookie.com`) and uses IP-derived coarse region for licensing and ad delivery. Spruce itself never uses location or stores IP addresses. | **Recommended (E)** |
| Diagnostics → Performance Data | Yes | No | App Functionality | **New in 1.0.4 (build 2):** YouTube's embedded player sends playback/QoE telemetry to Google/YouTube while playing inline. Spruce itself has no crash or analytics SDK and keeps its diagnostic log on-device. | **Conservative (E)** |
| Search History | Yes | No | App Functionality | Directory requests (including title searches for public-feed verification in 1.0.4) include typed or show-title words and can be reused in server memory for up to ten minutes. Super Search retains a derived identifier and related terms in memory. Confirm third-party retention of search inputs. | **Unsure (C)** |

Not collected:

| Data type | Why |
|---|---|
| Contact Info (name, email, phone, address, other) | No account and no in-app form that reaches us. Help & Feedback only links to spruceapp.fm. Email to support happens outside the app. The optional "Your name or @handle" field in the zap sheet (`BoostZapModal.tsx`) goes only to the creator's Lightning service, is not saved, and never reaches our server. |
| Health & Fitness, Sensitive Info, Contacts, Browsing History | None used. |
| Financial Info (payment, credit, other) | Apple handles In-App Purchase payments. Lightning payments come from the user's own wallet app. The server never receives card or bank data. |
| Location → Precise Location | Neither Spruce nor the YouTube WebView requests CoreLocation or precise coordinates. |
| User Content (audio, photos, emails, other) | Voice search is on-device only. Bookmark labels are never sent. Note excerpts for AI-Enhanced Search are not stored by the server. Episode audio and transcripts are podcast content, not user content. |
| Identifiers → Device ID | No advertising ID (IDFA), no vendor ID (IDFV) sent. The Pear device ID goes only to the user's own devices. The inline YouTube player runs in an `incognito` non-persistent WebView with no access to hardware or vendor IDs. |
| Diagnostics → Crash Data | No crash SDK. The diagnostic log stays on the device unless the user shares it. |

Notes on the unsure / new answers:
- **A. Linked or not.** The recovery key is random and tied to no real-world identity. But Apple counts an account-level ID as identity ("via their account"), and the wallet is that account. "Linked" is the safe answer. Answer "Not linked" only if you read identity as a real-world identity.
- **B. Product Interaction or Other User Content.** Apple lists *"music listening data, video views"* under Product Interaction, which fits archived episodes and inline YouTube video views best. "Other User Content" is the other possible fit for Archive items.
- **C. Search History.** The directory service can retain typed words in memory. Super Search discards the raw text after answering. Confirm service-provider retention and the current disclosure before changing this answer.
- **D. Product Interaction linked-vs-unlinked trade-off (1.0.4).** App Store Connect sets "Linked to You" per data type, not per purpose. Because Product Interaction is already `Linked = Yes` for Spruce's own Archive/Notes wallet, adding **Third-Party Advertising** to Product Interaction would display *"Data Linked to You → Usage Data → Product Interaction (Third-Party Advertising)"* even though YouTube never sees the Spruce recovery key. Recommended: keep **Product Interaction** as `Linked = Yes` / **App Functionality** only, and declare YouTube's ad-related telemetry under **Advertising Data** (`Linked = No`, **Third-Party Advertising**) and **Coarse Location** (`Linked = No`, **App Functionality** + **Third-Party Advertising**). If Dan prefers maximum conservatism over avoiding that UI conflation, add **Third-Party Advertising** to Product Interaction as well and explain in the Privacy Policy that YouTube views are never linked to a Spruce recovery key.
- **E. Inline YouTube WebView (1.0.4 build 2).** Under Apple's Web Views rule, if a developer argues YouTube embeds are merely third-party podcast media hosts (like RSS enclosures), Apple can still disagree because Spruce actively injects YouTube's IFrame API JavaScript (`https://www.youtube.com/iframe_api`) into a locked WebView. Declaring **Advertising Data**, **Coarse Location**, and **Performance Data** as **Data Not Linked to You** / **Not Used to Track** is the safest App Review posture and stays truthful with `spruceapp.fm/privacy/#watch-video`.

1.0.4 server-side public episode lookups that do **not** add new personal data types:
- **Watch Video lookup & alignment (`POST /api/notes/video/align`)** and **Free ad finding for downloads**: send only public episode identifiers (`episodeKey`, public `feedUrl`, feed `guid`, and on tap `videoId`) with no recovery key, device ID, or play position; server caches shared per-episode results not linked to any user.
- **Public feed listing check (`/directory/listed`)**: sends only a SHA-256 hash of the feed address (never stored or logged by the server) plus an optional show-title directory search (covered under Search History above).
- **Share Link (`spruceapp.fm/clip#...`)**: encodes clip metadata in the URL fragment (`#`), which never travels to the Spruce server on HTTP requests.

Direct requests from the phone to podcast hosts, Apple's iTunes Search API and charts, and fyyd.de are not third-party partners in Apple's sense (no SDK, no data sent on our behalf). They are named in the privacy policy.

`app.json` `ios.privacyManifests` should declare the exact same collected data types as the table above, so the app's `PrivacyInfo.xcprivacy` matches App Store Connect. Change both together before archiving build 2.

## 6. Export compliance

- Spruce uses an industry standard algorithm that Apple's OS does not provide: Pear sync runs the Noise protocol through libsodium (`sodium-native`).
- Keep `ITSAppUsesNonExemptEncryption = false` (`app.json`, `ios.infoPlist`).
- In **Pricing and Availability**, untick **France** until a French encryption declaration is filed and approved (ADR-030).
- When it is approved, add the keys Apple gives to `ios.infoPlist` in `app.json` (never to `ios/` by hand: it is generated), and tick France again.

## 7. App Store metadata rules

- Never name the AI vendor or model anywhere: description, keywords, promotional text, What's New, screenshots, review notes. Say "a third-party AI service", or describe the feature.
- Do not mention Lightning, Bitcoin or Nostr in the App Store description or the review notes (the developer's rule from the other app).
- The search feature is called **Super Search**.
- Keep currency symbols and amounts out of purchase names and descriptions (section 3).

## 8. App Review notes (1.0.6 build 16)

> Spruce is a free podcast player. No account, login, demo credentials, or special hardware are needed. Core podcast playback, offline downloads, smart playlists, OPML import/export, Super Search, free Smart Skip ad finding for downloaded public episodes, clip sharing, and Watch Video work immediately with no purchase required.
>
> To try Watch Video and the in-app YouTube player:
> 1. Open the Add tab, tap "Search for Podcasts", search for "David Senra", and tap "+ Add" on David Senra (Scicomm Media). Then open David Senra on the Podcasts tab and play the episode "Why Ambition & High Pain Tolerance Are Critical | Karim Atiyeh, Ramp" (it has a YouTube video).
> 2. Open the full player. Spruce checks for the video when playback starts, so the player usually opens on the Video tab. If you open the player before the check is done, it shows the Notes tab, and a Video tab and a "Watch Video" button at the top of Notes appear a moment later. Full artwork is always one tap away on the artwork thumbnail at the top right. Watch Video is also in the player's share and options menu.
> 3. Tap "Watch Video" at the top of Notes, or open the Video tab and tap "Watch video" on the poster, or choose "Watch Video" in the share and options menu.
> 4. Before the first YouTube video loads, Spruce shows the "Videos Play Through YouTube" notice with links to YouTube's Terms of Service, Google's Privacy Policy, Spruce's Privacy Policy, and Spruce's Terms. Nothing loads from YouTube until the listener taps "Agree and Watch". Tapping "Not Now" stays on podcast audio, and tapping "Watch on YouTube Instead" opens the video directly in YouTube without loading anything inside Spruce.
> 5. After tapping "Agree and Watch", the episode's video plays inline at the current podcast timestamp using YouTube's official IFrame Player API (youtube-nocookie.com) inside an incognito web view. YouTube's player, controls, branding, and ads are shown completely unmodified, with nothing overlaid on the player (in-app toasts appear below it).
> 6. YouTube video never plays in the background and never uses Picture in Picture. Opening any sheet, dialog, or system overlay over the player pauses the video immediately. Tapping "Audio Only", switching away from the Video tab, leaving the player, or moving the app to the background hands playback right back to the podcast audio at the video's mapped timestamp.
> 7. Listeners can always open the video in YouTube instead: via "Watch on YouTube Instead" on the first-time notice, via YouTube's own logo or link inside the embedded player, or automatically if a video's owner disables embedding. YouTube Terms & Privacy links remain one tap away below the Video tab and in More → Help & Feedback, under Videos From YouTube.
>
> Notes & Transcripts is an optional paid feature that creates a transcript and episode notes (via our server and a third-party AI service) and stores them on the device. The same credits pay for Archive, which keeps a private copy of downloaded episodes. Credits are consumable In-App Purchases tied to an anonymous recovery key created automatically on first purchase (removable at any time in More → Notes & Transcripts → Add Credits). Sandbox In-App Purchase verification is enabled on our server for App Review.
>
> To buy credits:
> 1. Open the More tab.
> 2. Tap Notes & Transcripts.
> 3. Tap Add Credits. The credits sheet opens.
> 4. Under "Pay with the App Store", tap Add Credit on the Small Credit Pack card, and confirm with your sandbox account.
> 5. "Credits added." appears, and the updated balance shows in the sheet and on the Notes & Transcripts screen.
>
> To try Notes & Transcripts after buying credits:
> 1. Open the Add tab, tap Top Podcasts, tap a show, then tap + Add (or tap "Quick Start: Add 4 Popular Podcasts" on the empty Podcasts tab).
> 2. Play an episode.
> 3. In the player, tap the share button (Share and Episode Options), then tap Generate Notes & Transcripts (or tap the document icon labeled Notes and Transcripts).
> 4. In the "Get notes for this episode?" alert, tap Get Notes to confirm. The notes appear in the Notes tab after a short wait.
>
> To try Archive:
> 1. Open the More tab and tap Archive.
> 2. Use Archive Podcasts or Archive Latest Unplayed Episodes, or remove archived copies with Delete Entire Archive.
>
> Voice search uses on-device speech recognition only; microphone and speech recognition permissions are requested only if the user taps the microphone button. Notifications are optional and requested only if enabled in Settings. Spruce does not access the Photo Library or Face ID (those static Info.plist strings are only present because bundled framework dependencies reference Photos and LocalAuthentication symbols, and neither permission prompt is ever shown). The app has no user-generated content, analytics, or tracking.
>
> Advertising: Spruce itself contains no advertising. It has no ad SDK, does not link AdSupport, AppTrackingTransparency or AdServices, and never reads the advertising identifier. The words "Ad" and "Skip Ad" in the app belong to Smart Skip, an optional feature that lets listeners skip sponsor segments inside podcast episodes from public RSS feeds. When a listener opts in to watch an episode's YouTube video inside the player, YouTube's official unmodified IFrame player may display YouTube's own ads. Spruce does not insert, serve, sell or earn money from podcast sponsor segments or YouTube ads.

### Age Rating: Advertising (check for 1.0.4 build 2)

On 2026-12-12 Apple's automated scan stopped review of 1.0.0 (build 4) because it matched the Smart Skip strings ("Skip Ad", "Smart Skip (Ads)", "Skipped Ad") while Age Rating → Advertising was "No". Starting in **1.0.4 (build 2)**, unmodified YouTube embeds can also display YouTube's own ads inside the app after the listener agrees to YouTube's terms. Decision (Dan, 2026-12-17): keep Age Rating → Advertising at **No**, because Spruce serves no ads and has no ad SDK. Keep the Advertising paragraph above in the App Review Information notes so the reviewer knows the YouTube player can show YouTube's own ads.

## 9. Build and upload

1. Current release version: **1.0.6, build 16** (`app.json`: `version` `"1.0.6"`, `ios.buildNumber` `"16"`, Android `versionCode` 16). History: **1.0.4, build 2** (Android `versionCode` 12; `react-native-webview` `14.0.1` added for inline YouTube; `LSApplicationQueriesSchemes` generated by `plugins/withCloudBackup.js` from `src/engine/v4v/lightningWallets.json`), **1.0.4, build 1** (in TestFlight), **1.0.2, build 1** (`release/1.0.2`), **1.0.1, build 2** (`b172abd`), and **1.0.0, build 4** (`release/1.0.0-app-store`, live on the App Store), which replaced the generic auto-injected `NSFaceIDUsageDescription` with `"Spruce does not access Face ID."` (`expo-secure-store` plugin `"faceIDPermission"` in `app.json`) because `ExpoSecureStore` statically links `LocalAuthentication`/`LAContext` (avoiding ITMS-90683), and cleaned up user-visible third-party app/trademark names, `"Android"` labels on iOS, and legacy `"Pine Notes Credits"` copy across `src/` — all carried forward into `1.0.1`–`1.0.4`. Build 2 of 1.0.0 was refused on 2026-12-09 with ITMS-90683: no `NSPhotoLibraryUsageDescription`. Spruce never asks for the photo library, but ExpoFileSystem (`ph://` asset links) and ExpoVideo reference Photos APIs, and Apple requires a purpose string for any reference. `app.json` sets one that says Spruce does not access the library. Before each upload, list the purpose strings the binaries need: `nm -u` and `strings` on `Spruce.app/Spruce` and each `Frameworks/*` binary, looking for `PHPhotoLibrary`, `LAContext`, `CLLocationManager`, `AVCaptureDevice`, `CNContactStore`, `EKEventStore`, `CBCentralManager` and `ATTrackingManager` (including after adding `react-native-webview` in 1.0.4 build 2).
2. The Bare Kit engine changed to V8 (ADR-028), so regenerate the native project: `npx expo prebuild --clean`.
3. Open `ios/Spruce.xcworkspace` in Xcode. Use automatic signing: it registers the Extended Virtual Addressing capability that V8 needs.
4. Select **Any iOS Device**, then **Product → Archive**.
5. Before you upload, check that Bare Kit has no private JavaScriptCore symbols (the cause of the build 1 rejection). This must print nothing:
   `nm -u "<archive>.xcarchive/Products/Applications/Spruce.app/Frameworks/BareKit.framework/BareKit" | grep '_JS'`
6. **Distribute App → App Store Connect → Upload.** When the build has processed, select it on the matching version page.
7. SDK: the iOS 26.2 SDK is accepted until April 2027. After that, the iOS 27 SDK is required. This Mac has Xcode 27.2 (iOS 27.2 SDK) since 2026-12-05, which meets both. An iOS 27 SDK build also opts into iPhone Duo resizing; the Duo layouts were checked in the Duo simulator on 2026-12-06. Upload the iPhone Duo screenshots from `assets/app-store/screenshots/duo-outer/` (1398 × 2034) and `duo-inner/` (2007 × 2853) to the iPhone Duo slots: they earn the "made for iPhone Duo" badge and become required from April 2027. Upload only from a release Xcode, not a beta.

## 10. Open items

- **Purchase data.** Confirm that the disclosure covers the platform, product ID, signed transaction, nominal credit, payment history and refunds. See `src/engine/notes/notesService.ts` and `modules/spruce-storekit`.
- **Service provider terms.** The policy says providers may use data only to do the work for us and protect it at least as well as the policy. Confirm this against each speech-to-text, AI, hosting and storage provider's API terms (retention, no training).
- **Who we are.** The policy names "the developer who makes Spruce". Add a legal name (the App Store seller) if you want it for GDPR.
- **Service providers and logs.** Confirm that the policy accurately describes payment handling and how long logs are kept.
- **Backups ignore the in-app switches for notes.** `plugins/withCloudBackup.js` always includes `SQLite/pine_notes.db*`, `pine_notes/` and `pine_notes_credit_key_v1.json` in the OS backup. On iOS the recovery key is also a non-`ThisDeviceOnly` keychain item (`AFTER_FIRST_UNLOCK`, `notesStorage.ts`), so the keychain backup carries it too, and it can survive deleting the app. The policy says both, and how to opt out.
- **Retention.** Check the policy against actual retention for job records (about one day), unpaid archives (seven days of grace), funded wallets and payment history (no expiry).
- **Wallet deletion.** Verify the published deletion instructions and the app’s Delete Entire Archive flow.
- **Search privacy.** A ten-minute reuse window for related terms and directory results is not a guarantee of deletion at ten minutes.
- **AI-Enhanced Search default.** `aiSearchEnabled` defaults to on; it runs only with credits. The policy says "It runs only when you have credits".
- **Lightning in the app.** The app shows Lightning in the credits sheet and in zaps. The metadata rule covers only the description and review notes.
