/**
 * Pure Full-Player Theme Palette Resolver & WCAG 2.1 Contrast Helpers.
 * Maps any resolved `PineTheme` (all five base themes × all nine accent tints) to the full
 * player's surface, text, scrubber, chapter-mark, and overlay roles so the player matches
 * the Episode screen while meeting WCAG AA contrast across every combination.
 * Zero React Native / Expo imports so 100% unit-testable in Node.
 */

import { ThemePreference } from '../models/types';
import { getAccentTintOption, PineTheme } from './themeModel';

/** WCAG 2.1 AA minimum contrast for normal body text and accent text controls. */
export const WCAG_AA_TEXT_RATIO = 4.5;
/** WCAG 2.1 AA minimum contrast for non-text UI components (tracks, marks, thumbs, borders). */
export const WCAG_AA_UI_RATIO = 3.0;

/** Letterbox background strictly behind video frames and poster media. */
export const VIDEO_LETTERBOX_BG = '#000000';

type BaseThemeId = Exclude<ThemePreference, 'system'>;

/**
 * Unplayed scrubber & volume track colors tuned per base theme to meet WCAG AA >= 3.0:1 against
 * `playerBackground` while leaving strong contrast for chapter marks and the played accent bar.
 */
const SCRUBBER_TRACK_BY_BASE: Record<BaseThemeId, string> = {
  light: '#8B8B91',
  sepia: '#867864',
  dark: '#606068',
  oled: '#5C5C64',
  forest: '#3D6E54',
};

/**
 * Unplayed slider track colors tuned per base theme to meet WCAG AA >= 3.0:1 against
 * `surfaceElevated` inside player modal sheets (e.g. `PlayerSpeedSheet`'s `SpeedPicker`).
 */
const SHEET_SCRUBBER_TRACK_BY_BASE: Record<BaseThemeId, string> = {
  light: '#8B8B91',
  sepia: '#837460',
  dark: '#74747D',
  oled: '#6B6B74',
  forest: '#559071',
};

/** Translucent tap-to-seek side overlay fill matching each theme's surface family. */
const TAP_SEEK_BG_BY_BASE: Record<BaseThemeId, string> = {
  light: 'rgba(255, 255, 255, 0.94)',
  sepia: 'rgba(251, 247, 238, 0.95)',
  dark: 'rgba(24, 24, 28, 0.92)',
  oled: 'rgba(18, 18, 20, 0.92)',
  forest: 'rgba(15, 42, 29, 0.94)',
};

const LIGHT_HUD_BG = 'rgba(28, 28, 30, 0.92)';
const LIGHT_HUD_TEXT = '#FFFFFF';
const DARK_HUD_BG = 'rgba(236, 236, 242, 0.94)';
const DARK_HUD_TEXT = '#111113';

const LIGHT_ZAP_BG = 'rgba(180, 83, 9, 0.13)';
const LIGHT_ZAP_BORDER = 'rgba(180, 83, 9, 0.45)';
const LIGHT_ZAP_COLOR = '#7C3504';
const DARK_ZAP_BG = 'rgba(245, 184, 65, 0.18)';
const DARK_ZAP_BORDER = 'rgba(245, 184, 65, 0.48)';
const DARK_ZAP_COLOR = '#F5B841';

const LIGHT_ACCENT_BUTTON_BORDER = 'rgba(0, 0, 0, 0.12)';
const DARK_ACCENT_BUTTON_BORDER = 'rgba(255, 255, 255, 0.22)';
const DARK_DESTRUCTIVE_TEXT = '#1A0505';
const LIGHT_DESTRUCTIVE_TEXT = '#FFFFFF';
const DARK_VOLUME_THUMB = '#FFFFFF';

export interface PlayerPalette {
  /** Base screen background (matches Episode screen `theme.colors.background`). */
  bg: string;
  /** Bottom dock and safe-area chrome background (`theme.colors.playerBackground`). */
  chromeBg: string;
  /** Top metadata header card (matches Episode screen `theme.colors.surfaceElevated`). */
  headerBg: string;
  /** Main stage background for Notes, Chapters, Queue, and Marks (`theme.colors.background`). */
  notesBg: string;
  /** Context sub-strip and tab pill bar background (`theme.colors.headerBackground`). */
  stripBg: string;
  /** Highlighted banners, active rows, active tab pills, and chip backgrounds (`theme.colors.surfaceHighlight`). */
  bannerBg: string;
  /** Hairline dividers between sections (`theme.colors.separator`). */
  divider: string;
  /** Borders on pills, chips, and floating surfaces (`theme.colors.border`). */
  border: string;

  /** Primary text and transport icon color (`theme.colors.text`). */
  text: string;
  /** Secondary text and resting utility icons (`theme.colors.textSecondary`). */
  textMuted: string;
  /** Tertiary text and low-emphasis icons (`theme.colors.textTertiary`). */
  textSubtle: string;

