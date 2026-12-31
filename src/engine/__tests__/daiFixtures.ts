/**
 * Synthetic DAI cuts for the alignment tests. An episode is its content blocks; each cut puts
 * its own ads between them. Content descriptors are the same in every cut (with bit noise for a
 * re-encode), ads are random per cut. The server's anchors are placed as the server does
 * (`daiAnchors.mjs`): 8.064 s from each block's start + 2 s and ending 2 s before its end, one
 * centred anchor in a block under 20.128 s, and a checkpoint every 300 s in a block of 600 s or
 * more (none within 150 s of its end). The fake decoder slices descriptors.
 */

import { DAI_ANCHOR_SPAN_SEC, DaiAnchors, parseDaiAnchors } from '../playback/daiAnchors';
import { DAI_FP_HOP_SEC, encodeFrames, encodeQuietMask } from '../playback/daiFingerprint';
import { DecodedWindow, DecodeWindow } from '../playback/daiSearch';
import type { TrackInput } from '../playback/daiTrack';

export const ANCHOR_FRAMES = 124;
/** Under this a block gets one centred anchor. */
const SHORT_BLOCK_SEC = 2 * (DAI_ANCHOR_SPAN_SEC + 2);

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const framesFor = (sec: number) => Math.round(sec / DAI_FP_HOP_SEC);

export function randomFrames(count: number, next: () => number): Uint16Array {
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i += 1) out[i] = Math.floor(next() * 65536);
  return out;
}

/** Flips each bit with probability `p` (a re-encode, another loudness). */
export function noisy(frames: Uint16Array, p: number, next: () => number): Uint16Array {
  const out = new Uint16Array(frames);
  for (let i = 0; i < out.length; i += 1) {
    for (let b = 0; b < 16; b += 1) if (next() < p) out[i] ^= 1 << b;
  }
  return out;
}

/**
 * A part of a cut: show content (`block` index into the episode), an ad of `sec` seconds, or
 * `quietSec` of master silence (dither: words that are noise, marked quiet as the decoder marks them).
 */
export type CutPart = { block: number; fromSec?: number; toSec?: number } | { adSec: number; seed?: number } | { quietSec: number };

export interface Cut {
  frames: Uint16Array;
  /** The cut's ads in its own time (ground truth). */
  ads: { startSec: number; endSec: number }[];
  /** Where each content block starts and ends in this cut (whole blocks only). */
  blocks: { startSec: number; endSec: number }[];
  durationSec: number;
  /** 1 for a quiet word (silence parts). */
  quiet?: Uint8Array;
}

/** Builds a cut from shared content (`content[block]`) and its own ads. */
export function buildCut(content: readonly Uint16Array[], parts: readonly CutPart[], next: () => number): Cut {
  const pieces: Uint16Array[] = [];
  const quietSpans: [number, number][] = [];
  const ads: Cut['ads'] = [];
  const blocks: Cut['blocks'] = [];
  let at = 0;
  for (const part of parts) {
    if ('quietSec' in part) {
      const n = framesFor(part.quietSec);
      pieces.push(randomFrames(n, next));
      quietSpans.push([at, at + n]);
      at += n;
    } else if ('adSec' in part) {
      const n = framesFor(part.adSec);
      if (n === 0) continue;
      pieces.push(randomFrames(n, part.seed === undefined ? next : rng(part.seed)));
      ads.push({ startSec: at * DAI_FP_HOP_SEC, endSec: (at + n) * DAI_FP_HOP_SEC });
      at += n;
    } else {
      const whole = content[part.block];
      const from = part.fromSec === undefined ? 0 : framesFor(part.fromSec);
      const to = part.toSec === undefined ? whole.length : framesFor(part.toSec);
      pieces.push(whole.subarray(from, to));
      blocks[part.block] = { startSec: at * DAI_FP_HOP_SEC, endSec: (at + to - from) * DAI_FP_HOP_SEC };
      at += to - from;
    }
  }
  const frames = new Uint16Array(at);
  let o = 0;
  for (const p of pieces) {
    frames.set(p, o);
    o += p.length;
  }
  // Consecutive ads are one break, as Smart Skip sees them.
  const merged: Cut['ads'] = [];
  for (const ad of ads) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.endSec - ad.startSec) < 1e-9) last.endSec = ad.endSec;
    else merged.push({ ...ad });
  }
  const quiet = new Uint8Array(at);
  for (const [from, to] of quietSpans) quiet.fill(1, from, to);
  return { frames, ads: merged, blocks, durationSec: at * DAI_FP_HOP_SEC, ...(quietSpans.length > 0 ? { quiet } : {}) };
}

