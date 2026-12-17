/**
 * DAI alignment's ads (ADR-047): how much of the server's content was found, and what lies between
 * the blocks' local edges (`daiEdges.ts`). Pure.
 *
 * The skip rule (never skip show content; when in doubt, the Skip Ad button or nothing). The
 * server's cut has an ad slot wherever its blocks are not: before block 0 when it starts after 0,
 * between each two blocks, after the last when it ends before the cut does. A region between found
 * edges auto-skips only when the server's cut had an ad slot at that very place (no block between)
 * and both its edges are sure. The Skip Ad button only: a region where the server had no ad (an
 * editorial intro or outro, a pre-roll its download did not get), one with an edge in doubt, or
 * one across blocks without anchors under 12.064 s (show too short to place: the server lists it
 * however short), or a pre-roll or post-roll more than 15 s longer than the server's slot (it may
 * hold added show). Nothing: a region across anchored show that was not found, or across a block
 * of 12.064 s or more without anchors (it lost them to silence or the 24-anchor budget; a button
 * there would skip real show). Every end next to show content moves inside by its edge's margin.
 */

import type { NoteAdSegment } from '../notes/notesModel';
import { DaiAnchor, DaiAnchors, DaiBlock, DAI_ANCHOR_SPAN_SEC } from './daiAnchors';
import type { BlockEdges, Edge } from './daiEdges';

/** Smart Skip's floor and ceiling (`smartSkip.ts`): shorter is no ad, longer only a button. */
export const DAI_MIN_AD_SEC = 10;
export const DAI_MAX_AUTO_AD_SEC = 360;
/**
 * How far inside a gap a derived ad starts and ends, next to show content (never at the file's
 * own start or end). Block edges are the final's ad times, whole seconds from transcript cues:
 * an edge can be about a second off, and a skip must never take show content (Dan's rule), so the
 * listener may hear up to a second of an ad at each end instead.
 */
export const DAI_EDGE_SAFETY_SEC = 1;
/**
 * The server's cut starts or ends with an ad slot only past this: anything shorter is its length's
 * rounding, never an ad (review round 2, GLM F1; an ad is at least 10 s).
 */
const SERVER_SLOT_MIN_SEC = 0.5;
/**
 * A pre-roll or post-roll region has one edge only: past the listener's own copy of the server's
 * show it runs to the file's start or end unchecked. It auto-skips only when it is at most this
 * longer than the server's slot there (one more ad spot); longer, it may hold added show (a bonus
 * ending, an editorial opening): the Skip Ad button (review round 2, Astra F3).
 */
export const DAI_OUTER_SLOT_TOLERANCE_SEC = 15;
/** The shortest block the server can anchor (one anchor and two 2 s insets): a shorter one has none. */
const SHORT_SHOW_SEC = DAI_ANCHOR_SPAN_SEC + 2 * 2;
/** Two anchors of one block agree on the shift within this. */
const SAME_SHIFT_SEC = 1;
const SAME_AD_SEC = 3;
const AUTO_CONFIDENCE = 0.9;
const POSSIBLE_CONFIDENCE = 0.6;

export interface DaiServerAds {
  adSegments: NoteAdSegment[];
  possibleAdSegments: NoteAdSegment[];
}

/** An anchor found in the listener's file. */
export interface Found {
  anchor: DaiAnchor;
  localSec: number;
  ber: number;
}

export const shift = (f: Found) => f.localSec - f.anchor.refSec;

/** Server content time in [fromSec, toSec]: the parts inside blocks. */
export function contentBetween(blocks: readonly DaiBlock[], fromSec: number, toSec: number): number {
  let sum = 0;
  for (const b of blocks) sum += Math.max(0, Math.min(toSec, b.endSec) - Math.max(fromSec, b.startSec));
  return sum;
}

export const isStartEdge = (a: DaiAnchor) => a.role === 'start' || a.role === 'both';
export const isEndEdge = (a: DaiAnchor) => a.role === 'end' || a.role === 'both';

/** The share of the server's show in blocks whose edges (and half their checkpoints) were found. */
export function coverageOf(blocks: readonly DaiBlock[], edges: readonly { matched: boolean }[]): number {
  const total = contentBetween(blocks, 0, Infinity);
  const found = blocks.reduce((sum, b, i) => sum + (edges[i].matched ? b.endSec - b.startSec : 0), 0);
  return total > 0 ? found / total : 0;
}

/** The server's one ad in [fromSec, toSec], its sponsor kept only when the local ad is as long. */
function sponsorFor(serverAds: readonly NoteAdSegment[], fromSec: number, toSec: number, localSec: number): string | undefined {
  const inside = serverAds.filter((ad) => ad.startSec < toSec && ad.endSec > fromSec);
  if (inside.length !== 1 || !inside[0].sponsor) return undefined;
  return Math.abs(inside[0].endSec - inside[0].startSec - localSec) <= SAME_AD_SEC ? inside[0].sponsor : undefined;
}

/**
 * A region between edges: where it is, how far inside each end next to show content it stops (0 at
 * the file's own start or end), and what it may be.
 */
interface Region {
  startSec: number;
  endSec: number;
  startMarginSec: number;
  endMarginSec: number;
  /** `auto`: an ad where the server's cut had one; `button`: the Skip Ad button only. */
  kind: 'auto' | 'button';
  sponsor?: string;
}

