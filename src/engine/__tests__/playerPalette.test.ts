import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ThemePreference } from '../../models/types';
import {
  compositeColorHex,
  contrastRatio,
  resolvePlayerPalette,
  VIDEO_LETTERBOX_BG,
  WCAG_AA_TEXT_RATIO,
  WCAG_AA_UI_RATIO,
} from '../../theme/playerPalette';
import { ACCENT_TINT_OPTIONS, resolveTheme } from '../../theme/themeModel';

const BASE_THEMES: Exclude<ThemePreference, 'system'>[] = [
  'light',
  'sepia',
  'dark',
  'oled',
  'forest',
];

describe('playerPalette: full player follows the active app theme', () => {
  it('matches Episode screen surface, divider, and text roles across all five base themes', () => {
    for (const base of BASE_THEMES) {
      const theme = resolveTheme(base, base === 'light' || base === 'sepia' ? 'light' : 'dark', 'slate');
      const palette = resolvePlayerPalette(theme);

      assert.equal(palette.bg, theme.colors.background, `${base} bg`);
      assert.equal(palette.notesBg, theme.colors.background, `${base} notesBg matches Episode screen`);
      assert.equal(palette.headerBg, theme.colors.surfaceElevated, `${base} headerBg matches Episode header`);
      assert.equal(palette.stripBg, theme.colors.headerBackground, `${base} stripBg`);
      assert.equal(palette.bannerBg, theme.colors.surfaceHighlight, `${base} bannerBg`);
      assert.equal(palette.chromeBg, theme.colors.playerBackground, `${base} chromeBg`);
      assert.equal(palette.divider, theme.colors.separator, `${base} divider`);
      assert.equal(palette.text, theme.colors.text, `${base} text`);
      assert.equal(palette.textMuted, theme.colors.textSecondary, `${base} textMuted`);
      assert.equal(palette.textSubtle, theme.colors.textTertiary, `${base} textSubtle`);
      assert.equal(palette.videoLetterboxBg, VIDEO_LETTERBOX_BG, `${base} keeps video letterbox black`);
      assert.equal(
        palette.statusBarStyle,
        theme.isDark ? 'light' : 'dark',
        `${base} status bar polarity`
      );
    }

    // Light & Sepia use dark status bar content and light backgrounds; Dark/OLED/Forest stay dark.
    assert.equal(resolvePlayerPalette(resolveTheme('light', 'light', 'slate')).statusBarStyle, 'dark');
    assert.equal(resolvePlayerPalette(resolveTheme('sepia', 'light', 'overcast')).statusBarStyle, 'dark');
    assert.equal(resolvePlayerPalette(resolveTheme('dark', 'dark', 'slate')).statusBarStyle, 'light');
    assert.equal(resolvePlayerPalette(resolveTheme('oled', 'dark', 'slate')).statusBarStyle, 'light');
    assert.equal(resolvePlayerPalette(resolveTheme('forest', 'dark', 'pine')).statusBarStyle, 'light');

    // Reference-stable cache per theme + accent for zero per-render style churn.
    const lightA = resolvePlayerPalette(resolveTheme('light', 'light', 'ocean'));
    const lightB = resolvePlayerPalette(resolveTheme('light', 'light', 'ocean'));
    const darkA = resolvePlayerPalette(resolveTheme('dark', 'dark', 'ocean'));
    assert.strictEqual(lightA, lightB);
    assert.notStrictEqual(lightA, darkA);
  });

  it('meets WCAG AA contrast across every text, icon, track, mark, HUD, and accent in all 5 themes × 9 accents', () => {
    let checked = 0;
    for (const base of BASE_THEMES) {
      const systemScheme = base === 'light' || base === 'sepia' ? 'light' : 'dark';
      for (const accentOpt of ACCENT_TINT_OPTIONS) {
        const theme = resolveTheme(base, systemScheme, accentOpt.id);
        const p = resolvePlayerPalette(theme);
        const tag = `${base}/${accentOpt.id}`;

        const pairs: [string, number, number][] = [
          ['text on notesBg', contrastRatio(p.text, p.notesBg), WCAG_AA_TEXT_RATIO],
          ['text on headerBg', contrastRatio(p.text, p.headerBg), WCAG_AA_TEXT_RATIO],
          ['text on stripBg', contrastRatio(p.text, p.stripBg), WCAG_AA_TEXT_RATIO],
          ['text on chromeBg', contrastRatio(p.text, p.chromeBg), WCAG_AA_TEXT_RATIO],
          ['text on bannerBg', contrastRatio(p.text, p.bannerBg), WCAG_AA_TEXT_RATIO],
          ['textMuted on notesBg', contrastRatio(p.textMuted, p.notesBg), WCAG_AA_TEXT_RATIO],
          ['textMuted on headerBg', contrastRatio(p.textMuted, p.headerBg), WCAG_AA_TEXT_RATIO],
          ['textMuted on stripBg', contrastRatio(p.textMuted, p.stripBg), WCAG_AA_TEXT_RATIO],
          ['textMuted on chromeBg', contrastRatio(p.textMuted, p.chromeBg), WCAG_AA_TEXT_RATIO],
          ['textMuted on bannerBg', contrastRatio(p.textMuted, p.bannerBg), WCAG_AA_TEXT_RATIO],
          ['textSubtle on notesBg', contrastRatio(p.textSubtle, p.notesBg), WCAG_AA_TEXT_RATIO],
          ['textSubtle on chromeBg', contrastRatio(p.textSubtle, p.chromeBg), WCAG_AA_TEXT_RATIO],
          ['accent on notesBg', contrastRatio(p.accent, p.notesBg), WCAG_AA_TEXT_RATIO],
          ['accent on chromeBg', contrastRatio(p.accent, p.chromeBg), WCAG_AA_TEXT_RATIO],
          ['accent on headerBg (and sheets surfaceElevated)', contrastRatio(p.accent, p.headerBg), WCAG_AA_TEXT_RATIO],
          ['accent on stripBg', contrastRatio(p.accent, p.stripBg), WCAG_AA_TEXT_RATIO],
          ['accentOnBanner on bannerBg', contrastRatio(p.accentOnBanner, p.bannerBg), WCAG_AA_TEXT_RATIO],
          ['accentText on accent', contrastRatio(p.accentText, p.accent), WCAG_AA_TEXT_RATIO],
          ['scrubberTrack on chromeBg', contrastRatio(p.scrubberTrack, p.chromeBg), WCAG_AA_UI_RATIO],
          // Android stock SeekBar applies 26% disabledAlpha via SRC_IN over our opaque 2 dp underlay
          // of identical `p.scrubberTrack` (`0.26 * C + 0.74 * C = C`).
          [
            'android composited scrubberTrack on chromeBg',
            contrastRatio(compositeColorHex(`${p.scrubberTrack}42`, p.scrubberTrack) ?? '', p.chromeBg),
            WCAG_AA_UI_RATIO,
          ],
          ['sheetScrubberTrack on headerBg (surfaceElevated)', contrastRatio(p.sheetScrubberTrack, p.headerBg), WCAG_AA_UI_RATIO],
          [
            'android composited sheetScrubberTrack on headerBg',
            contrastRatio(compositeColorHex(`${p.sheetScrubberTrack}42`, p.sheetScrubberTrack) ?? '', p.headerBg),
            WCAG_AA_UI_RATIO,
          ],
          ['chapterMarkLine on cutout', contrastRatio(p.chapterMarkLine, p.chapterMarkCutout), WCAG_AA_TEXT_RATIO],
          ['chapterMarkLine on scrubberTrack', contrastRatio(p.chapterMarkLine, p.scrubberTrack), WCAG_AA_UI_RATIO],
          ['chapterMarkCutout on played accent', contrastRatio(p.chapterMarkCutout, p.accent), WCAG_AA_TEXT_RATIO],
          ['hudText on hudBg', contrastRatio(p.hudText, p.hudBg, p.notesBg), WCAG_AA_TEXT_RATIO],
          ['text on floatingPillBg', contrastRatio(p.text, p.floatingPillBg), WCAG_AA_TEXT_RATIO],
          ['tapSeekText on tapSeekBg', contrastRatio(p.tapSeekText, p.tapSeekBg, p.notesBg), WCAG_AA_TEXT_RATIO],
          ['tapSeekHint on tapSeekBg', contrastRatio(p.tapSeekHint, p.tapSeekBg, p.notesBg), WCAG_AA_TEXT_RATIO],
          ['zapColor on zapBg', contrastRatio(p.zapColor, p.zapBg, p.chromeBg), WCAG_AA_TEXT_RATIO],
          ['destructiveText on destructive', contrastRatio(p.destructiveText, theme.colors.destructive), WCAG_AA_TEXT_RATIO],
          ['videoPosterAccent on black', contrastRatio(p.videoPosterAccent, p.videoLetterboxBg), WCAG_AA_TEXT_RATIO],
        ];

        for (const [label, ratio, minRatio] of pairs) {
          checked += 1;
          assert.ok(
            ratio >= minRatio,
            `${tag} ${label}: contrast ${ratio.toFixed(2)} < ${minRatio}`
          );
        }
      }
    }
    assert.equal(checked, 5 * 9 * 32);
  });

  it('fails closed on unparseable colors and parses 4-digit/8-digit hex alpha accurately', () => {
    // Named colors, transparent, malformed hex, out-of-range channels, and translucent values
    // without an opaque backdrop must return 0 (never silently pass as opaque black).
    assert.equal(contrastRatio('#FFFFFF', 'white'), 0);
    assert.equal(contrastRatio('black', '#FFFFFF'), 0);
    assert.equal(contrastRatio('#FFFFFF', 'transparent'), 0);
    assert.equal(contrastRatio('#12', '#FFFFFF'), 0);
    assert.equal(contrastRatio('#ZZZZZZ', '#FFFFFF'), 0);
    assert.equal(contrastRatio('rgb(300, 0, 0)', '#FFFFFF'), 0);
    assert.equal(contrastRatio('rgba(0, 0, 0, 1.5)', '#FFFFFF'), 0);
    assert.equal(contrastRatio('#FFFFFF', 'rgba(0, 0, 0, 0.5)'), 0);
    assert.equal(contrastRatio('#FFFFFF', '#00000080'), 0);

    // 8-digit #RRGGBBAA and 4-digit #RGBA composite alpha cleanly over opaque backdrops.
    const halfRedOnBlack = contrastRatio('#FF000080', '#000000');
    const halfRedRgbaOnBlack = contrastRatio('rgba(255, 0, 0, 0.50196)', '#000000');
    assert.ok(Math.abs(halfRedOnBlack - halfRedRgbaOnBlack) < 0.05);
    assert.ok(halfRedOnBlack > 1.5 && halfRedOnBlack < 3.0);

    const shortAlpha = contrastRatio('#FFF8', '#000000');
    assert.ok(shortAlpha > 4.0 && shortAlpha < 7.0);
  });

  it('wires player.tsx and player subcomponents to resolvePlayerPalette with memoized theme styles', () => {
    const root = path.resolve(__dirname, '../../..');
    const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
    const playerSrc = read('src/app/player.tsx');
    const layoutSrc = read('src/app/_layout.tsx');
    const artworkModalSrc = read('src/components/ArtworkViewerModal.tsx');
    const speedPickerSrc = read('src/components/SpeedPicker.tsx');
    const marksSrc = read('src/components/ChapterScrubberMarks.tsx');
    const videoStageSrc = read('src/components/VideoPodcastStage.tsx');
    const inlineYtSrc = read('src/components/InlineYoutubeStage.tsx');
    const noticeSrc = read('src/components/YoutubeNoticeCard.tsx');
    const nudgeSrc = read('src/components/WatchVideoControl.tsx');

    // Legacy fixed dark palette DC and forced dark status bars are gone from player.tsx and _layout.tsx.
    assert.doesNotMatch(playerSrc, /\bconst DC\s*=/);
    assert.doesNotMatch(playerSrc, /\bDC\./);
    assert.doesNotMatch(playerSrc, /<StatusBar\s+style="light"\s*\/>/);
    assert.doesNotMatch(playerSrc, /getAccentTintOption\(settings\.accentTint\)\.dark/);
    // Every root screen, the player included, takes its iOS statusBarStyle from the shared
    // screenOptions (`screenStatusBarOptions`, iOS only so Android react-native-screens never
    // latches didSetStatusBarAppearance); the player screen sets none of its own.
    const playerScreenMatch = layoutSrc.match(/<Stack\.Screen[\s\S]{0,60}name="player"[\s\S]*?\/>/);
    assert.ok(playerScreenMatch, 'found player Stack.Screen in _layout.tsx');
    assert.doesNotMatch(playerScreenMatch[0], /statusBarStyle:/);
    assert.match(
      layoutSrc,
      /const headerOpts = \{[\s\S]{0,400}\.\.\.screenStatusBarOptions\(Platform\.OS, theme\.isDark\),\n {2}\};/
    );
    assert.match(layoutSrc, /<Stack screenOptions=\{headerOpts\}/);
    // Black artwork viewer always requests light status bar icons while open (expo-status-bar on
    // Android, plus iOS fullScreenModal navigation option because transparent Modal defers to it).
    assert.match(artworkModalSrc, /\{visible \? <StatusBar style="light" \/> : null\}/);
    assert.match(
      playerSrc,
      /Platform\.OS !== 'ios'[\s\S]{0,120}navigation\.setOptions\(\{\s*statusBarStyle:\s*artworkViewerVisible \? 'light' : palette\.statusBarStyle/
    );

    // Both StatusBar instances follow palette.statusBarStyle.
    assert.equal((playerSrc.match(/<StatusBar\s+style=\{palette\.statusBarStyle\}\s*\/>/g) ?? []).length, 2);
    // Theme-dependent styles and accessible sheetTheme are memoized strictly on palette/theme.
    assert.match(playerSrc, /const palette = resolvePlayerPalette\(theme\);/);
    assert.match(playerSrc, /const themeStyles = useMemo\(\(\) => createPlayerThemeStyles\(palette\), \[palette\]\);/);
    assert.match(playerSrc, /const sheetTheme = useMemo\(/);
    assert.match(playerSrc, /scrubberTrack:\s*palette\.sheetScrubberTrack/);
    assert.match(playerSrc, /<PlayerSleepTimerSheet[\s\S]{0,200}theme=\{sheetTheme\}/);
    assert.match(playerSrc, /<PlayerSpeedSheet[\s\S]{0,420}theme=\{sheetTheme\}/);
    assert.match(playerSrc, /<EpisodeActionSheet[\s\S]{0,160}theme=\{sheetTheme\}/);
    assert.match(playerSrc, /<NotesCreditsModal[\s\S]{0,160}theme=\{sheetTheme\}/);
    // Android unplayed track underlay fixes stock SeekBar disabledAlpha contrast on the scrubber and speed sliders.
    // The player has no volume slider (1.0.6): the phone's buttons set the volume.
    assert.equal((playerSrc.match(/styles\.androidUnplayedTrack/g) ?? []).length, 1);
    assert.doesNotMatch(playerSrc, /NativeSystemVolumeView|setSystemVolume/);
    assert.match(speedPickerSrc, /styles\.androidUnplayedTrack/);

    // Chapter marks receive themed lineColor and cutoutColor without positionMs.
    assert.match(marksSrc, /lineColor\?: string;/);
    assert.doesNotMatch(marksSrc, /positionMs/);
    assert.match(playerSrc, /lineColor=\{palette\.chapterMarkLine\}/);
    assert.match(playerSrc, /cutoutColor=\{palette\.chapterMarkCutout\}/);

    // Video stages keep true black letterboxing behind video frames while theming controls outside.
    assert.match(videoStageSrc, /backgroundColor: '#000000'/);
    assert.match(videoStageSrc, /palette: PlayerPalette/);
    assert.match(inlineYtSrc, /backgroundColor: '#000000'/);
    assert.match(inlineYtSrc, /palette: PlayerPalette/);
    assert.match(noticeSrc, /palette: PlayerPalette/);
    assert.match(nudgeSrc, /palette: PlayerPalette/);
  });
});
