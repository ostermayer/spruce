import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  canDecreaseTextSize,
  canIncreaseTextSize,
  CHROME_TEXT_MAX_SCALE,
  chromeAppFactor,
  chromeTextScale,
  CONTENT_MAX_SCALE,
  contentAppFactor,
  contentTextScale,
  DEFAULT_TEXT_SIZES,
  headerBarScalesWithPhone,
  headerTitleFontSize,
  isDefaultTextSizes,
  LARGE_TEXT_SCALE,
  limitTextScale,
  MAX_TEXT_SCALE_FACTOR,
  maxChromeTextScale,
  nearestTextSizeStep,
  nextTextSizeStep,
  normalizeTextSizes,
  patchedTextSizes,
  previousTextSizeStep,
  RN_DEFAULT_FONT_SIZE,
  scaleTextStyle,
  tabLabelMaxScale,
  TEXT_SIZE_KEYS,
  TEXT_SIZE_STEPS,
  textScaleFactor,
  textSizeLabel,
  textSizeSpokenValue,
  textSizeSummary,
} from '../../theme/textScale';
import { DEFAULT_GLOBAL_SETTINGS } from '../../models/types';
import {
  bottomSheetMaxHeight,
  labelAndControlsStack,
  listItemIndent,
} from '../../components/layoutMath';
import {
  playerStageLayout,
  playerStageMinHeight,
  videoFrameSize,
  videoNoticeRowHeight,
  videoStageReservedPt,
  VIDEO_STAGE_RESERVED_PT,
} from '../playback/playerTabs';
import { normalizeBackupSettings } from '../sync/backupValidation';
import { parsePineBackup, serializePineBackup } from '../sync/gpodderSync';
import { buildLocalPearSnapshot } from '../sync/pearSyncModel';

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('Text Size steps', () => {
  it('offers 80% to 200% with 100% as the default for all five controls', () => {
    assert.deepEqual([...TEXT_SIZE_STEPS], [80, 90, 100, 110, 120, 135, 150, 175, 200]);
    assert.deepEqual([...TEXT_SIZE_KEYS], ['all', 'menus', 'chapters', 'notes', 'transcripts']);
    for (const key of TEXT_SIZE_KEYS) assert.equal(DEFAULT_TEXT_SIZES[key], 100, key);
  });

  it('steps up and down one step and stops at the ends', () => {
    assert.equal(nextTextSizeStep(100), 110);
    assert.equal(nextTextSizeStep(120), 135);
    assert.equal(nextTextSizeStep(200), 200);
    assert.equal(previousTextSizeStep(100), 90);
    assert.equal(previousTextSizeStep(135), 120);
    assert.equal(previousTextSizeStep(80), 80);
    assert.equal(canIncreaseTextSize(175), true);
    assert.equal(canIncreaseTextSize(200), false);
    assert.equal(canDecreaseTextSize(90), true);
    assert.equal(canDecreaseTextSize(80), false);
  });

  it('snaps any number to the nearest step and anything else to 100%', () => {
    assert.equal(nearestTextSizeStep(128), 135);
    assert.equal(nearestTextSizeStep(126), 120);
    assert.equal(nearestTextSizeStep(10), 80);
    assert.equal(nearestTextSizeStep(900), 200);
    // Past either end the end step, also where every step is the same float distance away.
    assert.equal(nearestTextSizeStep(1e20), 200);
    assert.equal(nearestTextSizeStep(Number.MAX_VALUE), 200);
    assert.equal(nearestTextSizeStep(-1e20), 80);
    assert.equal(nearestTextSizeStep(Number.NaN), 100);
    assert.equal(nearestTextSizeStep('150'), 100);
    assert.equal(nearestTextSizeStep(null), 100);
    // A value off the grid steps from its snapped step.
    assert.equal(nextTextSizeStep(128), 150);
    assert.equal(previousTextSizeStep(128), 120);
  });

  it('sums up the sizes for the Appearance row', () => {
    assert.equal(textSizeSummary(DEFAULT_TEXT_SIZES), '100%');
    assert.equal(textSizeSummary({ ...DEFAULT_TEXT_SIZES, all: 120 }), 'All 120%');
    assert.equal(textSizeSummary({ ...DEFAULT_TEXT_SIZES, all: 120, notes: 150 }), 'All 120%, Notes 150%');
    assert.equal(textSizeSummary({ ...DEFAULT_TEXT_SIZES, all: 120, notes: 150, menus: 90 }), 'Custom');
  });

  it('labels the value for the screen and for VoiceOver', () => {
    assert.equal(textSizeLabel(120), '120%');
    assert.equal(textSizeSpokenValue(120), '120 percent');
  });
});

describe('Text Size factors: an area multiplies All', () => {
  it('is All x the area, and All alone for the All Text preview', () => {
    const sizes = { ...DEFAULT_TEXT_SIZES, all: 150, chapters: 200, notes: 80 };
    assert.equal(textScaleFactor(sizes, 'all'), 1.5);
    assert.equal(textScaleFactor(sizes, 'menus'), 1.5);
    assert.equal(textScaleFactor(sizes, 'chapters'), 3);
    assert.equal(textScaleFactor(sizes, 'notes'), 1.2);
    assert.equal(textScaleFactor(DEFAULT_TEXT_SIZES, 'transcripts'), 1);
  });

  it('knows when nothing differs from 100%', () => {
    assert.equal(isDefaultTextSizes(DEFAULT_TEXT_SIZES), true);
    assert.equal(isDefaultTextSizes({ ...DEFAULT_TEXT_SIZES, transcripts: 110 }), false);
  });
});

