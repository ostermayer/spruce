# App Store submission checklist (iOS 1.0.2, build 1; 1.0.1 & 1.0.0 history)

The App Store Connect steps are done by hand. This list covers Spruce 1.0.2 (1) on `release/1.0.2` and preserves the 1.0.1 (build 2 in App Review from `b172abd`; build 1 prepared earlier) and submitted 1.0.0 build 4 checklist history below. Background: [decisions.md](decisions.md) ADR-028 (Bare Kit on V8), ADR-029 (In-App Purchase credits), ADR-030 (France and encryption).

## 0. Release 1.0.2 (build 1)

| App Store Connect field | Value |
|---|---|
| Version | `1.0.2` (`app.json` `expo.version`) |
| Build number | `1` (`app.json` `expo.ios.buildNumber`) |
| Bundle ID | `com.spruceapp.player` |
| Release date | `2026-12-14` |
| Age Rating — Advertising | **No** (keep the Advertising paragraph in section 8 App Review notes; see the 2026-12-12 scan note below) |
| Native build required | **Yes** — `modules/spruce-carplay/ios/SpruceCarPlayManager.swift` changed since 1.0.1 build 2 (`b172abd`); run `npx expo prebuild --clean` before archiving in Xcode. |

### What's New (1.0.2)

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

> Previous releases: **1.0.1 (build 2)** (built from `b172abd`, currently in App Review) and **1.0.0 (build 4)** (live on the App Store) history is preserved in the sections below.

## 1. URLs

| App Store Connect field | Value |
|---|---|
| Privacy Policy URL (App Privacy) | `https://spruceapp.fm/privacy/` |
| Support URL (version page) | `https://spruceapp.fm/support/` |

The privacy page is `website/privacy/index.html`. Deploy the website (`SPRUCE_HOST=user@host website/deploy.sh`) and open both URLs before you submit. The policy describes the data flows checked in section 5; update both together.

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
- The product IDs must match exactly. The server sets the credit from its own product table, never from the client.
- **Review screenshot:** each purchase needs one. Use a screenshot of the in-app credits sheet that shows the three packs (More → Notes & Transcripts → Add Credits). One screenshot can serve all three.
- Availability: the same countries as the app (France stays off, see section 6).
- When all three show **Ready to Submit**, open the 1.0.0 version page and select them under **In-App Purchases and Subscriptions**. The first purchases must go out with an app version.
- **Refund notifications:** in **App Information → App Store Server Notifications**, set both the **Production Server URL** and the **Sandbox Server URL** to `https://spruceapp.fm/api/notes/iap/apple/notifications`, and choose **Version 2 Notifications**. Deploy the notes server first. No In-App Purchase key is needed: Apple signs each notification like a purchase. Until the URLs are set, a refunded pack keeps its credit (ADR-033). Sandbox notifications are acted on only while the sandbox switch in section 4 is on; otherwise the server answers `200` and ignores them.

## 4. Server during App Review

App Review and TestFlight buy in the sandbox. The server refuses sandbox transactions unless `NOTES_IAP_APPLE_ALLOW_SANDBOX=1` (ADR-029).

1. Deploy the notes server first: `SPRUCE_HOST=user@host website/deploy.sh --notes-server`. It copies the Apple purchase verifier (`notes-server/appleIap.mjs`) and the pinned root certificate (`notes-server/config/AppleRootCA-G3.pem`).
2. Before you submit: add `NOTES_IAP_APPLE_ALLOW_SANDBOX=1` to `/etc/pine-notes.env` on the server.
3. Run `sudo systemctl restart pine-notes`. Check that `journalctl -u pine-notes -n 5` shows `appleIapSandbox=true` in the "Listening on" line.
4. After approval: remove the line, restart, and check that the line shows `appleIapSandbox=false`.

While the flag is on, any sandbox account (TestFlight testers included) can get real credits without paying. Keep the window short, and do not open a public TestFlight link while it is on: only builds signed by your team can make these purchases, so invited testers are the only other way in. Turn it on again for each later review in which App Review may buy credits.

## 5. App Privacy questionnaire

Apple's definitions:
- **Collected:** the data leaves the device and you (or a partner) can access it for longer than needed to answer the request in real time.
- **Linked to the user:** tied to the user's identity, "such as via their account, device, or other details".
- **Tracking:** linking with other companies' data for ads, or sharing with data brokers.

