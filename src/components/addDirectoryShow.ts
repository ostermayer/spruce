import { canLoadPreviewFeed } from '../engine/utils/publicHost';
import { normalizeFeedUrl } from '../engine/utils/formatters';
import { AccessibilityInfo } from 'react-native';
import { directoryIdentityOf } from '../engine/discovery/savedShowIdentities';
import type { IdentifiedDirectoryPodcast } from '../engine/discovery/showIdentity';
import { subscribeButtonLabel } from '../engine/utils/uiLabels';
import { usePineStore } from '../store/usePineStore';

/** The results list and preview use the same subscription and VoiceOver confirmation. */
export async function addDirectoryShow(feedUrl: string, row?: IdentifiedDirectoryPodcast) {
  if (!canLoadPreviewFeed(feedUrl, true)) throw new Error('Could not load a public feed at this address.');
  const store = usePineStore.getState();
  const directoryIdentity = row && directoryIdentityOf(row);
  const podcast = await store.subscribeToFeed(feedUrl, undefined, {
    fallbackArtworkUrl: row?.artworkUrl,
    // Directory identities can alias other feeds. Recipients must belong to this address.
    fallbackValueBlock: row && normalizeFeedUrl(row.feedUrl) === normalizeFeedUrl(feedUrl)
      ? row.valueBlock : undefined,
    directoryIdentity,
    directoryFeedUrl: row?.feedUrl ?? feedUrl,
  });
  if (directoryIdentity) {
    store.rememberDirectoryIdentity(podcast.id, directoryIdentity).catch(() => {});
  }
  AccessibilityInfo.announceForAccessibility(subscribeButtonLabel(row?.title || podcast.title, true));
}
