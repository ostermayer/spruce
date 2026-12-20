# Module: Text Size

Files: `src/theme/textScale.ts` (pure, compiled by `tsconfig.test.json`), `src/theme/textSizeContext.tsx` (provider, `TextArea`, `TextChrome`, hooks), `src/components/ScaledText.tsx` (the app's `Text` and `TextInput`), `src/components/TextSizeSettings.tsx` (steppers and samples) on `src/app/settings/text-size.tsx` (Settings > Appearance > Text Size). Layout helpers: `bottomSheetMaxHeight`, `listItemIndent` (`src/components/layoutMath.ts`); `playerStageMinHeight`, `videoStageReservedPt`, `videoNoticeRowHeight` (`src/engine/playback/playerTabs.ts`).
Tests: `src/engine/__tests__/textScale.test.ts`.
Decision record: [ADR-053](../decisions.md).

## Purpose

Listeners pick how large text is: one size for all text, and one each for menus and lists, chapters, notes and transcripts. Someone can keep menus small and read transcripts large.

## Rules

1. **Effective size = authored size x All x the area's size.** The phone's own text size (Dynamic Type, Android font scale) applies on top, as React Native does by default. `lineHeight` scales by the same factor.
2. **Two kinds of text.** *Content* (list and row titles, settings labels, notes, transcripts, chapter titles, show notes, search results: anything in a scrolling view that can wrap) follows `contentTextScale`: min(phone x All x area, max(`CONTENT_MAX_SCALE`, phone)), with `CONTENT_MAX_SCALE` = 2.0, so Text Size can raise it to twice its size in total and words keep fitting a phone's width; the phone's own size applies as before. *Chrome* (text inside fixed-size or single-row controls) follows `chromeTextScale`: min(phone x All x area, max(`CHROME_TEXT_MAX_SCALE`, phone)), with `CHROME_TEXT_MAX_SCALE` = 1.35 (the same as `LARGE_TEXT_SCALE`). So Text Size raises chrome to 135% in total at most, and never changes what the phone's own text size gives. The app's `Text` applies it as an app factor (`chromeAppFactor`, exactly 1 at 100%) and leaves the phone's size to React Native, uncapped. One mechanism: `<Text chrome>` for one text (`chrome={cap}` for a tighter cap, such as tab labels' `tabLabelMaxScale`) and `<TextChrome>` for a subtree; `headerTitleFontSize` for navigation titles the app's `Text` does not draw (the app's part at `phoneScale` on Android native stacks and the JS header in `(tabs)`, which apply the phone's size themselves; at phone scale 1 on iOS native `<Stack>` headers, because `react-native-screens` does not apply Dynamic Type, so raised Text Size scales monotonically up to `base x 1.35` across all iOS text sizes while 100% stays at `base`). Chrome: navigation titles (also the custom Podcasts title), tab labels, header buttons, tab badges, the player's header, context strip, tab pills, scrubber times, transport row (speed label), utility row (sleep timer, Zap), stage pills and toasts, the rows under the video, the MiniPlayerBar, pills, badges, chips, segmented controls, sheet and modal buttons, swipe actions, the Text Size stepper's value, chapter numbers and start times, and show-notes list markers.
3. **At 100% nothing changes (hard rule).** With every Text Size at 100%, every screen renders exactly as before Text Size for every phone text size (0.8x to 3.1x): no cap, no `allowFontScaling`, no line limit and no layout guard is added. Every guard waits for Text Size to raise text: it reads the app's part (`chromeAppFactor` or the area factor above 1), never the combined scale. Guards that change a layout only where the old one already broke (a `minHeight` where text overflowed a fixed height, a wrap where a row ran off the screen, a scroll where a sheet ran under the status bar) are kept at 100% too.
4. **Steps.** 80, 90, 100, 110, 120, 135, 150, 175 and 200 percent. Default 100 for all five. A saved value is snapped to the nearest step (`normalizeTextSizes`), so old installs, backups and broken values all read as valid steps.
5. **Areas.** Text outside any area is `menus`: headers, tabs, lists, settings, sheets, player labels. A subtree marks its area with `<TextArea area="...">`.
6. **Every app text goes through `ScaledText`.** Import `Text` and `TextInput` from `src/components/ScaledText`, never from `react-native`. A test fails on any other import.
7. **Icons do not scale.** `@expo/vector-icons` render React Native's own `Text`, so they never see the factor. Text with `allowFontScaling={false}` stays fixed too (the player's skip-30 digits). The letter on artwork without a picture is `UnscaledText` (React Native's own `Text`): the phone's size applies as before, Text Size does not.
8. **An explicit cap.** A `maxFontSizeMultiplier` on an app `Text` bounds its whole scale, as React Native does: with Text Size on top the app applies min(app x phone, cap) and React Native the phone's size, so a phone size under 100% is counted once (`limitTextScale`). A nested text inherits its parent's cap and chrome. Tab labels: Text Size raises them only to where the widest label ("Downloads") fills its tab (`tabLabelMaxScale`), and only then do they keep to one line and shrink to fit (`adjustsFontSizeToFit`, on iOS and Android).
9. **Long text wraps; nothing is pushed off screen.** Containers that hold text use `minHeight`, not `height` (not the tab badge, which sits over the label). While Text Size raises the text: a settings row's title and value wrap from `LARGE_TEXT_SCALE`; chapter titles keep 50% of their row; the Notes search field keeps 100 pt and the AI pill wraps; the Notes tab's rows below the search bar scroll in a region of at most 30% of the window; show-notes list columns and indents grow by Text Size's part and stay within 40% of the width (`listItemIndent`); fixed columns (chapter numbers, the Marks tab's timestamp, the Volume Adjustment bounds) keep main's width and grow by Text Size's part only; the Smart Speed sheet's heading scrolls in a region of at most 30% of the window; Jump to Show's title keeps clear of Done; a directory result's badges wrap under its title; a notes search result's buttons take their label's width and wrap. Always: store cards keep 140 pt; buttons, actions and values wrap to a second line instead of leaving the screen (the buy button, the estimate's values, the utility row, the consent buttons, bookmark actions, Download Now, the pacing examples). Bottom sheets and dialogs stop below the status bar (`bottomSheetMaxHeight`), scroll their body, and keep their dismiss buttons outside the scroll; long sheet titles and the wallet's payment question scroll in a bounded region. The player's stage wants 35% of the window (`PLAYER_MIN_STAGE_FRACTION`) while Text Size raises its bars; `playerStageLayout` fits that to the measured player: the header goes compact first (one title line, no context strip), and the minimum is cut to the room the bars leave, so no control ever leaves the screen. The full header's last measurement is kept across episodes (a full header whose frame changes measures itself again), so a track change never draws the full header for one frame. The room under the inline video grows with Text Size's part of its rows (`videoStageReservedPt`), so the video is never covered (it opens outside the app when it no longer fits). The empty Podcasts welcome scrolls when it does not fit.
10. **Backed up, never synced.** `textSizes` lives in `GlobalSettings`, so it is saved with the app's settings and goes into the iCloud / Google backup and the backup file, as the theme does. Device Sync (Pear) never carries global settings, so it never reaches another device. One restore rule for both backups (`patchedTextSizes`): a backup without `textSizes` (before 1.0.6) keeps this device's sizes; any value it has, a broken one too, is snapped to steps. A finished cloud backup merges its times into the settings as they are then, so a change made while it ran stays.