  /** Primary player accent ensured >= 4.5:1 against main player surfaces. */
  accent: string;
  /** Foreground text/icon color placed on solid `accent` fills. */
  accentText: string;
  /** Accent color ensured >= 4.5:1 on `bannerBg` (active chapter rows, banners, pills). */
  accentOnBanner: string;
  /** Subtle border around solid accent action pills (`SmartSkipAdOverlay`). */
  accentButtonBorder: string;

  /** Unplayed scrubber and volume slider track color (>= 3.0:1 against `chromeBg`). */
  scrubberTrack: string;
  /** Unplayed sheet slider track color (>= 3.0:1 against `headerBg` / `surfaceElevated`). */
  sheetScrubberTrack: string;
  /** Volume slider thumb tint (>= 3.0:1 against `chromeBg`). */
  volumeThumb: string;
  /** Inner chapter marker hairline color (>= 4.5:1 against cutout, >= 3.0:1 against track). */
  chapterMarkLine: string;
  /** Outer chapter marker cutout matching `chromeBg`. */
  chapterMarkCutout: string;

  /** Center HUD toast surface (inverted high-contrast pill). */
  hudBg: string;
  /** Center HUD toast foreground text. */
  hudText: string;

  /** Floating scrub chapter pill & Smart Skip undo pill background. */
  floatingPillBg: string;
  /** Floating pill border color. */
  floatingPillBorder: string;
  /** Tap-to-seek side overlay background. */
  tapSeekBg: string;
  /** Tap-to-seek primary delta text. */
  tapSeekText: string;
  /** Tap-to-seek secondary hint text (>= 4.5:1 against `tapSeekBg`). */
  tapSeekHint: string;

  /** Lightning Zap badge fill, border, and foreground color. */
  zapBg: string;
  zapBorder: string;
  zapColor: string;

  /** Foreground text color on `theme.colors.destructive`. */
  destructiveText: string;

  /** Letterbox surface strictly behind video players and poster frames. */
  videoLetterboxBg: string;
  /** Border accent around the dark play pill inside `VideoPosterStage` (always legible on black). */
  videoPosterAccent: string;
  /** Status bar foreground style matching theme luminance. */
  statusBarStyle: 'light' | 'dark';
}

interface RgbTuple {
  r: number;
  g: number;
  b: number;
}

interface RgbaTuple extends RgbTuple {
  a: number;
}

function parseHexRgba(color: string): RgbaTuple | null {
  const trimmed = color.trim();
  if (!trimmed.startsWith('#')) return null;
  const hex = trimmed.slice(1);
  if (!/^[0-9a-f]+$/i.test(hex)) return null;
  if (hex.length === 3 || hex.length === 4) {
    const r = parseInt(hex[0] + hex[0], 16);
    const g = parseInt(hex[1] + hex[1], 16);
    const b = parseInt(hex[2] + hex[2], 16);
    const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
    return { r, g, b, a };
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }
  return null;
}

function parseRgbaColor(color: string): RgbaTuple | null {
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) return parseHexRgba(trimmed);
  const match = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(
    trimmed
  );
  if (!match) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  const a = match[4] !== undefined ? Number(match[4]) : 1;
  if (
    !Number.isFinite(r) || r < 0 || r > 255 ||
    !Number.isFinite(g) || g < 0 || g > 255 ||
    !Number.isFinite(b) || b < 0 || b > 255 ||
    !Number.isFinite(a) || a < 0 || a > 1
  ) {
    return null;
  }
  return { r, g, b, a };
}

function compositeOver(color: string, underColor?: string): RgbTuple | null {
  const parsed = parseRgbaColor(color);
  if (!parsed) return null;
  if (parsed.a >= 1) return { r: parsed.r, g: parsed.g, b: parsed.b };
  if (!underColor) return null;
  const under = parseRgbaColor(underColor);
  if (!under || under.a < 1) return null;
  return {
    r: parsed.r * parsed.a + under.r * (1 - parsed.a),
    g: parsed.g * parsed.a + under.g * (1 - parsed.a),
    b: parsed.b * parsed.a + under.b * (1 - parsed.a),
  };
}

