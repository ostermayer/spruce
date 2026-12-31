/**
 * Pure Smart Speed descriptions, pause-trimming preview timeline, and PCM WAV generator.
 * Zero React Native / Expo imports so 100% unit-testable in Node.
 */

import { AUDIO_MAX_SPEED, AUDIO_MIN_SPEED, SmartSpeedLevel } from '../../models/types';
import {
  computeTrimBoostRate,
  isSmartSpeedRateCapped,
  normalizeSmartSpeedLevel,
  SMART_SPEED_PROFILES,
  smartSpeedProfile,
  SmartSpeedProfile,
} from './smartSpeedProfiles';
import { formatSpeedLabel } from './speedSteps';

export type SmartSpeedPreviewMode = 'off' | SmartSpeedLevel;

export interface SmartSpeedDescription {
  id: SmartSpeedLevel;
  label: string;
  shortLabel: string;
  summary: string;
  detail: string;
}

function formatHoldSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatMultiplier(rate: number): string {
  return `${Number(rate.toFixed(2))}x`;
}

function buildDescription(
  id: SmartSpeedLevel,
  label: string,
  shortLabel: string,
  pauseKind: string,
  closing: string,
  profile: SmartSpeedProfile
): SmartSpeedDescription {
  const hold = formatHoldSeconds(profile.minSilenceHoldMs);
  const boost = formatMultiplier(profile.boostMultiplier);
  return {
    id,
    label,
    shortLabel,
    summary: `Trims ${pauseKind} (${hold}+) at ${boost}`,
    detail: `Speeds up pauses from ${hold} at ${boost}. ${closing}`,
  };
}

export const SMART_SPEED_DESCRIPTIONS: Record<SmartSpeedLevel, SmartSpeedDescription> = {
  gentle: buildDescription(
    'gentle',
    'Gentle (Natural)',
    'Gentle',
    'long pauses',
    'Normal speaking rhythm stays untouched.',
    SMART_SPEED_PROFILES.gentle
  ),
  balanced: buildDescription(
    'balanced',
    'Balanced',
    'Balanced',
    'medium & long pauses',
    'Brisker pacing without clipping voices.',
    SMART_SPEED_PROFILES.balanced
  ),
  strong: buildDescription(
    'strong',
    'Strong',
    'Strong',
    'short gaps too',
    'Tightest pacing and maximum time saved.',
    SMART_SPEED_PROFILES.strong
  ),
};

export const SMART_SPEED_LEVEL_ORDER: readonly SmartSpeedLevel[] = [
  'gentle',
  'balanced',
  'strong',
];

export interface PreviewSegment {
  kind: 'phrase' | 'pause';
  durationMs: number;
  /** Fundamental frequency in Hz for phrase bursts (unused on pauses). */
  freqHz?: number;
}

export interface SmartSpeedPreviewTimeline {
  mode: SmartSpeedPreviewMode;
  segments: PreviewSegment[];
  totalDurationMs: number;
  phraseDurationMs: number;
  pauseDurationMs: number;
  savedVsOffMs: number;
}

// 4 warm cadence bursts separated by a long (1.9s), medium (0.9s), and short (0.46s) pause.
const BASE_SEGMENTS: readonly PreviewSegment[] = [
  { kind: 'phrase', durationMs: 380, freqHz: 293.66 }, // D4
  { kind: 'pause', durationMs: 1900 },
  { kind: 'phrase', durationMs: 340, freqHz: 329.63 }, // E4
  { kind: 'pause', durationMs: 900 },
  { kind: 'phrase', durationMs: 340, freqHz: 392.0 }, // G4
  { kind: 'pause', durationMs: 460 },
  { kind: 'phrase', durationMs: 380, freqHz: 329.63 }, // E4
];

const BASE_PAUSE_TOTAL_MS = BASE_SEGMENTS.reduce(
  (sum, seg) => sum + (seg.kind === 'pause' ? seg.durationMs : 0),
  0
);

