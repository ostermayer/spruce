/**
 * The server's `daiAnchors` (lookup with `includeAnchors: true`, ADR-049): the content blocks of
 * its cut (the parts between its ads) and up to 24 fingerprints at their edges. Read strictly:
 * a payload of another shape is ignored, so Smart Skip keeps the 1.0.3 length rule.
 *
 * `{ v: 1, sampleRate: 8000, frameHopSec: 0.064, blocks: [{ startSec, endSec }],
 *    anchors: [{ blockIndex, role, refSec, fp, before?, beforeQuiet?, after?, afterQuiet? }] }`; `fp` is little-endian uint16
 * base64 (canonical, as the server writes it), and `refSec` is the server-file time of the
 * anchor's first descriptor. Every stretch of show is a block, however short; one without anchors
 * is listed all the same. Edge words: a `start` or `both` anchor carries `before`, the words that
 * end where it starts, an `end` or `both` anchor `after`, those that start where it ends, each
 * from the anchor to 1 s past its block's edge (1 to 235; `daiEdges.ts` finds the true splice with
 * them); a `mid` anchor carries neither. Each may come with its quiet mask (`beforeQuiet`,
 * `afterQuiet`: one bit a word, least significant first, as the native windows send theirs): the
 * server's own silence, so the device treats a quiet word as neutral only where both cuts are
 * quiet (final check, Carbon F1). A record stored before the masks has none: no word is neutral.
 */

import {
  DAI_FP_FRAME_SIZE,
  DAI_FP_HOP_SEC,
  DAI_FP_HOP_SIZE,
  DAI_FP_SAMPLE_RATE,
  DAI_FP_VERSION,
  decodeFrames,
  decodeQuietMask,
  encodeFrames,
  encodeQuietMask,
} from './daiFingerprint';

export const DAI_MAX_ANCHORS = 24;
/** A final holds at most 12 ads. */
export const DAI_MAX_BLOCKS = 13;
/** An anchor is 124 descriptors: 8.064 s of audio from `refSec`. */
export const DAI_ANCHOR_WORDS = 124;
export const DAI_ANCHOR_SPAN_SEC = (DAI_ANCHOR_WORDS * DAI_FP_HOP_SIZE + DAI_FP_FRAME_SIZE) / DAI_FP_SAMPLE_RATE;
/**
 * At most this many edge words on each side: a 12 s nudge, the 2 s inset and 1 s past the edge
 * (15 s; the server sends every word from the anchor to 1 s past its block's edge).
 */
export const DAI_EDGE_WORDS = Math.ceil(15 / DAI_FP_HOP_SEC);
const EPSILON = 1e-6;

export type DaiAnchorRole = 'start' | 'end' | 'both' | 'mid';

export interface DaiBlock {
  startSec: number;
  endSec: number;
}

export interface DaiAnchor {
  blockIndex: number;
  role: DaiAnchorRole;
  refSec: number;
  frames: Uint16Array;
  /** The server's words just before the anchor, in time order (`start` and `both`). */
  before?: Uint16Array;
  /** 1 for each of `before` the server marked quiet. */
  beforeQuiet?: Uint8Array;
  /** The server's words just after the anchor, in time order (`end` and `both`). */
  after?: Uint16Array;
  /** 1 for each of `after` the server marked quiet. */
  afterQuiet?: Uint8Array;
}

export interface DaiAnchors {
  /** Names this exact payload: a result aligned to other anchors is aligned again. */
  id: string;
  blocks: DaiBlock[];
  /** In time order. */
  anchors: DaiAnchor[];
}

const ROLES: ReadonlySet<string> = new Set(['start', 'end', 'both', 'mid']);
const HAS_BEFORE: ReadonlySet<string> = new Set(['start', 'both']);
const HAS_AFTER: ReadonlySet<string> = new Set(['end', 'both']);

type Fields = Record<string, unknown>;

const isFields = (raw: unknown): raw is Fields => typeof raw === 'object' && raw !== null && !Array.isArray(raw);
const finite = (raw: unknown): raw is number => typeof raw === 'number' && Number.isFinite(raw);

function parseBlocks(raw: unknown): DaiBlock[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > DAI_MAX_BLOCKS) return null;
  const blocks: DaiBlock[] = [];
  for (const item of raw) {
    if (!isFields(item) || !finite(item.startSec) || !finite(item.endSec)) return null;
    // Blocks never touch: an ad slot lies between each two.
    const previous = blocks[blocks.length - 1];
    if (item.startSec < 0 || (previous && item.startSec <= previous.endSec) || item.endSec <= item.startSec) return null;
    blocks.push({ startSec: item.startSec, endSec: item.endSec });
  }
  return blocks;
}

