/**
 * DAI alignment (ADR-047): finds the server cut's content blocks in the listener's downloaded
 * file by their anchors, and calls inserted ads what lies between them. Pure: the decoder and
 * the clock are injected (`daiSearch.ts`), so Node tests run every rule on a fake decoder.
 *
 * Anchors are searched in server order, each where the content so far says it can be: from the
 * last match plus the content between (content never shrinks), up to one ad slot later (360 s),
 * or within 1.5 s inside the same block (content there is contiguous; a block's first miss is
 * searched again one slot wide, for an ad inserted inside the block). Matches then form the
 * longest consistent chain; a block counts when both its edges (and half its checkpoints) are in
 * it. With at least 55% of the server's content found, the ads are what lies between matched
 * edges (`daiAds.ts`); otherwise nothing changes.
 */

import type { NoteAdSegment } from '../notes/notesModel';
import { blockEdges, contentBetween, coverageOf, derivedAds, DaiServerAds, Found, isEndEdge, isStartEdge } from './daiAds';
import { DaiAnchor, DaiAnchors, DaiBlock } from './daiAnchors';
import { createWindowSearch, DaiAlignStop, DaiFailReason, DaiSearchDeps, DaiWindowSearch } from './daiSearch';

export const DAI_ALIGN_VERSION = 1;
export const DAI_COVERAGE_MIN = 0.55;
export { DAI_EDGE_SAFETY_SEC, DAI_MAX_AUTO_AD_SEC, DAI_MIN_AD_SEC, derivedAds } from './daiAds';
export type { DaiServerAds, Found } from './daiAds';

/** How much earlier than the content says an anchor may sit (rounded server edges, decoders). */
const SLACK_SEC = 5;
/** Inside one block the place is known but for timing (decoders measured within 40 ms). */
const SAME_BLOCK_SLACK_SEC = 1.5;
const AD_SLOT_AHEAD_SEC = 360;
const MAX_SLOTS_AHEAD = 2;
/**
 * Same-block misses searched again one slot wide (an ad inserted inside a block): a block's first
 * miss only (after the shift is found again its other anchors follow; a second miss means its
 * content changed), at most this many a run.
 */
const MAX_WIDENED_SEARCHES = 2;
/** Matches before the file is taken for this cut, and misses before that which reject it. */
const CONFIRMING_MATCHES = 2;
const QUICK_REJECT_MISSES = 2;
/** How much content may seem to shrink between two matches (one hop plus decoder timing). */
const CHAIN_TOLERANCE_SEC = 1;

export type DaiAlignResult =
  | { status: 'aligned'; coverage: number; adSegments: NoteAdSegment[]; possibleAdSegments: NoteAdSegment[]; decodedSec: number; elapsedMs: number }
  | { status: 'divergent'; coverage: number; decodedSec: number; elapsedMs: number }
  | { status: 'failed'; reason: DaiFailReason; decodedSec: number; elapsedMs: number };

/**
 * Coverage still possible as anchors are missed: a block is out once every anchor of one of its
 * edges, or more than half its checkpoints, were searched and not found.
 */
class CoverageBound {
  private readonly total: number;
  private readonly left: { start: number; end: number; mids: number; midsMissed: number }[];
  private readonly out = new Set<number>();
  private possible: number;

  constructor(private readonly anchors: DaiAnchors) {
    this.total = contentBetween(anchors.blocks, 0, Infinity);
    this.possible = this.total;
    const count = (i: number, test: (a: DaiAnchor) => boolean) => anchors.anchors.filter((a) => a.blockIndex === i && test(a)).length;
    this.left = anchors.blocks.map((_, i) => ({ start: count(i, isStartEdge), end: count(i, isEndEdge), mids: count(i, (a) => a.role === 'mid'), midsMissed: 0 }));
  }

  isOut(blockIndex: number): boolean {
    return this.out.has(blockIndex);
  }

  /** Records a miss; returns the share of content that may still be found. */
  miss(anchor: DaiAnchor): number {
    const b = this.left[anchor.blockIndex];
    if (isStartEdge(anchor)) b.start -= 1;
    if (isEndEdge(anchor)) b.end -= 1;
    if (anchor.role === 'mid') b.midsMissed += 1;
    if (!this.out.has(anchor.blockIndex) && (b.start <= 0 || b.end <= 0 || b.midsMissed * 2 > b.mids)) {
      this.out.add(anchor.blockIndex);
      const block = this.anchors.blocks[anchor.blockIndex];
      this.possible -= block.endSec - block.startSec;
    }
    return this.total > 0 ? this.possible / this.total : 0;
  }
}

/** Where the content found so far puts an anchor, and how many ad slots lie before it. */
function expectedPlace(anchors: DaiAnchors, last: Found | undefined, anchor: DaiAnchor): { lower: number; slots: number } {
  if (!last) return { lower: contentBetween(anchors.blocks, 0, anchor.refSec), slots: anchor.blockIndex + 1 };
  return {
    lower: last.localSec + contentBetween(anchors.blocks, last.anchor.refSec, anchor.refSec),
    slots: anchor.blockIndex - last.anchor.blockIndex,
  };
}

