# Module: layout (resizable windows, iPhone Duo)

Files: `src/components/layoutMath.ts` (pure, compiled by `tsconfig.test.json`), `src/components/safeLayout.ts` (hooks), `swipeDragLimits` in `src/components/swipeMath.ts`, and for the now-playing bar `src/engine/navigation/miniPlayerPlacement.ts` (pure) and `src/components/DetailMiniPlayer.tsx`.
Callers: every screen in `src/app/`, the tab bar, `MiniPlayerBar`, `DismissUndoHud`, the bottom sheets (`ActionSheetModal`, `ShowPreviewSheet`, `BoostZapModal`, the player's speed sheet, the Notes backfill dialog), the page-sheet modals (`NotesCreditsModal`, the podcast info sheet, the Notes capture picker) and `SwipeToDeleteRow`.
Decision records: [ADR-022](../decisions.md), [ADR-038](../decisions.md) (now-playing bar).

## Purpose

Expo SDK 58 builds for iOS 27 with the scene life cycle, so the app's window can change size while it runs: iPhone Duo folds and unfolds, iPad windows resize, iPhone Mirroring resizes. On iOS 27 `requireFullScreen` no longer prevents this, and an orientation lock (`app.json` `"orientation": "portrait"`) is only a preference while the app is resizable. Layouts must therefore follow the window, not the device.

iPhone Duo has two displays:

| Display | Pixels | What changes |
|---|---|---|
| Outer | 1398 × 2034, portrait | The camera and the status bar sit in a vertical bar on the side (trailing edge). The side safe-area inset is not 0. The top inset can be 0. |
| Inner | 2007 × 2853, near square | Should look like a natural extension of the iPad layout. |

## Rules

1. **Sizes are reactive.** Read sizes with `useWindowDimensions()` or `onLayout`. Never read `Dimensions.get` at module scope or once into a ref. No screen-size constants (390, 844, ...).
2. **Side insets.** Text and controls never sit under the side camera or vertical status bar. Backgrounds still reach the window edge. Put the padding on the outermost container that has the background and no side padding of its own: a root `View`, or a root `ScrollView` / `FlatList` `contentContainerStyle`. Native-stack headers (UIKit) and Expo Router's JS headers handle their own side insets.
3. **Width-based layout.** Decide from the space the view has (its container), never from `Platform` idiom, orientation or size class.
4. **Readable width.** Text-heavy screens use `READABLE_COLUMN`: a centered column of at most 700 pt. Lists stay full width.
5. **JS tab headers get no `layout`.** Expo Router's bottom tabs pass every header `SafeAreaProviderCompat.initialMetrics.frame`, the launch window, which never updates. `Header` picks its height (32 pt on a landscape phone, 44 pt otherwise) and its title width from that layout, so after a fold, unfold or rotation the header keeps its launch shape and clips the header buttons. `src/app/(tabs)/_layout.tsx` sets `screenOptions.header` to render `Header` without `layout`; it then measures its own frame and follows the window. A custom tab `header` must do the same.
6. **Native code** never uses `UIScreen.main`. Use the trait collection of the view or scene (CarPlay: `CPInterfaceController.carTraitCollection.displayScale`).

On current iPhones and iPads held upright the side insets are 0 and every iPhone is narrower than 700 pt, so phones look exactly as before. iPads show the 700 pt column on text-heavy screens.

## API

| Export | File | Behavior |
|---|---|---|
| `useHorizontalSafeArea(base = 0)` | `safeLayout.ts` | `{ paddingLeft, paddingRight }` = base + the window's left/right inset. Re-renders when the insets change. |
| `useReadableContentStyle()` | `safeLayout.ts` | `[READABLE_COLUMN, side padding]` for a root `ScrollView`'s `contentContainerStyle`. |
| `horizontalSafePadding(insets, base = 0)` | `layoutMath.ts` | Pure form of the hook, for components that already call `useSafeAreaInsets()` or need several bases. Negative insets count as 0. |
| `READABLE_COLUMN`, `READABLE_CONTENT_MAX_WIDTH` | `layoutMath.ts` | `{ width: '100%', maxWidth: 700, alignSelf: 'center' }`. Sized against the container, so it is also right inside a page sheet. |
| `fullScreenTopPadding(insetTop, hasVerticalBar, isIOS)` | `layoutMath.ts` | Player top bar padding: inset + 4; 24 pt when the status bar is in a vertical bar (the same offset UIKit and Expo Router use for navigation bars); otherwise the old 54 / 10 pt fallbacks. |
| `swipeDragLimits(rowWidth, actionWidth, allowFullSwipe)`, `nextMeasuredRowWidth(current, measured)` | `swipeMath.ts` | Drag range from the row's measured width; `nextMeasuredRowWidth` skips redundant state updates when rounded layout width matches the window width so mounted rows avoid a post-mount double render. |

## Where it is applied

| Surface | How |
|---|---|
| Tab screens, stack screens (lists) | `useHorizontalSafeArea()` on the root `View` or the root list's content container |
| Settings screens, `podcast/[id]/settings`, `episode/[id]` | `useReadableContentStyle()` on the root `ScrollView` |
| Notes tab, `note/[id]`, `settings/archive`, `settings/notes` | Side padding on the root `View`, `READABLE_COLUMN` on the scroll content |
| Podcast info sheet | Side padding on the sheet, `READABLE_COLUMN` on its scroll content |
| Show preview sheet | The sheet spans the window and is padded like the other bottom sheets; `READABLE_COLUMN` on the scrolling header and description only |
| Tab bar, `MiniPlayerBar` | Background spans the window; the tab row and the mini player's content row are padded |
| `podcast/[id]`, `playlist/[id]` | The list pads its content container; the bottom toolbar's background spans the window and its buttons are padded (`horizontalSafePadding(insets, 20)`), like the tab bar |
| Tab headers | `renderTabHeader` in `(tabs)/_layout.tsx`: Expo Router's `Header` without the launch-time `layout` (rule 5) |
| `DismissUndoHud` | `left` / `right` include the insets |
| Bottom sheets | The sheet's background spans the window; its content is padded |
| Player (`fullScreenModal`) | `SafeAreaView edges={['bottom', 'left', 'right']}`; top bar from `fullScreenTopPadding` with `useVerticalBarEdgeIOS()` from `expo-status-bar` |
| Player Video tab | The player has no Artwork tab since ADR-048 (the top-right artwork opens the full artwork). The poster (`VideoPosterStage`) and the inline YouTube player (`InlineYoutubeStage`) are 16:9 across the tab's width and at least 200 pt tall (YouTube's minimum player size), centered in the tab (`styles.videoContainer`); the feed's video keeps `VideoPodcastStage`'s own layout. |
| Player speed sheet | Preset cells are a third of the row each, with half a gap of padding and a negative grid margin, so the chips line up with the slider and cards at any width |
| Podcasts tab welcome (no shows) | `READABLE_COLUMN` on the logo, text and buttons |
| `SwipeToDeleteRow` | Measures the row with `onLayout` (guarded by `nextMeasuredRowWidth` to eliminate post-mount double renders) and shares one module-level `Dimensions` resize subscription via `useSyncExternalStore` |
| Off-screen tabs & covered stack screens | Expo Router 58 `activityEnabled` on `<Tabs>` (threshold 1) and root `<Stack>` (threshold 2; `activityEnabled={false}` on `player`), paired with `useFocusGatedStore` / `useFocusGatedNotesStore` (`activeGatedSelector.ts`) on heavy tab and detail screens (ADR-057) |
| `PodcastArtwork` | Uses epoch-scoped bounded FIFO `ArtworkReloadTracker` (`artwork.ts`, 4,000 URLs) so `artworkCacheEpoch` cache-busting never wipes mid-scroll |
| CarPlay artwork | Rendered at the car display's scale, capped at 2x; cached per scale and URI |

