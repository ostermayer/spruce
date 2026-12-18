/**
 * Pure Revision 2 descriptor validators (`daiTrack` and `adLibrary`) with zero circular
 * dependency on `notesModel.ts`.
 */

import { DAI_ANCHOR_WORDS } from './daiAnchors';
import { DAI_FP_HOP_SIZE, DAI_FP_SAMPLE_RATE } from './daiFingerprint';

export const DAI_TRACK_VERSION = 1;
export const DAI_TRACK_HEADER_BYTES = 80;
export const DAI_TRACK_MAX_SEC = 5 * 3600;
export const DAI_TRACK_MAX_SAMPLES = DAI_TRACK_MAX_SEC * DAI_FP_SAMPLE_RATE;
export const DAI_TRACK_MAX_WORDS = Math.ceil(DAI_TRACK_MAX_SEC / (DAI_FP_HOP_SIZE / DAI_FP_SAMPLE_RATE));
export const DAI_TRACK_MAX_BYTES = 700_000;

export const DAI_AD_LIBRARY_VERSION = 1;
export const DAI_AD_LIBRARY_HEADER_BYTES = 48;
export const DAI_AD_LIBRARY_MAX_SPOTS = 64;
export const DAI_AD_LIBRARY_MAX_BYTES = 131_072;

const HEX64_RE = /^[0-9a-f]{64}$/;

export interface DaiTrackDescriptor {
  v: 1;
  sha256: string;
  words: number;
  bytes: number;
  timelineDigest: string;
}

export interface DaiAdLibraryDescriptor {
  v: 1;
  bucketId: string;
  sha256: string;
  spots: number;
  bytes: number;
}

export function expectedDaiTrackBytes(wordCount: number): number {
  return DAI_TRACK_HEADER_BYTES + wordCount * 2 + 2 * Math.ceil(wordCount / 8);
}

/** Validates a lookup/stored `daiTrack` descriptor, returning null if malformed. */
export function parseDaiTrackDescriptor(raw: unknown): DaiTrackDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== DAI_TRACK_VERSION) return null;
  if (typeof r.sha256 !== 'string' || !HEX64_RE.test(r.sha256)) return null;
  if (typeof r.timelineDigest !== 'string' || !HEX64_RE.test(r.timelineDigest)) return null;
  if (
    typeof r.words !== 'number' ||
    !Number.isInteger(r.words) ||
    r.words < DAI_ANCHOR_WORDS ||
    r.words > DAI_TRACK_MAX_WORDS
  ) {
    return null;
  }
  const expectedBytes = expectedDaiTrackBytes(r.words);
  if (typeof r.bytes !== 'number' || r.bytes !== expectedBytes || r.bytes > DAI_TRACK_MAX_BYTES) return null;
  return {
    v: 1,
    sha256: r.sha256,
    words: r.words,
    bytes: r.bytes,
    timelineDigest: r.timelineDigest,
  };
}

/** Validates a lookup `adLibrary` descriptor (Tier B), returning null if malformed. */
export function parseDaiAdLibraryDescriptor(raw: unknown): DaiAdLibraryDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== DAI_AD_LIBRARY_VERSION) return null;
  if (typeof r.bucketId !== 'string' || !HEX64_RE.test(r.bucketId)) return null;
  if (typeof r.sha256 !== 'string' || !HEX64_RE.test(r.sha256)) return null;
  if (
    typeof r.spots !== 'number' ||
    !Number.isInteger(r.spots) ||
    r.spots < 0 ||
    r.spots > DAI_AD_LIBRARY_MAX_SPOTS
  ) {
    return null;
  }
  if (
    typeof r.bytes !== 'number' ||
    !Number.isInteger(r.bytes) ||
    r.bytes < DAI_AD_LIBRARY_HEADER_BYTES ||
    r.bytes > DAI_AD_LIBRARY_MAX_BYTES
  ) {
    return null;
  }
  return {
    v: 1,
    bucketId: r.bucketId,
    sha256: r.sha256,
    spots: r.spots,
    bytes: r.bytes,
  };
}