Answer **Yes, we collect data**. Every type below: purpose **App Functionality** only, **not used for tracking**.

| Data type | Collected | Linked | Evidence | Sure? |
|---|---|---|---|---|
| Identifiers → User ID | Yes | Yes | The server keeps a SHA-256 hash of the recovery key (`wallets/<hh>/<hash>.json`, `hashCreditKey` in `notes-server/cacheStore.mjs`) while it holds credit or archive items. | **Unsure (A)** |
| Purchases → Purchase History | Yes | Yes | Each top-up leaves a record on the wallet: a hashed payment reference (`creditedTopupRefs`), and a marker with kind, amount, date and wallet-hash prefix (`topups/`, `creditWalletOnce`). Lightning invoices on BTCPay hold the amount and the wallet-hash prefix. | **Unsure (A)** |
| Usage Data → Product Interaction | Yes | Yes | Archive Mode keeps, per wallet, the archived episodes with titles, dates, size and, for public feeds, feed address, guid and artwork (`archivedEpisodes`). Notes job files link a wallet-hash prefix to an episode key for about a day (`newJobRecord`, `DEFAULT_JOB_TTL_MS`). | **Unsure (A, B)** |
| Search History | Yes | No | The Podcast Index proxy keeps search URLs (with the typed words) as RAM cache keys, reused for 10 min, evicted only by size or restart (`ByteBudgetCache`). Super Search keeps an HMAC of the words plus the related words in RAM (`searchExpand.mjs`). The AI services' own retention of Super Search and AI-Enhanced Search input is not known from the code. | **Unsure (C)** |

Not collected:

| Data type | Why |
|---|---|
| Contact Info (name, email, phone, address, other) | No account and no in-app form that reaches us. Help & Feedback only links to spruceapp.fm. Email to support happens outside the app. The optional "Your name or @handle" field in the zap sheet (`BoostZapModal.tsx`) goes only to the creator's Lightning service, is not saved, and never reaches our server. |
| Health & Fitness, Sensitive Info, Contacts, Browsing History | None used. |
| Financial Info (payment, credit, other) | Apple handles In-App Purchase payments. Lightning payments come from the user's own wallet app. The server never receives card or bank data. |
| Location | Not used. IP addresses are not stored: Caddy access logs are off (site `log { output discard }`), and the global `log default` block excludes the loggers that would write the client IP and URI (`http.log.error`, `http.handlers.reverse_proxy`, `http.stdlib`). The notes server never logs IPs. Rate limits use an in-RAM HMAC. Deployed 2026-12-09. |
| User Content (audio, photos, emails, other) | Voice search is on-device only. Bookmark labels are never sent. Note excerpts for AI-Enhanced Search are not stored by the server. Episode audio and transcripts are podcast content, not user content. |
| Identifiers → Device ID | No advertising ID, no vendor ID sent. The Pear device ID goes only to the user's own devices. |
| Diagnostics | No crash or analytics SDK. The diagnostic log stays on the device unless the user shares it. |

Notes on the unsure answers:
- **A. Linked or not.** The recovery key is random and tied to no real-world identity. But Apple counts an account-level ID as identity ("via their account"), and the wallet is that account. "Linked" is the safe answer. Answer "Not linked" only if you read identity as a real-world identity.
- **B. Product Interaction or Other User Content.** Apple lists "music listening data, video views" under Product Interaction, which fits archived episodes best. "Other User Content" is the other possible fit.
- **C. Search History.** Super Search words are answered in real time and never stored as text, so they may count as not collected. But the directory proxy keeps the raw words as a RAM cache key, and the AI services' retention is unknown. Declaring it (not linked) is the safe answer. If you confirm each AI service keeps no input and you drop the directory cache keys' raw text, you can answer "not collected".

Direct requests from the phone to podcast hosts, Apple's iTunes Search API and charts, and fyyd.de are not third-party partners in Apple's sense (no SDK, no data sent on our behalf). They are named in the privacy policy.

`app.json` `ios.privacyManifests` declares the same four types, so the app's `PrivacyInfo.xcprivacy` matches these answers. Change both together.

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

## 8. App Review notes (draft)