## API

| Export | File | Behavior |
|---|---|---|
| `TEXT_SIZE_STEPS`, `DEFAULT_TEXT_SIZES`, `TEXT_SIZE_KEYS` | `textScale.ts` | The steps, the defaults (100 each), the keys `all`, `menus`, `chapters`, `notes`, `transcripts` |
| `nearestTextSizeStep`, `nextTextSizeStep`, `previousTextSizeStep`, `canIncreaseTextSize`, `canDecreaseTextSize` | `textScale.ts` | Stepper math; the ends stay put |
| `normalizeTextSizes(raw)` | `textScale.ts` | Any saved value to valid steps (past the ends: the end steps); used on load (`database.ts`) |
| `patchedTextSizes(incoming, current)` | `textScale.ts` | The restore rule: undefined keeps `current`, anything else is normalized. `updateGlobalSettings` uses it for every patch, cloud restores included; `normalizeBackupSettings` leaves `textSizes` out when a file has none |
| `CONTENT_MAX_SCALE`, `contentTextScale`, `contentAppFactor`, `textSizeSummary` | `textScale.ts` | The content rule (2.0 in total, never below the phone), and the Appearance row's summary |
| `useContentAppFactor()`, `useAreaContentAppFactor(area)`, `useChromeRaise()` | `textSizeContext.tsx` | Text Size's part of content or chrome here (1 at 100%): what layout guards read |
| `CHROME_TEXT_MAX_SCALE`, `chromeTextScale`, `chromeAppFactor` | `textScale.ts` | The chrome rule: the whole scale, and the app's factor under React Native's phone scaling |
| `MAX_TEXT_SCALE_FACTOR`, `maxChromeTextScale` | `textScale.ts` | The largest factor (All and an area at 200%) and the largest chrome scale it reaches at a phone size: what the Text Size steppers lay out for |
| `headerBarScalesWithPhone`, `headerTitleFontSize`, `tabLabelMaxScale` | `textScale.ts` | Navigation titles (phone scale 1 on iOS native `<Stack>` headers, app part at `phoneScale` on Android and the JS header) and the tab labels' tighter chrome cap |
| `UnscaledText` | `ScaledText.tsx` | React Native's own `Text`, for text sized to a box like an icon |
| `playerStageMinHeight`, `playerStageLayout` | `playerTabs.ts` | The player stage's wanted minimum while Text Size raises the bars, fitted to the measured player |
| `textScaleFactor(sizes, key)` | `textScale.ts` | All x the area; `all` alone for the All Text preview |
| `scaleTextStyle(flat, factor, insideText)` | `textScale.ts` | The `fontSize` / `lineHeight` to lay over a flattened style, or null. A text without a size gets React Native's 14, scaled, unless it is nested in another text (it inherits) |
| `limitTextScale(factor, maxFontSizeMultiplier)` | `textScale.ts` | Splits a cap between the app's factor and the phone's |
| `TextSizeProvider` | `textSizeContext.tsx` | In `src/app/_layout.tsx`; one store subscription for the whole tree |
| `TextArea`, `TextChrome` | `textSizeContext.tsx` | Mark a subtree's area, or mark it chrome; neither renders a view, so layout and `onLayout` offsets are unchanged |
| `useTextScale()`, `useAreaTextScale(area)`, `useSavedTextScale(area)`, `usePhoneFontScale()`, `useEffectiveFontScale()`, `useChromeAppFactor(area)`, `useHeaderTitleFontSize(base, { nativeStack })` | `textSizeContext.tsx` | The factor here; for an area anywhere; for code above the provider (it selects the number, so other areas do not re-render the root); the phone's text size, read once at the root; the phone's size x the factor; an area's chrome app part (1 at 100%); a navigation bar title's size (pass `{ nativeStack: true }` on native `<Stack>` layouts) |
| `Text`, `TextInput` | `ScaledText.tsx` | React Native's, with the same props and refs, plus `chrome`. At 100% content text passes its props through untouched |