describe('scaleTextStyle', () => {
  it('changes nothing at 100%', () => {
    assert.equal(scaleTextStyle({ fontSize: 17, lineHeight: 24 }, 1, false), null);
  });

  it('scales the size and the line height by the same factor', () => {
    assert.deepEqual(scaleTextStyle({ fontSize: 17, lineHeight: 24 }, 1.5, false), {
      fontSize: 25.5,
      lineHeight: 36,
    });
    assert.deepEqual(scaleTextStyle({ fontSize: 12.5 }, 0.8, false), { fontSize: 10 });
  });

  it("gives a text without a size React Native's default, scaled", () => {
    assert.deepEqual(scaleTextStyle(undefined, 2, false), { fontSize: RN_DEFAULT_FONT_SIZE * 2 });
    assert.deepEqual(scaleTextStyle({ color: 'red' } as object, 1.1, false), {
      fontSize: RN_DEFAULT_FONT_SIZE * 1.1,
    });
  });

  it("lets a nested text without a size inherit its parent's scaled size", () => {
    assert.equal(scaleTextStyle({}, 2, true), null);
    assert.deepEqual(scaleTextStyle({ fontSize: 10 }, 2, true), { fontSize: 20 });
    assert.deepEqual(scaleTextStyle({ lineHeight: 18 }, 2, true), { lineHeight: 36 });
  });

  it('ignores a broken factor', () => {
    assert.equal(scaleTextStyle({ fontSize: 14 }, 0, false), null);
    assert.equal(scaleTextStyle({ fontSize: 14 }, Number.NaN, false), null);
  });
});

describe('limitTextScale: an explicit cap covers the app size and the phone size together', () => {
  it('passes through when there is no cap', () => {
    assert.deepEqual(limitTextScale(1.5, undefined), { factor: 1.5, maxFontSizeMultiplier: undefined });
    assert.deepEqual(limitTextScale(1.5, 0), { factor: 1.5, maxFontSizeMultiplier: 0 });
  });

  it('applies min(app x phone, cap) in the app, and leaves the phone to React Native', () => {
    assert.deepEqual(limitTextScale(1.2, 1.5), { factor: 1.2, maxFontSizeMultiplier: 0 });
    assert.deepEqual(limitTextScale(2, 1.3), { factor: 1.3, maxFontSizeMultiplier: 0 });
    // A phone size under 100% is counted once (round 2, Astra F18, DeepSeek F4).
    const small = limitTextScale(2, 1.35, 0.8);
    assert.ok(Math.abs(small.factor * 0.8 - 1.35) < 1e-9);
    assert.equal(small.maxFontSizeMultiplier, 0);
    const fits = limitTextScale(1.2, 1.35, 0.8);
    assert.ok(Math.abs(fits.factor - 1.2) < 1e-9, '1.2 x 0.8 is under the cap');
  });
});

describe('Content: Text Size raises it to 200% in total, never past the phone', () => {
  it('renders exactly as before Text Size at 100%, for every phone text size', () => {
    assert.equal(CONTENT_MAX_SCALE, 2);
    for (const phone of [0.8, 1, 1.5, 2.35, 3.1]) {
      assert.equal(contentTextScale(1, phone), phone, `phone ${phone}`);
      assert.equal(contentAppFactor(1, phone), 1, `phone ${phone}`);
    }
  });

  it('caps the whole content scale at 2.0, or the phone alone when larger', () => {
    assert.equal(contentTextScale(2, 1), 2);
    assert.equal(contentTextScale(4, 1), 2);
    assert.equal(contentTextScale(2, 2.35), 2.35, 'never below the phone');
    assert.equal(contentAppFactor(2, 2.35), 1, 'the phone already gives more than the cap');
    assert.ok(Math.abs(contentTextScale(1.5, 1.2) - 1.8) < 1e-9);
    for (const [app, phone] of [[2, 1], [4, 1.5], [1.2, 0.8], [2, 2.35]]) {
      const total = contentAppFactor(app, phone) * phone;
      assert.ok(Math.abs(total - contentTextScale(app, phone)) < 1e-9, `${app} x ${phone}`);
    }
    // The app's Text applies it to every content text.
    assert.match(read('src/components/ScaledText.tsx'), /chrome === false \? CONTENT_MAX_SCALE : chrome/);
  });

  it("keeps the rich editor's body within the cap at every phone size, 16 px at least", () => {
    // The editor's formula: the phone scale clamped to 0.85..2.2, the cap applied to it.
    const body = (phone: number, notesFactor: number) => {
      const safe = Math.min(2.2, Math.max(0.85, phone));
      return Math.max(16, Math.round(16 * safe * contentAppFactor(notesFactor, safe)));
    };
    assert.equal(body(0.823, 2.7), 32, 'Extra Small, All 200%, Notes 135%: 32 px, not 33');
    for (const phone of [0.823, 1, 1.35, 1.8, 2]) {
      assert.ok(body(phone, 4) <= 16 * CONTENT_MAX_SCALE, `phone ${phone}`);
    }
    for (const phone of [0.823, 1, 1.5, 2.35, 3.1]) {
      assert.equal(body(phone, 1), Math.max(16, Math.round(16 * Math.min(2.2, Math.max(0.85, phone)))), 'as main at 100%');
    }
    assert.equal(body(1, 0.8), 16, 'never under 16 px');
  });
});

