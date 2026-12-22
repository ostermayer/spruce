# Module: App Icons

Files: `src/engine/appIcons/palettes.ts`, `src/engine/appIcons/templates.ts`, `src/engine/appIcons/catalog.ts`, `src/engine/appIcons/pickerModel.ts` (all pure, compiled by `tsconfig.test.json`), `scripts/app-icons/generate.ts`, `scripts/app-icons/contact-sheet.ts`, `plugins/withAppIconAliases.js`, `src/components/AppIconPreview.tsx`, `src/components/useAppIcon.ts`, `src/app/settings/app-icon.tsx`, and the App Icon row in `src/app/settings/appearance.tsx`.
Tests: `src/engine/__tests__/appIconTemplates.test.ts`, `src/engine/__tests__/appIconCatalog.test.ts`, `src/engine/__tests__/appIconPicker.test.ts`, `plugins/__tests__/withAppIconAliases.test.js`.
Decision record: [ADR-055](../decisions.md).

## Purpose

Listeners choose Spruce's Home Screen icon in Settings > Appearance > App Icon by picking one of 5 pictures (**Classic**, **Night Sky**, **Winter**, **Pixel**, **Retro**) and one of 6 color palettes (**Forest**, **Midnight**, **Snow**, **Ember**, **Ocean**, **Aurora**): 30 combinations across iOS, Android APK, and Zapstore.

## Rules

1. **Single drawing source.** Every picture is an SVG template in `src/engine/appIcons/templates.ts` parameterized by an `IconPalette` (`background`, `tree`, `accent`) and a layer (`full`, `foreground`, `background`, `monochrome`). In-app previews render the `full` SVG directly via `react-native-svg` (`AppIconPreview`), and `scripts/app-icons/generate.ts` renders the same templates with `rsvg-convert` into committed PNGs under `assets/app-icons/`. Every picture keeps the spruce silhouette as its subject and contains zero `<text>` elements.
2. **Default icon untouched.** Classic + Forest is today's icon and maps to `null` (`DEFAULT_ICON_CHOICE`). Today's default files (`assets/icon.png`, `assets/android-icon-*.png`) are never regenerated or modified. The 29 remaining combinations have unique PascalCase native names `<Picture><Color>` (for example `NightSkyEmber`).
3. **OS is the sole state store.** The app never writes the chosen icon to SQLite, `GlobalSettings`, `AsyncStorage`, `SecureStore`, backups, or Device Sync. The shared picker queries the OS on focus via `getAppIconName()` and maps `null`, `undefined`, `'Default'`, empty strings, or any unknown/malformed name to Classic + Forest (`iconChoiceFromNative`).
4. **Apply only on explicit confirmation.** Browsing pictures and colors only updates preview state. Only **Use This Icon** invokes `setAlternateAppIcon` (disabled whenever the selection matches the active icon or a switch is in flight). A synchronous single-flight lock (`createSingleFlightIconSwitcher`) ensures rapid double-taps trigger a single native call and a single iOS confirmation alert.
5. **Verified switch outcome.** After `setAlternateAppIcon` resolves, `createSingleFlightIconSwitcher` reads `getAppIconName()` and verifies that the active icon matches the target. The postinstall patch reads UIKit on the main actor and updates changed Android aliases atomically on API 33+. Earlier Android versions enable the target first and roll back completed writes on failure. A failed lookup keeps the previous choice and allows repair. Both screens share the pending selection and outcome. The shared switch lock refreshes focused screens when the operation finishes, even after navigation. On failure, the picker keeps the user's selection and current icon unchanged and announces `"Couldn't change the icon. Try again."`.
6. **Android launcher aliases without duplicate intent filters.** `expo-alternate-app-icons` copies `app.json`'s `android.intentFilters` onto every generated `<activity-alias>`. `plugins/withAppIconAliases.js` is listed immediately after `expo-alternate-app-icons` in `app.json` and runs post-`nextMod` via `withBaseMod` (countering `@expo/config-plugins`'s LIFO `withMod` execution order). It strips every non-launcher `intent-filter` from `.MainActivityDefault` and every `.MainActivity<Name>` alias so OPML "Open with" and `spruce://` / `pine://` deep links stay on `.MainActivity` alone, and copies `android:icon` to `android:roundIcon` on the 29 alternate aliases so round-icon Android launchers never fall back to the default icon.
7. **Opaque iOS icons and Text Size compliance.** `generate.ts` passes `-b <primaryBgHex>` to `rsvg-convert` and validates 8-bit RGB (color type 2, zero alpha channel) for all 29 iOS 1024 × 1024 PNGs and all 29 Android background PNGs, while keeping 8-bit RGBA transparency for the 29 Android foreground PNGs and 5 shared monochrome PNGs. All UI text uses `src/components/ScaledText` (`<Text chrome>` for tile labels, badges, and button text), SF Pro (`fontFamily` unset), `minHeight` containers, and responsive column sizing so labels wrap cleanly up to Text Size 200% plus the largest phone text size. When `supportsAlternateIcons` is false (or the native module is absent), the Appearance row is hidden.

