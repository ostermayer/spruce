# Google Play Store submission checklist (Android 1.0.2, `versionCode` 8)

The Google Play Console steps are completed by hand. This checklist covers Spruce on Android (`com.spruceapp.player`, `version` `1.0.2`, `android.versionCode` `8` in `app.json`) and stays 100% consistent with [app-store-submission.md](app-store-submission.md) and `website/privacy/index.html`. Background: [decisions.md](decisions.md) ADR-021 (free app; paid Notes & Archive credits), ADR-029 (StoreKit credits), ADR-033 (IAP refunds and stale top-up claims), ADR-036 (cross-platform release sync), and ADR-037 (Google Play Billing & Play-installer Payments Policy gating).

---

## 1. Metadata & Google Play Policy Rules

Follow these rules across the Main store listing, release notes, graphic assets, and Play Console review notes (mirroring [app-store-submission.md](app-store-submission.md) §7):

- **Never name any AI vendor or model** anywhere in public copy, screenshots, What's New, or Play Console review notes. Say `"a third-party AI service"` or describe the user-facing feature.
- **Never mention Lightning, Bitcoin, Nostr, or alternative payment rails** in Google Play public listing copy, screenshots, or Play Console review notes. Android builds installed from Google Play (`com.android.vending`) strictly use Google Play Billing for credit packs and hide Lightning top-ups in accordance with Google Play's Payments Policy (ADR-037).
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

- The policy lives in the sibling server repo (`website/privacy/index.html`, deployed alongside `website/support/index.html`).
- Deploy the updated website (`website/deploy.sh dan@spruceapp.fm`) so Google Play billing & refund disclosures are live at `https://spruceapp.fm/privacy/` and `https://spruceapp.fm/support/` before submitting. Verify both URLs return HTTP `200`.

### 2.2 App Access

- **Selection:** **All functionality in my app is available without any access restrictions.**
- **Why (no credentials needed):** Spruce requires no user account, sign-in, or demo credentials. Core podcast playback, offline downloads, smart playlists, OPML import/export, personal My Notes, and Super Search work immediately out of the box.
- **If Play Console asks about login screens found during automated review** (copy/paste note):
  > Spruce requires no Spruce account or sign-in. All core podcast features work immediately on launch. Two optional settings screens accept credentials strictly for external, user-chosen third-party services: (1) **More → Device Sync → gPodder / Nextcloud** lets users connect to their own self-hosted gPodder or Nextcloud server, and (2) **Add → Add Feed by URL** optionally accepts HTTP Basic Auth credentials for private subscriber RSS feeds hosted by third-party podcast publishers. Neither is a Spruce account wall. Optional **Notes & Transcripts** and **Archive** credits use an automatic anonymous recovery key with Google Play Billing (no sign-in required).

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
| Allows users to purchase digital goods | **Yes** | Optional consumable credit packs for Notes & Transcripts and Archive via Google Play Billing. |
| Web browser / search engine | **No** | Dedicated RSS/Atom podcast client and directory search, not a general-purpose web browser. |
| Primarily a streaming/aggregator app providing access to unrestricted third-party online media | **Yes** *(if asked by IARC)* | Podcast directories and user-added RSS feeds can include shows with mature/explicit language; answering **Yes** ensures IARC assigns an accurate rating (typically Teen / PEGI 12 / Parental Guidance) rather than under-rating explicit third-party podcasts. |

### 2.5 Target Audience and Content

- **Target age group:** Tick **`18 and over`** ONLY.
  - Do **not** select age groups under 13 or 13–17. Spruce is not designed for children (consistent with `website/privacy/index.html` and third-party podcast feeds that may contain explicit language), and keeping the target audience `18 and over` avoids Google Play's Families Policy and Teacher Approved obligations.
- **Could your store listing unintentionally appeal to children?** **No.**

### 2.6 App Content Declarations (News, COVID-19, Government, Health, Financial, Permissions)