describe('Chrome: Text Size raises it only so far, and never below the phone', () => {
  it('renders exactly as before Text Size at 100%, for every phone text size', () => {
    assert.equal(CHROME_TEXT_MAX_SCALE, 1.35);
    assert.equal(CHROME_TEXT_MAX_SCALE, LARGE_TEXT_SCALE);
    for (const phone of [0.8, 1, 1.5, 3.1]) {
      assert.equal(chromeTextScale(1, phone), phone, `phone ${phone}`);
      assert.equal(chromeAppFactor(1, phone), 1, `phone ${phone}: no app factor at all`);
    }
  });

  it('lets Text Size raise chrome to 135% in total, or to what the phone alone gives', () => {
    assert.equal(chromeTextScale(2, 1), 1.35);
    assert.equal(chromeTextScale(2, 2), 2);
    assert.equal(chromeTextScale(1.2, 1), 1.2);
    assert.equal(chromeTextScale(2, 3.1), 3.1, 'never below the phone');
    assert.equal(chromeTextScale(0.8, 1), 0.8, 'smaller is the listener\'s own choice');
  });

  it('gives React Native an app factor whose product with the phone is that scale', () => {
    for (const [app, phone] of [[2, 1], [2, 2], [1.5, 1.2], [2, 3.1], [0.8, 1.5], [1.1, 1]]) {
      const total = chromeAppFactor(app, phone) * phone;
      assert.ok(Math.abs(total - chromeTextScale(app, phone)) < 1e-9, `${app} x ${phone}`);
    }
    assert.equal(chromeAppFactor(2, 1), 1.35);
    assert.equal(chromeAppFactor(2, 2), 1);
    // A tighter cap (tab labels) works the same way and still never lowers the phone.
    assert.equal(chromeAppFactor(2, 1, 1.2), 1.2);
    assert.equal(chromeAppFactor(2, 1.5, 1.2), 1);
    assert.equal(chromeTextScale(2, 1.5, 1.2), 1.5);
    // The app's Text never caps the phone's size for chrome: only explicit caps do.
    const scaled = read('src/components/ScaledText.tsx');
    assert.match(scaled, /chromeAppFactor\(scale, phoneScale, chrome === false \? CONTENT_MAX_SCALE : chrome\)/);
    assert.doesNotMatch(scaled, /maxFontSizeMultiplier:\s*CHROME_TEXT_MAX_SCALE/);
  });

  it('sizes navigation bar titles by the app part only: exactly as before at 100%', () => {
    for (const phone of [0.8, 1, 1.5, 3.1]) {
      assert.equal(headerTitleFontSize(17, 1, phone), 17, `phone ${phone}`);
      assert.equal(headerTitleFontSize(17, 1, phone, false), 17, `iOS native stack phone ${phone}`);
    }
    assert.equal(headerTitleFontSize(17, 2, 1), 17 * 1.35);
    assert.equal(headerTitleFontSize(17, 2, 2), 17);
    // iOS native Stack headers (react-native-screens) ignore Dynamic Type, so raised Text Size
    // scales against phoneScale 1 across all Dynamic Type sizes instead of shrinking at >= 135%.
    assert.equal(headerBarScalesWithPhone('ios', true), false);
    assert.equal(headerBarScalesWithPhone('android', true), true);
    assert.equal(headerBarScalesWithPhone('ios', false), true);
    assert.equal(headerBarScalesWithPhone('android', false), true);
    for (const phone of [0.8, 1, 1.35, 2, 3.1]) {
      assert.equal(headerTitleFontSize(17, 0.8, phone, false), 17 * 0.8, `80% phone ${phone}`);
      assert.equal(headerTitleFontSize(17, 1.2, phone, false), 17 * 1.2, `120% phone ${phone}`);
      assert.equal(headerTitleFontSize(17, 1.5, phone, false), 17 * 1.35, `150% phone ${phone}`);
      assert.equal(headerTitleFontSize(17, 2, phone, false), 17 * 1.35, `200% phone ${phone}`);
    }
    const tabs = read('src/app/(tabs)/_layout.tsx');
    assert.doesNotMatch(tabs, /headerTitleAllowFontScaling/);
    assert.doesNotMatch(tabs, /nativeStack:\s*true/);
    assert.match(read('src/app/_layout.tsx'), /useHeaderTitleFontSize\([^)]*\{\s*nativeStack:\s*true,?\s*\}\)/);
    assert.match(read('src/app/(tabs)/notes/_layout.tsx'), /useHeaderTitleFontSize\([^)]*\{\s*nativeStack:\s*true,?\s*\}\)/);
  });

  it('knows the largest chrome scale any Text Size reaches at a phone size', () => {
    assert.equal(MAX_TEXT_SCALE_FACTOR, 4, 'All and an area both at 200%');
    for (const phone of [0.8, 1, 1.2, 1.35, 2.35, 3.1]) {
      assert.equal(maxChromeTextScale(phone), Math.max(CHROME_TEXT_MAX_SCALE, phone), `phone ${phone}`);
      for (const app of [0.64, 1, 1.21, 2, 4]) {
        assert.ok(chromeTextScale(app, phone) <= maxChromeTextScale(phone) + 1e-9, `${app} x ${phone}`);
      }
    }
    assert.equal(maxChromeTextScale(0), CHROME_TEXT_MAX_SCALE, 'unknown phone size: 100%');
  });

  it('keeps tab labels inside their tab, also on Android', () => {
    // A 393 pt phone: six tabs of 65.5 pt fit "Downloads" at 10 pt x 1.31.
    assert.ok(Math.abs(tabLabelMaxScale(393 / 6, 10) - 1.31) < 1e-9);
    assert.equal(tabLabelMaxScale(1024 / 6, 10), 1.35, 'a wide window still stops at the cap');
    assert.ok(Math.abs(tabLabelMaxScale(320 / 6, 10) - 320 / 6 / 50) < 1e-9, 'an iPhone SE: 107%');
    assert.equal(tabLabelMaxScale(270 / 6, 10), 1, 'never under 100%');
    assert.equal(tabLabelMaxScale(0, 10), 1.35);
  });
});

