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

/**
 * The step closest to `value`; past either end, the end step. Anything that is not a finite
 * number is 100%.
 */
export function nearestTextSizeStep(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TEXT_SIZE;
  // Clamped first: at 1e20 every step is the same float distance away.
  const clamped = Math.min(MAX_STEP, Math.max(MIN_STEP, value));
  let best = DEFAULT_TEXT_SIZE;
  let bestDistance = Infinity;
  for (const step of TEXT_SIZE_STEPS) {
    const distance = Math.abs(step - clamped);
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

/**
 * The sizes after a settings patch or a restore. A patch without `textSizes` (a backup from
 * before Text Size) keeps this device's sizes; any value it carries, a broken one too, is
 * snapped to steps, so cloud and file restores agree.
 */
export function patchedTextSizes(incoming: unknown, current: TextSizes): TextSizes {
  return incoming === undefined ? current : normalizeTextSizes(incoming);
}

export function isDefaultTextSizes(sizes: TextSizes): boolean {
  return TEXT_SIZE_KEYS.every((key) => sizes[key] === DEFAULT_TEXT_SIZE);
}

/** Short names for the Appearance row's summary. */
const TEXT_SIZE_SHORT_NAMES: Record<TextSizeKey, string> = {
  all: 'All',
  menus: 'Menus',
  chapters: 'Chapters',
  notes: 'Notes',
  transcripts: 'Transcripts',
};
/** More changed sizes than this read as "Custom". */
const SUMMARY_MAX_PARTS = 2;

/** The Appearance row's value: "100%", "All 120%", "All 120%, Notes 150%" or "Custom". */
export function textSizeSummary(sizes: TextSizes): string {
  const changed = TEXT_SIZE_KEYS.filter((key) => sizes[key] !== DEFAULT_TEXT_SIZE);
  if (changed.length === 0) return textSizeLabel(DEFAULT_TEXT_SIZE);
  if (changed.length > SUMMARY_MAX_PARTS) return 'Custom';
  return changed.map((key) => `${TEXT_SIZE_SHORT_NAMES[key]} ${textSizeLabel(sizes[key])}`).join(', ');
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

/**
 * Chrome is text inside fixed-size or single-row controls: navigation titles and the player's
 * rows, tab labels, pills, badges, chips, segmented controls, button labels, sheet and swipe
 * buttons. Text Size may raise it only to this scale in total, so the control keeps its
 * shape. The phone's own text size is never changed: at 100% every text is exactly as it
 * was before Text Size. Content text (lists, notes, chapters, transcripts) has no cap.
 */
export const CHROME_TEXT_MAX_SCALE = LARGE_TEXT_SCALE;

/**
 * How large chrome text ends up over its authored size: phone x All x area, but Text Size
 * raises it no further than `cap` or what the phone alone gives, whichever is larger. At
 * 100% that is exactly the phone's size.
 */
export function chromeTextScale(
  appFactor: number,
  phoneScale: number,
  cap: number = CHROME_TEXT_MAX_SCALE
): number {
  return Math.min(appFactor * phoneScale, Math.max(cap, phoneScale));
}

/** The largest factor Text Size can give any text: All and its area both at the top step. */
export const MAX_TEXT_SCALE_FACTOR = (MAX_STEP / PERCENT) * (MAX_STEP / PERCENT);

/**
 * The largest chrome scale any Text Size reaches at this phone size. Controls that must not
 * move while the sizes change (the Text Size steppers) lay out for it.
 */
export function maxChromeTextScale(phoneScale: number): number {
  return chromeTextScale(MAX_TEXT_SCALE_FACTOR, phoneScale > 0 ? phoneScale : 1);
}

/**
 * The app's part of `chromeTextScale`: the factor the app applies before React Native applies
 * the phone's size, so the product is `chromeTextScale`. Exactly 1 at 100%; never above the
 * setting's own factor. Layouts that make room for chrome grow by this part only, so at 100%
 * they are as before Text Size.
 */
export function chromeAppFactor(
  appFactor: number,
  phoneScale: number,
  cap: number = CHROME_TEXT_MAX_SCALE
): number {
  if (!(phoneScale > 0)) return Math.min(appFactor, cap);
  return Math.min(appFactor, Math.max(1, cap / phoneScale));
}

/**
 * Content text (lists, notes, chapters, transcripts, show notes) may be raised by Text Size
 * to this scale in total, phone included: past it, words no longer fit a phone's width.
 * Like chrome, it never changes what the phone's own text size gives.
 */
export const CONTENT_MAX_SCALE = 2;

/** How large content text ends up: min(phone x All x area, max(`CONTENT_MAX_SCALE`, phone)). */
export function contentTextScale(appFactor: number, phoneScale: number): number {
  return chromeTextScale(appFactor, phoneScale, CONTENT_MAX_SCALE);
}

/** The app's part of `contentTextScale`: exactly 1 at 100%. */
export function contentAppFactor(appFactor: number, phoneScale: number): number {
  return chromeAppFactor(appFactor, phoneScale, CONTENT_MAX_SCALE);
}

/**
 * Whether a navigation bar multiplies `headerTitleStyle.fontSize` by the phone's text size.
 * Android's native stack bar and React Navigation's JS `Header` do; iOS's native `Stack`
 * (`react-native-screens` `RNSScreenStackHeaderConfig`) does not.
 */
export function headerBarScalesWithPhone(platformOs: string, nativeStack: boolean): boolean {
  return !(nativeStack && platformOs === 'ios');
}

/**
 * A navigation bar title's font size, for titles the app's `Text` does not draw. When the bar
 * applies the phone's text size itself (`scalesWithPhone = true`, Android native stacks and
 * React Navigation's JS header), we return the app's part of the chrome rule at `phoneScale`.
 * When the bar ignores the phone's text size (`scalesWithPhone = false`, iOS native `<Stack>`
 * headers), we evaluate at phone scale 1 so raised Text Size scales monotonically up to
 * `base * CHROME_TEXT_MAX_SCALE` across all Dynamic Type sizes while 100% stays at `base`.
 */
export function headerTitleFontSize(
  baseFontSize: number,
  appFactor: number,
  phoneScale: number,
  scalesWithPhone = true
): number {
  return baseFontSize * chromeAppFactor(appFactor, scalesWithPhone ? phoneScale : 1);
}

/** The widest tab bar label ("Downloads") in ems, with a little room. */
export const TAB_LABEL_WIDEST_EM = 5;

/**
 * The chrome cap for tab labels: no more than where the widest label still fills its tab, so
 * Text Size never makes a label too wide for it and it need not shrink (on Android a shrink
 * has no 50% floor: `minimumFontScale` is iOS-only). Never under 1, and like every chrome cap
 * it never lowers the phone's own size.
 */
export function tabLabelMaxScale(tabWidth: number, baseFontSize: number): number {
  if (!(tabWidth > 0) || !(baseFontSize > 0)) return CHROME_TEXT_MAX_SCALE;
  const fit = tabWidth / (baseFontSize * TAB_LABEL_WIDEST_EM);
  return Math.max(1, Math.min(CHROME_TEXT_MAX_SCALE, fit));
}

export interface LimitedTextScale {
  /** The app's factor to apply. */
  factor: number;
  /** What to pass on to React Native as `maxFontSizeMultiplier`. */
  maxFontSizeMultiplier: number | null | undefined;
}

/**
 * A text with its own `maxFontSizeMultiplier` caps its whole scale there, as React Native
 * does. With Text Size on top, the total is min(app x phone, cap): the app applies all of it
 * and React Native the phone's size, uncapped (0), so a phone size under 100% is counted
 * once. Without a cap (undefined, null or 0, React Native's "no limit") nothing changes.
 */
export function limitTextScale(
  factor: number,
  maxFontSizeMultiplier: number | null | undefined,
  phoneScale = 1
): LimitedTextScale {
  if (typeof maxFontSizeMultiplier !== 'number' || !(maxFontSizeMultiplier >= 1)) {
    return { factor, maxFontSizeMultiplier };
  }
  if (!(phoneScale > 0)) {
    const applied = Math.min(factor, maxFontSizeMultiplier);
    return { factor: applied, maxFontSizeMultiplier: maxFontSizeMultiplier / applied };
  }
  const total = Math.min(factor * phoneScale, maxFontSizeMultiplier);
  return { factor: total / phoneScale, maxFontSizeMultiplier: 0 };
}
