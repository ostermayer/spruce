/**
 * The server's `daiAnchors` (lookup with `includeAnchors: true`, ADR-047): the content blocks of
 * its cut (the parts between its ads) and up to 24 fingerprints at their edges. Read strictly:
 * a payload of another shape is ignored, so Smart Skip keeps the 1.0.3 length rule.
 *
 * `{ v: 1, sampleRate: 8000, frameHopSec: 0.064, blocks: [{ startSec, endSec }],
 *    anchors: [{ blockIndex, role, refSec, fp }] }`; `fp` is little-endian uint16 base64, and
 * `refSec` is the server-file time of the anchor's first descriptor.
 */

import { DAI_FP_FRAME_SIZE, DAI_FP_HOP_SEC, DAI_FP_HOP_SIZE, DAI_FP_SAMPLE_RATE, DAI_FP_VERSION, decodeFrames } from './daiFingerprint';

export const DAI_MAX_ANCHORS = 24;
/** A final holds at most 12 ads. */
export const DAI_MAX_BLOCKS = 13;
/** An anchor is 124 descriptors: 8.064 s of audio from `refSec`. */
export const DAI_ANCHOR_WORDS = 124;
export const DAI_ANCHOR_SPAN_SEC = (DAI_ANCHOR_WORDS * DAI_FP_HOP_SIZE + DAI_FP_FRAME_SIZE) / DAI_FP_SAMPLE_RATE;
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
}

export interface DaiAnchors {
  /** Names this exact payload: a result aligned to other anchors is aligned again. */
  id: string;
  blocks: DaiBlock[];
  /** In time order. */
  anchors: DaiAnchor[];
}

const ROLES: ReadonlySet<string> = new Set(['start', 'end', 'both', 'mid']);

type Fields = Record<string, unknown>;

const isFields = (raw: unknown): raw is Fields => typeof raw === 'object' && raw !== null && !Array.isArray(raw);
const finite = (raw: unknown): raw is number => typeof raw === 'number' && Number.isFinite(raw);

function parseBlocks(raw: unknown): DaiBlock[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > DAI_MAX_BLOCKS) return null;
  const blocks: DaiBlock[] = [];
  for (const item of raw) {
    if (!isFields(item) || !finite(item.startSec) || !finite(item.endSec)) return null;
    const previousEnd = blocks.length > 0 ? blocks[blocks.length - 1].endSec : 0;
    if (item.startSec < previousEnd || item.endSec <= item.startSec) return null;
    blocks.push({ startSec: item.startSec, endSec: item.endSec });
  }
  return blocks;
}

/** One anchor, whole inside its block, or null. */
function parseAnchor(raw: unknown, blocks: readonly DaiBlock[]): DaiAnchor | null {
  if (!isFields(raw) || typeof raw.role !== 'string' || !ROLES.has(raw.role)) return null;
  const { blockIndex, refSec } = raw;
  if (!Number.isInteger(blockIndex) || !finite(refSec) || typeof raw.fp !== 'string') return null;
  const block = blocks[blockIndex as number];
  const frames = decodeFrames(raw.fp);
  if (!block || !frames || frames.length !== DAI_ANCHOR_WORDS) return null;
  if (refSec < block.startSec || refSec + DAI_ANCHOR_SPAN_SEC > block.endSec + EPSILON) return null;
  return { blockIndex: blockIndex as number, role: raw.role as DaiAnchorRole, refSec, frames };
}

/** FNV-1a over the blocks and fingerprints, two lanes: enough to tell one final's anchors from another's. */
function payloadId(blocks: readonly DaiBlock[], anchors: readonly { refSec: number; fp: string }[]): string {
  const text = blocks.map((b) => `${b.startSec}-${b.endSec}`).join(',') + '|' + anchors.map((a) => `${a.refSec}:${a.fp}`).join(',');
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
 * 8 kHz, 0.064 s; 1 to 13 ordered blocks; 1 to 24 anchors in time order, each whole inside its
 * block, with exactly 124 descriptors. A damaged payload is no payload: the 1.0.3 rule applies.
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
  const wire = (raw.anchors as Fields[]).map((a) => ({ refSec: a.refSec as number, fp: a.fp as string }));
  return { id: payloadId(blocks, wire), blocks, anchors };
}
