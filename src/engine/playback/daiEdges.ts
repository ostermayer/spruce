/**
 * Block edges in the listener's file (ADR-049). A block starts where its start anchor (or `both`)
 * was found less the show between the server's edge and that anchor, and ends likewise. The
 * server's edges are whole-second ad times, so each edge anchor carries its edge words (`before`
 * a start, `after` an end): every word from the anchor out to 1 s past the block's edge. From the
 * matched anchor the listener's words are compared outward, word by word; where the copy stops
 * agreeing is the true splice, to about a word (64 ms) or a stitcher's fade, and the ad ends half a
 * second short of it. A word quiet in both cuts (master silence, dither: its bits are noise)
 * neither agrees nor disagrees, so silence next to a splice counts with the show and never makes
 * an edge unsure (the real-cuts gate: -102 dB silence around Omny/Triton breaks). Silence in the
 * listener's cut alone, where the server has show (an ad's padding), counts as it reads: it never
 * stands in for the server's show (final check, Carbon F1).
 *
 * Sure edges: the copy stops agreeing within 0.6 s of the server's edge (its whole-second rounding
 * and the words' timing), or agrees to the far end, 1 s past the server's edge: show runs at least
 * to the far end (often the same ad as the server's), so the ad ends half a second short of it. Unsure
 * edges (the Skip Ad button only, and never past the server's edge into its block): the copy stops
 * agreeing with more of the server's show still to go (a second insertion, an edited opening), the
 * words do not reach past the server's edge, the listener's words could not all be read (the
 * decode budget, a short window), or the anchor has no edge words (review round 2, Astra F4-F6,
 * Neon F2, Carbon F3). Missing evidence never makes an edge surer.
 */

import { DaiAnchors, DAI_ANCHOR_SPAN_SEC } from './daiAnchors';
import { DAI_EDGE_SAFETY_SEC, Found, isEndEdge, isStartEdge, shift } from './daiAds';
import { DAI_FP_BITS_PER_FRAME, DAI_FP_HOP_SEC, DAI_MATCH_MAX_BER, wordErrors } from './daiFingerprint';
import type { EdgeRuns } from './daiWindows';

/**
 * How far inside a splice found by edge words the ad ends: the estimate is within a few words, but
 * a stitcher's fade at the splice changes the show's last or first 0.3-0.45 s in one cut, so the
 * copy stops agreeing that much early (the real-cuts gate, Amperwave and Megaphone).
 */
export const DAI_SPLICE_MARGIN_SEC = 0.5;
/**
 * Server show the splice may leave out next to its edge: the edge's whole-second rounding (0.5 s)
 * and two words of timing. More is show the listener lacks there: the edge is in doubt.
 */
export const DAI_EDGE_DOUBT_SEC = 0.6;
/** Agreement that stops this close to the far end of the edge words reached it (its last word may be noisy). */
const FAR_END_WORDS = 1;
/** Words that end at the track's own start or end still count as reaching it. */
const REACH_TOLERANCE_SEC = 2 * DAI_FP_HOP_SEC;
const RANDOM_BER = 0.5;
const EPSILON = 1e-6;
/**
 * Words next to a quiet stretch count as quiet too: a word spans three hops, and one that straddles
 * a silence's edge compares part noise, part sound (the gate: Omny/Triton show edges).
 */
const QUIET_REACH_WORDS = 2;

/** Where a block starts or ends locally, how far inside it an ad stops, and whether it is sure. */
export interface Edge {
  sec: number;
  marginSec: number;
  sure: boolean;
}

export interface BlockEdges {
  start?: Edge;
  end?: Edge;
}

/** What the edges read from the listener's file (the window search). */
export interface EdgeReader {
  edgeRuns(anchor: Uint16Array, anchorSec: number, before: number, after: number): Promise<EdgeRuns | null>;
  fileDurationSec(): number;
}

