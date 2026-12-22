/**
 * Pure episode-selection & search helper for `CaptureEpisodePicker`.
 * Uses a module-scoped contextual searcher (preserving its WeakMap cache across modal
 * open/close and unrelated podcast refreshes) and an O(N) bounded top-K insertion scan
 * instead of sorting all 40,000 episodes just to take 60 rows.
 *
 * ZERO React / React Native imports so 100% unit-testable in Node.
 */

import { Episode, Podcast } from '../../models/types';
import { createContextualSearcher } from '../search/localSearch';

export const CAPTURE_PICKER_LIMIT = 60;

const searchCaptureEpisodes = createContextualSearcher<Episode, Record<string, Podcast>>(
  (ep, podcastsById) => podcastsById[ep.podcastId]?.title ?? '',
  (ep, podcastsById) => ({
    title: ep.title,
    author: podcastsById[ep.podcastId]?.title,
  })
);

function captureRecentScore(ep: Episode): number {
  return ep.playedAt || (ep.positionMs > 0 ? ep.updatedAt || ep.addedAt : 0);
}

function capturePubScore(ep: Episode): number {
  return ep.pubDate || ep.addedAt;
}

interface RankedEpisode {
  ep: Episode;
  recent: number;
  pub: number;
  index: number;
}

function comesBefore(a: RankedEpisode, b: RankedEpisode): boolean {
  if (a.recent !== b.recent) return a.recent > b.recent;
  if (a.pub !== b.pub) return a.pub > b.pub;
  return a.index < b.index;
}

/**
 * Selects up to `limit` non-archived, non-imported episodes matching `query`, ordered identically
 * to `matching.sort(byRecentThenPubDate).slice(0, limit)` (including original-index stability on
 * ties) in O(N) without sorting the full library.
 */
export function selectTopCaptureEpisodes(
  episodes: readonly Episode[],
  podcastsById: Record<string, Podcast>,
  query: string,
  limit = CAPTURE_PICKER_LIMIT
): Episode[] {
  if (limit <= 0 || episodes.length === 0) return [];

  const eligible: Episode[] = [];
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    if (!ep.isArchived && !podcastsById[ep.podcastId]?.isImportedMedia) {
      eligible.push(ep);
    }
  }

  const trimmed = query.trim();
  const candidates: readonly Episode[] = trimmed
    ? searchCaptureEpisodes(eligible, podcastsById, query, { order: 'original' }).map(
        (hit) => hit.item
      )
    : eligible;

  const top: RankedEpisode[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const ep = candidates[i];
    const recent = captureRecentScore(ep);
    const pub = capturePubScore(ep);

    if (top.length === limit) {
      const worst = top[limit - 1];
      // Because `i > worst.index`, a tie on both `(recent, pub)` always sorts after `worst`.
      if (recent < worst.recent || (recent === worst.recent && pub <= worst.pub)) {
        continue;
      }
    }

    const entry: RankedEpisode = { ep, recent, pub, index: i };
    // Binary-insert into the small sorted buffer (<= 60 elements)
    let lo = 0;
    let hi = top.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (comesBefore(entry, top[mid])) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    top.splice(lo, 0, entry);
    if (top.length > limit) {
      top.pop();
    }
  }

  return top.map((entry) => entry.ep);
}
