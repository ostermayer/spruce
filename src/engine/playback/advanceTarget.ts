/**
 * Which entries automatic advance plays: the Unplayed fallback's, and the app's picks from a
 * list (round 21). Selection (`queueSelection.ts`) and the checks while its load runs
 * (`nextStillWanted`, `advanceStillWanted`, the store's `advanceWantedNow`) share these rules,
 * so they always agree. Zero React Native / Expo imports so they stay unit-testable in Node.
 */

import { Episode, Playlist } from '../../models/types';
import { DEFAULT_SMART_RULES, episodeMatchesSmartRules } from '../playlists/smartPlaylistEngine';

/** The Unplayed fallback plays only episodes still unplayed and not archived. */
export function isFallbackTarget(episode: Pick<Episode, 'isPlayed' | 'isArchived'>): boolean {
  return !episode.isPlayed && !episode.isArchived;
}

/** Where an entry plays from. */
export interface AdvanceList {
  /** The active playlist; none for a show queue. */
  playlist: Playlist | undefined;
  /** An entry of the Unplayed fallback: it plays only while unplayed. */
  unplayedOnly: boolean;
  /** The time the playlist's rules are read at (its age rule); now when not given. */
  nowMs: number | undefined;
}

/**
 * An app-picked entry automatic advance plays: never an archived one. A played one plays only
 * on a smart playlist whose rules it still matches in full (round 22): its play-status rule
 * must take played episodes ('any', such as Starred, or 'played'), as base played those lists
 * in order, and an entry that left for another reason (unstarred, its download deleted) stays
 * out. A show queue and the fallback's entries pass it over. A placement or a manual
 * playlist's entry is the listener's own choice, checked before this.
 */
export function playsAppPickedEntry(episode: Episode, list: AdvanceList): boolean {
  if (episode.isArchived) return false;
  if (!episode.isPlayed) return true;
  const { playlist } = list;
  if (list.unplayedOnly || !playlist?.isSmart) return false;
  return episodeMatchesSmartRules(episode, playlist.rules ?? DEFAULT_SMART_RULES, list.nowMs);
}
