/**
 * DAI alignment's ads (ADR-047): where the server's content blocks sit in the listener's file,
 * how much of the content was found, and the ads between matched block edges, moved inward by
 * the safety margin wherever they touch show content. Pure; `daiAlignment.ts` finds the edges.
 */

import type { NoteAdSegment } from '../notes/notesModel';
import { DaiAnchor, DaiAnchors, DaiBlock } from './daiAnchors';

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

export interface BlockEdges {
  /** Local start and end of the block, where its edge anchor was found. */
  startSec?: number;
  endSec?: number;
  matched: boolean;
}

export function blockEdges(anchors: DaiAnchors, chain: readonly Found[]): BlockEdges[] {
  return anchors.blocks.map((block, index) => {
    const inBlock = chain.filter((f) => f.anchor.blockIndex === index);
    const start = inBlock.find((f) => isStartEdge(f.anchor));
    const end = [...inBlock].reverse().find((f) => isEndEdge(f.anchor));
    const mids = anchors.anchors.filter((a) => a.blockIndex === index && a.role === 'mid').length;
    const midsFound = inBlock.filter((f) => f.anchor.role === 'mid').length;
    return {
      startSec: start ? block.startSec + shift(start) : undefined,
      endSec: end ? block.endSec + shift(end) : undefined,
      matched: Boolean(start && end) && midsFound * 2 >= mids,
    };
  });
}

export function coverageOf(blocks: readonly DaiBlock[], edges: readonly BlockEdges[]): number {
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

/** Which ends of a gap touch show content (the file's own start and end do not). */
interface GapEnds {
  afterContent: boolean;
  beforeContent: boolean;
}

/**
 * A local gap as an ad, moved inward by the safety margin at each end next to show content:
 * none under 10 s, auto-skip up to 360 s, the Skip Ad button beyond.
 */
function pushGap(out: DaiServerAds, startSec: number, endSec: number, ends: GapEnds, sponsor: string | undefined): void {
  const start = Math.ceil((startSec + (ends.afterContent ? DAI_EDGE_SAFETY_SEC : 0)) * 10) / 10;
  const end = Math.floor((endSec - (ends.beforeContent ? DAI_EDGE_SAFETY_SEC : 0)) * 10) / 10;
  if (end - start < DAI_MIN_AD_SEC) return;
  const auto = end - start <= DAI_MAX_AUTO_AD_SEC;
  const segment: NoteAdSegment = {
    startSec: start,
    endSec: end,
    confidence: auto ? AUTO_CONFIDENCE : POSSIBLE_CONFIDENCE,
    source: 'ai',
    ...(sponsor ? { sponsor } : {}),
  };
  (auto ? out.adSegments : out.possibleAdSegments).push(segment);
}

/** The server's possible ads inside a block, moved where anchors on both sides agree on the shift. */
function movedPossibleAds(anchors: DaiAnchors, chain: readonly Found[], serverAds: DaiServerAds): NoteAdSegment[] {
  const out: NoteAdSegment[] = [];
  for (const ad of serverAds.possibleAdSegments) {
    const blockIndex = anchors.blocks.findIndex((b) => b.startSec <= ad.startSec && ad.endSec <= b.endSec);
    const inBlock = chain.filter((f) => f.anchor.blockIndex === blockIndex);
    const before = [...inBlock].reverse().find((f) => f.anchor.refSec <= ad.startSec);
    const after = inBlock.find((f) => f.anchor.refSec >= ad.endSec);
    if (!before || !after || Math.abs(shift(before) - shift(after)) > SAME_SHIFT_SEC) continue;
    const startSec = Math.ceil((ad.startSec + shift(before)) * 10) / 10;
    out.push({ ...ad, startSec, endSec: Math.floor((ad.endSec + shift(before)) * 10) / 10 });
  }
  return out;
}

/** Pre-roll, mid-rolls and post-roll between matched edges; nothing next to an edge not found. */
export function derivedAds(
  anchors: DaiAnchors,
  chain: readonly Found[],
  serverAds: DaiServerAds,
  fileDurationSec: number
): DaiServerAds {
  const edges = blockEdges(anchors, chain);
  const blocks = anchors.blocks;
  const out: DaiServerAds = { adSegments: [], possibleAdSegments: [] };
  const first = edges[0].startSec;
  if (first !== undefined) {
    pushGap(out, 0, first, { afterContent: false, beforeContent: true }, sponsorFor(serverAds.adSegments, 0, blocks[0].startSec, first));
  }
  for (let i = 0; i + 1 < blocks.length; i += 1) {
    const from = edges[i].endSec;
    const to = edges[i + 1].startSec;
    if (from === undefined || to === undefined) continue;
    const sponsor = sponsorFor(serverAds.adSegments, blocks[i].endSec, blocks[i + 1].startSec, to - from);
    pushGap(out, from, to, { afterContent: true, beforeContent: true }, sponsor);
  }
  const last = edges[blocks.length - 1].endSec;
  if (last !== undefined && fileDurationSec > 0) {
    const tail = fileDurationSec - last;
    const sponsor = sponsorFor(serverAds.adSegments, blocks[blocks.length - 1].endSec, Infinity, tail);
    pushGap(out, last, fileDurationSec, { afterContent: true, beforeContent: false }, sponsor);
  }
  out.possibleAdSegments.push(...movedPossibleAds(anchors, chain, serverAds));
  return out;
}