function safePreviewBaseRate(baseRate: number): number {
  const safe = Number.isFinite(baseRate) && baseRate > 0 ? baseRate : 1.0;
  const clamped = Math.min(AUDIO_MAX_SPEED, Math.max(AUDIO_MIN_SPEED, safe));
  return Math.round(clamped * 20) / 20;
}

/**
 * Effective duration of a pause after applying the real `SMART_SPEED_PROFILES` curve at `baseRate`.
 * At `baseRate > 1.0`, `computeTrimBoostRate` accounts for the `maxBoostRate` ceiling so the
 * preview reflects the real relative boost available at that playback speed.
 */
export function trimmedPauseDurationMs(
  pauseMs: number,
  mode: SmartSpeedPreviewMode,
  baseRate = 1.0
): number {
  if (pauseMs <= 0 || mode === 'off') return Math.max(0, Math.round(pauseMs));
  const normalized = normalizeSmartSpeedLevel(mode);
  const profile = smartSpeedProfile(normalized);
  if (pauseMs <= profile.minSilenceHoldMs) return Math.round(pauseMs);
  const safeBase = safePreviewBaseRate(baseRate);
  if (isSmartSpeedRateCapped(safeBase, normalized)) return Math.round(pauseMs);
  const effectiveMultiplier = computeTrimBoostRate(safeBase, normalized) / safeBase;
  if (effectiveMultiplier <= 1) return Math.round(pauseMs);
  const trimmedTail = (pauseMs - profile.minSilenceHoldMs) / effectiveMultiplier;
  return Math.round(profile.minSilenceHoldMs + trimmedTail);
}

/** Builds the deterministic phrase/pause timeline for any preview mode and playback speed. */
export function buildSmartSpeedPreviewTimeline(
  mode: SmartSpeedPreviewMode,
  baseRate = 1.0
): SmartSpeedPreviewTimeline {
  const segments: PreviewSegment[] = BASE_SEGMENTS.map((seg) =>
    seg.kind === 'pause'
      ? { kind: 'pause', durationMs: trimmedPauseDurationMs(seg.durationMs, mode, baseRate) }
      : { ...seg }
  );
  let phraseDurationMs = 0;
  let pauseDurationMs = 0;
  for (const seg of segments) {
    if (seg.kind === 'phrase') phraseDurationMs += seg.durationMs;
    else pauseDurationMs += seg.durationMs;
  }
  return {
    mode,
    segments,
    totalDurationMs: phraseDurationMs + pauseDurationMs,
    phraseDurationMs,
    pauseDurationMs,
    savedVsOffMs: Math.max(0, BASE_PAUSE_TOTAL_MS - pauseDurationMs),
  };
}

/** Plain-English note when `baseRate` leaves no headroom below `maxBoostRate`, else `null`. */
export function smartSpeedCappedNotice(
  baseRate: number,
  level: SmartSpeedLevel = 'gentle'
): string | null {
  const normalized = normalizeSmartSpeedLevel(level);
  const safeBase = safePreviewBaseRate(baseRate);
  if (!isSmartSpeedRateCapped(safeBase, normalized)) return null;
  const maxRate = smartSpeedProfile(normalized).maxBoostRate;
  const maxLabel = formatSpeedLabel(maxRate);
  const speedLabel = formatSpeedLabel(safeBase);
  if (safeBase >= maxRate) {
    return `Smart Speed can't boost pauses at ${speedLabel} (${maxLabel} audio ceiling).`;
  }
  return `Smart Speed needs more headroom below the ${maxLabel} audio ceiling to boost pauses at ${speedLabel}.`;
}

/** Formats a preview duration like "4.7s" for compact comparison chips. */
export function formatPreviewSeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

