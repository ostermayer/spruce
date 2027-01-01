import { usePineStore } from '../../store/usePineStore';
import { isCurrentEpisode } from './playingFile';

let newestPlay = 0;

/**
 * Runs a play the listener tapped. True when it landed: no newer tap here followed it, and its
 * episode is the current one. A play that a newer one replaced also resolves, without an error,
 * and must move no screen. Counted from the tap: a newer stream takes over only after its network
 * check, and if this play landed in that time both would open the player.
 */
export async function playLanded(
  episodeId: string,
  play: () => Promise<boolean | void>
): Promise<boolean> {
  const mine = ++newestPlay;
  const result = await play();
  return result !== false && mine === newestPlay && isCurrentEpisode(usePineStore.getState(), episodeId);
}
