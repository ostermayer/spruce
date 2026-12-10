# Setup: install, build, test, release

## Requirements

- Node.js 22.13 or later (the `engines` field of `expo`, `react-native` and `metro`); notes-server targets Node 20/22.
- Xcode 26.2 or later for iOS (`scripts/patch-expo-jsi-swift62.js` exists for its Swift 6.2 compiler). Android Studio and an Android SDK for Android.
- A physical device or simulator. Expo Go does not work: the app uses local native modules, `expo-bare-kit` and patched `expo-audio`.

Read `AGENTS.md` in the repo root before changing Expo or React Native APIs. It points to the versioned docs for SDK 58.

## Install

```bash
npm install --legacy-peer-deps
```

`postinstall` runs `scripts/patch-expo-jsi-swift62.js` and `scripts/patch-expo-audio-voice-boost.js`. Both are idempotent. They fail the install, and write nothing, when an upstream file no longer matches their anchors; see [modules/native-modules.md](modules/native-modules.md). Add packages with `npx expo install <package>` so versions match SDK 58.

## Check

```bash
npm run typecheck   # tsc --noEmit (tsconfig.json; excludes src/engine/__tests__)
npm test            # compile tsconfig.test.json to .test-dist/, then node --test on sixteen files
npx expo lint       # eslint.config.js; has a pre-existing baseline of errors (see below)
npx expo-doctor     # dependency and config check
```

`npm test` runs thirteen compiled TypeScript suites (`engine`, `v4v`, `notes` (which also runs `archive`), `appStorePurchases`, `sync`, `playback`, `fixes-ui`, `discovery`, `native`, `search`, `showNotes`, `captureServerStep`, `notesSchema` in `src/engine/__tests__/`) and three plain JavaScript suites (`scripts/__tests__/patch-scripts.test.js`, `plugins/__tests__/withCarPlay.test.js`, `plugins/__tests__/withCloudBackup.test.js`). On 2026-12-09: 812 tests, all passing. `notesSchema` runs on Node's built-in `node:sqlite` (Node 22.13 or later), which prints an experimental warning. Two patch tests compile C with `xcrun`/`clang` and are skipped on machines without Xcode.

To add a TypeScript suite, add the source file to `tsconfig.test.json` `include` and the compiled path to the `test` script in `package.json`. Only pure modules (no Expo or React Native imports) can be tested this way.

notes-server tests live in the private `spruce-server` repo (a sibling folder, `spruce podcast server`). From that repo's root:

```bash
node --test notes-server/*.test.mjs
```

On 2026-12-10: 270 tests, all passing, in about 20 s. The StoreKit tests need the `openssl` CLI.

Lint baseline: `npx expo lint` reports 0 errors and 56 warnings on 2026-12-07 (mostly `@typescript-eslint/array-type` and `react-hooks/exhaustive-deps`). Check that a change adds no new ones.

## Build and run locally

```bash
npx expo prebuild            # generate ios/ and android/ (add --clean after plugin or app.json changes)
npx expo run:ios             # same as npm run ios
npx expo run:android         # same as npm run android
npx expo start               # Metro dev server for an installed dev build
```

Never edit `ios/` or `android/` by hand. Change `app.json`, `plugins/`, `modules/` or `scripts/patch-*` instead, then prebuild again. See ADR-001 in [decisions.md](decisions.md).

CarPlay: the build omits the CarPlay entitlement by default. Set `SPRUCE_ENABLE_CARPLAY_ENTITLEMENT=1` (or `enableEntitlement: true` for `./plugins/withCarPlay` in `app.json`) only after Apple has granted it to the team.

## Environment variables

App variables are read at build time; Metro inlines `EXPO_PUBLIC_*` values. The app root has no `.env.example`. `.gitignore` ignores `.env` and `.env.*` but keeps `.env.example` files.

| Variable | Read in | Default | Effect |
|---|---|---|---|
| `EXPO_PUBLIC_NOTES_API_URL` | `notesModel.ts` `getNotesApiUrl` | `https://spruceapp.fm/api/notes` | Notes API and directory proxy base. HTTPS only; loopback HTTP is allowed for local testing. |
| `EXPO_PUBLIC_PODCAST_INDEX_KEY`, `EXPO_PUBLIC_PODCAST_INDEX_SECRET` | `directoryService.ts` `getEnvPodcastIndexCredentials` | unset | Direct Podcast Index calls instead of the proxy. Anything set here is public in the app bundle. |
| `SPRUCE_ENABLE_CARPLAY_ENTITLEMENT` | `plugins/withCarPlay.js` (prebuild) | unset | `1` adds the CarPlay Audio entitlement. |

Server variables: `notes-server/.env.example` (installed as `/etc/pine-notes.env`). Notable notes-server keys: `HOST`, `PORT` (3848), `NOTES_PRIMARY_API_KEY` and `NOTES_FALLBACK_API_KEY` (the hosted speech-to-text and language model; every `NOTES_<SLOT>_*` name, the legacy names still accepted, and the current defaults are in [modules/backend.md](modules/backend.md)), `BTCPAY_URL`, `BTCPAY_STORE_ID`, `BTCPAY_API_KEY`, `NOTES_MARGIN_MULTIPLIER`, `NOTES_S3_*`, `NOTES_LOCAL_EPISODE_CACHE_MAX`, `NOTES_LOCAL_AD_TIMESTAMPS_CACHE_MAX`, `ARCHIVE_S3_*`, `PODCAST_INDEX_KEY`, `PODCAST_INDEX_SECRET`, and the optional Super Search model `NOTES_SEARCH_LLM_URL`, `NOTES_SEARCH_LLM_MODEL`, `NOTES_SEARCH_LLM_API_KEY`, `NOTES_SEARCH_LLM_EXTRA_PARAMS`. Never commit real values.