| Play Console declaration | Exact selection | Justification |
|---|---|---|
| **News apps** | **No** | General-purpose podcast player; users subscribe to any RSS feed of their choice and Spruce does not publish news. |
| **COVID-19 contact tracing and status apps** | **My app is not a publicly available COVID-19 contact tracing or status app** | N/A. |
| **Government apps** | **No** | Independent open-source app (`GPL-3.0`), not affiliated with any government entity. |
| **Health apps** | **My app does not have any health features** | Audio/video podcast player only. |
| **Financial features** | **My app doesn't provide any financial features** | Spruce holds no user funds and offers no banking, lending, exchange, or payment-processing service. Optional credit packs are standard Google Play Billing in-app purchases for app functionality. |
| **Advertising ID** | **No** | Spruce does not declare `com.google.android.gms.permission.AD_ID` and uses zero ad or analytics SDKs. |
| **Foreground service permissions** *(Android 14+ / API 34+)* | `FOREGROUND_SERVICE_MEDIA_PLAYBACK` — **Media playback** | Required solely to play audio and video podcasts in the background with system media notification and lock-screen controls (`app.json` `android.permissions`). If Play Console requests a video link, record a 10-second clip showing an episode playing, returning to the Android home screen, and pausing/resuming from the media notification. |

### 2.7 Data Safety Questionnaire

These answers match [app-store-submission.md](app-store-submission.md) §5 and `website/privacy/index.html` identically. Update both checklists and `website/privacy/index.html` together if server data flows ever change.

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
| **Personal info → User IDs** | **Yes** | No | Yes *(only if user buys credits)* | App functionality | Server stores a SHA-256 hash of the anonymous recovery key (`wallets/<hh>/<hash>.json`) while the wallet holds credit or archived episodes. Keys that never held credit are pruned after 7 days. |
| **Financial info → Purchase history** | **Yes** | No | Yes *(only if user buys credits)* | App functionality | Server verifies Google Play purchases via Android Publisher v3 and stores a one-way hash of `iap:android:<transactionId>`, amount, date, and refund/voided state on the wallet and top-up marker so no purchase credits twice and refunds deduct accurately. Google Play handles payment cards; Spruce never sees name, email, card, or bank data. |
| **App activity → App interactions** | **Yes** | No | Yes *(only if user uses Notes or Archive)* | App functionality | Archive Mode stores per-wallet archived episode metadata (titles, dates, size, and — for public feeds only — feed URL, GUID, and artwork). Notes job records link a wallet-hash prefix to an episode key for ~24 hours before automatic deletion. |
| **App activity → In-app search history** | **Yes** *(conservative)* | No *(service-provider processing only)* | Yes *(Super Search toggleable in Settings → Search)* | App functionality | The Podcast Index directory proxy caches search URLs in RAM (reused up to 10 min, never written to disk, lost on restart). Super Search sends only the typed words (no ID, no library) to suggest related terms and keeps an HMAC + related terms in RAM only. |

#### Data Types NOT Collected (leave unchecked)

| Google Play Data Safety Category | Why not collected |
|---|---|
| **Location** (Approximate or Precise) | Never requested. Caddy web access logs and error request logs are disabled (`output discard` + excluded error loggers), and `notes-server` never logs IP addresses (rate limits use an in-RAM per-boot HMAC). |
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

#### Full description *(3,002 / 4,000 characters)*