## Now-playing bar

The bar of a pushed detail screen lives inside that screen, so it moves with the screen on push, pop and interactive swipe-back. There is no bar outside the root Stack.

`detailMiniPlayerPlacement(routeName)` (`miniPlayerPlacement.ts`) decides per root-Stack route:

| Placement | Routes | Who renders the bar |
|---|---|---|
| `none` | `index`, `(tabs)`, `player`, `playlist/editor`, `note/[id]/edit` | Nobody. The tabs keep their own bar above the tab bar; modals cover the screen. |
| `screen` | `playlist/[id]`, `podcast/[id]` | The screen: `<DetailMiniPlayer atBottomEdge={false} />` directly above its bottom toolbar. The toolbar takes the bottom safe area (`Math.max(insets.bottom, 10)`). The "not found" state has no toolbar and puts the bar on the bottom edge. |
| `wrapper` | Every other route: `podcast/[id]/settings`, `episode/[id]`, `note/[id]`, `storage`, `credits`, `settings/*`, and any new route | The root Stack's `screenLayout` (`renderDetailScreenLayout`): a column with the screen at `flex: 1` and `<DetailMiniPlayer atBottomEdge />` under it, which pads the bottom safe area. |

- Expo Router 58 drops a `Stack.Screen`'s own `layout` prop (`useSortedScreens` forwards only `options`, `listeners`, `getId` and `activityEnabled`), so the navigator-wide `screenLayout` decides by route name.
- `DetailMiniPlayer` shows nothing when `MiniPlayerBar` would show nothing (no current episode), so no empty safe-area strip appears.
- `active` comes from the screen's `useIsFocused()`. A covered bar (a screen under a pushed screen or a modal, or the tabs' bar under a detail screen) freezes its tick selectors and is hidden from VoiceOver and TalkBack, so assistive tech finds one bar per screen.
- `src/engine/__tests__/miniPlayerPlacement.test.ts` lists every route file under `src/app`, so a new route needs a placement, and checks that each screen with `styles.bottomToolbar` renders the bar above it.

## Adding a screen

1. Give the root container its background and add `useHorizontalSafeArea()` (or `useReadableContentStyle()` for a text-heavy `ScrollView`).
2. If that container already has side padding, pass it as the base: `useHorizontalSafeArea(18)`. A `paddingLeft` on top of `paddingHorizontal` would replace it, not add to it.
3. Size anything else from `onLayout` or `useWindowDimensions()`.
4. A pushed screen gets the now-playing bar from the root Stack. If it has its own bottom toolbar, add it to `ROUTES_WITH_BOTTOM_TOOLBAR` in `miniPlayerPlacement.ts` and render `<DetailMiniPlayer active={isFocused} atBottomEdge={false} />` directly above the toolbar. Either way, add the route to `EXPECTED_PLACEMENT` in `miniPlayerPlacement.test.ts`.

## Edge cases and limits

- **Not verified on iPhone Duo.** The local toolchain is Xcode 26.2, which has no Duo simulator. Check in Xcode 27.1's iPhone Duo simulator: side insets on the outer display, whether native-stack navigation bars stay horizontal (Expo Router's code assumes they do), the player in both displays, and folding mid-session on every screen.
- **The fold is not handled.** Spruce does not read reserved regions, so on a half-open inner display content can sit across the fold.
- **Modals** use the window's insets. On a centered sheet (iPad, inner display) that can add padding the sheet does not need, never too little.
- **Video** keeps a 16:9 box at full stage width with `contentFit="contain"` by default. A very short, wide window (iPhone Mirroring at an extreme size) can push the box past the stage.