## The Text Size screen

Settings > Appearance shows a Text Size row with a short summary (`textSizeSummary`: "100%", "All 120%", "All 120%, Notes 150%" or "Custom"). It opens `settings/text-size`: the five steppers and Reset first, their labels and values chrome, then a Preview group with one sample line per control in its own area. A stepper never moves when sizes change, because the growing samples are below it. The rows are laid out for the largest chrome scale any Text Size reaches at the phone's size (`maxChromeTextScale`), not the current one: whether the steppers stack, the value's width and a stacked label's line never change with the sizes, so a second tap lands on the same control. When label and stepper do not fit one line at that scale (`labelAndControlsStack`), every stepper moves under its label, so no word of a label breaks. The Appearance row is new too: from large text on (the phone's size included) its summary goes under the title and both wrap (`SettingsRow` `valueBelow`).

## While Text Size raises text

- Settings rows move their value (and a right-hand element such as the style swatch) under the title, so the title gets the row's width.
- Segmented controls (the episode page's and note screen's tabs) and the My Notes editor's mode switch keep each label on one line and shrink it to fit (`adjustsFontSizeToFit`, iOS and Android), so a word never breaks. The `MIN_FIT_FONT_SCALE` floor of 0.5 is `minimumFontScale`, which is iOS-only; Android's shrink has a 4 dp floor instead (React Native's `TextLayoutManager`).
- The Downloads heading's Manage Storage button wraps under the heading.
- None of this applies at 100%.

## Sheets

Bottom sheets that scroll their body (`PlayerSpeedSheet`, `SpeedPickerModal`, `SmartSpeedSheet`, `BackfillPrompt`, `ActionSheetModal` in `DowncastUI.tsx`, `BoostZapModal`, and `ShowPreviewSheet`) keep their tap-to-close backdrop behind the sheet as a sibling (`StyleSheet.absoluteFill` inside a plain container `View`), not wrapping a `ScrollView` inside a `stopPropagation` `Pressable`: no touch handler sits above the scroll view, so the sheet body scrolls on iOS and Android at large text.

## Where each area is wired

| Area | Screens and components |
|---|---|
| Chapters | Player Chapters tab list, the "Ch 3/12" banner on the Notes tab, the chapter title while scrubbing (`ScrubChapterOverlay`, and below an inline YouTube video), the Video tab's chapter line (chrome); the episode page's Chapters list |
| Notes | `note/[id]` Notes tab (My Notes and Spruce's sections) and the My Notes card of a note without Spruce's notes; the My Notes editor (`MarkdownNotesEditor`, and `RichNotesEditor` through its CSS); show notes (`ShowNotesView` in the player and on the episode page, whose tab is called Notes) |
| Transcripts | The episode page's Transcript tab (timed list and untimed text); the `note/[id]` Transcript tab's list |
| Menus | Everything else, including the Notes tab's library lists and search results, and the transcript search box |

## The rich notes editor (WebView)

`RichNotesEditor` is an Expo DOM component (`'use dom'`, a WKWebView / Android WebView). The edit screen passes `textScale={useAreaTextScale('notes')}`. Expo sends changed props to the page as a `$$props` message (`injectJavaScript`) without reloading it, and the editor turns the factor into the `--spruce-body-size` CSS variable on its root. TipTap keeps its editor and selection, so the caret stays. The toolbar keeps its own size (it is chrome). Body size: `max(16, round(16 x phone scale clamped to 0.85..2.2 x notes factor))` px, the same as before at 100%. The content cap is applied to the clamped phone scale the editor uses (`contentAppFactor(textScale, clamped phone scale)`), so the body stays within twice its size (32 px) like the rest of the notes. It never goes under 16 px, because iOS zooms into an editor with smaller text when it gets focus, so Notes at 80% or 90% leaves the rich editor at 16 px (the Markdown editor and the note screen do get smaller).

## Performance

At 100% everywhere content `Text` reads its contexts and passes its props on. Otherwise it flattens the style and lays one small override over it. A row reads one number from context; it never subscribes to the store. Changing one area re-renders only `TextArea`s and the texts whose factor changed.

## Known limits

- Native views draw their own text and do not follow Text Size: alerts, the native header's back title, `RefreshControl`, the share sheet.
- Some lists keep their line limits (`numberOfLines`), so very large text shows fewer words of a long episode title before "…".
- Text Size raises chrome to 135% at most, so a listener at 200% sees buttons and pills smaller than the content around them. Chrome is never smaller than the phone's own size makes it.
- When Text Size raises the Podcasts title past about 120%, it drops its "Refreshed" line (two lines no longer fit the bar); the title then speaks the refresh time.
- While Text Size raises the player's bars on a short window, the header goes compact (one title line, no context strip) and the utility row can wrap to a second line. The compact decision uses the last full header measured; a compact header is not measured full again, so after a track change the next episode stays compact even when its shorter title would fit the full header, until the player opens again.
- Layouts that already broke on main at the phone's largest sizes, with Text Size at 100%, are unchanged (see the roadmap's Text Size known limits).
- The native feed video (`VideoPodcastStage`) takes the full width at 16:9 whatever the stage's height. With raised chrome its controls can wrap to a second row and, on a short stage with a long error, the last row can be clipped, as on main at a phone size of 135% (see the roadmap).
- Check on a device at 200% with a large phone text size: the player, the tab bar on Android, sheets, the rich editor's caret while the size changes.
