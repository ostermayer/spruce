# Module: Text Size

Files: `src/theme/textScale.ts` (pure, compiled by `tsconfig.test.json`), `src/theme/textSizeContext.tsx` (provider, `TextArea`, `TextChrome`, hooks), `src/components/ScaledText.tsx` (the app's `Text` and `TextInput`), `src/components/TextSizeSettings.tsx` (Settings > Appearance > Text Size). Layout helpers: `bottomSheetMaxHeight`, `listItemIndent` (`src/components/layoutMath.ts`); `playerStageMinHeight`, `videoStageReservedPt`, `videoNoticeRowHeight` (`src/engine/playback/playerTabs.ts`).
Tests: `src/engine/__tests__/textScale.test.ts`.
Decision record: [ADR-053](../decisions.md).

## Purpose

Listeners pick how large text is: one size for all text, and one each for menus and lists, chapters, notes and transcripts. Someone can keep menus small and read transcripts large.

## Rules

1. **Effective size = authored size x All x the area's size.** The phone's own text size (Dynamic Type, Android font scale) applies on top, as React Native does by default. `lineHeight` scales by the same factor.
2. **Two kinds of text.** *Content* (list and row titles, settings labels, notes, transcripts, chapter titles, show notes, search results: anything in a scrolling view that can wrap) scales fully. *Chrome* (text inside fixed-size or single-row controls) is capped: its whole scale, phone x All x area, stops at `CHROME_TEXT_MAX_SCALE` (1.35, the same as `LARGE_TEXT_SCALE`). One mechanism: `<Text chrome>` for one text, `<TextChrome>` for a subtree, and `chromeFontSize` for titles the app's `Text` does not draw. Chrome: navigation bar titles and header buttons (also custom headers such as the Podcasts title), tab labels and badges, the player's header, context strip, tab pills, scrubber times, transport row (speed label), utility row (sleep timer, Zap), stage pills and toasts, the rows under the video, pills, badges, chips, segmented controls, sheet and modal buttons, swipe actions, the Text Size stepper's value, chapter numbers and start times, and show-notes list markers.
3. **Steps.** 80, 90, 100, 110, 120, 135, 150, 175 and 200 percent. Default 100 for all five. A saved value is snapped to the nearest step (`normalizeTextSizes`), so old installs, backups and broken values all read as valid steps.
4. **Areas.** Text outside any area is `menus`: headers, tabs, lists, settings, sheets, player labels. A subtree marks its area with `<TextArea area="...">`.
5. **Every app text goes through `ScaledText`.** Import `Text` and `TextInput` from `src/components/ScaledText`, never from `react-native`. A test fails on any other import.
6. **Icons do not scale.** `@expo/vector-icons` render React Native's own `Text`, so they never see the factor. Text with `allowFontScaling={false}` stays fixed too (the player's skip-30 digits, the letter on artwork without a picture).
7. **How a cap splits.** `maxFontSizeMultiplier` on an app `Text` caps the app's factor and the phone's together (`limitTextScale`): the app's factor takes its share first, the phone gets the rest. A nested text inherits its parent's cap. Navigation bars: the iOS native bar and the JS tab header (`headerTitleAllowFontScaling: false`) draw `chromeFontSize` as is; Android's native bar applies the phone's size itself, so it gets the size before that. Tab labels also stop where the widest label ("Downloads") fills its tab (`tabLabelMaxScale`), because Android cannot shrink a label to fit (`adjustsFontSizeToFit` is iOS only); on Android a label past that still ends in "…" only on a window narrower than about 300 pt.
8. **Long text wraps; nothing is pushed off screen.** Containers that hold text use `minHeight`, not `height`. A settings row's title and value wrap from `LARGE_TEXT_SCALE`. Layouts that switched on the window's `fontScale` use `useEffectiveFontScale()`. Rows where a fixed element sits beside text give the text a minimum share (chapter titles 50%, the Notes search field 100 pt, store cards 140 pt) and let the other element wrap to a second line (the AI pill, the buy button, the estimate's values, the utility row). Bottom sheets and dialogs stop below the status bar (`bottomSheetMaxHeight`), scroll their body, and keep their dismiss buttons outside the scroll. The player's stage keeps at least 35% of the window (`PLAYER_MIN_STAGE_FRACTION`), and the room under the inline video grows with its rows' capped size (`videoStageReservedPt`), so the video is never covered (it opens outside the app when it no longer fits). The Notes tab's rows below the search bar scroll in a region of at most 30% of the window. Show-notes list indents shrink so indent and marker take at most 40% of the width (`listItemIndent`).
9. **Backed up, never synced.** `textSizes` lives in `GlobalSettings`, so it is saved with the app's settings and goes into the iCloud / Google backup and the backup file, as the theme does. Device Sync (Pear) never carries global settings, so it never reaches another device. One restore rule for both backups (`patchedTextSizes`): a backup without `textSizes` (before 1.0.6) keeps this device's sizes; any value it has, a broken one too, is snapped to steps. A finished cloud backup merges its times into the settings as they are then, so a change made while it ran stays.

## API

| Export | File | Behavior |
|---|---|---|
| `TEXT_SIZE_STEPS`, `DEFAULT_TEXT_SIZES`, `TEXT_SIZE_KEYS` | `textScale.ts` | The steps, the defaults (100 each), the keys `all`, `menus`, `chapters`, `notes`, `transcripts` |
| `nearestTextSizeStep`, `nextTextSizeStep`, `previousTextSizeStep`, `canIncreaseTextSize`, `canDecreaseTextSize` | `textScale.ts` | Stepper math; the ends stay put |
| `normalizeTextSizes(raw)` | `textScale.ts` | Any saved value to valid steps (past the ends: the end steps); used on load (`database.ts`) |
| `patchedTextSizes(incoming, current)` | `textScale.ts` | The restore rule: undefined keeps `current`, anything else is normalized. `updateGlobalSettings` uses it for every patch, cloud restores included; `normalizeBackupSettings` leaves `textSizes` out when a file has none |
| `CHROME_TEXT_MAX_SCALE`, `chromeMaxFontSizeMultiplier`, `chromeTextScale`, `chromeFontSize`, `tabLabelMaxScale` | `textScale.ts` | The chrome cap and its uses |
| `textScaleFactor(sizes, key)` | `textScale.ts` | All x the area; `all` alone for the All Text preview |
| `scaleTextStyle(flat, factor, insideText)` | `textScale.ts` | The `fontSize` / `lineHeight` to lay over a flattened style, or null. A text without a size gets React Native's 14, scaled, unless it is nested in another text (it inherits) |
| `limitTextScale(factor, maxFontSizeMultiplier)` | `textScale.ts` | Splits a cap between the app's factor and the phone's |
| `TextSizeProvider` | `textSizeContext.tsx` | In `src/app/_layout.tsx`; one store subscription for the whole tree |
| `TextArea`, `TextChrome` | `textSizeContext.tsx` | Mark a subtree's area, or mark it chrome; neither renders a view, so layout and `onLayout` offsets are unchanged |
| `useTextScale()`, `useAreaTextScale(area)`, `useSavedTextScale(area)`, `useEffectiveFontScale()`, `useChromeTextScale(area)`, `useHeaderTitleFontSize(base, rendererScales)` | `textSizeContext.tsx` | The factor here; for an area anywhere; for code above the provider (it selects the number, so other areas do not re-render the root); the phone's `fontScale` x the factor; an area's capped chrome scale; a navigation bar title's size |
| `Text`, `TextInput` | `ScaledText.tsx` | React Native's, with the same props and refs, plus `chrome`. At 100% content text passes its props through untouched |

## Where each area is wired

| Area | Screens and components |
|---|---|
| Chapters | Player Chapters tab list, the "Ch 3/12" banner on the Notes tab, the chapter title while scrubbing (`ScrubChapterOverlay`, and below an inline YouTube video), the Video tab's chapter line (chrome); the episode page's Chapters list |
| Notes | `note/[id]` Notes tab (My Notes and Spruce's sections) and the My Notes card of a note without Spruce's notes; the My Notes editor (`MarkdownNotesEditor`, and `RichNotesEditor` through its CSS); show notes (`ShowNotesView` in the player and on the episode page, whose tab is called Notes) |
| Transcripts | The episode page's Transcript tab (timed list and untimed text); the `note/[id]` Transcript tab's list |
| Menus | Everything else, including the Notes tab's library lists and search results, and the transcript search box |

## The rich notes editor (WebView)

`RichNotesEditor` is an Expo DOM component (`'use dom'`, a WKWebView / Android WebView). The edit screen passes `textScale={useAreaTextScale('notes')}`. Expo sends changed props to the page as a `$$props` message (`injectJavaScript`) without reloading it, and the editor turns the factor into the `--spruce-body-size` CSS variable on its root. TipTap keeps its editor and selection, so the caret stays. The toolbar keeps its own size (it is chrome). Body size: `max(16, round(16 x phone scale clamped to 0.85..2.2 x notes factor))` px, the same as before at 100%. It never goes under 16 px, because iOS zooms into an editor with smaller text when it gets focus, so Notes at 80% or 90% leaves the rich editor at 16 px (the Markdown editor and the note screen do get smaller).

## Performance

At 100% everywhere content `Text` reads its contexts and passes its props on. Otherwise it flattens the style and lays one small override over it. A row reads one number from context; it never subscribes to the store. Changing one area re-renders only `TextArea`s and the texts whose factor changed.

## Known limits

- Native views draw their own text and do not follow Text Size: alerts, the native header's back title, `RefreshControl`, the share sheet.
- Some lists keep their line limits (`numberOfLines`), so very large text shows fewer words of a long episode title before "…".
- Chrome stops at 135%, so a listener at 200% sees bars, buttons and pills smaller than the content around them. Bars keep their shape; that is the trade.
- The Podcasts tab title drops its "Refreshed" line above about 120% (two lines no longer fit the bar).
- The player keeps 35% of the window for its stage; on a very short window (a landscape phone) at large sizes, its utility row can wrap to a second line.
- Check on a device at 200% with a large phone text size: the player, the tab bar on Android, sheets, the rich editor's caret while the size changes.