## API

| Export | File | Behavior |
|---|---|---|
| `ICON_PALETTES`, `IconPalette`, `IconPicture`, `IconColor`, `IconLayer` | `palettes.ts` | The 6 color palettes (solid or two-stop gradient background, tree, accent) and shared types |
| `renderIconSvg(picture, palette, layer)` | `templates.ts` | Pure 1024 × 1024 `SvgXml`-safe SVG renderer for all 5 pictures × 6 colors × 4 layers |
| `ICON_PICTURES`, `ICON_COLORS`, `DEFAULT_ICON_CHOICE`, `ALTERNATE_ICON_CHOICES` | `catalog.ts` | Display-ordered pictures and colors, default pair, and the 29 non-default pairs |
| `nativeIconName(choice)`, `iconChoiceFromNative(name)` | `catalog.ts` | Maps Classic + Forest ↔ `null` and the 29 alternates ↔ PascalCase `<Picture><Color>`; unknown inputs map to default |
| `iconChoicesEqual`, `formatIconChoiceLabel`, `getIconPictureName`, `getIconColorName`, `iconPictureKebab` | `catalog.ts` | Pure comparison, display formatting (`"Night Sky · Ember"`), and asset slug helpers |
| `initialPickerState`, `selectPicture`, `selectColor`, `canApply`, `applyStarted`, `applyFinished`, `syncCurrentIcon`, `APP_ICON_SWITCH_ERROR` | `pickerModel.ts` | Pure picker state transitions and error copy |
| `createSingleFlightIconSwitcher(adapter)` | `pickerModel.ts` | Single-flight switch guard with post-resolve `getAppIconName()` verification |
| `stripAppIconAliasIntentFilters`, `isLauncherIntentFilter` | `plugins/withAppIconAliases.js` | Idempotent AndroidManifest sanitizer with loud invariant checks |
| `AppIconPreview` | `src/components/AppIconPreview.tsx` | Memoized rounded-square `SvgXml` preview with hairline border for light/dark themes |
|  `isAlternateAppIconSupported`, `useCurrentAppIcon`, `useAppIconPicker` | `src/components/useAppIcon.ts` | Optional native module wrapper (`requireOptionalNativeModule`), focus refresh, and picker hook |

## Regenerating assets

Run `node scripts/app-icons/generate.ts` (Node 22+, requires Homebrew `rsvg-convert`). The script writes all 29 iOS PNGs (`assets/app-icons/ios/<Name>.png`), 29 Android foreground/background PNG pairs (`assets/app-icons/android/<picture>-<color>-{fg,bg}.png`), and 5 shared monochrome PNGs (`assets/app-icons/android/mono-<picture>.png`), and idempotently updates only the `expo-alternate-app-icons` plugin entry in `app.json` while keeping `./plugins/withAppIconAliases` immediately after it.

Android notification taps use the stable MAIN/INFO entry on MainActivity. [PackageManager](https://developer.android.com/reference/android/content/pm/PackageManager#getLaunchIntentForPackage(java.lang.String)) prefers that entry over launcher aliases. The badge helper resolves MAIN/LAUNCHER on each write and passes that alias to the launcher’s badge implementation. The app refreshes the unplayed count after a verified switch. Clearing the badge leaves notifications intact.

Regeneration leaves unrecognized files alone. The asset test checks visible pixels against the 66 dp circle on the 108 dp adaptive layer.

## Known limits

- iOS always displays its system confirmation alert after a successful icon change; no public API suppresses it.
- Some Android launchers remove the existing Home Screen shortcut when switching activity aliases; the picker shows a platform note instructing the listener to re-add Spruce from the app list if needed.
- Because no copy is persisted in settings or backups, a fresh install starts on Classic · Forest.
- iOS ships light images only; iOS automatically generates dark and tinted Home Screen variants.