describe('Large text keeps every screen usable', () => {
  it('wants a 35% player stage only while Text Size raises the bars', () => {
    assert.equal(playerStageMinHeight(852, 1.35), 298);
    assert.equal(playerStageMinHeight(852, 1.1), 298);
    // At 100%, and once the phone alone reaches the cap, the app part is 1: no minimum.
    for (const phone of [0.8, 1, 1.5, 3.1]) {
      assert.equal(playerStageMinHeight(852, chromeAppFactor(1, phone)), 0, `phone ${phone}`);
    }
    assert.equal(playerStageMinHeight(852, chromeAppFactor(2, 3.1)), 0);
    assert.equal(playerStageMinHeight(0, 1.35), 0);
  });

  it('fits the stage minimum to the measured player: compact header first, controls on screen', () => {
    const base = { wantedMinHeight: 233, availableHeight: 667, headerHeight: 150, bottomHeight: 250 };
    // Everything fits: the full header and the whole minimum.
    assert.deepEqual(playerStageLayout({ ...base, fullHeaderHeight: 150 }), {
      compact: false,
      stageMinHeight: 233,
    });
    // Too tall with the full header: compact, and the minimum fits what is left.
    assert.deepEqual(
      playerStageLayout({ ...base, fullHeaderHeight: 220, headerHeight: 140, bottomHeight: 300 }),
      { compact: true, stageMinHeight: 227 }
    );
    // Bars alone too tall: no minimum, so it never pushes the controls further.
    assert.deepEqual(
      playerStageLayout({ ...base, fullHeaderHeight: 300, headerHeight: 280, bottomHeight: 420 }),
      { compact: true, stageMinHeight: 0 }
    );
    // Not measured yet, or nothing wanted (Text Size at 100%): as before Text Size.
    assert.deepEqual(playerStageLayout({ ...base, fullHeaderHeight: 0 }), { compact: false, stageMinHeight: 0 });
    assert.deepEqual(playerStageLayout({ ...base, fullHeaderHeight: 150, wantedMinHeight: 0 }), {
      compact: false,
      stageMinHeight: 0,
    });
  });

  it('reserves room under the inline video for Text Size\'s part of its rows', () => {
    for (const phone of [0.8, 1, 1.5, 3.1]) {
      assert.equal(videoStageReservedPt(chromeAppFactor(1, phone)), VIDEO_STAGE_RESERVED_PT);
      assert.equal(videoNoticeRowHeight(chromeAppFactor(1, phone)), 32);
    }
    assert.equal(videoStageReservedPt(1), VIDEO_STAGE_RESERVED_PT);
    assert.equal(videoStageReservedPt(0.8), VIDEO_STAGE_RESERVED_PT, 'never less than at 100%');
    assert.ok(Math.abs(videoStageReservedPt(1.35) - (VIDEO_STAGE_RESERVED_PT + 62 * 0.35)) < 1e-9);
    assert.equal(videoNoticeRowHeight(1), 32);
    assert.equal(videoNoticeRowHeight(1.35), 38);
    // A stage the video fits at 100% leaves it no taller than the room left at 135%.
    const stage = { width: 390, height: 337 };
    assert.equal(videoFrameSize(stage)!.height, 200);
    assert.ok(videoFrameSize(stage, 1.35)!.height < 200);
    assert.equal(videoFrameSize(stage, 1.35)!.fits, false, 'YouTube opens outside instead');
  });

  it('keeps sheets below the status bar so their buttons stay on screen', () => {
    assert.equal(bottomSheetMaxHeight(852, 59), 852 - 59 - 16);
    assert.equal(bottomSheetMaxHeight(10, 59), 0);
  });

  it('cuts a deep list indent so its text keeps most of the width', () => {
    assert.equal(listItemIndent(2, 20, 20, 343), 40, 'as before at 100%');
    assert.equal(listItemIndent(3, 27, 44, 343), 81, 'fits: as authored');
    assert.equal(listItemIndent(4, 27, 44, 343), 343 * 0.4 - 44, 'too deep: cut to the gutter');
    assert.equal(listItemIndent(6, 27, 200, 343), 0);
    assert.equal(listItemIndent(3, 20, 20, 0), 60, 'unmeasured: as authored');
  });
});

