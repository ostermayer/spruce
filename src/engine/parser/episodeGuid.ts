/**
 * An episode's GUID: the one its feed gives, or one Spruce makes for an item without one
 * (`deriveFallbackGuid`), and which of the two an episode holds (`isFeedEpisodeGuid`).
 * A made-up GUID identifies the episode on this device and in links between Spruce apps,
 * but a server reading the feed cannot find the item by it.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { Episode } from '../../models/types';
import { stableId } from '../utils/formatters';

/** The `stableId` prefix of a GUID made from an item's title and date. */
const MADE_UP_GUID_PREFIX = 'guid';
// `stableId` output: the prefix, `_`, then two 7-character base-36 hashes.
const MADE_UP_GUID_RE = new RegExp(`^${MADE_UP_GUID_PREFIX}_[0-9a-z]{14}$`);

export function stripFragment(url: string): string {
  return url.split('#')[0];
}

export function stripQueryAndFragment(url: string): string {
  return stripFragment(url).split('?')[0];
}

/**
 * GUID for an item that has none. A GUID already stored for the same media URL always
 * wins. Media URLs often carry rotating tokens, so they come last and without the query,
 * unless other items share that path (`download.php?id=1`): then the query tells the
 * episodes apart. A link counts only when it is unique.
 */
export function deriveFallbackGuid(params: {
  link: string;
  title: string;
  pubDate: number;
  mediaUrl: string;
  mediaPathIsShared?: boolean;
  guidByMediaUrl?: ReadonlyMap<string, string>;
}): string {
  const stored = params.guidByMediaUrl?.get(params.mediaUrl);
  if (stored) return stored;
  if (params.link) return params.link;
  if (params.pubDate > 0) return stableId(MADE_UP_GUID_PREFIX, `${params.title}|${params.pubDate}`);
  return params.mediaPathIsShared
    ? stripFragment(params.mediaUrl)
    : stripQueryAndFragment(params.mediaUrl);
}

/** True when a media-address GUID is what `deriveFallbackGuid` makes for an undated item. */
function isMediaAddressGuid(guid: string, mediaUrl: string | undefined, pubDate: number | undefined): boolean {
  if (!mediaUrl || pubDate === undefined || pubDate > 0) return false;
  return guid === stripQueryAndFragment(mediaUrl) || guid === stripFragment(mediaUrl);
}

/**
 * False when the episode's GUID is not its feed's own: empty, its local ID, or one
 * `deriveFallbackGuid` made from the title and date or the media address. A GUID made from
 * the item's link cannot be told from a feed GUID that equals the link, so it counts as the
 * feed's: a server lookup for it finds nothing and costs one feed read.
 */
export function isFeedEpisodeGuid(
  episode: Pick<Episode, 'guid'> & Partial<Pick<Episode, 'id' | 'mediaUrl' | 'pubDate'>>
): boolean {
  const guid = episode.guid.trim();
  if (!guid || guid === episode.id || MADE_UP_GUID_RE.test(guid)) return false;
  return !isMediaAddressGuid(guid, episode.mediaUrl, episode.pubDate);
}
