/**
 * Block edges in the listener's file (ADR-047). A block starts where its start anchor (or `both`)
 * was found less the show between the server's edge and that anchor, and ends likewise. The
 * server's edges are whole-second ad times, so each edge anchor carries its edge words (`before`
 * a start, `after` an end: up to 47 words, 3 s, covering the 2 s inset and about 1 s past the
 * edge). From the matched anchor the listener's words are compared outward, word by word: where
 * the copy stops agreeing is the true splice, to about a word (64 ms), and the ad ends a quarter
 * second short of it. When the copy still agrees at the far end of the edge words, the splice lies
 * beyond them: the server's edge or the far end, whichever is farther out, 1 s inside (show runs at
 * least to the far end; the same ad as the server's also agrees there). When it stops agreeing with
 * more than 1 s of the server's show still to go (a second insertion, an edited opening: show may
 * sit beyond it), the edge is in doubt and the ad next to it gets the Skip Ad button only.
 */

import { DaiAnchors, DAI_ANCHOR_SPAN_SEC, DAI_ANCHOR_WORDS } from './daiAnchors';
import { DAI_EDGE_SAFETY_SEC, Found, isEndEdge, isStartEdge, shift } from './daiAds';
import { DAI_FP_BITS_PER_FRAME, DAI_FP_HOP_SEC, DAI_MATCH_MAX_BER, wordErrors } from './daiFingerprint';

/** How far inside a splice found by edge words the ad ends (its estimate is within a few words). */
export const DAI_SPLICE_MARGIN_SEC = 0.25;
/** Agreement that stops this close to the far end of the edge words reached it (its last word may be noisy). */
const FAR_END_WORDS = 1;
/** Server show the splice may leave out next to its edge: the edges are whole seconds. */
const EDGE_DOUBT_SEC = 1;
const RANDOM_BER = 0.5;
const EPSILON = 1e-6;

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

/** `count` of the listener's descriptors from `sec`, on the grid nearest it (fewer at the file's end). */
export type WordsAt = (sec: number, count: number) => Promise<Uint16Array>;

/**
 * How many words, from the anchor outward, the listener's copy agrees with the server's: the change
 * point where agreeing words (bit errors near the anchor's own) give way to unrelated ones (half
 * the bits). Both runs are ordered outward; ties keep the longer agreement.
 */
export function agreedWords(server: Uint16Array, local: Uint16Array, anchorBer: number): number {
  const threshold = (DAI_FP_BITS_PER_FRAME * (Math.min(anchorBer, DAI_MATCH_MAX_BER) + RANDOM_BER)) / 2;
  let score = 0;
  let best = 0;
  let agreed = 0;
  for (let j = 0; j < Math.min(server.length, local.length); j += 1) {
    score += threshold - wordErrors(server[j], local[j]);
    if (score >= best) {
      best = score;
      agreed = j + 1;
    }
  }
  return agreed;
}

const reversed = (words: Uint16Array) => Uint16Array.from(words).reverse();

/**
 * The edge from `agreed` of `total` edge words: at the splice, or past the far end (`beyondSec`,
 * the server's edge or the far end, whichever is farther out); `insetSec` of server show lies
 * between the server's edge and the anchor.
 */
function edgeFrom(spliceSec: number, beyondSec: number, agreed: number, total: number, insetSec: number): Edge {
  if (agreed >= total - FAR_END_WORDS) return serverEdge(beyondSec);
  return { sec: spliceSec, marginSec: DAI_SPLICE_MARGIN_SEC, sure: insetSec - agreed * DAI_FP_HOP_SEC <= EDGE_DOUBT_SEC + EPSILON };
}

/** The server's edge moved by the anchor's shift, 1 s inside: without edge words (or the words to compare). */
const serverEdge = (sec: number): Edge => ({ sec, marginSec: DAI_EDGE_SAFETY_SEC, sure: true });

async function startEdge(found: Found, blockStartSec: number, wordsAt: WordsAt): Promise<Edge> {
  const serverEdgeSec = blockStartSec + shift(found);
  const before = found.anchor.before;
  // Words before the anchor that lie inside the file (none: the anchor starts the file).
  const reach = before ? Math.min(before.length, Math.floor(found.localSec / DAI_FP_HOP_SEC + EPSILON)) : 0;
  const local = before && reach > 0 ? await wordsAt(found.localSec - reach * DAI_FP_HOP_SEC, reach) : new Uint16Array(0);
  if (!before || (reach > 0 && local.length < reach)) return serverEdge(serverEdgeSec);
  const agreed = agreedWords(reversed(before), reversed(local), found.ber);
  const insetSec = found.anchor.refSec - blockStartSec;
  const farEndSec = found.localSec - before.length * DAI_FP_HOP_SEC;
  return edgeFrom(found.localSec - agreed * DAI_FP_HOP_SEC, Math.min(serverEdgeSec, farEndSec), agreed, before.length, insetSec);
}

async function endEdge(found: Found, blockEndSec: number, wordsAt: WordsAt): Promise<Edge> {
  const serverEdgeSec = blockEndSec + shift(found);
  const after = found.anchor.after;
  // Word j after the anchor starts 124 + j hops after it; m agreeing words reach m hops past its end.
  // Fewer only at the file's end; none: nothing to compare (the file ends with the anchor).
  const local = after ? await wordsAt(found.localSec + DAI_ANCHOR_WORDS * DAI_FP_HOP_SEC, after.length) : new Uint16Array(0);
  if (!after || local.length === 0) return serverEdge(serverEdgeSec);
  const agreed = agreedWords(after, local, found.ber);
  const anchorEndSec = found.localSec + DAI_ANCHOR_SPAN_SEC;
  const insetSec = blockEndSec - (found.anchor.refSec + DAI_ANCHOR_SPAN_SEC);
  const farEndSec = anchorEndSec + after.length * DAI_FP_HOP_SEC;
  return edgeFrom(anchorEndSec + agreed * DAI_FP_HOP_SEC, Math.max(serverEdgeSec, farEndSec), agreed, after.length, insetSec);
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
export async function blockEdges(anchors: DaiAnchors, picks: readonly EdgeAnchors[], wordsAt: WordsAt): Promise<BlockEdges[]> {
  const out: BlockEdges[] = [];
  for (const [index, pick] of picks.entries()) {
    const block = anchors.blocks[index];
    out.push({
      start: pick.start ? await startEdge(pick.start, block.startSec, wordsAt) : undefined,
      end: pick.end ? await endEdge(pick.end, block.endSec, wordsAt) : undefined,
    });
  }
  return out;
}