> Spruce is a free podcast player. No account, login, demo credentials, or special hardware are needed. Core podcast playback, offline downloads, smart playlists, OPML import/export, and Super Search work immediately with no purchase required.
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
> Voice search uses on-device speech recognition only; microphone and speech recognition permissions are requested only if the user taps the microphone button. Notifications are optional and requested only if enabled in Settings. Spruce does not access the Photo Library or Face ID (those static Info.plist strings are only present because bundled framework dependencies reference Photos and LocalAuthentication symbols, and neither permission prompt is ever shown). The app has no user-generated content, ads, analytics, or tracking.
>
> Advertising: Spruce contains no advertising. It has no ad SDK, does not link AdSupport, AppTrackingTransparency or AdServices, and never reads the advertising identifier. The words "Ad" and "Skip Ad" in the app belong to Smart Skip, an optional feature that lets listeners skip sponsor segments inside podcast episodes. Those sponsor segments are part of the publishers' own audio from public RSS feeds. Spruce does not insert, serve, sell or earn money from them.

### Age Rating: Advertising = No

On 2026-12-12 Apple's automated scan stopped review of 1.0.0 (build 4). It said the app "may include advertising" while the Age Rating answer was "No". The scan most likely matched the Smart Skip strings ("Skip Ad", "Smart Skip (Ads)", "Skipped Ad"). Keep the answer **No**. Reply to the message to confirm, and keep the Advertising paragraph above in the App Review Information notes.

## 9. Build and upload

1. Current release version: **1.0.2, build 1** (`app.json`: `version` `"1.0.2"`, `ios.buildNumber` `"1"`, `LSApplicationQueriesSchemes` generated by `plugins/withCloudBackup.js` from `src/engine/v4v/lightningWallets.json`). History: **1.0.1, build 2** (`b172abd`, in App Review; prepared from 1.0.1 build 1 on `main`) and submitted **1.0.0, build 4** (`release/1.0.0-app-store`, live on the App Store), which replaced the generic auto-injected `NSFaceIDUsageDescription` with `"Spruce does not access Face ID."` (`expo-secure-store` plugin `"faceIDPermission"` in `app.json`) because `ExpoSecureStore` statically links `LocalAuthentication`/`LAContext` (avoiding ITMS-90683), and cleaned up user-visible third-party app/trademark names, `"Android"` labels on iOS, and legacy `"Pine Notes Credits"` copy across `src/` — all carried forward into `1.0.1` and `1.0.2`. Build 2 of 1.0.0 was refused on 2026-12-09 with ITMS-90683: no `NSPhotoLibraryUsageDescription`. Spruce never asks for the photo library, but ExpoFileSystem (`ph://` asset links) and ExpoVideo reference Photos APIs, and Apple requires a purpose string for any reference. `app.json` sets one that says Spruce does not access the library. Before each upload, list the purpose strings the binaries need: `nm -u` and `strings` on `Spruce.app/Spruce` and each `Frameworks/*` binary, looking for `PHPhotoLibrary`, `LAContext`, `CLLocationManager`, `AVCaptureDevice`, `CNContactStore`, `EKEventStore`, `CBCentralManager` and `ATTrackingManager`.
2. The Bare Kit engine changed to V8 (ADR-028), so regenerate the native project: `npx expo prebuild --clean`.
3. Open `ios/Spruce.xcworkspace` in Xcode. Use automatic signing: it registers the Extended Virtual Addressing capability that V8 needs.
4. Select **Any iOS Device**, then **Product → Archive**.
5. Before you upload, check that Bare Kit has no private JavaScriptCore symbols (the cause of the build 1 rejection). This must print nothing:
   `nm -u "<archive>.xcarchive/Products/Applications/Spruce.app/Frameworks/BareKit.framework/BareKit" | grep '_JS'`
6. **Distribute App → App Store Connect → Upload.** When the build has processed, select it on the matching version page.
7. SDK: the iOS 26.2 SDK is accepted until April 2027. After that, the iOS 27 SDK is required. This Mac has Xcode 27.2 (iOS 27.2 SDK) since 2026-12-05, which meets both. An iOS 27 SDK build also opts into iPhone Duo resizing; the Duo layouts were checked in the Duo simulator on 2026-12-06. Upload the iPhone Duo screenshots from `assets/app-store/screenshots/duo-outer/` (1398 × 2034) and `duo-inner/` (2007 × 2853) to the iPhone Duo slots: they earn the "made for iPhone Duo" badge and become required from April 2027. Upload only from a release Xcode, not a beta.

## 10. Open items

