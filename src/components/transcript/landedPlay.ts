import { usePineStore } from '../../store/usePineStore';
import { isCurrentEpisode } from './playingFile';

let newestPlay = 0;

/**
 * Runs a play the listener tapped. True when it landed: no newer tap here followed it, and its
 * episode is the current one. A play that a newer one replaced also resolves, without an error,
 * and must move no screen. (The store's play-intent mark cannot tell: a stream's play counts
 * itself only after its network check, so a mark taken at the tap is always old by then.)
 */
export async function playLanded(
  episodeId: string,
  play: () => Promise<boolean | void>
): Promise<boolean> {
  const mine = ++newestPlay;
  const result = await play();
  return result !== false && mine === newestPlay && isCurrentEpisode(usePineStore.getState(), episodeId);
}