describe('Saved Text Size: old installs, backups and restores', () => {
  it('defaults every key to 100% and snaps broken values', () => {
    assert.deepEqual(normalizeTextSizes(undefined), DEFAULT_TEXT_SIZES);
    assert.deepEqual(normalizeTextSizes('big'), DEFAULT_TEXT_SIZES);
    assert.deepEqual(normalizeTextSizes({ all: 133, notes: 'x', chapters: 1e9, extra: 5 }), {
      all: 135,
      menus: 100,
      chapters: 200,
      notes: 100,
      transcripts: 100,
    });
  });

  it('is part of the settings defaults', () => {
    assert.deepEqual(DEFAULT_GLOBAL_SETTINGS.textSizes, DEFAULT_TEXT_SIZES);
  });

  it('restores from a backup file with the other appearance settings, cleaned', () => {
    const settings = {
      ...DEFAULT_GLOBAL_SETTINGS,
      theme: 'dark' as const,
      textSizes: { ...DEFAULT_TEXT_SIZES, notes: 150 },
    };
    const restored = parsePineBackup(serializePineBackup(settings, [], [], []));
    assert.equal(restored.settings.theme, 'dark');
    assert.deepEqual(restored.settings.textSizes, { ...DEFAULT_TEXT_SIZES, notes: 150 });

    const broken = normalizeBackupSettings({ theme: 'dark', textSizes: { all: -4, menus: 'big' } });
    assert.deepEqual(broken.textSizes, { ...DEFAULT_TEXT_SIZES, all: 80 });
    assert.deepEqual(normalizeBackupSettings({ theme: 'dark', textSizes: null }).textSizes, DEFAULT_TEXT_SIZES);
    // A backup from before Text Size has no sizes: the restore keeps this device's.
    assert.equal(normalizeBackupSettings({ theme: 'dark' }).textSizes, undefined);
  });

  it('applies one rule on cloud and file restores and every settings change', () => {
    const mine = { ...DEFAULT_TEXT_SIZES, notes: 150 };
    assert.equal(patchedTextSizes(undefined, mine), mine, 'no sizes in the backup: keep');
    assert.deepEqual(patchedTextSizes(null, mine), DEFAULT_TEXT_SIZES, 'broken: snapped, as a file restore does');
    assert.deepEqual(patchedTextSizes({ all: 1e20 }, mine), { ...DEFAULT_TEXT_SIZES, all: 200 });
    assert.deepEqual(patchedTextSizes({ ...DEFAULT_TEXT_SIZES, menus: 120 }, mine), {
      ...DEFAULT_TEXT_SIZES,
      menus: 120,
    });
    const store = read('src/store/usePineStore.ts');
    assert.match(store, /textSizes: patchedTextSizes\(patch\.textSizes, prev\.textSizes\)/);
  });

  it('never lets a running cloud backup put back an older settings copy', () => {
    const store = read('src/store/usePineStore.ts');
    const write = store.slice(store.indexOf('await PineDatabase.saveCloudBackupMeta(nextMeta)'));
    const block = write.slice(0, write.indexOf('return result;'));
    assert.match(block, /const latest = get\(\)\.settings;/);
    assert.match(block, /\.\.\.latest,/);
    assert.doesNotMatch(block, /\.\.\.cur,/);
  });

  it('never goes to other devices: the Device Sync snapshot holds no settings', () => {
    const snapshot = buildLocalPearSnapshot({
      deviceId: 'dev_a',
      podcasts: [],
      episodes: [],
      playlists: [],
      tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {} },
    });
    assert.ok(!JSON.stringify(snapshot).includes('textSizes'));
    assert.doesNotMatch(read('src/engine/sync/pearSyncModel.ts'), /textSizes|GlobalSettings/);
  });
});