/**
 * How many words, from the anchor outward, the listener's copy agrees with the server's: the change
 * point where agreeing words (bit errors near the anchor's own) give way to unrelated ones (half
 * the bits). A word quiet in both cuts (`localQuiet`, `serverQuiet`) scores nothing either way;
 * without the server's mask no word does. Both runs (and masks) are ordered outward; ties keep
 * the longer agreement (so quiet words next to the agreement join it).
 */
export function agreedWords(server: Uint16Array, local: Uint16Array, anchorBer: number, localQuiet?: Uint8Array, serverQuiet?: Uint8Array): number {
  const threshold = (DAI_FP_BITS_PER_FRAME * (Math.min(anchorBer, DAI_MATCH_MAX_BER) + RANDOM_BER)) / 2;
  const count = Math.min(server.length, local.length);
  const listenerSilent = widened(localQuiet, count);
  const serverSilent = widened(serverQuiet, count);
  let score = 0;
  let best = 0;
  let agreed = 0;
  for (let j = 0; j < count; j += 1) {
    if (!(listenerSilent[j] && serverSilent[j])) score += threshold - wordErrors(server[j], local[j]);
    if (score >= best) {
      best = score;
      agreed = j + 1;
    }
  }
  return agreed;
}

const reversed = <T extends Uint16Array | Uint8Array>(words: T): T => words.slice().reverse() as T;
const reversedMask = (mask: Uint8Array | undefined) => (mask ? reversed(mask) : undefined);

/** The quiet mask with QUIET_REACH_WORDS more on each side of every quiet stretch. */
function widened(quiet: Uint8Array | undefined, count: number): Uint8Array {
  const out = new Uint8Array(count);
  if (!quiet) return out;
  for (let j = 0; j < count; j += 1) {
    if (!quiet[j]) continue;
    out.fill(1, Math.max(0, j - QUIET_REACH_WORDS), Math.min(count, j + QUIET_REACH_WORDS + 1));
  }
  return out;
}

/** One side of a block edge, in the listener's time: `outward` -1 for a start (earlier), +1 for an end. */
interface Side {
  outward: -1 | 1;
  /** The server's edge moved by the anchor's shift. */
  serverEdgeSec: number;
  /** Where the edge words end, outward. */
  farEndSec: number;
  /** Where the copy stops agreeing. */
  spliceSec: number;
  agreed: number;
  total: number;
  /** Server show between its edge and the anchor. */
  insetSec: number;
}

/** An edge in doubt: the server's edge or the splice, whichever is nearer the ad, 1 s inside. */
function doubtful(side: Side): Edge {
  const inner = side.outward < 0 ? Math.min(side.spliceSec, side.serverEdgeSec) : Math.max(side.spliceSec, side.serverEdgeSec);
  return { sec: inner, marginSec: DAI_EDGE_SAFETY_SEC, sure: false };
}

function edgeFrom(side: Side): Edge {
  if (side.agreed >= side.total - FAR_END_WORDS) {
    // Agreement to the far end: show runs at least there; sure when that is past the server's edge.
    const past = side.outward * (side.farEndSec - side.serverEdgeSec) >= -REACH_TOLERANCE_SEC;
    return past ? { sec: side.farEndSec, marginSec: DAI_SPLICE_MARGIN_SEC, sure: true } : doubtful({ ...side, spliceSec: side.farEndSec });
  }
  const leftOutSec = side.insetSec - side.agreed * DAI_FP_HOP_SEC;
  return leftOutSec <= DAI_EDGE_DOUBT_SEC + EPSILON ? { sec: side.spliceSec, marginSec: DAI_SPLICE_MARGIN_SEC, sure: true } : doubtful(side);
}

/** The server's edge, unverified (no edge words, or the listener's could not be read): in doubt. */
const unverified = (serverEdgeSec: number): Edge => ({ sec: serverEdgeSec, marginSec: DAI_EDGE_SAFETY_SEC, sure: false });