/** A region as an ad, its ends next to show content moved inward; none under 10 s. */
function pushRegion(out: DaiServerAds, r: Region): void {
  const start = Math.ceil((r.startSec + r.startMarginSec) * 10) / 10;
  const end = Math.floor((r.endSec - r.endMarginSec) * 10) / 10;
  if (end - start < DAI_MIN_AD_SEC) return;
  const auto = r.kind === 'auto' && end - start <= DAI_MAX_AUTO_AD_SEC;
  const segment: NoteAdSegment = {
    startSec: start,
    endSec: end,
    confidence: auto ? AUTO_CONFIDENCE : POSSIBLE_CONFIDENCE,
    source: 'ai',
    ...(auto && r.sponsor ? { sponsor: r.sponsor } : {}),
  };
  (auto ? out.adSegments : out.possibleAdSegments).push(segment);
}

/** The server's possible ads inside a block, moved where anchors on both sides agree on the shift. */
function movedPossibleAds(anchors: DaiAnchors, chain: readonly Found[], serverAds: DaiServerAds, out: DaiServerAds): void {
  for (const ad of serverAds.possibleAdSegments) {
    const blockIndex = anchors.blocks.findIndex((b) => b.startSec <= ad.startSec && ad.endSec <= b.endSec);
    const inBlock = chain.filter((f) => f.anchor.blockIndex === blockIndex);
    const before = [...inBlock].reverse().find((f) => f.anchor.refSec <= ad.startSec);
    const after = inBlock.find((f) => f.anchor.refSec >= ad.endSec);
    if (!before || !after || Math.abs(shift(before) - shift(after)) > SAME_SHIFT_SEC) continue;
    const moved = { startSec: ad.startSec + shift(before), endSec: ad.endSec + shift(before) };
    pushRegion(out, { ...moved, startMarginSec: DAI_EDGE_SAFETY_SEC, endMarginSec: DAI_EDGE_SAFETY_SEC, kind: 'button' });
  }
}

/** What blocks `from` to `to` (exclusive) between two edges allow: nothing, the button, or no block at all. */
function between(anchors: DaiAnchors, from: number, to: number): 'none' | 'button' | 'empty' {
  if (to <= from) return 'empty';
  for (let i = from; i < to; i += 1) {
    const block = anchors.blocks[i];
    const anchored = anchors.anchors.some((a) => a.blockIndex === i);
    if (anchored || block.endSec - block.startSec >= SHORT_SHOW_SEC) return 'none';
  }
  return 'button';
}

/** A region from `left` (none: the file's start) to `right` (none: its end), by the skip rule above. */
function region(left: Edge | undefined, right: Edge | undefined, endSec: number, serverSlot: boolean, sponsor?: string): Region {
  const sure = (left?.sure ?? true) && (right?.sure ?? true);
  return {
    startSec: left?.sec ?? 0,
    endSec: right?.sec ?? endSec,
    startMarginSec: left?.marginSec ?? 0,
    endMarginSec: right?.marginSec ?? 0,
    kind: serverSlot && sure ? 'auto' : 'button',
    ...(sponsor ? { sponsor } : {}),
  };
}

/** An outer region (pre-roll, post-roll) auto-skips at a server slot no more than one ad spot shorter. */
const outerFits = (regionSec: number, slotSec: number) => slotSec > SERVER_SLOT_MIN_SEC && regionSec <= slotSec + DAI_OUTER_SLOT_TOLERANCE_SEC;

/** The regions between edges, by the skip rule above. */
function regionsOf(anchors: DaiAnchors, edges: readonly BlockEdges[], serverAds: DaiServerAds, fileSec: number, serverSec?: number): Region[] {
  const blocks = anchors.blocks;
  const regions: Region[] = [];
  const first = edges.findIndex((e) => e.start);
  const before = first >= 0 ? between(anchors, 0, first) : 'none';
  if (before !== 'none') regions.push(region(undefined, edges[first].start, fileSec, before === 'empty' && outerFits(edges[first].start!.sec, blocks[0].startSec)));
  edges.forEach((e, i) => {
    const next = edges.findIndex((n, j) => j > i && n.start);
    const inside = next >= 0 ? between(anchors, i + 1, next) : 'none';
    if (!e.end || inside === 'none') return;
    const right = edges[next].start!;
    const sponsor = sponsorFor(serverAds.adSegments, blocks[i].endSec, blocks[next].startSec, right.sec - e.end.sec);
    regions.push(region(e.end, right, fileSec, inside === 'empty', sponsor));
  });
  const tail = edges.map((e) => Boolean(e.end)).lastIndexOf(true);
  const after = tail >= 0 && fileSec > 0 ? between(anchors, tail + 1, blocks.length) : 'none';
  const serverPostRollSec = serverSec !== undefined ? serverSec - blocks[blocks.length - 1].endSec : 0;
  if (after !== 'none') regions.push(region(edges[tail].end, undefined, fileSec, after === 'empty' && outerFits(fileSec - edges[tail].end!.sec, serverPostRollSec)));
  return regions;
}

/**
 * The ads of an aligned file: auto-skips where the server's cut had an ad at that place, the Skip
 * Ad button elsewhere between edges (see the rule above), and the server's possible ads moved by
 * their block's shift. `serverDurationSec`: the length the server measured on its cut.
 */
export function derivedAds(
  anchors: DaiAnchors,
  chain: readonly Found[],
  edges: readonly BlockEdges[],
  serverAds: DaiServerAds,
  fileDurationSec: number,
  serverDurationSec?: number
): DaiServerAds {
  const out: DaiServerAds = { adSegments: [], possibleAdSegments: [] };
  for (const r of regionsOf(anchors, edges, serverAds, fileDurationSec, serverDurationSec)) pushRegion(out, r);
  movedPossibleAds(anchors, chain, serverAds, out);
  return out;
}
