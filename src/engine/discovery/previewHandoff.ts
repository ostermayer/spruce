import { normalizeFeedUrl } from '../utils/formatters';
import type { IdentifiedDirectoryPodcast } from './showIdentity';

const MAX_HANDOFFS = 20;
const rows = new Map<string, IdentifiedDirectoryPodcast>();

/** Only directory metadata crosses navigation. The live feed stays on the preview screen. */
export function setPreviewHandoff(row: IdentifiedDirectoryPodcast, feedUrl = row.feedUrl): void {
  const key = normalizeFeedUrl(feedUrl);
  rows.delete(key);
  rows.set(key, row);
  if (rows.size > MAX_HANDOFFS) rows.delete(rows.keys().next().value!);
}

export function takePreviewHandoff(feedUrl: string): IdentifiedDirectoryPodcast | undefined {
  const key = normalizeFeedUrl(feedUrl);
  const row = rows.get(key);
  rows.delete(key);
  return row;
}