async function startEdge(found: Found, blockStartSec: number, reader: EdgeReader): Promise<Edge> {
  const serverEdgeSec = blockStartSec + shift(found);
  const before = found.anchor.before;
  if (!before) return unverified(serverEdgeSec);
  // Words before the anchor that lie inside the file (fewer only at the file's start).
  const reach = Math.min(before.length, Math.floor(found.localSec / DAI_FP_HOP_SEC + EPSILON));
  const runs = reach > 0 ? await reader.edgeRuns(found.anchor.frames, found.localSec, reach, 0) : undefined;
  if (reach > 0 && (!runs || runs.before.words.length < reach)) return unverified(serverEdgeSec);
  const local = runs?.before;
  const agreed = local ? agreedWords(reversed(before), reversed(local.words), found.ber, reversed(local.quiet), reversedMask(found.anchor.beforeQuiet)) : 0;
  return edgeFrom({
    outward: -1,
    serverEdgeSec,
    farEndSec: found.localSec - before.length * DAI_FP_HOP_SEC,
    spliceSec: found.localSec - agreed * DAI_FP_HOP_SEC,
    agreed: reach < before.length && agreed === reach ? before.length : agreed,
    total: before.length,
    insetSec: found.anchor.refSec - blockStartSec,
  });
}

async function endEdge(found: Found, blockEndSec: number, reader: EdgeReader): Promise<Edge> {
  const serverEdgeSec = blockEndSec + shift(found);
  const after = found.anchor.after;
  if (!after) return unverified(serverEdgeSec);
  // Word j after the anchor starts 124 + j hops after it; m agreeing words reach m hops past its end.
  const runs = await reader.edgeRuns(found.anchor.frames, found.localSec, 0, after.length);
  if (!runs) return unverified(serverEdgeSec);
  const local = runs.after;
  const anchorEndSec = found.localSec + DAI_ANCHOR_SPAN_SEC;
  // Fewer words than asked only where the file ends; anywhere else the edge cannot be checked.
  const atFileEnd = anchorEndSec + local.words.length * DAI_FP_HOP_SEC >= reader.fileDurationSec() - REACH_TOLERANCE_SEC;
  if (local.words.length < after.length && !atFileEnd) return unverified(serverEdgeSec);
  const agreed = agreedWords(after, local.words, found.ber, local.quiet, found.anchor.afterQuiet);
  return edgeFrom({
    outward: 1,
    serverEdgeSec,
    farEndSec: anchorEndSec + after.length * DAI_FP_HOP_SEC,
    spliceSec: anchorEndSec + agreed * DAI_FP_HOP_SEC,
    agreed: local.words.length < after.length && agreed === local.words.length ? after.length : agreed,
    total: after.length,
    insetSec: blockEndSec - (found.anchor.refSec + DAI_ANCHOR_SPAN_SEC),
  });
}

/** The anchors each block's edges come from: its first start anchor and last end anchor found. */
export interface EdgeAnchors {
  start?: Found;
  end?: Found;
  /** Both edges and half the checkpoints found: the block's content counts as found. */
  matched: boolean;
}

export function edgeAnchors(anchors: DaiAnchors, chain: readonly Found[]): EdgeAnchors[] {
  return anchors.blocks.map((_, index) => {
    const inBlock = chain.filter((f) => f.anchor.blockIndex === index);
    const start = inBlock.find((f) => isStartEdge(f.anchor));
    const end = [...inBlock].reverse().find((f) => isEndEdge(f.anchor));
    const mids = anchors.anchors.filter((a) => a.blockIndex === index && a.role === 'mid').length;
    const midsFound = inBlock.filter((f) => f.anchor.role === 'mid').length;
    return { start, end, matched: Boolean(start && end) && midsFound * 2 >= mids };
  });
}

/** Each block's local edges, placed at their splices. */
export async function blockEdges(anchors: DaiAnchors, picks: readonly EdgeAnchors[], reader: EdgeReader): Promise<BlockEdges[]> {
  const out: BlockEdges[] = [];
  for (const [index, pick] of picks.entries()) {
    const block = anchors.blocks[index];
    out.push({
      start: pick.start ? await startEdge(pick.start, block.startSec, reader) : undefined,
      end: pick.end ? await endEdge(pick.end, block.endSec, reader) : undefined,
    });
  }
  return out;
}