describe('Text Size reaches every text in the app', () => {
  const sourceFiles = (dir: string): string[] =>
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(rel);
      return /\.tsx?$/.test(entry.name) ? [rel] : [];
    });

  it("imports Text and TextInput from the app's ScaledText, never from react-native", () => {
    const offenders = sourceFiles('src').filter((rel) => {
      if (rel === path.join('src', 'components', 'ScaledText.tsx')) return false;
      const imports = read(rel).match(/import\s*\{[^}]*\}\s*from\s*['"]react-native['"]/g) ?? [];
      return imports.some((stmt) => /[{,]\s*(Text|TextInput)\s*[,}]/.test(stmt));
    });
    assert.deepEqual(offenders, []);
  });

  it('marks chapters, notes and transcripts on the screens that show them', () => {
    const areas: [string, string[]][] = [
      ['src/app/player.tsx', ['chapters', 'notes']],
      ['src/components/TextSizeSettings.tsx', []],
      ['src/app/episode/[id].tsx', ['chapters', 'notes', 'transcripts']],
      ['src/app/note/[id].tsx', ['notes', 'transcripts']],
      ['src/components/InlineYoutubeStage.tsx', ['chapters']],
      ['src/components/notes/MarkdownNotesEditor.tsx', ['notes']],
    ];
    for (const [file, wanted] of areas) {
      const src = read(file);
      for (const area of wanted) assert.match(src, new RegExp(`<TextArea area="${area}">`), `${file}: ${area}`);
    }
    // The personal-only My Notes card, as the ready note's, and the chapter line under the video.
    const note = read('src/app/note/[id].tsx');
    const personal = note.slice(note.indexOf('if (!note && personalNote) {'));
    assert.match(personal.slice(0, personal.indexOf('{personalNote.markdown}')), /<TextArea area="notes">/);
    const player = read('src/app/player.tsx');
    const videoLabels = player.slice(player.indexOf('const videoLabels = ('));
    assert.match(
      videoLabels.slice(0, videoLabels.indexOf('Chapter {activeChapterIdx + 1}')),
      /<TextArea area="chapters">\s*<Text chrome/
    );
  });

  it('caps the chrome: headers, the player bars, tab labels and the rows under the video', () => {
    const player = read('src/app/player.tsx');
    assert.equal((player.match(/<TextChrome>/g) ?? []).length, 3, 'header, stage overlays, dock');
    assert.match(player, /minHeight: stageMinHeight/);
    assert.match(player, /wantedMinHeight: playerStageMinHeight\(windowHeight, menusChromePart\)/);
    assert.match(player, /numberOfLines=\{compactHeader \? 1 : 2\}/);
    assert.match(player, /videoFrameSize\(stageSize, videoTextScale\)/);
    assert.match(read('src/components/InlineYoutubeStage.tsx'), /<Text chrome style=\{\[styles\.ctrlLabel/);
    // Tab labels: the chrome cap, and one line only while Text Size raises them.
    const tabs = read('src/app/(tabs)/_layout.tsx');
    assert.match(tabs, /chrome=\{labelMaxScale\}/);
    assert.match(tabs, /numberOfLines=\{labelRaised \? 1 : undefined\}/);
    assert.match(tabs, /adjustsFontSizeToFit=\{labelRaised\}/);
    assert.match(read('src/app/_layout.tsx'), /useHeaderTitleFontSize\(/);
    // Every custom header button and title is chrome.
    for (const file of ['src/app/(tabs)/podcasts.tsx', 'src/app/playlist/editor.tsx', 'src/app/note/[id]/edit.tsx']) {
      const src = read(file);
      const options = src.slice(src.indexOf('navigation.setOptions('));
      const block = options.slice(0, options.indexOf('}, ['));
      const tags = block.match(/<Text\b[^>]*>/g) ?? [];
      assert.ok(tags.length > 0, file);
      for (const tag of tags) assert.match(tag, /\bchrome\b/, `${file}: ${tag}`);
    }
  });

  it('changes nothing at 100%: every round-1 layout guard waits for Text Size to raise text', () => {
    // Artwork initials scale with the phone as before, never with Text Size.
    const artwork = read('src/components/PodcastArtwork.tsx');
    assert.match(artwork, /<UnscaledText/);
    assert.doesNotMatch(artwork, /allowFontScaling/);
    // Settings rows keep one line at 100%.
    const downcast = read('src/components/DowncastUI.tsx');
    assert.match(downcast, /const raised = contentPart > 1;/);
    assert.match(downcast, /valueBelow \|\| \(raised && contentPart \* phoneScale >= LARGE_TEXT_SCALE\) \? undefined : 1;/);
    // Raised: the value moves under the title; segmented labels keep one line and shrink.
    assert.match(downcast, /const stackValue = \(raised \|\| valueBelow\) && Boolean\(value \|\| rightElement\);/);
    assert.match(downcast, /const fitLabels = useChromeRaise\(\) > 1;/);
    assert.match(downcast, /adjustsFontSizeToFit=\{fitLabels\}/);
    // Chapter titles keep half the row only when Text Size raises chapters.
    for (const file of ['src/app/episode/[id].tsx', 'src/app/player.tsx']) {
      assert.match(read(file), /useAreaContentAppFactor\('chapters'\) > 1 \? CHAPTER_TITLE_MIN_SHARE : undefined/, file);
    }
    // The Notes header's bounds and the search field's minimum wait for Text Size.
    const notesHeader = read('src/components/notes/NotesHeader.tsx');
    assert.match(notesHeader, /style=\{raised \? \{ maxHeight: windowHeight \* DETAILS_MAX_HEIGHT_FRACTION \} : undefined\}/);
    assert.match(notesHeader, /raised && styles\.searchInputRaised/);
    // The Podcasts refresh line hides only when Text Size raises it.
    assert.match(read('src/app/(tabs)/podcasts.tsx'), /headerAppPart <= 1 \|\| headerAppPart \* phoneScale <= TWO_LINE_TITLE_MAX_SCALE/);
    // Show-notes lists grow and are bounded only by Text Size's part.
    const showNotes = read('src/components/ShowNotesView.tsx');
    assert.match(showNotes, /chromeAppFactor\(useTextScale\(\), usePhoneFontScale\(\)\)/);
    assert.match(showNotes, /const measure = markerScale > 1 &&/);
    // The tab badge keeps main's fixed height.
    assert.match(read('src/app/(tabs)/_layout.tsx'), /minWidth: 18,\n    height: 16,/);
  });

  it('puts a stepper under its label when both do not fit one line, the phone size included', () => {
    const row = (rowWidth: number, textScale: number) =>
      labelAndControlsStack({
        rowWidth,
        labelEm: 6.6,
        labelFontSize: 17,
        textScale,
        controlsWidth: 72 + 58 * textScale,
        gap: 12,
      });
    assert.equal(row(343, 1), false, 'one line at 100% on a 375 pt phone');
    assert.equal(row(343, 2.35), true, 'stacked at phone AXL');
    assert.equal(row(670, 2.35), false, 'a wide window keeps one line');
    assert.equal(row(0, 3), false, 'not measured');
    // Laid out for the largest reachable scale, the decision never flips as sizes change: on a
    // 320 pt window Menus at 110% and 120% stacked differently by the current scale.
    assert.notEqual(row(288, 1.1), row(288, 1.2), 'the old rule flipped between two taps');
    assert.equal(row(288, maxChromeTextScale(1)), true, 'a 320 pt window always stacks');
    assert.equal(row(343, maxChromeTextScale(1)), false, 'a 375 pt phone never does');
    const settings = read('src/components/TextSizeSettings.tsx');
    assert.match(settings, /const reachScale = maxChromeTextScale\(usePhoneFontScale\(\)\);/);
    assert.match(settings, /textScale: reachScale,/);
    assert.match(settings, /minWidth: VALUE_MIN_WIDTH \* reachScale/);
    assert.doesNotMatch(settings, /useChromeTextScale/);
    assert.match(settings, /stacked \? styles\.lineStacked : styles\.line/);
    // Reset is new too: its title wraps rather than cutting off at the phone's largest sizes.
    assert.match(settings, /title="Reset Text Sizes"[\s\S]{0,200}?\n\s*valueBelow\n/);
    // The Appearance row is new: its summary goes under the title from large text on.
    assert.match(read('src/app/settings/appearance.tsx'), /valueBelow=\{effectiveFontScale >= LARGE_TEXT_SCALE\}/);
    assert.match(read('src/components/DowncastUI.tsx'), /const stackValue = \(raised \|\| valueBelow\) && Boolean\(value \|\| rightElement\);/);
    // More's style value uses the full row once it sits under the title.
    assert.match(read('src/app/(tabs)/more.tsx'), /styleRaised && styles\.styleSwatchRowStacked/);
  });

  it('gives Text Size its own screen with the steppers above the samples', () => {
    const screen = read('src/app/settings/text-size.tsx');
    assert.ok(screen.indexOf('<TextSizeControls') < screen.indexOf('<TextSizePreviews'));
    assert.match(read('src/app/settings/appearance.tsx'), /router\.push\('\/settings\/text-size'\)/);
    assert.match(read('src/app/_layout.tsx'), /name="settings\/text-size"/);
  });

  it('keeps bottom sheets scrolling: the backdrop sits behind the sheet', () => {
    for (const file of [
      'src/app/player.tsx',
      'src/components/SpeedPicker.tsx',
      'src/components/SmartSpeedSheet.tsx',
      'src/components/notes/BackfillPrompt.tsx',
      'src/components/DowncastUI.tsx',
      'src/components/BoostZapModal.tsx',
      'src/components/ShowPreviewSheet.tsx',
    ]) {
      const src = read(file);
      assert.match(src, /style=\{StyleSheet\.absoluteFill\}\s*onPress=\{(handleClose|onClose)\}\s*\/>/, file);
      assert.doesNotMatch(src, /onPress=\{\(e\) => e\.stopPropagation\(\)\}\s*>\s*(\{\/\*[^]*?\*\/\}\s*)?<ScrollView/, file);
    }
    const preview = read('src/components/ShowPreviewSheet.tsx');
    assert.match(preview.slice(preview.indexOf('function AddShowButton')), /<Text\s+chrome\s+style=\{\[/);
  });

  it('gates EpisodeRow, Add Bookmark, BoostZapModal and Smart Skip guards on Text Size raises', () => {
    const episodeRow = read('src/components/EpisodeRow.tsx');
    assert.match(episodeRow, /const metaRaised = useContentAppFactor\(\) > 1;/);
    assert.match(episodeRow, /metaRaised && styles\.rightMetaRaised,/);
    const rightMetaBlock = episodeRow.slice(
      episodeRow.indexOf('rightMeta: {'),
      episodeRow.indexOf('rightMetaRaised: {')
    );
    assert.doesNotMatch(rightMetaBlock, /flexShrink|minWidth/, '100% rightMeta stays identical to main');
    const rightMetaRaisedBlock = episodeRow.slice(
      episodeRow.indexOf('rightMetaRaised: {'),
      episodeRow.indexOf('reorderActions: {')
    );
    assert.match(rightMetaRaisedBlock, /flexShrink:\s*1,/);
    assert.match(rightMetaRaisedBlock, /minWidth:\s*0,/);

    const player = read('src/app/player.tsx');
    const addBookmarkBlock = player.slice(
      player.indexOf('const AddBookmarkHeaderButton'),
      player.indexOf('const SmartSkipAdOverlay')
    );
    assert.match(addBookmarkBlock, /const chromeRaised = useChromeRaise\(\) > 1;/);
    assert.match(addBookmarkBlock, /chromeRaised && styles\.addMarkBtnRaised,/);
    assert.match(addBookmarkBlock, /<Text\s+chrome\s+style=\{\[/);
    assert.match(addBookmarkBlock, /chromeRaised && styles\.addMarkLabelRaised,/);
    const addMarkBtnBlock = player.slice(
      player.indexOf('addMarkBtn: {'),
      player.indexOf('addMarkBtnRaised: {')
    );
    assert.doesNotMatch(addMarkBtnBlock, /paddingHorizontal/, '100% addMarkBtn stays identical to main');
    assert.match(player, /addMarkBtnRaised:\s*\{\s*paddingHorizontal:\s*16,/);
    assert.match(player, /addMarkLabelRaised:\s*\{\s*flexShrink:\s*1,/);

    // Smart Skip chips in PlayerSpeedSheet and Global Settings are chrome like Smart Speed chips.
    assert.match(
      player.slice(player.indexOf('setSmartSkipMode(opt.id'), player.indexOf('Done\n            </Text>')),
      /<Text\s+chrome\s+style=\{\{/
    );
    const global = read('src/app/settings/global.tsx');
    assert.match(
      global.slice(global.indexOf('styles.smartSkipSegBtn'), global.indexOf('title="Resume-Back on Unpause"')),
      /<Text\s+chrome\s+style=\{\[\s*styles\.smartSkipSegText/
    );

    // BoostZapModal: Suggested and all 6 smallActionBtn labels are chrome; shrink/wrap gated on raise.
    const boost = read('src/components/BoostZapModal.tsx');
    assert.match(boost, /const chromeRaised = useChromeRaise\(\) > 1;/);
    assert.match(boost, /const headerRaised = useContentAppFactor\(\) > 1 \|\| chromeRaised;/);
    assert.match(boost, /<Text\s+chrome\s+style=\{\[\s*styles\.suggestedHint,/);
    assert.equal(
      (boost.match(/<Text\s+chrome\s+style=\{\[\s*styles\.smallActionText,\s*chromeRaised && styles\.smallActionTextRaised,/g) ?? []).length,
      6,
      'all 6 recipient smallActionBtn labels are chrome and shrink only when raised'
    );
    assert.equal(
      (boost.match(/headerRaised && styles\.sectionHeaderRowWrap/g) ?? []).length,
      2,
      'both sectionHeaderRows wrap only when raised'
    );
    assert.doesNotMatch(
      boost.slice(boost.indexOf('smallActionText: {'), boost.indexOf('smallActionTextRaised: {')),
      /flexShrink/,
      '100% smallActionText stays identical to main'
    );
    assert.doesNotMatch(
      boost.slice(boost.indexOf('sectionHeaderRow: {'), boost.indexOf('sectionHeaderRowWrap: {')),
      /flexWrap/,
      '100% sectionHeaderRow stays identical to main'
    );
  });

  it('keeps the Smart Speed sheet as main at 100%: the heading is bounded only while raised', () => {
    const sheet = read('src/components/SmartSpeedSheet.tsx');
    assert.match(sheet, /const headingRaised = useTextScale\(\) > 1;/);
    assert.match(sheet, /headingRaised && \{ maxHeight: windowHeight \* HEADER_MAX_FRACTION \}/);
    // The options shrink so Done below them stays on screen.
    assert.match(sheet, /optionsScroll: \{\n\s*flexShrink: 1,/);
    assert.match(sheet, /style=\{\[styles\.optionsScroll, \{ maxHeight: maxScrollHeight \}\]\}/);
  });

  it("keeps main's fixed columns at 100% and grows them by Text Size's part only", () => {
    const episode = read('src/app/episode/[id].tsx');
    assert.match(episode, /Math\.round\(CHAPTER_NUMBER_WIDTH \* useChromeAppFactor\('chapters'\)\)/);
    assert.equal((episode.match(/width: numberWidth,?/g) ?? []).length, 2, 'the column and the number');
    const player = read('src/app/player.tsx');
    assert.match(player, /Math\.round\(CHAPTER_NUMBER_WIDTH \* chaptersChromePart\)/);
    assert.match(player, /Math\.round\(BOOKMARK_TIME_WIDTH \* useAreaContentAppFactor\('menus'\)\)/);
    assert.match(player, /width: chapterNumberWidth,/);
    assert.match(player, /width: bookmarkTimeWidth,/);
    const global = read('src/app/settings/global.tsx');
    assert.match(global, /Math\.round\(VOLUME_BOUND_WIDTH \* useContentAppFactor\(\)\)/);
    for (const [file, src] of [['episode', episode], ['player', player], ['global', global]]) {
      assert.doesNotMatch(src, /minWidth: (22|24|26|64)\b/, file);
    }
  });

  it("keeps the player's full-header measurement across episodes", () => {
    const player = read('src/app/player.tsx');
    assert.doesNotMatch(player, /setFullHeaderHeight\(0\)/);
    assert.match(player, /if \(!compactHeader\) setFullHeaderHeight\(h\);/);
  });

  it('changes these layouts only while Text Size raises their text', () => {
    const jump = read('src/components/archive/ArchiveJumpSheet.tsx');
    assert.match(jump, /const raised = useChromeRaise\(\) > 1;/);
    assert.match(jump, /raised && \[styles\.barTitleRaised, \{ paddingHorizontal: doneWidth \}\]/);
    assert.match(jump, /barTitle: \{ \.\.\.PINE_TYPOGRAPHY\.screenHeader \},/, "main's title at 100%");
    const add = read('src/app/(tabs)/add.tsx');
    assert.match(add, /const badgesWrap = useContentAppFactor\(\) > 1;/);
    assert.match(add, /\[styles\.dirTitleRow, badgesWrap && styles\.dirTitleRowWrap\]/);
    const search = read('src/components/notes/NotesSearchResults.tsx');
    assert.match(search, /const actionsWrap = useChromeRaise\(\) > 1;/);
    assert.match(search, /\[styles\.actionsRow, actionsWrap && styles\.actionsRowWrap\]/);
    assert.equal((search.match(/style=\{\[actionBtnStyle, /g) ?? []).length, 3);
    // Raised buttons size to their labels: no `flex` (a zero basis in Yoga) on the wrapping style.
    assert.match(search, /actionsWrap \? styles\.actionBtnWrap : styles\.actionBtnFill/);
    assert.match(search, /actionBtnFill: \{ flex: 1 \},/);
    assert.doesNotMatch(search.match(/actionBtnWrap: \{[^}]*\}/)?.[0] ?? 'missing', /\bflex:/);
    assert.doesNotMatch(search.match(/  actionBtn: \{[^}]*\}/)?.[0] ?? 'missing', /\bflex:/);
    // The episode page's Play / Resume label is a button label: chrome.
    assert.match(read('src/app/episode/[id].tsx'), /<Text\s+chrome\s+numberOfLines=\{1\}\s+style=\{\[styles\.playPrimaryText/);
  });

  it('sizes the rich notes editor through its CSS, not a reload', () => {
    const edit = read('src/app/note/[id]/edit.tsx');
    assert.match(edit, /textScale=\{notesTextScale\}/);
    assert.match(edit, /const notesTextScale = useAreaTextScale\('notes'\);/);
    const editor = read('src/components/notes/RichNotesEditor.tsx');
    // The content cap is applied to the clamped phone scale the editor uses.
    assert.match(editor, /const noteScale = contentAppFactor\(notesFactor, safeScale\);/);
    assert.match(editor, /'--spruce-body-size': `\$\{bodyFontSizePx\}px`/);
    // Lists grow their indent with Text Size's part of the body size: 22 px at 100%.
    assert.match(editor, /padding-left: var\(--spruce-list-indent, 22px\)/);
    // Never under 16 px, so iOS does not zoom into the editor on focus.
    assert.match(editor, /Math\.max\(16, Math\.round\(16 \* safeScale \* noteScale\)\)/);
  });

  it('wraps the app in the provider and keeps the skip digits fixed', () => {
    assert.match(read('src/app/_layout.tsx'), /<TextSizeProvider>/);
    assert.match(read('src/app/player.tsx'), /<Text allowFontScaling=\{false\} style=\{\[styles\.skip30Digits/);
  });
});