/** Profile-derived cache filename stem so profile tuning automatically invalidates old WAVs. */
export function previewCacheKey(mode: SmartSpeedPreviewMode, baseRate = 1.0): string {
  const safeBase = safePreviewBaseRate(baseRate);
  const rateSuffix = safeBase === 1.0 ? '' : `-r${Math.round(safeBase * 100)}`;
  if (mode === 'off') return `off${rateSuffix}-v2`;
  const normalized = normalizeSmartSpeedLevel(mode);
  const p = smartSpeedProfile(normalized);
  return `${normalized}-${p.minSilenceHoldMs}-${Math.round(p.boostMultiplier * 100)}${rateSuffix}-v2`;
}

const SAMPLE_RATE = 22050;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SAMPLE = BITS_PER_SAMPLE / 8;
const WAV_HEADER_BYTES = 44;
const PEAK_AMPLITUDE = 0.28;
const FADE_MS = 28;

function segmentSampleCount(durationMs: number): number {
  return Math.round((durationMs / 1000) * SAMPLE_RATE);
}

/** Exact WAV byte length for cache integrity checks. */
export function expectedPreviewWavBytes(mode: SmartSpeedPreviewMode, baseRate = 1.0): number {
  const timeline = buildSmartSpeedPreviewTimeline(mode, baseRate);
  const totalSamples = timeline.segments.reduce(
    (sum, seg) => sum + segmentSampleCount(seg.durationMs),
    0
  );
  return WAV_HEADER_BYTES + totalSamples * BYTES_PER_SAMPLE;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Generates a compact 16-bit mono PCM WAV demonstrating pacing with trimmed pauses.
 * Phrase bursts use warm harmonic envelopes and stay identical across modes;
 * only the silent gaps between phrases shrink per `SMART_SPEED_PROFILES`.
 */
export function synthesizeSmartSpeedPreviewWav(
  mode: SmartSpeedPreviewMode,
  baseRate = 1.0
): Uint8Array {
  const timeline = buildSmartSpeedPreviewTimeline(mode, baseRate);
  const segmentCounts = timeline.segments.map((seg) => segmentSampleCount(seg.durationMs));
  const totalSamples = segmentCounts.reduce((sum, n) => sum + n, 0);
  const dataBytes = totalSamples * BYTES_PER_SAMPLE;
  const buf = new ArrayBuffer(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(buf);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, CHANNELS, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE, true);
  view.setUint16(32, CHANNELS * BYTES_PER_SAMPLE, true);
  view.setUint16(34, BITS_PER_SAMPLE, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  let sampleOffset = 0;
  const fadeSamples = Math.round((FADE_MS / 1000) * SAMPLE_RATE);

  for (let sIdx = 0; sIdx < timeline.segments.length; sIdx++) {
    const seg = timeline.segments[sIdx];
    const segSamples = segmentCounts[sIdx];
    if (seg.kind === 'phrase' && seg.freqHz) {
      const f = seg.freqHz;
      for (let i = 0; i < segSamples; i++) {
        const t = i / SAMPLE_RATE;
        // Soft attack, gentle natural decay, clean fade-out (zero clicks)
        const attack = i < fadeSamples ? i / fadeSamples : 1;
        const release = i > segSamples - fadeSamples ? (segSamples - i) / fadeSamples : 1;
        const decay = Math.exp(-t * 2.2);
        const env = attack * release * (0.45 + 0.55 * decay);
        const wave =
          0.65 * Math.sin(2 * Math.PI * f * t) +
          0.25 * Math.sin(2 * Math.PI * f * 2 * t) +
          0.1 * Math.sin(2 * Math.PI * f * 3 * t);
        const sample = Math.max(-1, Math.min(1, wave * env * PEAK_AMPLITUDE));
        view.setInt16(
          WAV_HEADER_BYTES + (sampleOffset + i) * BYTES_PER_SAMPLE,
          Math.round(sample * 32767),
          true
        );
      }
    }
    sampleOffset += segSamples;
  }

  return new Uint8Array(buf);
}
