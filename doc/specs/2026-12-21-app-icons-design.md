# App Icon picker: design

Dan, 2026-12-21. Status: draft for approval.

## Intent

Listeners make Spruce their own by choosing its home-screen icon, the way Plex offers many icon styles. A listener first picks a picture, then a color. Spruce ships 5 pictures in 6 colors: 30 icons.

## Goals

- Settings > Appearance > **App Icon** opens a picker page.
- The listener picks a **picture**: Classic (today's tree with broadcast waves), Night Sky, Winter, Pixel, Retro.
- The listener then picks a **color**: Forest (today's dark green), Midnight, Snow, Ember, Ocean, Aurora.
- A large live preview shows the chosen picture in the chosen color. **Use This Icon** applies it.
- Classic in Forest is today's icon and stays the default.
- iOS, the Android APK and Zapstore get the same picker in the same release (1.0.6).

## Non-goals

- A free color wheel. Phones cannot recolor an icon. Every icon ships as its own finished image.
- An icon that follows the app's theme or the season by itself.
- Icons downloaded from the server.
- Sending the choice to other devices.

## Anti-goals (a failure even if it works)

- An icon that does not read as Spruce: every picture keeps the spruce silhouette as its subject.
- Text, letters or numbers inside an icon.
- A change the listener did not ask for: only **Use This Icon** changes the icon. Browsing pictures and colors never does.
- Names that break the copy rules: no AI vendor or model names; no Lightning, Bitcoin or Nostr.

## Constraints

- Expo SDK 58 with Continuous Native Generation: native setup comes from a config plugin; never edit `ios/` or `android/`.
- iOS always shows its own alert ("You have changed the icon for Spruce") after a change. No public API hides it.
- On Android the change swaps the launcher entry. Some launchers drop the home-screen shortcut, and the listener adds it again.
- About 3 to 5 MB more app size (Dan accepted this for 30 icons).
- Text Size rules: page text comes from `src/components/ScaledText`; the button and tile labels are chrome. With every Text Size at 100%, existing screens are unchanged.
- SF Pro only. Accessible: every tile, swatch and the button have labels and a selected state.

## Approaches

1. **`expo-alternate-app-icons` 11.0.0 (picked).** A maintained Expo module (Expo 53 and later, October 2026) with a config plugin. iOS: alternate icons in the asset catalog (`ALTERNATE_APPICON_NAMES`), with optional dark and tinted images. Android: one launcher alias per icon (`activity-alias`), adaptive icons with a foreground, a background image or color, and a monochrome layer; the switch uses `DONT_KILL_APP`, so the app stays open. MainActivity keeps its deep-link filters.
2. A native module of our own. Same result, more native code to keep working across SDK upgrades. Rejected.
3. iOS only. Breaks the rule that every platform ships the same features. Rejected.

## The design

### Icon catalog (one source of truth)

A pure module, `src/engine/appIcons/catalog.ts`, lists the 5 pictures and 6 colors, in display order, with their names and palettes. It maps a (picture, color) pair to its native icon name and back:

- Native name: PascalCase `<Picture><Color>`, for example `NightSkyEmber`. Classic + Forest maps to `null`, the default icon.
- Reading the current icon: `getAppIconName()` returns a native name; the module turns it back into a pair. An unknown or missing name means the default.

A **color** is a whole palette, not one hue: background (one color or a two-stop gradient), the tree's color and an accent color for picture details (stars, snow, stripes). Each picture uses the palette's colors in its own way, so all 30 combinations look designed.

### Art and the generator

- Each picture is one SVG template whose colors are palette tokens. The templates live with the catalog, so the app's previews and the generated icons come from the same drawing.
- A script, `scripts/app-icons/generate.ts`, renders every pair with `rsvg-convert` (already installed) into `assets/app-icons/`:
  - iOS: a 1024 x 1024 opaque PNG per icon.
  - Android: a foreground PNG (the picture's subject, inside the adaptive-icon safe zone), a background PNG (the palette background and the picture's scenery), and one monochrome PNG per picture for themed icons.
- The script also writes the plugin's icon list for `app.json` and a contact sheet of all 30 for review. Generated files are committed, so builds never need the script.
- Adding a color later means one palette entry and one script run.

### The picker page

```
App Icon

        ┌──────────┐
        │  preview │      Night Sky · Ember
        └──────────┘

PICTURE
[Classic] [Night Sky✓] [Winter] [Pixel] [Retro]     (scrolls sideways)

COLOR
(●Forest) (●Midnight) (●Snow) (●Ember✓) (●Ocean) (●Aurora)

[        Use This Icon        ]
iPhone shows a notice when the icon changes.
```

- The page opens on the icon in use now.
- Picture tiles show each picture in the chosen color. Color swatches show the chosen picture's palette.
- The preview, tiles and swatches render from the SVG templates with `react-native-svg` (already in the app), so the page needs no extra images.
- **Use This Icon** is enabled only when the selection differs from the icon in use. While the change runs, the button shows progress. On success the page shows the new icon as in use. On failure it says "Couldn't change the icon. Try again." and keeps the selection.
- The Appearance row shows the current icon as a small thumbnail.
- When the device does not support alternate icons (`supportsAlternateIcons` is false), the row is hidden.
- The note under the button shows on iOS only. On Android it says the home-screen shortcut may need to be added again.

### State

The operating system remembers the icon. The app keeps no copy: no SQLite, no settings key. So Device Sync never sends it, and backups never hold it. After a reinstall the icon is the default.

## Calls made in this design (Claude's)

- Five picture names and six color names as listed. Dan sees and approves the drafts before any native work.
- Light images only on iOS: the system makes the dark and tinted home-screen looks. If the drafts look poor in dark or tinted mode, add those images per picture later.
- Android themed icons use one monochrome layer per picture (the tree's silhouette), shared by its six colors.
- The picker applies a choice only on **Use This Icon**, so iOS shows its alert once per change.
- The default icon keeps today's files (`assets/icon.png`, `assets/android-icon-*.png`); they are not regenerated. The Classic template in Forest is drawn for the in-app previews only, and a test checks it against today's art.
- Android aliases carry only the launcher filter. `app.json`'s OPML "Open with" filters and the `spruce://` / `pine://` deep links stay on MainActivity alone: the library copies the app's intent filters onto every alias, which would list Spruce twice in "Open with". A small config plugin, run after the library's, removes the copies (`plugins/withAppIconAliases.js`, with a test like `plugins/__tests__/withCarPlay.test.js`).

## Left to the builder

- The exact drawing of each picture, inside the approved drafts.
- File layout under `scripts/app-icons/` and `assets/app-icons/`.
- How the plugin's icon list reaches `app.json` (generated JSON included by `app.config`, or written into `app.json` by the script).

## Order of work

1. Draw the five picture templates and the six palettes; generate the contact sheet; Dan approves the art.
2. Catalog module and generator, with tests.
3. Plugin setup and generated assets.
4. The picker page and the Appearance row.
5. Simulator and emulator checks: the change applies, the alert shows on iOS, deep links still open Spruce once on Android, and the default icon is unchanged.

Docs: ADR-055 in `doc/decisions.md`, `doc/modules/app-icons.md`, and a roadmap entry under 1.0.6.
