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

Open the privacy and support URLs before submission. Check the public policy against the data flows in section 5 and update both together.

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

Apple's definitions:
- **Collected:** the data leaves the device and you (or a partner) can access it for longer than needed to answer the request in real time.
- **Linked to the user:** tied to the user's identity, "such as via their account, device, or other details".
- **Tracking:** linking with other companies' data for ads, or sharing with data brokers.

Answer **Yes, we collect data**. Select **App Functionality** for each type below. None is used for tracking. Verify these answers against the published privacy policy.

| Data type | Collected | Linked | Evidence | Sure? |
|---|---|---|---|---|
| Identifiers → User ID | Yes | Yes | The server keeps a SHA-256 hash of the recovery key while it holds credit or archive items. | **Unsure (A)** |
| Purchases → Purchase History | Yes | Yes | Top-ups retain a hashed payment reference, method, amount and date associated with the wallet. Lightning invoices include an amount and a pseudonymous wallet reference. | **Unsure (A)** |
| Usage Data → Product Interaction | Yes | Yes | Archive Mode keeps episode titles, dates and sizes with each wallet. Public episodes can include feed address, GUID and artwork. Notes jobs associate a pseudonymous wallet reference with an episode for about a day. | **Unsure (A, B)** |
| Search History | Yes | No | Directory requests include typed words and can be reused for up to ten minutes. Super Search retains a derived identifier and related terms in memory. Confirm third-party retention of search inputs. | **Unsure (C)** |

Not collected:

| Data type | Why |
|---|---|
| Contact Info (name, email, phone, address, other) | No account and no in-app form that reaches us. Help & Feedback only links to spruceapp.fm. Email to support happens outside the app. The optional "Your name or @handle" field in the zap sheet (`BoostZapModal.tsx`) goes only to the creator's Lightning service, is not saved, and never reaches our server. |
| Health & Fitness, Sensitive Info, Contacts, Browsing History | None used. |
| Financial Info (payment, credit, other) | Apple handles In-App Purchase payments. Lightning payments come from the user's own wallet app. The server never receives card or bank data. |
| Location | Spruce does not use location or store IP addresses. |
| User Content (audio, photos, emails, other) | Voice search is on-device only. Bookmark labels are never sent. Note excerpts for AI-Enhanced Search are not stored by the server. Episode audio and transcripts are podcast content, not user content. |
| Identifiers → Device ID | No advertising ID, no vendor ID sent. The Pear device ID goes only to the user's own devices. |
| Diagnostics | No crash or analytics SDK. The diagnostic log stays on the device unless the user shares it. |

Notes on the unsure answers:
- **A. Linked or not.** The recovery key is random and tied to no real-world identity. But Apple counts an account-level ID as identity ("via their account"), and the wallet is that account. "Linked" is the safe answer. Answer "Not linked" only if you read identity as a real-world identity.
- **B. Product Interaction or Other User Content.** Apple lists "music listening data, video views" under Product Interaction, which fits archived episodes best. "Other User Content" is the other possible fit.
- **C. Search History.** The directory service can retain typed words in memory. Super Search discards the raw text after answering. Confirm service-provider retention and the current disclosure before changing this answer.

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
