import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  canDecreaseTextSize,
  canIncreaseTextSize,
  DEFAULT_TEXT_SIZES,
  headerTitleFontSize,
  HEADER_TITLE_MAX_SCALE,
  isDefaultTextSizes,
  limitTextScale,
  nearestTextSizeStep,
  nextTextSizeStep,
  normalizeTextSizes,
  previousTextSizeStep,
  RN_DEFAULT_FONT_SIZE,
  scaleTextStyle,
  TEXT_SIZE_KEYS,
  TEXT_SIZE_STEPS,
  textScaleFactor,
  textSizeLabel,
  textSizeSpokenValue,
} from '../../theme/textScale';
import { DEFAULT_GLOBAL_SETTINGS } from '../../models/types';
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

  it('keeps header titles at most 150% of their size', () => {
    assert.equal(HEADER_TITLE_MAX_SCALE, 1.5);
    assert.equal(headerTitleFontSize(17, 1.2), 17 * 1.2);
    assert.equal(headerTitleFontSize(17, 4), 25.5);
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
    assert.deepEqual(normalizeBackupSettings({ theme: 'dark' }).textSizes, DEFAULT_TEXT_SIZES);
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
      ['src/app/episode/[id].tsx', ['chapters', 'notes', 'transcripts']],
      ['src/app/note/[id].tsx', ['notes', 'transcripts']],
      ['src/components/InlineYoutubeStage.tsx', ['chapters']],
      ['src/components/notes/MarkdownNotesEditor.tsx', ['notes']],
    ];
    for (const [file, wanted] of areas) {
      const src = read(file);
      for (const area of wanted) assert.match(src, new RegExp(`<TextArea area="${area}">`), `${file}: ${area}`);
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
