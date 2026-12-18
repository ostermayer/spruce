import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ThemePreference } from '../../models/types';
import { screenStatusBarOptions } from '../../theme/screenStatusBar';
import { SWITCH_OFF_THUMB, switchColors } from '../../theme/switchColors';
import { resolveTheme } from '../../theme/themeModel';

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const BASE_THEMES: Exclude<ThemePreference, 'system'>[] = ['light', 'sepia', 'dark', 'oled', 'forest'];

describe('B1: the status bar follows the app theme on every screen', () => {
  it('asks iOS for dark text on a light theme and light text on a dark one, Android for nothing', () => {
    for (const base of BASE_THEMES) {
      // The device's own appearance is the other one: the app theme alone decides.
      const theme = resolveTheme(base, base === 'light' || base === 'sepia' ? 'dark' : 'light');
      assert.deepEqual(screenStatusBarOptions('ios', theme.isDark), {
        statusBarStyle: theme.isDark ? 'light' : 'dark',
      });
      assert.deepEqual(screenStatusBarOptions('android', theme.isDark), {});
    }
  });

  it('every native stack under src/app sets it for all its screens', () => {
    const layouts = ['src/app/_layout.tsx', 'src/app/(tabs)/notes/_layout.tsx'];
    for (const file of layouts) {
      assert.match(read(file), /\.\.\.screenStatusBarOptions\(Platform\.OS, theme\.isDark\),/, file);
    }
    // No other layout opens a native stack of its own (the tabs are a JS tab bar).
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(rel);
        else if (/<Stack\b/.test(read(rel))) found.push(rel);
      }
    };
    walk('src/app');
    assert.deepEqual(found.sort(), [...layouts].sort());
    // Only the player sets its own, from its palette, and light while the artwork viewer is open.
    assert.match(read('src/app/player.tsx'), /statusBarStyle: artworkViewerVisible \? 'light' : palette\.statusBarStyle/);
  });
});

describe('Switches: the off track shows on every theme and device appearance', () => {
  it('puts the theme color under the iOS off track, and uses it on Android too', () => {
    for (const base of BASE_THEMES) {
      const theme = resolveTheme(base, 'dark');
      assert.deepEqual(switchColors(theme, false), {
        trackColor: { false: theme.colors.border, true: theme.colors.accent },
        ios_backgroundColor: theme.colors.border,
        thumbColor: SWITCH_OFF_THUMB,
      });
      assert.equal(switchColors(theme, true).thumbColor, theme.colors.accentText);
      assert.notEqual(theme.colors.border.toUpperCase(), SWITCH_OFF_THUMB, `${base}: the thumb shows on the track`);
    }
  });

  it('every switch in the app takes the same colors', () => {
    const files = ['src/app/player.tsx', 'src/app/settings/backup.tsx', 'src/components/DowncastUI.tsx'];
    let switches = 0;
    for (const file of files) {
      const src = read(file);
      const count = (src.match(/<Switch\b/g) ?? []).length;
      switches += count;
      assert.equal((src.match(/\{\.\.\.switchColors\(theme, /g) ?? []).length, count, file);
      assert.doesNotMatch(src, /trackColor=\{\{/, file);
    }
    assert.equal(switches, 5);
    assert.match(read('src/app/player.tsx'), /\{\.\.\.switchColors\(theme, saveSpeedPerPodcast\)\}/);
  });
});

describe('Episode page tabs: "Chapters (13)" shows in full', () => {
  it('sizes the tabs to their labels and lets a label wrap instead of cutting it', () => {
    const episode = read('src/app/episode/[id].tsx');
    assert.match(episode, /<SegmentedBar<DetailSection>[\s\S]{0,160}sizeToLabels\n/);
    const ui = read('src/components/DowncastUI.tsx');
    const bar = ui.slice(ui.indexOf('export function SegmentedBar'), ui.indexOf('export function GroupedSection'));
    // One line only while Text Size raises the labels, and then they shrink to fit, never cut;
    // at 100% a label wraps as before.
    assert.deepEqual(bar.match(/numberOfLines=\{[^}]*\}/g), ['numberOfLines={fitLabels ? 1 : undefined}']);
    assert.match(bar, /adjustsFontSizeToFit=\{fitLabels\}/);
    assert.match(bar, /sizeToLabels \? styles\.segmentedItemSizedToLabel : styles\.segmentedItemEqual/);
    // Yoga reads `flex: 1` as a 0 basis whatever flexBasis says, so the sized style has none.
    const sized = ui.slice(ui.indexOf('segmentedItemSizedToLabel: {'), ui.indexOf('segmentedLabel: {'));
    assert.doesNotMatch(sized, /\bflex: 1/);
    assert.match(sized, /flexBasis: 'auto'/);
    assert.doesNotMatch(ui.slice(ui.indexOf('  segmentedItem: {'), ui.indexOf('  segmentedItemEqual: {')), /\bflex: 1/);
  });
});