export interface AnchorSpec {
  blockIndex: number;
  role: 'start' | 'end' | 'both' | 'mid';
  refSec: number;
}

/** A cut without a long block gets one checkpoint in its longest block of 40 s or more (the server's). */
const CHECKPOINT_BLOCK_SEC = 40;

/** Anchor places for blocks, as the server plans them. */
export function anchorPlan(blocks: readonly { startSec: number; endSec: number }[]): AnchorSpec[] {
  const out: AnchorSpec[] = [];
  const hasLong = blocks.some((b) => b.endSec - b.startSec >= 600);
  let longest = -1;
  blocks.forEach((b, i) => {
    const length = b.endSec - b.startSec;
    if (length >= CHECKPOINT_BLOCK_SEC && (longest < 0 || length > blocks[longest].endSec - blocks[longest].startSec)) longest = i;
  });
  blocks.forEach((b, blockIndex) => {
    const length = b.endSec - b.startSec;
    if (length < SHORT_BLOCK_SEC) {
      out.push({ blockIndex, role: 'both', refSec: b.startSec + (length - DAI_ANCHOR_SPAN_SEC) / 2 });
      return;
    }
    out.push({ blockIndex, role: 'start', refSec: b.startSec + 2 });
    if (length >= 600) {
      for (let t = b.startSec + 300; t <= b.endSec - 150; t += 300) out.push({ blockIndex, role: 'mid', refSec: t });
    } else if (!hasLong && blockIndex === longest) {
      out.push({ blockIndex, role: 'mid', refSec: (b.startSec + b.endSec - DAI_ANCHOR_SPAN_SEC) / 2 });
    }
    out.push({ blockIndex, role: 'end', refSec: b.endSec - 2 - DAI_ANCHOR_SPAN_SEC });
  });
  return out;
}

/** Edge words reach this far past their block's edge, as the server sends them (`daiAnchors.mjs`). */
const EDGE_PAST_SEC = 1;
const MAX_EDGE_WORDS = Math.ceil(15 / DAI_FP_HOP_SEC);

/**
 * An edge anchor's edge words, as the server sends them: every word from the anchor out to 1 s
 * past its block's edge (fewer at the track's ends), with their quiet mask.
 */
function edgeWordsFor(server: Pick<Cut, 'frames' | 'quiet'>, role: AnchorSpec['role'], at: number, block: { startSec: number; endSec: number }): Record<string, string> {
  const { frames } = server;
  const quiet = server.quiet ?? new Uint8Array(frames.length);
  const out: Record<string, string> = {};
  if (role === 'start' || role === 'both') {
    const reach = Math.ceil((at * DAI_FP_HOP_SEC - (block.startSec - EDGE_PAST_SEC)) / DAI_FP_HOP_SEC - 1e-9);
    const from = Math.max(0, at - Math.min(MAX_EDGE_WORDS, reach));
    out.before = encodeFrames(frames.subarray(from, at));
    out.beforeQuiet = encodeQuietMask(quiet.subarray(from, at));
  }
  if (role === 'end' || role === 'both') {
    const from = at + ANCHOR_FRAMES;
    const reach = Math.ceil((block.endSec + EDGE_PAST_SEC - from * DAI_FP_HOP_SEC) / DAI_FP_HOP_SEC - 1e-9);
    const to = Math.min(frames.length, from + Math.min(MAX_EDGE_WORDS, reach));
    out.after = encodeFrames(frames.subarray(from, to));
    out.afterQuiet = encodeQuietMask(quiet.subarray(from, to));
  }
  return out;
}

/**
 * The wire `daiAnchors` the server would send for its cut (fingerprints sliced from its track);
 * `edgeWords: false` as a server before edge words.
 */
