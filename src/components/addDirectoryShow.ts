import { AccessibilityInfo } from 'react-native';
import { directoryIdentityOf } from '../engine/discovery/savedShowIdentities';
import type { IdentifiedDirectoryPodcast } from '../engine/discovery/showIdentity';
import { subscribeButtonLabel } from '../engine/utils/uiLabels';
import { usePineStore } from '../store/usePineStore';

/** The results list and preview use the same subscription and VoiceOver confirmation. */
export async function addDirectoryShow(feedUrl: string, row?: IdentifiedDirectoryPodcast) {
  const store = usePineStore.getState();
  const directoryIdentity = row && directoryIdentityOf(row);
  const podcast = await store.subscribeToFeed(feedUrl, undefined, {
    fallbackArtworkUrl: row?.artworkUrl,
    fallbackValueBlock: row?.valueBlock,
    directoryIdentity,
  });
  if (directoryIdentity) {
    store.rememberDirectoryIdentity(podcast.id, directoryIdentity).catch(() => {});
  }
  AccessibilityInfo.announceForAccessibility(subscribeButtonLabel(row?.title || podcast.title, true));
}