## Release

Before a release:

1. Bump `expo.version`, `expo.ios.buildNumber` and `expo.android.versionCode` in `app.json`.
2. Add a `CHANGELOG.md` entry (Keep a Changelog format).
3. Run `npm run typecheck`, `npm test`, `npx expo lint` (no new problems over the baseline), and the notes-server tests if server code changed.
4. Update the docs in `doc/` (see `/Users/Dan/AGENTS.md`, "Documentation (/doc)").

### EAS (App Store and Google Play)

```bash
npx eas-cli@latest build:configure                 # first time only: creates eas.json and links the project
npx eas-cli@latest build --platform ios
npx eas-cli@latest build --platform android
npx eas-cli@latest submit --platform ios
npx eas-cli@latest submit --platform android
```

The repo has no `eas.json` and no EAS project id yet. A production profile must set `SPRUCE_ENABLE_CARPLAY_ENTITLEMENT=1` once Apple grants the entitlement (open decision NAT-26, see [roadmap.md](roadmap.md)).

### Zapstore (Android)

`zapstore.yaml` describes the listing. Zapstore reads releases from `https://github.com/ostermayer/spruce`: tags must match `^v[0-9]+\.[0-9]+\.[0-9]+$`, and the release must carry an APK whose name matches `arm64.*\.apk$`. Release notes come from `./CHANGELOG.md`, the icon from `./assets/icon.png`. Steps: build a signed arm64 APK, tag `vX.Y.Z`, attach the APK to the GitHub release, then publish with the Zapstore CLI. The repo does not script the publish step; the previous docs named `zsp publish -q`.

### App Store screenshots and graphics

`assets/app-store/screenshots/` holds the store screenshots, five per device: `iphone-6.3/` (1206×2622, the required "iPhone with Dynamic Island (medium display)" slot), `iphone-6.9/` (1320×2868, optional large-display slot), `ipad-13/` (2064×2752), `duo-outer/` (1398×2034, iPhone Duo outer display) and `duo-inner/` (2007×2853, iPhone Duo inner display, portrait), each with `01-library`, `02-player`, `03-top`, `04-playlists` and `05-show`. They are real simulator captures (status bar 9:41, real feed data) framed and captioned by `source/screenshot.html` (`device=iphone|iphone63|ipad|duoOuter|duoInner`); `source/search.html` builds the search-results art from two of them. No image has an alpha channel. `assets/app-store/` also holds `header-21x9-3840x1646.png`, `header-universal-5244x2950.png` and `search-results-3840x2560.png`. Render all text in these images with SF Pro (ADR-002). The captions (title / subtitle) are:

| Shot | Title | Subtitle |
|---|---|---|
| 01-library | Just your shows. | No account. No ads. No tracking. |
| 02-player | Made for listening. | Smart Speed, Voice Boost and chapters. |
| 03-top | Find your next favorite. | The top shows in your region, with full details. |
| 04-playlists | Playlists that fill themselves. | Unplayed, downloaded and in progress, always current. |
| 05-show | Every show, your way. | Sort, filter and download, show by show. |

iPhone Duo captures need the Duo-only simulator runtime; the regular iOS 27.2 runtime refuses the device ("Incompatible device"). With Xcode 27.2:

```bash
xcodebuild -downloadPlatform iOS -buildVersion 24B91016s   # runtime iOS-27-2-iPhone19-4
xcrun simctl create "Spruce Duo" com.apple.CoreSimulator.SimDeviceType.iPhone-Duo \
  com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4
axe hinge set open --udid <UDID>     # unfold; `closed` folds back to the outer display
axe rotate left --udid <UDID>        # the open Duo starts in landscape; the store wants portrait
xcrun simctl io <UDID> screenshot --display=primary <file>     # outer display, 1398×2034
xcrun simctl io <UDID> screenshot --display=primary-1 <file>   # inner display, 2007×2853
```

Unfold and fold with `axe hinge`, not `simctl io … screenConfig … power`: switching display power by hand leaves the inner display black and confuses the simulator's screen layout until a reboot.

### Server and website

`website/deploy.sh` deploys the static site and, with flags, the Caddyfile and notes-server:

```bash
SPRUCE_HOST=user@spruceapp.fm website/deploy.sh                       # static site only
website/deploy.sh --caddy --notes-server user@spruceapp.fm             # plus Caddyfile and notes-server
```

It refuses `root@` hosts and validates the Caddyfile before installing it. A notes-server deploy keeps the running version and restores it when the install, restart or health check fails. A new server is prepared with `website/bootstrap-server.sh --phase1` (as root), then, after a non-root SSH login works, `sudo /usr/local/sbin/spruce-lockdown-ssh.sh --lockdown-ssh`. See [modules/backend.md](modules/backend.md).

## Contributing

- Follow `/Users/Dan/AGENTS.md` (code standards, docs) and the repo `AGENTS.md` (Expo rules).
- Put pure logic in `src/engine/` without Expo imports, and add tests to the matching suite.
- Keep routes in `src/app/` only; components, hooks and utilities live outside it.
- Update the module doc in `doc/modules/` when an exported API changes, and add an ADR to `doc/decisions.md` for a tradeoff.