export function wireAnchors(server: Pick<Cut, 'frames' | 'blocks' | 'quiet'>, plan = anchorPlan(server.blocks), edgeWords = true): Record<string, unknown> {
  return {
    v: 1,
    sampleRate: 8000,
    frameHopSec: 0.064,
    blocks: server.blocks.map((b) => ({ startSec: b.startSec, endSec: b.endSec })),
    anchors: plan.map((a) => {
      const at = framesFor(a.refSec);
      return {
        blockIndex: a.blockIndex,
        role: a.role,
        refSec: Math.round(at * DAI_FP_HOP_SEC * 1000) / 1000,
        fp: encodeFrames(server.frames.subarray(at, at + ANCHOR_FRAMES)),
        ...(edgeWords ? edgeWordsFor(server, a.role, at, server.blocks[a.blockIndex]) : {}),
      };
    }),
  };
}

export function anchorsFor(server: Pick<Cut, 'frames' | 'blocks' | 'quiet'>, plan?: AnchorSpec[], edgeWords = true): DaiAnchors {
  const parsed = parseDaiAnchors(wireAnchors(server, plan, edgeWords));
  if (!parsed) throw new Error('fixture anchors did not parse');
  return parsed;
}

export interface FakeDecoder {
  decode: DecodeWindow;
  calls: { startSec: number; durationSec: number; deadlineMs: number }[];
  /** Audio seconds this decoder returned. */
  decodedSec: () => number;
}

/**
 * A decoder over a cut's descriptors at one phase (a frame-level cut has no finer time): D seconds
 * give D / 0.064 - 2 descriptors, as the native one does. `onCall` runs first and may throw, or
 * return a promise that never settles (a stalled native read).
 */
export function fakeDecoder(cut: Pick<Cut, 'frames' | 'durationSec' | 'quiet'>, onCall?: (startSec: number) => void | Promise<never>): FakeDecoder {
  const calls: FakeDecoder['calls'] = [];
  let decoded = 0;
  const decode = async (startSec: number, durationSec: number, deadlineMs: number): Promise<DecodedWindow> => {
    calls.push({ startSec, durationSec, deadlineMs });
    const stall = onCall?.(startSec);
    if (stall) await stall;
    const from = Math.round(startSec / DAI_FP_HOP_SEC);
    const to = Math.min(cut.frames.length, from + Math.max(0, Math.floor(durationSec / DAI_FP_HOP_SEC + 1e-9) - 2));
    decoded += Math.max(0, to - from) * DAI_FP_HOP_SEC;
    return {
      startSec: from * DAI_FP_HOP_SEC,
      phases: [cut.frames.slice(from, Math.max(from, to))],
      ...(cut.quiet ? { quiet: [cut.quiet.slice(from, Math.max(from, to))] } : {}),
      fileDurationSec: cut.durationSec,
    };
  };
  return { decode, calls, decodedSec: () => decoded };
}

/** Shifts each window's edges inward by the safety margin where they touch show content. */
export function inward(ads: readonly { startSec: number; endSec: number }[], durationSec: number, marginSec: number) {
  return ads.map((a) => ({
    startSec: a.startSec > 0.05 ? a.startSec + marginSec : a.startSec,
    endSec: a.endSec < durationSec - 0.05 ? a.endSec - marginSec : a.endSec,
  }));
}

/** A full-track run of `local` against `ref`, re-encoded, with the other phase as noise. */
export function trackFixture(ref: Cut, local: Cut, phase = 0): TrackInput {
  const words = ref.frames;
  const quiet = ref.quiet ?? new Uint8Array(words.length);
  const good = noisy(local.frames, 0.08, rng(567));
  const other = randomFrames(good.length, rng(89));
  return {
    reference: { words, quiet, active: quiet.map(q => 1 - q), durationSec: ref.durationSec, ads: ref.ads, possibleAds: [] },
    maxDecodedSec: 4000, maxWallMs: 30000, shouldStop: () => false, now: () => 0,
    decode: async (startSec, durationSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durationSec + 1e-8) / DAI_FP_HOP_SEC) - 2;
      const phases = [0, 1].map(p => (phase === p ? good : other).slice(k, k + n));
      const mask = local.quiet?.slice(k, k + n) ?? new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: local.durationSec, phases, quiet: [mask, mask] };
    },
  };
}