- **Purchase code landed while this list was written** (2026-12-05). Checked then: the app sends `platform`, `productId`, the signed transaction (`receipt`) and a nominal `amountUsd` (`src/engine/notes/appStoreService.ts`); it sets no `appAccountToken` (`modules/spruce-storekit`). The server takes the credit from its own product table (`APPLE_IAP_PRODUCTS`), stores only `sha256("iap:ios:<transactionId>")` and a marker (`creditWalletOnce`), and logs only a fixed failure reason. Since 2026-12-09 it also takes Apple's refund notifications: it keeps only the refund state on that marker and the ref hash and amount taken on the wallet, and logs only a fixed reason. If this changes, update the privacy policy and section 5.
- **Service provider terms.** The policy says providers may use data only to do the work for us and protect it at least as well as the policy. Confirm this against each speech-to-text, AI, hosting and storage provider's API terms (retention, no training). In the code, only the backup speech-to-text slot has a zero-data-retention gate (`NOTES_BACKUP_ZDR_CONFIRMED`).
- **BTCPay host.** The README says BTCPay is self-hosted. The policy says only "BTCPay Server, the payment software we use". Confirm who hosts it.
- **Who we are.** The policy names "the developer who makes Spruce". Add a legal name (the App Store seller) if you want it for GDPR.
- **Caddyfile deployed (2026-12-09).** `website/Caddyfile` has a global `log default { exclude http.log.error http.handlers.reverse_proxy http.stdlib }`. Without it, a 502 from the notes API (`http.log.error`, ERROR for 5xx), a proxy abort mid-response (reverse_proxy "aborting with incomplete response", WARN) or a recovered panic (`http.stdlib`, ERROR) writes the request (`remote_ip`, `client_ip`, `uri` with directory search words) to journald. It went live on 2026-12-09 with `website/deploy.sh --caddy dan@spruceapp.fm` (it runs `caddy validate` before it installs). A bare-IP request and a 404 then wrote no `remote_ip`, `client_ip` or `uri` to the journal. Side effect: Caddy no longer logs failed requests at all, so diagnose notes-server outages with `journalctl -u pine-notes`.
- **Log retention.** Nothing in the repo sets journald retention (`website/bootstrap-server.sh` does not touch `journald.conf`), so the default size limit applies and there is no time limit. The policy says exactly that. Setting `MaxRetentionSec=` would let the policy name a number of days.
- **Backups ignore the in-app switches for notes.** `plugins/withCloudBackup.js` always includes `SQLite/pine_notes.db*`, `pine_notes/` and `pine_notes_credit_key_v1.json` in the OS backup. On iOS the recovery key is also a non-`ThisDeviceOnly` keychain item (`AFTER_FIRST_UNLOCK`, `notesStorage.ts`), so the keychain backup carries it too, and it can survive deleting the app. The policy says both, and how to opt out.
- **Retention set in the env.** The policy says job records last "about one day" and unpaid archives stay "7 more days". Both are env settings: `NOTES_JOB_TTL_MS` (default 24 h from the job's last update, up to 7 days; files are pruned every 30 min) and `ARCHIVE_GRACE_PERIOD_DAYS` (default 7, up to 30). Keep `/etc/pine-notes.env` at the defaults, or update the policy.
- **Retention without an end.** Funded wallets and top-up markers have no expiry in the code. The policy says so. A time limit needs code.
- **Deleting a wallet by hand.** There is no delete endpoint. With the user's key: first remove every archived episode (the user can tap Delete Entire Archive, or call `POST /api/notes/archive/remove` per episode), so bucket copies are released. Then delete `/var/lib/pine-notes/wallets/<first two hex>/<sha256(key)>.json`. Deleting the wallet file first would leave its archive copies held forever.
- **Rate-limit and cache memory.** Expired rate-limit buckets and Super Search and directory cache entries stay in RAM until evicted or the server restarts (no timer prunes them). The policy words this as "reused for up to 10 minutes" and "lost when the server restarts". `doc/modules/search.md` says "in RAM for up to 10 minutes"; that is the reuse window, not a deletion time.
- **AI-Enhanced Search default.** `aiSearchEnabled` defaults to on; it runs only with credits. The policy says "It runs only when you have credits".
- **Lightning in the app.** The app shows Lightning in the credits sheet and in zaps. The metadata rule covers only the description and review notes.
