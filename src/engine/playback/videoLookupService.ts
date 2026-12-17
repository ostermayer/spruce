import { PineDatabase } from '../storage/database';
import { fetchVideoAlignment } from './videoAlignClient';
import { createVideoLookup } from './videoLookup';

/**
 * Shared by foreground playback starts (`usePineStore`) and the player screen
 * (`useWatchVideoAction`), so the device cache is loaded once and in-flight requests dedupe.
 */
export const sharedVideoLookup = createVideoLookup({
  loadCache: () => PineDatabase.loadVideoAlignCache(),
  saveCache: (cache) => PineDatabase.saveVideoAlignCache(cache),
  fetchAlignment: (request) => fetchVideoAlignment(request),
  now: () => Date.now(),
});