/** Words in canonical base64 (exactly as the server encodes them), `min` to `max` of them, or null. */
function wordsOf(text: unknown, min: number, max: number): Uint16Array | null {
  if (typeof text !== 'string') return null;
  const words = decodeFrames(text);
  return words && words.length >= min && words.length <= max && encodeFrames(words) === text ? words : null;
}

type EdgeWords = Pick<DaiAnchor, 'before' | 'beforeQuiet' | 'after' | 'afterQuiet'>;

/** A quiet mask of exactly `count` words in canonical form (as the server encodes it), or null. */
function maskOf(text: unknown, count: number): Uint8Array | null {
  if (typeof text !== 'string') return null;
  const mask = decodeQuietMask(text, count);
  return mask && encodeQuietMask(mask) === text ? mask : null;
}

/**
 * An anchor's edge words where its role has them (optional), never where it has not, each with
 * its quiet mask when it has one (never without its words); null when malformed.
 */
function edgeWordsOf(raw: Fields): EdgeWords | null {
  const out: EdgeWords = {};
  for (const [key, maskKey, roles] of [['before', 'beforeQuiet', HAS_BEFORE], ['after', 'afterQuiet', HAS_AFTER]] as const) {
    if (raw[key] === undefined) {
      if (raw[maskKey] !== undefined) return null;
      continue;
    }
    const words = roles.has(raw.role as string) ? wordsOf(raw[key], 1, DAI_EDGE_WORDS) : null;
    if (!words) return null;
    out[key] = words;
    if (raw[maskKey] === undefined) continue;
    const mask = maskOf(raw[maskKey], words.length);
    if (!mask) return null;
    out[maskKey] = mask;
  }
  return out;
}

/** One anchor, whole inside its block, or null. */
function parseAnchor(raw: unknown, blocks: readonly DaiBlock[]): DaiAnchor | null {
  if (!isFields(raw) || typeof raw.role !== 'string' || !ROLES.has(raw.role)) return null;
  const { blockIndex, refSec } = raw;
  if (!Number.isInteger(blockIndex) || !finite(refSec)) return null;
  const block = blocks[blockIndex as number];
  const frames = wordsOf(raw.fp, DAI_ANCHOR_WORDS, DAI_ANCHOR_WORDS);
  const edges = edgeWordsOf(raw);
  if (!block || !frames || !edges) return null;
  if (refSec < block.startSec || refSec + DAI_ANCHOR_SPAN_SEC > block.endSec + EPSILON) return null;
  return { blockIndex: blockIndex as number, role: raw.role as DaiAnchorRole, refSec, frames, ...edges };
}

/** FNV-1a over the blocks and fingerprints, two lanes: enough to tell one final's anchors from another's. */
function payloadId(blocks: readonly DaiBlock[], anchors: readonly Fields[]): string {
  const anchorText = anchors.map((a) => `${a.refSec}:${a.fp}:${a.before ?? ''}:${a.beforeQuiet ?? ''}:${a.after ?? ''}:${a.afterQuiet ?? ''}`).join(',');
  const text = blocks.map((b) => `${b.startSec}-${b.endSec}`).join(',') + '|' + anchorText;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/**
 * The lookup's `daiAnchors`, or null unless every part holds (as the server checks it): version 1,
 * 8 kHz, 0.064 s; 1 to 13 ordered blocks that never touch; 1 to 24 anchors in time order, each
 * whole inside its block, with exactly 124 descriptors and edge words only where its role has
 * them (1 to 47). A damaged payload is no payload: the 1.0.3 rule applies.
 */
export function parseDaiAnchors(raw: unknown): DaiAnchors | null {
  if (!isFields(raw) || raw.v !== DAI_FP_VERSION || raw.sampleRate !== DAI_FP_SAMPLE_RATE || raw.frameHopSec !== DAI_FP_HOP_SEC) return null;
  const blocks = parseBlocks(raw.blocks);
  if (!blocks || !Array.isArray(raw.anchors) || raw.anchors.length === 0 || raw.anchors.length > DAI_MAX_ANCHORS) return null;
  const anchors: DaiAnchor[] = [];
  for (const item of raw.anchors) {
    const anchor = parseAnchor(item, blocks);
    const previous = anchors[anchors.length - 1];
    if (!anchor || (previous && anchor.refSec <= previous.refSec)) return null;
    anchors.push(anchor);
  }
  return { id: payloadId(blocks, raw.anchors as Fields[]), blocks, anchors };
}