/**
 * Searches every anchor, left to right, until the file cannot be this cut (`rejected`). One match alone
 * is not trusted (a show's intro jingle is in every episode): until two anchors are found, two
 * misses reject the file and only one miss is searched again wide. Misses that leave too little
 * content to reach the coverage needed reject it too.
 */
async function findAnchors(anchors: DaiAnchors, search: DaiWindowSearch): Promise<{ found: Found[]; rejected: boolean }> {
  const found: Found[] = [];
  const bound = new CoverageBound(anchors);
  const widenedBlocks = new Set<number>();
  let misses = 0;
  for (const anchor of anchors.anchors) {
    // A checkpoint of a block already out cannot change the coverage: not worth a search.
    if (anchor.role === 'mid' && bound.isOut(anchor.blockIndex)) continue;
    const confirmed = found.length >= CONFIRMING_MATCHES;
    const { lower, slots } = expectedPlace(anchors, found[found.length - 1], anchor);
    let match =
      slots === 0
        ? await search.find(anchor.frames, lower - SAME_BLOCK_SLACK_SEC, lower + SAME_BLOCK_SLACK_SEC)
        : await search.find(anchor.frames, lower - SLACK_SEC, lower + AD_SLOT_AHEAD_SEC * Math.min(slots, MAX_SLOTS_AHEAD));
    const mayWiden =
      widenedBlocks.size < (confirmed ? MAX_WIDENED_SEARCHES : 1) && !widenedBlocks.has(anchor.blockIndex) && !bound.isOut(anchor.blockIndex);
    if (!match && slots === 0 && mayWiden) {
      widenedBlocks.add(anchor.blockIndex);
      match = await search.find(anchor.frames, lower - SLACK_SEC, lower + AD_SLOT_AHEAD_SEC);
    }
    if (match) {
      found.push({ anchor, localSec: match.sec, ber: match.ber });
      continue;
    }
    misses += 1;
    if ((!confirmed && misses >= QUICK_REJECT_MISSES) || bound.miss(anchor) < DAI_COVERAGE_MIN) return { found, rejected: true };
  }
  return { found, rejected: false };
}

/** The longest chain in which local time grows at least as fast as server content (ties: lower BER). */
export function consistentChain(found: readonly Found[], blocks: readonly DaiBlock[]): Found[] {
  const length = found.map(() => 1);
  const errors = found.map((f) => f.ber);
  const previous = found.map(() => -1);
  for (let j = 0; j < found.length; j += 1) {
    for (let i = 0; i < j; i += 1) {
      const a = found[i];
      const b = found[j];
      const content = contentBetween(blocks, a.anchor.refSec, b.anchor.refSec);
      if (b.anchor.refSec <= a.anchor.refSec || b.localSec <= a.localSec) continue;
      if (b.localSec - a.localSec < content - CHAIN_TOLERANCE_SEC) continue;
      const better = length[i] + 1 > length[j] || (length[i] + 1 === length[j] && errors[i] + b.ber < errors[j]);
      if (better) {
        length[j] = length[i] + 1;
        errors[j] = errors[i] + b.ber;
        previous[j] = i;
      }
    }
  }
  let end = -1;
  for (let j = 0; j < found.length; j += 1) {
    if (end < 0 || length[j] > length[end] || (length[j] === length[end] && errors[j] < errors[end])) end = j;
  }
  const chain: Found[] = [];
  for (let k = end; k >= 0; k = previous[k]) chain.unshift(found[k]);
  return chain;
}

export interface DaiAlignInput extends DaiSearchDeps {
  anchors: DaiAnchors;
  serverAds: DaiServerAds;
}

/** Aligns one downloaded file to the server cut's anchors. Never throws. */
export async function alignDai(input: DaiAlignInput): Promise<DaiAlignResult> {
  const search = createWindowSearch(input);
  const cost = () => ({ decodedSec: search.decodedSec(), elapsedMs: search.elapsedMs() });
  try {
    const { found, rejected } = await findAnchors(input.anchors, search);
    const chain = consistentChain(found, input.anchors.blocks);
    const coverage = coverageOf(input.anchors.blocks, blockEdges(input.anchors, chain));
    if (rejected || coverage < DAI_COVERAGE_MIN) return { status: 'divergent', coverage, ...cost() };
    const ads = derivedAds(input.anchors, chain, input.serverAds, search.fileDurationSec());
    return { status: 'aligned', coverage, ...ads, ...cost() };
  } catch (err) {
    const reason: DaiFailReason = err instanceof DaiAlignStop ? err.reason : 'decode';
    return { status: 'failed', reason, ...cost() };
  }
}