```text
Spruce is a free, open-source, privacy-first audio and video podcast player built for listeners who want complete control — with no accounts, no ads, and no tracking.

JUST YOUR SHOWS
• Subscribe via public podcast directories, RSS/Atom feed URLs, private authenticated feeds, or OPML import.
• Fast, clean 6-tab navigation: Podcasts, Playlists, Notes, Add, Downloads, and More.
• Customize every show individually: playback speed, Smart Speed, Smart Skip, download limits, sort order, and retention rules.
• Choose your Default Open Screen and enjoy automatic Now Playing launch when you are mid-episode.

MADE FOR LISTENING
• Smart Speed (Gentle, Balanced, Strong): smoothly trims dead air and long silences without cutting words, and tracks cumulative Time Saved.
• Smart Skip (Auto, Manual, Off): detects sponsor reads and ad segments with a 1-tap Undo pill or manual Skip Ad button.
• 2-Stage Voice Boost & Leveling: makes quiet voices clear and keeps volume steady across episodes.
• Precision playback controls: 0.5x to 3.0x custom speeds, chapters, bookmarks, sleep timer (including End of Episode and End of Chapter), quick-skip gestures, and progressive tap-to-seek.
• Full Audio & Video Podcasts: MP3, M4A, AAC, MP4, and HLS video playback with Picture-in-Picture, landscape fullscreen, background playback, and seamless Audio/Video switching.

SMARTER PLAYLISTS & OFFLINE DOWNLOADS
• Built-in smart playlists — Unplayed, Downloaded, In Progress, Recent (7 Days), Starred, and Video Podcasts — plus a custom rule builder with AND/OR filters and priority sorting.
• Reliable offline downloads with Wi-Fi-only controls, swipe-left to delete downloads, and local audio/video file or direct URL import.
• Appearance Studio: choose from curated Style Combos, light and dark themes, and accent tints.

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

#### Release notes — 1.0.2 / `versionCode` 8 *(466 / 500 characters)*

```text
• Show priority levels (Top to Last) and Unplayed Order in Settings.
• Smoother Smart Speed with adaptive silence levels so soft word starts stay clear.
• Continuous Play moves from a show into Unplayed, with better Priority Play, Loop Lists, and Up Next.
• Fixed duplicate now-playing bars and toolbar layout.
• Archive episodes resume across relaunches, with a 7-day unpaid grace period.
• Improved discovery matching, sync, restores, and Google Play credit packs.
```

### 4.2 Graphic Assets (Pre-Generated & Verified)

All Google Play graphics are pre-rendered in authentic Apple San Francisco (`SF Pro`) typography and meet Play Console dimension, aspect-ratio (`<= 2:1`), color-depth, and file-size requirements:

| Play Console slot | Repo file path | Dimensions & format | Play Console limit |
|---|---|---|---|
| **App icon** | `assets/google-play/icon-512x512.png` | `512 × 512` px, 32-bit RGBA PNG (`54 KB`) | `512 × 512`, 32-bit PNG, ≤1 MB |
| **Feature graphic** | `assets/google-play/feature-graphic-1024x500.png` | `1024 × 500` px, 24-bit RGB PNG, no alpha (`453 KB`) | `1024 × 500`, 24-bit PNG/JPG, ≤15 MB |
| **Phone screenshot 1** | `assets/google-play/screenshots/01-library.png` | `1080 × 1920` px (`9:16`), 24-bit RGB PNG, no alpha (`805 KB`) | 320–3840 px, max ratio `2:1`, ≤8 MB |
| **Phone screenshot 2** | `assets/google-play/screenshots/02-player.png` | `1080 × 1920` px (`9:16`), 24-bit RGB PNG, no alpha (`671 KB`) | 320–3840 px, max ratio `2:1`, ≤8 MB |
| **Phone screenshot 3** | `assets/google-play/screenshots/03-top.png` | `1080 × 1920` px (`9:16`), 24-bit RGB PNG, no alpha (`830 KB`) | 320–3840 px, max ratio `2:1`, ≤8 MB |
| **Phone screenshot 4** | `assets/google-play/screenshots/04-playlists.png` | `1080 × 1920` px (`9:16`), 24-bit RGB PNG, no alpha (`844 KB`) | 320–3840 px, max ratio `2:1`, ≤8 MB |
| **Phone screenshot 5** | `assets/google-play/screenshots/05-show.png` | `1080 × 1920` px (`9:16`), 24-bit RGB PNG, no alpha (`837 KB`) | 320–3840 px, max ratio `2:1`, ≤8 MB |

> **Why we do NOT upload `assets/app-store/screenshots/iphone-6.3/` directly:** Those files are `1206 × 2622` (`2.17:1`), which exceeds Google Play's strict `2:1` maximum aspect ratio and gets rejected by Play Console. Always upload from `assets/google-play/screenshots/`.

---

## 5. Monetization → In-App Products

### Prerequisites

1. Complete **Setup → Payments profile** (Google merchant account, tax forms, bank account) in Google Play Console.
2. Upload at least one signed `.aab` build containing `com.android.vending.BILLING` (merged automatically by `modules/spruce-play-billing` via `com.android.billingclient:billing-ktx:8.0.0`) to the **Internal testing** track. Play Console unlocks **Monetize with Play → Products → In-app products** only after an AAB with `BILLING` permission has been uploaded.

### Create Three One-Time Products (Consumable)

Go to **Monetize with Play → Products → In-app products → Create product** and create all three products, then **Activate** each one:

| Product ID | Name | Description | Default price (USD) | Credit added (server table) |
|---|---|---|---|---|
| `com.spruceapp.player.credits.small` | `Small Credit Pack` | `Credits for Notes, Transcripts and Archive` | `4.99` | `5` |
| `com.spruceapp.player.credits.medium` | `Medium Credit Pack` | `Credits for Notes, Transcripts and Archive` | `9.99` | `10` |
| `com.spruceapp.player.credits.large` | `Large Credit Pack` | `Credits for Notes, Transcripts and Archive` | `24.99` | `25` |

- **Zero currency symbols or amounts** in the Name or Description fields.
- **Leave "Multi-quantity" unchecked** for all three products (each pack is purchased as a single consumable unit).
- Product IDs must match `GOOGLE_PLAY_IAP_PRODUCTS` in `notes-server/googlePlayIap.mjs` exactly; the server always determines credited value from its own table, never from client input.
- All three packs are consumable: `SprucePlayBillingModule.finishTransaction` calls `consumePurchase` only after the server confirms credit, and replays unconsumed purchases automatically on launch, foreground resume, and recovery key changes.

---

## 6. Server & Google Cloud Console Setup for Google Play Billing & RTDN

Follow these steps in order before testing or submitting Google Play purchases.

### 6.1 Create Google Cloud Service Account

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create (or select) a dedicated project (for example, `spruce-play-billing`).
2. Enable both APIs under **APIs & Services → Library**:
   - **Google Play Android Developer API** (`androidpublisher.googleapis.com`)
   - **Cloud Pub/Sub API** (`pubsub.googleapis.com`)
3. Open **IAM & Admin → Service Accounts → Create Service Account**:
   - Name: `spruce-play-iap-verifier` (no GCP project IAM roles are needed for Android Publisher API verification).
   - Click **Done**.
4. Click the new service account → **Keys → Add Key → Create new key → JSON** and save the downloaded file locally (never commit it to git). Copy its `client_email` (`spruce-play-iap-verifier@<project-id>.iam.gserviceaccount.com`).

### 6.2 Grant Play Console Permissions

1. In **Google Play Console**, open **Users and permissions → Invite new users**.
2. Paste the service account's `client_email`.
3. Under **App permissions**, click **Add app** → select **Spruce Podcast Player** (`com.spruceapp.player`) → **Apply**.
4. Grant ONLY these two permissions (least privilege):
   - **View financial data, orders, and cancellation survey responses** (`Financial data`)
   - **Manage orders and subscriptions** (`Orders`)
5. Click **Apply** → **Invite user** → **Send invite**.
   - *Note:* Google Play API permission propagation can occasionally take up to 24 hours. If verification returns `403` right after inviting, wait briefly or trigger a metadata refresh by saving a minor edit on an in-app product description.

### 6.3 Install Service Account Key & Configure `/etc/pine-notes.env` on `spruceapp.fm`

1. Copy the downloaded JSON key onto `spruceapp.fm` and install it at `/etc/spruce-google-play.json` with strict `0600` permissions:
   ```bash
   scp /path/to/downloaded-key.json dan@spruceapp.fm:/tmp/spruce-google-play.json
   ssh dan@spruceapp.fm '
     sudo install -o root -g root -m 0600 /tmp/spruce-google-play.json /etc/spruce-google-play.json &&
     rm -f /tmp/spruce-google-play.json
   '
   ```
2. **Important (`DynamicUser=yes` in `pine-notes.service`):** `pine-notes.service` runs with `DynamicUser=yes` and `ProtectSystem=strict`, so the ephemeral Node UID cannot directly open a `root:root 0600` file under `/etc/`. Expose `/etc/spruce-google-play.json` cleanly via a systemd `LoadCredential=` drop-in so the file stays `root:root 0600` on disk:
   ```bash
   ssh dan@spruceapp.fm '
     sudo mkdir -p /etc/systemd/system/pine-notes.service.d &&
     printf "[Service]\nLoadCredential=spruce-google-play.json:/etc/spruce-google-play.json\n" | \
       sudo tee /etc/systemd/system/pine-notes.service.d/google-play.conf >/dev/null &&
     sudo chmod 644 /etc/systemd/system/pine-notes.service.d/google-play.conf
   '
   ```
   *(Alternative if not using `LoadCredential=`: store the compact single-line JSON string directly in `NOTES_IAP_GOOGLE_SERVICE_ACCOUNT_JSON` inside `/etc/pine-notes.env`, which systemd reads as root before dropping privileges.)*
3. Generate a strong random RTDN shared secret:
   ```bash
   openssl rand -hex 32
   ```
4. Add the Google Play Billing configuration to `/etc/pine-notes.env` (`root:root 0600`):
   ```env
   # Google Play Billing (Android Publisher v3 verifier + RTDN refund webhook)
   NOTES_IAP_GOOGLE_SERVICE_ACCOUNT_PATH=/run/credentials/pine-notes.service/spruce-google-play.json
   NOTES_IAP_GOOGLE_RTDN_TOKEN=<paste-64-hex-token-here>
   # Enable ONLY during license-tester / closed testing / Play Review testing!
   # Remove or set to 0 before opening Production so test purchases cannot mint real credits.
   NOTES_IAP_GOOGLE_ALLOW_TEST=1
   ```
5. Deploy the updated `notes-server` (`website/deploy.sh --notes-server dan@spruceapp.fm` from the server repo), reload systemd, and verify:
   ```bash
   ssh dan@spruceapp.fm '
     sudo systemctl daemon-reload &&
     sudo systemctl restart pine-notes &&
     sudo journalctl -u pine-notes -n 10 --no-pager &&
     curl -fsS http://127.0.0.1:3848/api/notes/health && echo ""
   '
   ```
   Confirm:
   - `journalctl -u pine-notes` startup banner shows `googleIap=true googleIapTest=true`.
   - `/api/notes/health` returns `"iap":{"apple":true,"google":true}`.

### 6.4 Configure Real-Time Developer Notifications (Pub/Sub RTDN for Refunds)

1. In Google Cloud Console → **Pub/Sub → Topics → Create topic**, create a topic (for example, `spruce-play-rtdn`) and note its full resource name:
   `projects/<project-id>/topics/spruce-play-rtdn`
2. Open the topic → **Permissions** (or **Info Panel → Add Principal**):
   - Principal: `google-play-developer-notifications@system.gserviceaccount.com`
   - Role: **Pub/Sub Publisher** (`roles/pubsub.publisher`)
3. Open **Pub/Sub → Subscriptions → Create subscription** attached to `spruce-play-rtdn`:
   - Delivery type: **Push**
   - Endpoint URL:
     ```text
     https://spruceapp.fm/api/notes/iap/google/notifications?token=<NOTES_IAP_GOOGLE_RTDN_TOKEN>
     ```
   - **Enable authentication:** leave **unchecked** when authenticating via `?token=<NOTES_IAP_GOOGLE_RTDN_TOKEN>` (note: `notes-server` checks both `Authorization: Bearer` and `?token=` in constant time without short-circuiting, so even if Pub/Sub OIDC authentication is enabled alongside `?token=`, valid pushes are still accepted cleanly).
   - Acknowledgement deadline: `20` seconds.
   - Retry policy: **Retry after exponential backoff delay** (min `10s`, max `600s`).
   - *Log hygiene:* `website/Caddyfile` discards access logs and excludes error request logs (`http.log.error`, `http.handlers.reverse_proxy`, `http.stdlib`), so the `?token=` query string is never written to journald. `notes-server` validates the token using constant-time comparison (`crypto.timingSafeEqual`) and also accepts `Authorization: Bearer <token>`.
4. In **Google Play Console → Monetize with Play → Monetization setup**:
   - Under **Google Play Billing → Real-time developer notifications**, tick **Enable real-time notifications**.
   - Paste `projects/<project-id>/topics/spruce-play-rtdn` into **Topic name**.
   - Click **Send test notification** and verify Play Console reports success (and `journalctl -u pine-notes` logs no error; `notes-server` ACKs `testNotification` with `200 OK`).
   - Click **Save changes**.

### 6.5 Post-Review Production Hardening

As soon as Play Review and internal license-tester purchase verification are complete:
1. Remove `NOTES_IAP_GOOGLE_ALLOW_TEST=1` from `/etc/pine-notes.env`.
2. Run `sudo systemctl restart pine-notes`.
3. Verify `journalctl -u pine-notes -n 5` shows `googleIap=true googleIapTest=false`.
   - While `NOTES_IAP_GOOGLE_ALLOW_TEST=1` is enabled, any Play Console license tester can mint real credits without paying. Keep this window as short as possible, and re-enable it only during future reviews that test purchases.

---

## 7. Play Console Review Notes (Draft)

Use this text if Play Console prompts for reviewer instructions (no AI vendor names, no dollar amounts in pack names, no alternative payment mentions):

> Spruce is a free, open-source podcast player. No account, login, demo credentials, or special hardware are required. Core podcast playback, offline downloads, smart playlists, personal My Notes, OPML import/export, and Super Search work immediately with no purchase required.
>
> Notes & Transcripts is an optional paid feature that creates an episode transcript and structured notes (via our server and a third-party AI service) and stores them permanently on the device. The same credits pay for optional Archive Mode, which keeps a private copy of downloaded episodes. Credits are consumable Google Play In-App Purchases tied to an anonymous recovery key created automatically on first purchase (removable at any time in More → Notes & Transcripts → Add Credits).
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

1. Bump `android.versionCode` in `app.json` for every upload to Google Play (currently `8`, `version` `"1.0.2"`).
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

### 8.2 Internal Testing & Billing End-to-End Verification

1. Upload the signed `.aab` to **Testing → Internal testing** and add yourself as an internal tester.
2. Add your Google account under **Play Console → Setup → License testing** (with response `RESPOND_NORMALLY`).
3. Confirm `NOTES_IAP_GOOGLE_ALLOW_TEST=1` is temporarily enabled on `spruceapp.fm`.
4. Install Spruce **via the Google Play Internal Testing opt-in link** (so `installingPackageName === "com.android.vending"`):
   - Open **More → Notes & Transcripts → Add Credits**.
   - Verify the Google Play credit packs (`Small Credit Pack`, `Medium Credit Pack`, `Large Credit Pack`) load with localized Play prices, and confirm no alternative top-up section is displayed.
   - Purchase `Small Credit Pack` with a Google Play test card → confirm `+5` credits appear, history logs method **Google Play**, and purchase is consumed cleanly.
   - Kill the app immediately after Play checkout on a second test (or simulate offline) → relaunch → verify automatic unfinished-transaction replay credits the wallet and consumes the token.
   - Refund the test order in **Play Console → Order management** → verify RTDN hits `POST /api/notes/iap/google/notifications`, deducts the refunded credits idempotently, and blocks re-claiming that order.
5. Verify a direct sideloaded release APK (non-Play install) still keeps its normal non-Play top-up behavior and works on devices without Google Play Services.

### 8.3 Closed Testing (12 Testers × 14 Days) → Production Launch

For personal Google Play developer accounts (created after November 13, 2023), Google Play requires a closed test before granting Production access:

- [ ] Create a **Closed testing** track (**Testing → Closed testing → Manage track**) and promote/upload the verified `.aab` with all target countries enabled.
- [ ] Add **at least 12 testers** (aim for **15–20 testers** for safety margin in case any tester opts out) via an email list or Google Group.
- [ ] Share the Play Console **Join on Android / Join on the web** opt-in link and verify at least **12 testers actively opt in and stay opted in for 14 consecutive days**.
- [ ] Collect real feedback from testers (playback, downloads, Smart Speed, Smart Skip, Notes, sync) and ship at least one small polish update if needed during the 14-day window — Play Console asks what feedback you gathered and what changes you made when applying for Production.
- [ ] After Day 14, click **Apply for production** in Play Console and answer the closed-testing questionnaire concisely and truthfully.
- [ ] Once Production access is approved, disable `NOTES_IAP_GOOGLE_ALLOW_TEST` on `spruceapp.fm` (`googleIapTest=false`), roll out the verified release to **Production**, and publish the matching version on the iOS App Store, GitHub Releases APK, and Zapstore on the same day (ADR-036).
