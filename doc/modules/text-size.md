# Module: Text Size

Files: `src/theme/textScale.ts` (pure, compiled by `tsconfig.test.json`), `src/theme/textSizeContext.tsx` (provider, `TextArea`, hooks), `src/components/ScaledText.tsx` (the app's `Text` and `TextInput`), `src/components/TextSizeSettings.tsx` (Settings > Appearance > Text Size).
Tests: `src/engine/__tests__/textScale.test.ts`.
Decision record: [ADR-053](../decisions.md).

## Purpose

Listeners pick how large text is: one size for all text, and one each for menus and lists, chapters, notes and transcripts. Someone can keep menus small and read transcripts large.

## Rules

1. **Effective size = authored size x All x the area's size.** The phone's own text size (Dynamic Type, Android font scale) applies on top, as React Native does by default. `lineHeight` scales by the same factor.
2. **Steps.** 80, 90, 100, 110, 120, 135, 150, 175 and 200 percent. Default 100 for all five. A saved value is snapped to the nearest step (`normalizeTextSizes`), so old installs, backups and broken values all read as valid steps.
3. **Areas.** Text outside any area is `menus`: headers, tabs, lists, settings, sheets, player labels. A subtree marks its area with `<TextArea area="...">`.
4. **Every app text goes through `ScaledText`.** Import `Text` and `TextInput` from `src/components/ScaledText`, never from `react-native`. A test fails on any other import.
5. **Icons do not scale.** `@expo/vector-icons` render React Native's own `Text`, so they never see the factor. Text with `allowFontScaling={false}` stays fixed too (the player's skip-30 digits, the letter on artwork without a picture).
6. **Fixed-height chrome caps its text.** `maxFontSizeMultiplier` on an app `Text` caps the app's factor and the phone's together (`limitTextScale`): the app's factor takes its share first, the phone gets the rest. The tab bar labels (1.3, and they shrink to fit), the inline YouTube notice row (1.15) and navigation bar titles (`HEADER_TITLE_MAX_SCALE`, 1.5) use this.
7. **Long text wraps.** Containers that hold text use `minHeight`, not `height`. A settings row's title and value wrap from `LARGE_TEXT_SCALE` (1.35, the phone's text size x the app's factor). Layouts that switched on the window's `fontScale` use `useEffectiveFontScale()`.
8. **This device only.** `textSizes` lives in `GlobalSettings`, so it is saved with the app's settings and goes into the iCloud / Google backup and the backup file, as the theme does. Device Sync (Pear) never carries global settings, so it never reaches another device.

## API

| Export | File | Behavior |
|---|---|---|
| `TEXT_SIZE_STEPS`, `DEFAULT_TEXT_SIZES`, `TEXT_SIZE_KEYS` | `textScale.ts` | The steps, the defaults (100 each), the keys `all`, `menus`, `chapters`, `notes`, `transcripts` |
| `nearestTextSizeStep`, `nextTextSizeStep`, `previousTextSizeStep`, `canIncreaseTextSize`, `canDecreaseTextSize` | `textScale.ts` | Stepper math; the ends stay put |
| `normalizeTextSizes(raw)` | `textScale.ts` | Any saved value to valid steps; used on load (`database.ts`), restore (`normalizeBackupSettings`) and every `updateGlobalSettings` that passes `textSizes` |
| `textScaleFactor(sizes, key)` | `textScale.ts` | All x the area; `all` alone for the All Text preview |
| `scaleTextStyle(flat, factor, insideText)` | `textScale.ts` | The `fontSize` / `lineHeight` to lay over a flattened style, or null. A text without a size gets React Native's 14, scaled, unless it is nested in another text (it inherits) |
| `limitTextScale(factor, maxFontSizeMultiplier)` | `textScale.ts` | Splits a cap between the app's factor and the phone's |
| `TextSizeProvider` | `textSizeContext.tsx` | In `src/app/_layout.tsx`; one store subscription for the whole tree |
| `TextArea` | `textSizeContext.tsx` | Marks a subtree; renders no view, so layout and `onLayout` offsets are unchanged |
| `useTextScale()`, `useAreaTextScale(area)`, `useSavedTextScale(area)`, `useEffectiveFontScale()` | `textSizeContext.tsx` | The factor here; for an area anywhere; for code above the provider (root header options); the phone's `fontScale` x the factor |
| `Text`, `TextInput` | `ScaledText.tsx` | React Native's, with the same props and refs. At 100% they pass the props through untouched |

## Where each area is wired

| Area | Screens and components |
|---|---|
| Chapters | Player Chapters tab list, the "Ch 3/12" banner on the Notes tab, the chapter title while scrubbing (`ScrubChapterOverlay`, and below an inline YouTube video); the episode page's Chapters list |
| Notes | `note/[id]` Notes tab (My Notes and Spruce's sections); the My Notes editor (`MarkdownNotesEditor`, and `RichNotesEditor` through its CSS); show notes (`ShowNotesView` in the player and on the episode page, whose tab is called Notes) |
| Transcripts | The episode page's Transcript tab (timed list and untimed text); the `note/[id]` Transcript tab's list |
| Menus | Everything else, including the Notes tab's library lists and search results, and the transcript search box |

## The rich notes editor (WebView)

`RichNotesEditor` is an Expo DOM component (`'use dom'`, a WKWebView / Android WebView). The edit screen passes `textScale={useAreaTextScale('notes')}`. Expo sends changed props to the page as a `$$props` message (`injectJavaScript`) without reloading it, and the editor turns the factor into the `--spruce-body-size` CSS variable on its root. TipTap keeps its editor and selection, so the caret stays. The toolbar keeps its own size (it is chrome). Body size: `max(16, round(16 x phone scale clamped to 0.85..2.2 x notes factor))` px, the same as before at 100%. It never goes under 16 px, because iOS zooms into an editor with smaller text when it gets focus, so Notes at 80% or 90% leaves the rich editor at 16 px (the Markdown editor and the note screen do get smaller).

## Performance

At 100% everywhere `Text` reads one context and passes its props on. Otherwise it flattens the style and lays one small override over it. A row reads one number from context; it never subscribes to the store. Changing one area re-renders only `TextArea`s and the texts whose factor changed.

## Known limits

- Native views draw their own text and do not follow Text Size: alerts, the native header's back title, `RefreshControl`, the share sheet.
- Some lists keep their line limits (`numberOfLines`), so very large text shows fewer words of a long episode title before "…".
- The player has a fixed screen height. At large Menus & Lists sizes its labels take more room; its tabs (Notes, Chapters, Queue, Marks) scroll, the controls below them do not. Check on a device at 200% with a large phone text size.
