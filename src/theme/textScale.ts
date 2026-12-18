/**
 * Text Size: the steps a listener picks, and how a picked size scales a text style.
 * Zero React Native / Expo imports so it stays unit-testable in Node.
 *
 * The effective size of a text is its authored size x All x its area's size. The phone's own
 * text size (Dynamic Type, Android font scale) still applies on top, as React Native does.
 */

/** The sizes a stepper offers, in percent. */
export const TEXT_SIZE_STEPS: readonly number[] = [80, 90, 100, 110, 120, 135, 150, 175, 200];

export const DEFAULT_TEXT_SIZE = 100;

/** An area of the app whose text a listener can size on its own. */
export type TextArea = 'menus' | 'chapters' | 'notes' | 'transcripts';

/** `all` multiplies every area. */
export type TextSizeKey = 'all' | TextArea;

/** Percent per key. */
export type TextSizes = Record<TextSizeKey, number>;

export const TEXT_SIZE_KEYS: readonly TextSizeKey[] = [
  'all',
  'menus',
  'chapters',
  'notes',
  'transcripts',
];

export const DEFAULT_TEXT_SIZES: TextSizes = Object.freeze({
  all: DEFAULT_TEXT_SIZE,
  menus: DEFAULT_TEXT_SIZE,
  chapters: DEFAULT_TEXT_SIZE,
  notes: DEFAULT_TEXT_SIZE,
  transcripts: DEFAULT_TEXT_SIZE,
});

/** React Native's size for a text that sets none. */
export const RN_DEFAULT_FONT_SIZE = 14;

const PERCENT = 100;
const MIN_STEP = TEXT_SIZE_STEPS[0];
const MAX_STEP = TEXT_SIZE_STEPS[TEXT_SIZE_STEPS.length - 1];

/** The step closest to `value`; anything that is not a finite number is 100%. */
export function nearestTextSizeStep(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TEXT_SIZE;
  let best = DEFAULT_TEXT_SIZE;
  let bestDistance = Infinity;
  for (const step of TEXT_SIZE_STEPS) {
    const distance = Math.abs(step - value);
    if (distance < bestDistance) {
      best = step;
      bestDistance = distance;
    }
  }
  return best;
}

/** The next larger step, or the largest step at the end. */
export function nextTextSizeStep(value: number): number {
  const current = nearestTextSizeStep(value);
  return TEXT_SIZE_STEPS.find((step) => step > current) ?? MAX_STEP;
}

/** The next smaller step, or the smallest step at the end. */
export function previousTextSizeStep(value: number): number {
  const current = nearestTextSizeStep(value);
  for (let i = TEXT_SIZE_STEPS.length - 1; i >= 0; i--) {
    if (TEXT_SIZE_STEPS[i] < current) return TEXT_SIZE_STEPS[i];
  }
  return MIN_STEP;
}

export function canIncreaseTextSize(value: number): boolean {
  return nearestTextSizeStep(value) < MAX_STEP;
}

export function canDecreaseTextSize(value: number): boolean {
  return nearestTextSizeStep(value) > MIN_STEP;
}

/**
 * Saved sizes from any source (an old install, a backup, a restore): every key snapped to a
 * step; a missing or broken key is 100%.
 */
export function normalizeTextSizes(raw: unknown): TextSizes {
  const record = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out = { ...DEFAULT_TEXT_SIZES };
  for (const key of TEXT_SIZE_KEYS) out[key] = nearestTextSizeStep(record[key]);
  return out;
}

export function isDefaultTextSizes(sizes: TextSizes): boolean {
  return TEXT_SIZE_KEYS.every((key) => sizes[key] === DEFAULT_TEXT_SIZE);
}

/**
 * How much the app scales text of a key: All x the area. `all` alone is All's own factor,
 * which the All Text preview shows.
 */
export function textScaleFactor(sizes: TextSizes, key: TextSizeKey): number {
  // Whole percents multiply exactly; one division keeps 150% x 80% at exactly 1.2.
  return key === 'all' ? sizes.all / PERCENT : (sizes.all * sizes[key]) / (PERCENT * PERCENT);
}

/** "120%" for the stepper. */
export function textSizeLabel(percent: number): string {
  return `${nearestTextSizeStep(percent)}%`;
}

/** "120 percent" for VoiceOver and TalkBack. */
export function textSizeSpokenValue(percent: number): string {
  return `${nearestTextSizeStep(percent)} percent`;
}

export interface ScalableTextStyle {
  fontSize?: number;
  lineHeight?: number;
}

/**
 * The size fields to lay over a flattened text style, or null when nothing changes.
 * A text without a size gets React Native's default scaled, unless it sits inside another
 * text, whose (already scaled) size it inherits.
 */
export function scaleTextStyle(
  flat: ScalableTextStyle | null | undefined,
  factor: number,
  insideText: boolean
): ScalableTextStyle | null {
  if (factor === 1 || !(factor > 0)) return null;
  const out: ScalableTextStyle = {};
  const fontSize = flat?.fontSize;
  if (typeof fontSize === 'number') out.fontSize = fontSize * factor;
  else if (!insideText) out.fontSize = RN_DEFAULT_FONT_SIZE * factor;
  const lineHeight = flat?.lineHeight;
  if (typeof lineHeight === 'number') out.lineHeight = lineHeight * factor;
  return out.fontSize === undefined && out.lineHeight === undefined ? null : out;
}

/**
 * From this effective scale (the phone's text size x the app's), one-line labels such as a
 * settings row's title wrap instead of cutting off.
 */
export const LARGE_TEXT_SCALE = 1.35;

/** Navigation bar titles sit in a fixed-height bar: they follow Menus & Lists up to this. */
export const HEADER_TITLE_MAX_SCALE = 1.5;

export function headerTitleFontSize(baseFontSize: number, menusFactor: number): number {
  return baseFontSize * Math.min(menusFactor, HEADER_TITLE_MAX_SCALE);
}

export interface LimitedTextScale {
  /** The app's factor to apply. */
  factor: number;
  /** What to pass on to React Native as `maxFontSizeMultiplier`. */
  maxFontSizeMultiplier: number | null | undefined;
}

/**
 * Fixed-height chrome passes `maxFontSizeMultiplier` to cap how far its text may grow over
 * the authored size. Here that cap covers the app's factor and the phone's text size
 * together: the app's factor takes its share first, and the phone gets what is left.
 * Without a cap (undefined, null or 0, React Native's "no limit") nothing changes.
 */
export function limitTextScale(
  factor: number,
  maxFontSizeMultiplier: number | null | undefined
): LimitedTextScale {
  if (typeof maxFontSizeMultiplier !== 'number' || !(maxFontSizeMultiplier >= 1)) {
    return { factor, maxFontSizeMultiplier };
  }
  const applied = Math.min(factor, maxFontSizeMultiplier);
  return { factor: applied, maxFontSizeMultiplier: maxFontSizeMultiplier / applied };
}