function linearChannel(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function relativeLuminance(rgb: RgbTuple): number {
  return (
    0.2126 * linearChannel(rgb.r) +
    0.7152 * linearChannel(rgb.g) +
    0.0722 * linearChannel(rgb.b)
  );
}

/**
 * Composites `foreground` over an opaque `underColor` and returns `#RRGGBB`, or `null` on invalid
 * input. Used to verify multi-layer native tints (such as Android's 26%-alpha SeekBar track over
 * our opaque underlay).
 */
export function compositeColorHex(foreground: string, underColor: string): string | null {
  const rgb = compositeOver(foreground, underColor);
  if (!rgb) return null;
  const toHex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`;
}

/**
 * Computes WCAG 2.1 contrast ratio between `foreground` and `background`.
 * Supports `#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`, and `rgb(...)`/`rgba(...)` composited over
 * an opaque `backdropHex`. Fails closed (returns `0`) on any unparseable color or translucent
 * color missing an opaque backdrop so contrast tests never pass silently on bad tokens.
 */
export function contrastRatio(
  foreground: string,
  background: string,
  backdropHex?: string
): number {
  const bgRgb = compositeOver(background, backdropHex);
  if (!bgRgb) return 0;
  const fgParsed = parseRgbaColor(foreground);
  if (!fgParsed) return 0;
  const fgRgb: RgbTuple =
    fgParsed.a >= 1
      ? { r: fgParsed.r, g: fgParsed.g, b: fgParsed.b }
      : {
          r: fgParsed.r * fgParsed.a + bgRgb.r * (1 - fgParsed.a),
          g: fgParsed.g * fgParsed.a + bgRgb.g * (1 - fgParsed.a),
          b: fgParsed.b * fgParsed.a + bgRgb.b * (1 - fgParsed.a),
        };
  const l1 = relativeLuminance(fgRgb);
  const l2 = relativeLuminance(bgRgb);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function pickReadableAccent(
  primary: string,
  fallback: string,
  surfaces: readonly string[],
  backdropHex?: string
): string {
  const passes = surfaces.every(
    (surface) => contrastRatio(primary, surface, backdropHex) >= WCAG_AA_TEXT_RATIO
  );
  return passes ? primary : fallback;
}

const RESOLVED_PLAYER_PALETTE_CACHE = new Map<string, PlayerPalette>();

/**
 * Derives a memoized, WCAG-AA-verified full-player palette from a resolved `PineTheme`.
 * Cached per `${baseId}:${accentId}` so style memoization only recomputes on theme changes.
 */
export function resolvePlayerPalette(theme: PineTheme): PlayerPalette {
  const cacheKey = `${theme.baseId}:${theme.accentId}`;
  const cached = RESOLVED_PLAYER_PALETTE_CACHE.get(cacheKey);
  if (cached) return cached;

  const c = theme.colors;
  const fallbackAccent = theme.isDark ? c.badgeText : c.accentPressed;
  const mainSurfaces = [c.background, c.playerBackground, c.surfaceElevated, c.headerBackground];
  const accent = pickReadableAccent(c.accent, fallbackAccent, mainSurfaces);
  const accentOnBanner = pickReadableAccent(accent, fallbackAccent, [c.surfaceHighlight]);
  const tapSeekBg = TAP_SEEK_BG_BY_BASE[theme.baseId];
  const tapSeekHint = pickReadableAccent(accent, fallbackAccent, [tapSeekBg], c.background);
  const destructiveText =
    contrastRatio(LIGHT_DESTRUCTIVE_TEXT, c.destructive) >= WCAG_AA_TEXT_RATIO
      ? LIGHT_DESTRUCTIVE_TEXT
      : DARK_DESTRUCTIVE_TEXT;

  const palette: PlayerPalette = Object.freeze({
    bg: c.background,
    chromeBg: c.playerBackground,
    headerBg: c.surfaceElevated,
    notesBg: c.background,
    stripBg: c.headerBackground,
    bannerBg: c.surfaceHighlight,
    divider: c.separator,
    border: c.border,
    text: c.text,
    textMuted: c.textSecondary,
    textSubtle: c.textTertiary,
    accent,
    accentText: c.accentText,
    accentOnBanner,
    accentButtonBorder: theme.isDark ? DARK_ACCENT_BUTTON_BORDER : LIGHT_ACCENT_BUTTON_BORDER,
    scrubberTrack: SCRUBBER_TRACK_BY_BASE[theme.baseId],
    sheetScrubberTrack: SHEET_SCRUBBER_TRACK_BY_BASE[theme.baseId],
    volumeThumb: theme.isDark ? DARK_VOLUME_THUMB : accent,
    chapterMarkLine: c.text,
    chapterMarkCutout: c.playerBackground,
    hudBg: theme.isDark ? DARK_HUD_BG : LIGHT_HUD_BG,
    hudText: theme.isDark ? DARK_HUD_TEXT : LIGHT_HUD_TEXT,
    floatingPillBg: theme.isDark ? c.surfaceElevated : c.surface,
    floatingPillBorder: c.border,
    tapSeekBg,
    tapSeekText: c.text,
    tapSeekHint,
    zapBg: theme.isDark ? DARK_ZAP_BG : LIGHT_ZAP_BG,
    zapBorder: theme.isDark ? DARK_ZAP_BORDER : LIGHT_ZAP_BORDER,
    zapColor: theme.isDark ? DARK_ZAP_COLOR : LIGHT_ZAP_COLOR,
    destructiveText,
    videoLetterboxBg: VIDEO_LETTERBOX_BG,
    videoPosterAccent: getAccentTintOption(theme.accentId).dark.accent,
    statusBarStyle: theme.isDark ? 'light' : 'dark',
  });

  RESOLVED_PLAYER_PALETTE_CACHE.set(cacheKey, palette);
  return palette;
}
