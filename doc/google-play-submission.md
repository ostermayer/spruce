# Google Play Store submission checklist (Android 1.0.6, `versionCode` 16)

The Google Play Console steps are completed by hand. This checklist covers Spruce on Android (`com.spruceapp.player`, `version` `1.0.6`, `android.versionCode` `16` in `app.json`) and stays 100% consistent with [app-store-submission.md](app-store-submission.md) and the [privacy policy](https://spruceapp.fm/privacy/). Background: [decisions.md](decisions.md) ADR-021 (free app; paid Notes & Archive credits), ADR-029 (StoreKit credits), ADR-033 (IAP refunds and stale top-up claims), ADR-036 (cross-platform release sync), and ADR-037 (Google Play Billing & Play-installer Payments Policy gating).

---

## 1. Metadata & Google Play Policy Rules

Follow these rules across the Main store listing, release notes, graphic assets, and Play Console review notes (mirroring [app-store-submission.md](app-store-submission.md) §7):

- **Never name any AI vendor or model** anywhere in public copy, screenshots, What's New, or Play Console review notes. Say `"a third-party AI service"` or describe the user-facing feature.
- **Never mention Lightning, Bitcoin, Nostr, or alternative payment rails** in Google Play public listing copy or screenshots. In the app, Google Play installs offer Google Play Billing and, below it, Lightning (ADR-037, owner's decision of 2026-12-28). Never tell Google that Google Play Billing is the only way to pay: if a form or a reviewer asks, answer truthfully.
- **Never put currency symbols (`$`) or dollar amounts** inside In-App Product display names or descriptions.
- **Avoid competitor / third-party platform trademarks** (no Apple, iOS, iPhone, YouTube, etc.) in Google Play public listing copy.
- **Search feature name:** Always call the online search augmentation feature **Super Search**.

---

## 2. Finish Setting Up Your App (Play Console Tasks)

Complete every item under **Dashboard → Set up your app** (and **Policy and programs → App content**) with the exact answers below.

### 2.1 Privacy Policy

| Play Console field | Value |
|---|---|
| Privacy policy URL | `https://spruceapp.fm/privacy/` |

- Open the [privacy policy](https://spruceapp.fm/privacy/) and [support page](https://spruceapp.fm/support/) before submitting. Verify that both load and the Play billing and refund disclosures are current.

### 2.2 App Access

- **Selection:** **All functionality in my app is available without any access restrictions.**
- **Why (no credentials needed):** Spruce requires no user account, sign-in, or demo credentials. Core podcast playback, offline downloads, smart playlists, OPML import/export, personal My Notes, and Super Search work immediately out of the box.
- **If Play Console asks about login screens found during automated review** (copy/paste note):
  > Spruce requires no Spruce account or sign-in. All core podcast features work immediately on launch. Two optional settings screens accept credentials strictly for external, user-chosen third-party services: (1) **More → Device Sync → gPodder / Nextcloud** lets users connect to their own self-hosted gPodder or Nextcloud server, and (2) **Add → Add Feed by URL** optionally accepts HTTP Basic Auth credentials for private subscriber RSS feeds hosted by third-party podcast publishers. Neither is a Spruce account wall. Optional **Notes & Transcripts** and **Archive** credits use an automatic anonymous recovery key (no sign-in required).

### 2.3 Ads

- **Selection:** **No, my app does not contain ads.**
- Spruce includes zero advertising SDKs, banners, interstitials, rewarded ads, or ad identifiers. (Sponsor reads embedded by third-party podcast publishers inside external RSS audio files are third-party media content, not app ads.)

### 2.4 Content Rating (IARC Questionnaire)

- **Email address for IARC certificate:** `hi@spruceapp.fm`
- **Category:** **Utility, Productivity, Communication, or Other** (standard IARC category for a podcast/media player).
- **Questionnaire answers:**

| IARC Question | Answer | Notes |
|---|---|---|
| Violence, Fear, Sexuality, Simulated Gambling, Controlled Substances, Crude Humor, Profanity (built-in app content) | **No** | Spruce ships zero built-in editorial content; listeners subscribe to third-party public RSS feeds. |
| User interaction (users interactively exchange content/messages with other users inside the app) | **No** | No social feed, comments, chat, or hosted user-generated content. Device Sync is encrypted private P2P between the user's own devices. |
| Shares users' current physical location with other users | **No** | Location is never requested or collected. |
| Allows users to purchase digital goods | **Yes** | Optional consumable credit packs for Notes & Transcripts and Archive via Google Play Billing; Lightning is offered below them. |
| Web browser / search engine | **No** | Dedicated RSS/Atom podcast client and directory search, not a general-purpose web browser. |
| Primarily a streaming/aggregator app providing access to unrestricted third-party online media | **Yes** *(if asked by IARC)* | Podcast directories and user-added RSS feeds can include shows with mature/explicit language; answering **Yes** ensures IARC assigns an accurate rating (typically Teen / PEGI 12 / Parental Guidance) rather than under-rating explicit third-party podcasts. |

### 2.5 Target Audience and Content

- **Target age group:** Tick **`18 and over`** ONLY.
  - Do **not** select age groups under 13 or 13–17. Spruce is not designed for children (consistent with the [privacy policy](https://spruceapp.fm/privacy/) and third-party podcast feeds that may contain explicit language), and keeping the target audience `18 and over` avoids Google Play's Families Policy and Teacher Approved obligations.
- **Could your store listing unintentionally appeal to children?** **No.**

### 2.6 App Content Declarations (News, COVID-19, Government, Health, Financial, Permissions)

| Play Console declaration | Exact selection | Justification |
|---|---|---|
| **News apps** | **No** | General-purpose podcast player; users subscribe to any RSS feed of their choice and Spruce does not publish news. |
| **COVID-19 contact tracing and status apps** | **My app is not a publicly available COVID-19 contact tracing or status app** | N/A. |
| **Government apps** | **No** | Independent open-source app (`GPL-3.0`), not affiliated with any government entity. |
| **Health apps** | **My app does not have any health features** | Audio/video podcast player only. |
| **Financial features** | **My app doesn't provide any financial features** | Spruce holds no user funds and offers no banking, lending, exchange, or payment-processing service. Optional credits pay for app features only, and are bought with Google Play Billing or from the listener's own Lightning wallet app. |
| **Advertising ID** | **No** | Spruce does not declare `com.google.android.gms.permission.AD_ID` and uses zero ad or analytics SDKs. |
| **Foreground service permissions** *(Android 14+ / API 34+)* | `FOREGROUND_SERVICE_MEDIA_PLAYBACK` — **Media playback** | Required solely to play audio and video podcasts in the background with system media notification and lock-screen controls (`app.json` `android.permissions`). If Play Console requests a video link, record a 10-second clip showing an episode playing, returning to the Android home screen, and pausing/resuming from the media notification. |

### 2.7 Data Safety Questionnaire

Check these answers against section 5 of the [App Store checklist](app-store-submission.md) and the [privacy policy](https://spruceapp.fm/privacy/). Update all three when data flows change.

#### Overview Questions

| Data safety question | Answer |
|---|---|
| Does your app collect or share any of the required user data types? | **Yes** *(collected only for App functionality; never shared with advertisers or data brokers)* |
| Is all of the user data collected by your app encrypted in transit? | **Yes** *(all requests to `spruceapp.fm` and gPodder/Nextcloud strictly enforce HTTPS)* |
| Which of the following methods of account creation does your app support? | **My app does not allow users to create an account** *(no email, username, or login; optional paid credits use an automatic anonymous recovery key)* |
| Do you provide a way for users to request that their data is deleted? | **Yes** — Deletion URL: `https://spruceapp.fm/privacy/` *(the "Your Choices and Deleting Your Data" section documents deleting archived episodes in **More → Archive**, removing the local recovery key in **More → Notes & Transcripts → Add Credits → Remove**, and emailing `hi@spruceapp.fm` with the recovery key to delete the server wallet record and archived copies)* |

#### Data Types Collected

Select **Collected = Yes**, **Shared = No**, **Processed ephemerally = No**, **Data collection is optional (user can choose whether to provide) = Yes**, and **Purpose = App functionality** ONLY for each of the four categories below:

| Google Play Data Safety Category | Collected | Shared | Optional | Purpose | Evidence (matches `app-store-submission.md` §5) |
|---|---|---|---|---|---|
| **Personal info → User IDs** | **Yes** | No | Yes *(only if user buys credits)* | App functionality | Server stores a SHA-256 hash of the anonymous recovery key while the wallet holds credit or archived episodes. Keys that never held credit are pruned after 7 days. |
| **Financial info → Purchase history** | **Yes** | No | Yes *(only if user buys credits)* | App functionality | Spruce verifies Play purchases and retains a hashed payment reference, amount, date and refund status with the wallet. Google Play handles payment details. Spruce receives no name, email, card or bank data. |
| **App activity → App interactions** | **Yes** | No | Yes *(only if user uses Notes or Archive)* | App functionality | Archive Mode keeps episode titles, dates and sizes per wallet. Public episodes can include feed URL, GUID and artwork. Notes jobs associate a pseudonymous wallet reference with an episode for about a day. |
| **App activity → In-app search history** | **Yes** *(conservative)* | No *(service-provider processing only)* | Yes *(Super Search toggleable in Settings → Search)* | App functionality | Directory search URLs include typed words and may be reused in memory for up to ten minutes. Super Search sends only the typed words and keeps a derived identifier and related terms in memory. |

#### Data Types NOT Collected (leave unchecked)

| Google Play Data Safety Category | Why not collected |
|---|---|
| **Location** (Approximate or Precise) | The app never requests location. Spruce does not store IP addresses. |
| **Personal info → Name, Email address, Address, Phone number, Race/ethnicity, Political/religious beliefs, Sexual orientation, Other info** | No Spruce account or in-app contact form. Support emails to `hi@spruceapp.fm` happen outside the app. |
| **Financial info → User payment info, Credit score, Other financial info** | Google Play handles billing and payment instruments; Spruce never receives card or bank details. |
| **Health and fitness, Messages, Photos and videos, Files and docs, Calendar, Contacts, Web browsing** | Not accessed or collected. (OPML/JSON/Markdown imports & exports stay strictly local or wherever the user shares them.) |
| **Audio → Voice or sound recordings, Music files, Other audio files** | Voice search uses strictly on-device Android speech recognition (`SpeechRecognizer`); audio is never recorded or sent to Spruce servers. Podcast audio comes directly from user-chosen podcast hosts. |
| **App info and performance → Crash logs, Diagnostics, Other app performance data** | Zero crash-reporting or analytics SDKs. The short local diagnostic log never leaves the device unless the user explicitly taps Export. |
| **Device or other IDs** | No Advertising ID (`AD_ID`), Android ID, or hardware serial is collected or sent. The Pear Device Sync peer ID is exchanged directly only with the user's own paired devices. |

> **Note on user-directed third-party requests:** Direct requests from the device to podcast RSS/media hosts, public podcast directories, or a user-configured gPodder/Nextcloud server are user-initiated network connections (not third-party tracking SDKs) and are disclosed transparently in `https://spruceapp.fm/privacy/`.

---

## 3. Store Settings

Under **Grow users → Store presence → Store settings**:

| Play Console field | Value |
|---|---|
| App or game | **App** |
| Category | **Music & Audio** |
| Tags *(choose up to 5 available in Console)* | `Podcasts`, `Audio`, `Radio & audio` *(select the closest available Music & Audio tags in Play Console)* |
| Email address | `hi@spruceapp.fm` |
| Website | `https://spruceapp.fm` |
| Phone number | *(leave blank)* |
| External marketing | Optional (enable if you want Google Play to feature Spruce outside the Play Store) |

---

## 4. Main Store Listing

Under **Grow users → Store presence → Main store listing**:

### 4.1 Text Copy (Ready to Paste)

#### App name *(21 / 30 characters)*

```text
Spruce Podcast Player
```

#### Short description *(72 / 80 characters)*

```text
Privacy-first podcast player with Smart Speed, Smart Skip, Notes & Sync.
```

#### Full description *(3,118 / 4,000 characters)*

```text
Spruce is a free, open-source, privacy-first audio and video podcast player built for listeners who want complete control — with no accounts, no ads, and no tracking.

JUST YOUR SHOWS
• Subscribe via public podcast directories, RSS/Atom feed URLs, private authenticated feeds, or OPML import.
• See a show's episodes before you add it, and play or download just one.
• Customize every show individually: playback speed, Smart Speed, Smart Skip, download limits, sort order, and retention rules.
• Choose your Default Open Screen and enjoy automatic Now Playing launch when you are mid-episode.

MADE FOR LISTENING
• Smart Speed (Gentle, Balanced, Strong): smoothly trims dead air and long silences without cutting words, and tracks cumulative Time Saved.
• Smart Skip (Auto, Manual, Off): detects sponsor reads and ad segments with a 1-tap Undo pill or manual Skip Ad button.
• 2-Stage Voice Boost & Leveling: makes quiet voices clear and keeps volume steady across episodes.
• Precision playback controls: custom speeds from 0.5x to 2x (3x for video), chapters, bookmarks, sleep timer (including End of Episode and End of Chapter), quick-skip gestures, and progressive tap-to-seek.
• Full Audio & Video Podcasts: MP3, M4A, AAC, MP4, and HLS video playback with Picture-in-Picture, landscape fullscreen, background playback, and seamless Audio/Video switching.

SMARTER PLAYLISTS & OFFLINE DOWNLOADS
• Built-in smart playlists — Unplayed, Downloaded, In Progress, Recent (7 Days), Starred, and Video Podcasts — plus a custom rule builder with AND/OR filters and priority sorting.
• Reliable offline downloads with Wi-Fi-only controls, swipe-left to delete downloads, and local audio/video file or direct URL import.
• Appearance Studio: choose from curated Style Combos, light and dark themes, accent tints, and app icons.
• Text Size from 80% to 200%, for the whole app or just for menus, chapters, notes or transcripts.

DISCOVERY & SUPER SEARCH
• Browse regional Top Podcasts and categories across Podcast Index and open podcast directories.
• Private on-device voice search uses your device's built-in speech recognition — your voice never leaves your phone.
• Offline-first search across shows, episodes, and notes, optionally augmented by Super Search to surface related shows and episodes using only the words you type (toggleable anytime in Settings).

MY NOTES, TRANSCRIPTS & ARCHIVE
• Write free personal My Notes on any episode in rich text or Markdown, stored permanently offline on your device and exportable as portable .md files.
• Optional Notes & Transcripts and Archive Mode are available via pay-as-you-go credit packs (optional in-app purchases with an anonymous recovery key — no account required). Generated notes and transcripts stay permanently on your device even with a zero balance.

YOUR DATA, EVERYWHERE
• End-to-end encrypted Device Sync connects your devices directly peer-to-peer with no central sync server.
• Optional gPodder and Nextcloud sync, Android cloud backup support, and full OPML & JSON export/import.

100% free and open source (GPL-3.0). Learn more at https://spruceapp.fm
```

#### Release notes — 1.0.6 / `versionCode` 16 *(466 / 500 characters)*

```text
• App icons: five pictures in six colors.
• Show previews: play or download an episode without adding the show.
• Text Size: 80% to 200%, for everything or one area.
• Chapter marks on the progress bar, and chapters inside MP3 files.
• Smart Skip now works with shows that change their ads in each download.
• The player follows your theme and shows when a stream is loading.
• New-episode alerts when Spruce is closed.
• Faster with large libraries, and many fixes.
```

### 4.2 Graphic Assets

Real screens of the Android 1.0.6 app (2026-12-28), with captions in San Francisco. All are 24-bit PNG without alpha, except the icon (32-bit).

| Play Console slot | Files | Size |
|---|---|---|
| **App icon** | `assets/google-play/icon-512x512.png` | 512 × 512 |
| **Feature graphic** | `assets/google-play/feature-graphic-1024x500.png` | 1024 × 500 |
| **Phone screenshots** (8, in this order) | `assets/google-play/screenshots/` | 1440 × 2560 (9:16) |
| **7-inch and 10-inch tablet screenshots** (the same 5 in both slots) | `assets/google-play/screenshots-tablet/` | 1800 × 3200 (9:16) |

| Phone file | Caption |
|---|---|
| `01-library.png` | Just your shows. |
| `02-player.png` | Made for listening. |
| `03-top.png` | Find your next favorite. |
| `04-playlists.png` | Playlists that fill themselves. |
| `05-show.png` | Every show, your way. |
| `06-sound.png` | Hear every word. |
| `07-appearance.png` | Make it yours. |
| `08-text-size.png` | Text at your size. |

- Do not upload the App Store screenshots here: they show another platform, and the tall ones are over Google Play's 2:1 limit.
- To make them again: capture the release build on an emulator, then render `assets/app-store/source/screenshot.html` with `device=play` or `device=playTablet`, and `play-feature.html` for the feature graphic. Each file's header says how.

---

## 5. Monetization → In-App Products

### Prerequisites

1. Complete **Setup → Payments profile** (Google merchant account, tax forms, bank account) in Google Play Console.
2. Upload at least one signed `.aab` build containing `com.android.vending.BILLING` (merged automatically by `modules/spruce-play-billing` via `com.android.billingclient:billing-ktx:8.0.0`) to the **Internal testing** track. Play Console unlocks **Monetize with Play → Products → One-time products** only after an AAB with `BILLING` permission has been uploaded.

### Create Three One-Time Products (Consumable)

Go to **Monetize with Play → Products → One-time products → Create one-time product**. For each product:

1. Enter the product ID, name and description from the table. A product ID can never be changed or used again.
2. Click **Next**. Add one purchase option: ID `buy`, type **Buy**. Do not add offers, and do not choose Rent.
3. Set the US price from the table, and let Play Console work out the other countries.
4. Click **Activate**. The app sees a product only when its purchase option is active.

There is no "consumable" setting: Spruce consumes each pack after it adds the credit.


| Product ID | Name | Description | Default price (USD) | Wallet credit |
|---|---|---|---|---|
| `com.spruceapp.player.credits.small` | `Small Credit Pack` | `Credits for Notes, Transcripts and Archive` | `4.99` | `5` |
| `com.spruceapp.player.credits.medium` | `Medium Credit Pack` | `Credits for Notes, Transcripts and Archive` | `9.99` | `10` |
| `com.spruceapp.player.credits.large` | `Large Credit Pack` | `Credits for Notes, Transcripts and Archive` | `24.99` | `25` |

- Verify each product credits the expected amount before release. Keep an unknown product for retry (ADR-029 and ADR-045).

- **Zero currency symbols or amounts** in the Name or Description fields.
- **Leave "Multi-quantity" unchecked** for all three products (each pack is purchased as a single consumable unit).
- Match all three product IDs to `APP_STORE_CREDIT_PRODUCT_IDS`.
- `SprucePlayBillingModule.finishTransaction` consumes a pack after credit or a final rejection. Test that interrupted purchases replay when Spruce reopens or the Recovery Key changes.

---

## 6. Google Play Billing readiness

Before review, use a license tester to complete the purchase and refund checks in section 8.2. Check that a Play install offers the Google Play packs and, below them, Lightning. Install the direct APK separately and confirm that it offers Lightning only (ADR-037).

Coordinate the test window with the service owner. Close it after review.

---

## 7. Play Console Review Notes (Draft)

Use this text if Play Console prompts for reviewer instructions (no AI vendor names, no dollar amounts in pack names):

> Spruce is a free, open-source podcast player. No account, login, demo credentials, or special hardware are required. Core podcast playback, offline downloads, smart playlists, personal My Notes, OPML import/export, and Super Search work immediately with no purchase required.
>
> Notes & Transcripts is an optional paid feature that creates an episode transcript and structured notes (via our server and a third-party AI service) and stores them permanently on the device. The same credits pay for optional Archive Mode, which keeps a private copy of downloaded episodes. Credits can be bought as consumable Google Play In-App Purchases and are tied to an anonymous recovery key created automatically on first purchase (removable at any time in More → Notes & Transcripts → Add Credits).
>
> To test purchasing credits:
> 1. Open the More tab → Notes & Transcripts → Add Credits.
> 2. Under **Pay with Google Play**, tap **Add Credit** on the **Small Credit Pack** card and complete checkout with a Google Play test card.
> 3. Confirm that credits appear on the balance card and in Credits & Spending history.
>
> To test Notes & Transcripts after adding credits:
> 1. Open the Add tab → Top Podcasts, tap a show, and tap + Add (or tap "Quick Start: Add 4 Popular Podcasts" on the empty Podcasts tab).
> 2. Play an episode, tap the document icon (Notes & Transcripts) in the player, and tap **Get Notes** to confirm.
>
> Voice search uses strictly on-device Android speech recognition; microphone permission is requested only when the user taps the microphone button. Notifications are local only and requested only if enabled in Settings. Optional gPodder/Nextcloud sync and private RSS login fields connect solely to user-supplied external servers.

---

## 8. Build, Internal Testing & Closed Testing (12 Testers × 14 Days) → Production

### 8.1 Android App Bundle (`.aab`) & Play App Signing

1. Bump `android.versionCode` in `app.json` for every upload to Google Play (currently `16`, `version` `"1.0.6"`).
2. Enroll in **Play App Signing** when creating the app in Play Console and keep your upload keystore backed up safely offline (never commit keystores or passwords to git).
3. Regenerate the clean Android project and verify zero TypeScript, lint, or test failures before building:
   ```bash
   npm run typecheck
   npm run lint
   npm test
   ```
4. Build the signed release `.aab`:
   - **EAS Cloud Build (recommended):** `npx eas-cli@latest build --platform android --profile production`
   - **Or local Gradle release bundle:** `npx expo prebuild --clean --platform android` followed by `./gradlew bundleRelease` inside `android/` (requires release signing config).
   - **R8 keep rules:** release builds are minified (`android.enableMinifyInReleaseBuilds=true`, the Expo default). Classes Android or a library builds by reflection need keep rules, set in `app.json` under `expo-build-properties` → `android.extraProguardRules` (never by hand in `android/`). Room databases (WorkManager's, which starts at every launch) and WorkManager workers are kept there; 1.0.4 shipped without them and crashed at launch. Before a release, cold-launch the minified APK and check `adb logcat -b crash`.

### 8.2 Internal Testing & Billing End-to-End Verification

1. Upload the signed `.aab` to **Testing → Internal testing** and add yourself as an internal tester.
2. Add your Google account under **Play Console → Setup → License testing** (with response `RESPOND_NORMALLY`).
3. Confirm that test purchases are ready for the review window.
4. Install Spruce **via the Google Play Internal Testing opt-in link** (so `installingPackageName === "com.android.vending"`):
   - Open **More → Notes & Transcripts → Add Credits**.
   - Verify the Google Play credit packs (`Small Credit Pack`, `Medium Credit Pack`, `Large Credit Pack`) load with localized Play prices, and confirm no alternative top-up section is displayed.
   - Purchase `Small Credit Pack` with a Google Play test card → confirm `+5` credits appear, history logs method **Google Play**, and purchase is consumed cleanly.
   - Kill the app immediately after Play checkout on a second test (or simulate offline) → relaunch → verify automatic unfinished-transaction replay credits the wallet and consumes the token.
   - Refund the test order in **Play Console → Order management**. Verify that the wallet reflects the refund once and that reopening Spruce does not restore the credits.
5. Verify a direct sideloaded release APK (non-Play install) still keeps its normal non-Play top-up behavior and works on devices without Google Play Services.

### 8.3 Closed Testing (12 Testers × 14 Days) → Production Launch

For personal Google Play developer accounts (created after November 13, 2023), Google Play requires a closed test before granting Production access:

- [ ] Create a **Closed testing** track (**Testing → Closed testing → Manage track**) and promote/upload the verified `.aab` with all target countries enabled.
- [ ] Add **at least 12 testers** (aim for **15–20 testers** for safety margin in case any tester opts out) via an email list or Google Group.
- [ ] Share the Play Console **Join on Android / Join on the web** opt-in link and verify at least **12 testers actively opt in and stay opted in for 14 consecutive days**.
- [ ] Collect real feedback from testers (playback, downloads, Smart Speed, Smart Skip, Notes, sync) and ship at least one small polish update if needed during the 14-day window — Play Console asks what feedback you gathered and what changes you made when applying for Production.
- [ ] After Day 14, click **Apply for production** in Play Console and answer the closed-testing questionnaire concisely and truthfully.
- [ ] After Production approval, close the test window and roll out the verified release to **Production**. Publish the matching version on the iOS App Store, GitHub Releases and Zapstore the same day (ADR-036).
