import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  canDecreaseTextSize,
  canIncreaseTextSize,
  barTextScale,
  barTitleFontSize,
  CHROME_TEXT_MAX_SCALE,
  chromeAppFactor,
  chromeTextScale,
  DEFAULT_TEXT_SIZES,
  isDefaultTextSizes,
  LARGE_TEXT_SCALE,
  limitTextScale,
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
} from '../../theme/textScale';
import { DEFAULT_GLOBAL_SETTINGS } from '../../models/types';
import { bottomSheetMaxHeight, listItemIndent } from '../../components/layoutMath';
import {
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

describe('limitTextScale: a cap covers the app size and the phone size together', () => {
  it('passes through when there is no cap', () => {
    assert.deepEqual(limitTextScale(1.5, undefined), { factor: 1.5, maxFontSizeMultiplier: undefined });
    assert.deepEqual(limitTextScale(1.5, 0), { factor: 1.5, maxFontSizeMultiplier: 0 });
  });

  it('gives the app its share first and the phone what is left', () => {
    assert.deepEqual(limitTextScale(1.2, 1.5), { factor: 1.2, maxFontSizeMultiplier: 1.25 });
    assert.deepEqual(limitTextScale(2, 1.3), { factor: 1.3, maxFontSizeMultiplier: 1 });
    // Smaller text leaves the phone more room, up to the same total.
    const smaller = limitTextScale(0.8, 1.2);
    assert.equal(smaller.factor, 0.8);
    assert.ok(Math.abs((smaller.maxFontSizeMultiplier ?? 0) - 1.5) < 1e-9);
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
    // The app's Text never caps the phone's size for chrome: only explicit caps do.
    const scaled = read('src/components/ScaledText.tsx');
    assert.match(scaled, /chromeAppFactor\(scale, phoneScale\)/);
    assert.doesNotMatch(scaled, /CHROME_TEXT_MAX_SCALE/);
  });

  it('keeps navigation bar titles at the tighter bar cap, whoever applies the phone size', () => {
    assert.equal(barTextScale(1, 3.1), 1.35, "iOS's own bars cap the phone too");
    assert.equal(barTextScale(1.2, 1), 1.2);
    // iOS native bar and the JS header (no font scaling): the whole size.
    assert.equal(barTitleFontSize(17, 1.2, 1, false), 17 * 1.2);
    assert.equal(barTitleFontSize(17, 2, 2, false), 17 * 1.35);
    // Android's native bar scales by the phone itself: it gets the size before that.
    assert.ok(Math.abs(barTitleFontSize(17, 2, 2, true) * 2 - 17 * 1.35) < 1e-9);
    assert.equal(barTitleFontSize(17, 1, 1, true), 17);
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
  it('keeps the player stage at least 35% of the window while Text Size grows the bars', () => {
    assert.equal(playerStageMinHeight(852), 298);
    assert.equal(playerStageMinHeight(852, 1.2), 298);
    // From 135% the phone's size alone sets the bars, as before Text Size: no minimum.
    assert.equal(playerStageMinHeight(852, 1.35), 0);
    assert.equal(playerStageMinHeight(852, 3.1), 0);
    assert.equal(playerStageMinHeight(0), 0);
  });

  it('reserves room under the inline video for its chrome rows at their capped size', () => {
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
    assert.match(player, /playerStageMinHeight\(windowHeight, phoneFontScale\)/);
    assert.match(player, /videoFrameSize\(stageSize, videoTextScale\)/);
    assert.match(read('src/components/InlineYoutubeStage.tsx'), /<Text chrome style=\{\[styles\.ctrlLabel/);
    const tabs = read('src/app/(tabs)/_layout.tsx');
    assert.match(tabs, /headerTitleAllowFontScaling: false/);
    assert.match(tabs, /maxFontSizeMultiplier=\{labelMaxScale\}/);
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

  it('sizes the rich notes editor through its CSS, not a reload', () => {
    assert.match(read('src/app/note/[id]/edit.tsx'), /textScale=\{notesTextScale\}/);
    const editor = read('src/components/notes/RichNotesEditor.tsx');
    assert.match(editor, /'--spruce-body-size': `\$\{bodyFontSizePx\}px`/);
    // Never under 16 px, so iOS does not zoom into the editor on focus.
    assert.match(editor, /Math\.max\(16, Math\.round\(16 \* safeScale \* noteScale\)\)/);
  });

  it('wraps the app in the provider and keeps the skip digits fixed', () => {
    assert.match(read('src/app/_layout.tsx'), /<TextSizeProvider>/);
    assert.match(read('src/app/player.tsx'), /<Text allowFontScaling=\{false\} style=\{\[styles\.skip30Digits/);
  });
});
