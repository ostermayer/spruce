This is an Expo/React Native mobile application. Prioritize mobile-first patterns, performance, and cross-platform compatibility.

## Expo has changed — do not trust your training data

Expo ships breaking changes every SDK release. APIs you remember are likely renamed, moved, or removed. Before writing any code that touches an Expo, EAS, or React Native API:

1. Read the major version of the `expo` package in `package.json`.
2. Fetch the matching versioned docs: `https://docs.expo.dev/versions/v<major>.0.0/`
3. For anything else, fetch https://docs.expo.dev/llms.txt — an index of all Expo docs with corrections to common LLM misconceptions. Follow its links to the specific page you need; never answer from memory.

## Commands

Use `bunx` instead of `npx` if the project uses bun (`bun.lock` present).

```bash
npx expo install <package>  # ALWAYS use instead of npm/yarn/pnpm/bun add — resolves SDK-compatible versions
npx expo start              # start the dev server
npx expo lint               # lint
npx tsc --noEmit            # typecheck
npx expo-doctor             # diagnose dependency and config issues
npx expo install --fix      # fix incompatible package versions
```

Run lint and typecheck before declaring any task done.

## Navigation & Routing

- Use **Expo Router** for all navigation. Routes live in `src/app/` — every file there is a screen, `_layout.tsx` files define navigators. Keep non-route code (components, hooks, utils) outside `src/app/`.
- Import `Link`, `router`, and `useLocalSearchParams` from `expo-router`.
- Docs: https://docs.expo.dev/router/introduction.md

## Building with EAS

Use EAS to build, sign, and submit the app in the cloud (`eas build`, `eas submit`) and to ship over-the-air updates (`eas update`) — no local Xcode or Android Studio required. Run EAS CLI as `bunx eas-cli <command>` in Bun projects, or `npx eas-cli@latest <command>` otherwise; substitute that for bare `eas` in docs examples.
Docs: https://docs.expo.dev/eas/index.md

## Typography & Brand Font

Spruce's brand typeface is **Apple San Francisco (`SF Pro`)**. Never introduce or substitute other fonts (no Inter, Helvetica, Arial, Roboto, Google Fonts, or third-party display fonts) anywhere in the app, website, or marketing/App Store graphics.

- **Mobile app (`src/`)**: Use native system typography with zero bundled custom fonts — leave `fontFamily` unset so iOS renders native **San Francisco (`SF Pro`)** via CoreText and Android uses its native system sans. Follow `PINE_TYPOGRAPHY` in `src/theme/themeModel.ts` (iOS HIG sizes/weights, `fontVariant: ['tabular-nums']` for timers/durations/counts, and **no** manual negative `letterSpacing` so CoreText preserves San Francisco's optical tracking tables). Only invoices, pairing keys, and code use system monospace (`Menlo` on iOS / `monospace` on Android).
- **Website (`website/styles.css` in the private `spruce-server` repo)**: Keep the native Apple-first stack (`-apple-system, system-ui, "SF Pro Text", "Segoe UI", Verdana, sans-serif`) with zero external webfont imports.
- **App Store Connect & Marketing Assets (`assets/app-store/`, promo graphics)**: Always render text in authentic Apple **San Francisco** (`SF Pro Display` / `SF Pro Text` via macOS `/System/Library/Fonts/SFNS.ttf` or `-apple-system` via WebKit/Safari/CoreText) — never fall back to Inter, Helvetica, Arial, or generic sans-serif.

## Rules

- If `ios/` and `android/` directories do not exist, they are generated (Continuous Native Generation). Never create or edit them by hand — configure native behavior in `app.json` and config plugins.
- Expo Go only includes its bundled native modules. After adding a library with native code, the app needs a development build: `npx expo run:ios|android` locally, or `eas build --profile development`.
- Prefer recommended Expo modules over third-party libraries, and check your available skills before adding dependencies. Docs: https://docs.expo.dev/versions/latest/index.md

## Worktrees and scratch work

The main disk fills up fast. Put every worktree and all large scratch work on the external volume `/Volumes/WT`, never on the main disk:

- Git worktrees: `/Volumes/WT/worktrees/spruce/<branch>`.
- Scratch work: `/Volumes/WT/scratch/spruce/<task>`. This covers `xcodebuild -derivedDataPath`, `expo export` and archive output, simulator data, repo snapshots for diffs, review outputs and downloads.
- A tool's own temp folder in `/private/tmp` is on the main disk. Use it only for small files.
- If `/Volumes/WT` is not mounted, ask before you put large work on the main disk.
- Remove worktrees, branches and scratch folders when the task ends.
