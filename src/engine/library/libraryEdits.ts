/**
 * Pure library edits used by the store: bulk played/unplayed marks, the undo snapshot for a
 * swipe Delete, removing a deleted episode from manual playlists, adding the Imported
 * Media container exactly once, show settings, refreshed episodes and playlist edits applied
 * to the live record, the anchors a show restored from a backup keeps, and the check that
 * refuses a new subscription that would overwrite a moved show.
 * Zero React Native / Expo imports so the edits stay unit-testable in Node.
 */

import {
  Episode,
  GlobalSettings,
  Playlist,
  Podcast,
  PodcastOverrideSettings,
} from '../../models/types';
import { MAX_TIME_AHEAD_MS, restoredPeerSubscribedAt } from '../sync/backupValidation';
import { membershipSubscribedAt } from '../sync/pearSyncModel';
import { normalizeFeedUrl } from '../utils/formatters';

/** How long the swipe-Delete Undo stays on screen before the file is deleted. */
export const DISMISS_UNDO_WINDOW_MS = 5_000;

/** The player's point can be newer than the row. An absent kept point means reset. */
export interface LiveUnmark {
  id: string;
  positionMs: number;
  kept?: Pick<Episode, 'positionMs' | 'durationMs'>;
}

/**
 * Marking unplayed must also reset an unplayed episode that has a saved position, and
 * brings a backlog episode (older than the subscription) into Unplayed.
 */
export function needsPlayedStateChange(
  episode: Pick<Episode, 'isPlayed' | 'positionMs'> & { id?: string },
  played: boolean,
  isBacklog = false,
  live?: LiveUnmark
): boolean {
  if (played) return !episode.isPlayed;
  if (episode.isPlayed || isBacklog) return true;
  // A reset also clears the saved row when the player itself already sits at 0.
  if (live && live.id === episode.id) {
    return !live.kept && (live.positionMs > 0 || episode.positionMs > 0);
  }
  return episode.positionMs > 0;
}

export function withPlayedState(episode: Episode, played: boolean, nowMs: number): Episode {
  return {
    ...episode,
    isPlayed: played,
    playedAt: played ? nowMs : undefined,
    positionMs: played ? episode.durationMs || episode.positionMs : 0,
    updatedAt: nowMs,
  };
}

/**
 * The place Mark Unplayed keeps for `episode`, or undefined to start it over: the live item's
 * kept point, or for a played episode the player does not hold, a place a Mark Played took
 * this session (`restored`, from `MarkedPlaces`).
 */
function placeKeptOnUnmark(
  episode: Episode,
  live?: LiveUnmark,
  restored?: ReadonlyMap<string, Pick<Episode, 'positionMs' | 'durationMs'>>
): Pick<Episode, 'positionMs' | 'durationMs'> | undefined {
  if (live?.id === episode.id) return live.kept;
  return episode.isPlayed ? restored?.get(episode.id) : undefined;
}

export function applyBulkPlayedState(
  episodes: Episode[],
  isTarget: (episode: Episode) => boolean,
  played: boolean,
  nowMs: number,
  isBacklog: (episode: Episode) => boolean = () => false,
  live?: LiveUnmark,
  restored?: ReadonlyMap<string, Pick<Episode, 'positionMs' | 'durationMs'>>
): { episodes: Episode[]; changed: Episode[] } {
  const changed: Episode[] = [];
  const next = episodes.map((ep) => {
    if (!isTarget(ep) || !needsPlayedStateChange(ep, played, isBacklog(ep), live)) return ep;
    const updated = withPlayedState(ep, played, nowMs);
    const kept = played ? undefined : placeKeptOnUnmark(ep, live, restored);
    if (kept) Object.assign(updated, kept);
    changed.push(updated);
    return updated;
  });
  return { episodes: changed.length > 0 ? next : episodes, changed };
}

export interface DismissSnapshot {
  episodeId: string;
  isPlayed: boolean;
  playedAt?: number;
  positionMs: number;
  /** The revision before the swipe: an untouched back-catalogue episode has none. */
  updatedAt?: number;
  /** Position in the play queue before the swipe, or -1. */
  queueIndex: number;
  /** Pear or gPodder was on, so the swipe's played state may have left the device. */
  syncOnAtSwipe: boolean;
}

/**
 * `livePositionMs` is the player's position when the episode is the one playing: the row's
 * own position is only written at intervals, so it lags behind.
 */
export function captureDismissSnapshot(
  episode: Episode,
  context: { livePositionMs?: number; queueIds?: readonly string[]; syncOn?: boolean } = {}
): DismissSnapshot {
  const live = context.livePositionMs;
  return {
    episodeId: episode.id,
    isPlayed: episode.isPlayed,
    playedAt: episode.playedAt,
    positionMs: live !== undefined && live > 0 ? live : episode.positionMs,
    updatedAt: episode.updatedAt,
    queueIndex: context.queueIds ? context.queueIds.indexOf(episode.id) : -1,
    syncOnAtSwipe: context.syncOn ?? false,
  };
}

/** True when Pear or gPodder sends episode states off this device. */
export function syncCarriesEpisodeStates(
  settings: Pick<GlobalSettings, 'pearSync' | 'gpodder'>
): boolean {
  const pearPaired = settings.pearSync.enabled && settings.pearSync.hasSyncKey;
  return pearPaired || settings.gpodder.enabled;
}

/**
 * Undo restores the exact played state, resume position and revision the swipe replaced:
 * any revision counts as a listener touch, which would move an untouched back-catalogue
 * episode into Unplayed. When sync may already carry the swipe's played state, the revision
 * moves forward instead, because an older one would lose to it and the next sync would
 * mark the episode played again.
 */
export function restoreDismissSnapshot(
  episode: Episode,
  snapshot: DismissSnapshot,
  revision: { nowMs: number; syncOn: boolean }
): Episode {
  const mayHaveSynced = snapshot.syncOnAtSwipe || revision.syncOn;
  return {
    ...episode,
    isPlayed: snapshot.isPlayed,
    playedAt: snapshot.playedAt,
    positionMs: snapshot.positionMs,
    updatedAt: mayHaveSynced ? revision.nowMs : snapshot.updatedAt,
  };
}

/**
 * A show's settings edit, applied to the live record so fields another writer changed
 * meanwhile (a refresh's cache headers, a followed feed move) are kept. Only a password
 * edit changes `hasPassword`: the secret itself lives in the Keychain.
 */
export function withPodcastSettingsPatch(
  podcast: Podcast,
  patch: Partial<PodcastOverrideSettings>,
  edit: { hasPassword?: boolean; revision: number }
): Podcast {
  return {
    ...podcast,
    updatedAt: edit.revision,
    settings: {
      ...podcast.settings,
      ...patch,
      hasPassword: edit.hasPassword ?? podcast.settings.hasPassword,
    },
  };
}

/**
 * A refresh owns the feed's fields; the settings, their revision and the subscribe times stay
 * as they are live, so a settings edit or a peer's re-subscribe made during the refresh's
 * writes survives. Returns the refreshed record itself when nothing changed meanwhile.
 */
export function withLiveShowSettings(refreshed: Podcast, live: Podcast): Podcast {
  const unchanged =
    refreshed.settings === live.settings &&
    refreshed.updatedAt === live.updatedAt &&
    refreshed.subscribedAt === live.subscribedAt &&
    refreshed.peerSubscribedAt === live.peerSubscribedAt;
  if (unchanged) return refreshed;
  return {
    ...refreshed,
    settings: live.settings,
    updatedAt: live.updatedAt,
    subscribedAt: live.subscribedAt,
    peerSubscribedAt: live.peerSubscribedAt,
  };
}

/**
 * A peer's later (re-)subscribe time raises membership only, so this device's "Newest only"
 * line stays where it was. Returns the show itself when `at` is not newer.
 */
export function withPeerSubscribedAt(podcast: Podcast, at: number): Podcast {
  if (!(at > membershipSubscribedAt(podcast))) return podcast;
  return { ...podcast, peerSubscribedAt: at };
}

/** The only fields a restore's fallback artwork writes. */
export type ArtworkPatch = { artworkUrl: string; artworkUpdatedAt: number };

/**
 * A restore's fallback artwork for a show here without any, read from the live record. Only
 * the artwork fields: applied to the live record after the write, it cannot put back a
 * first-episode mark cleared or a membership raised while the write ran.
 */
export function restoredArtworkPatch(
  live: Podcast | undefined,
  artworkUrl: string,
  nowMs: number
): ArtworkPatch | undefined {
  if (!live || live.artworkUrl || !artworkUrl) return undefined;
  return { artworkUrl, artworkUpdatedAt: nowMs };
}

const MEMBERSHIP_NOT_SAVED = 'MembershipNotSaved';

/** True for the failure `raiseMembershipRowFirst` reports: the show stays as it was. */
export function isMembershipNotSaved(error: unknown): boolean {
  return error instanceof Error && error.name === MEMBERSHIP_NOT_SAVED;
}

/**
 * Raises a show's membership to a later learned time (bounded); its backlog line stays. The
 * row first, then memory: a failed write leaves both as they were, so a retry raises again,
 * and the caller gets a `MembershipNotSaved` error. True when it raised.
 */
export async function raiseMembershipRowFirst(
  podcast: Podcast | undefined,
  learnedAt: number | undefined,
  nowMs: number,
  io: { writeRow: (at: number) => Promise<void>; applyLive: (at: number) => void }
): Promise<boolean> {
  const at = boundedLearnedTime(learnedAt, nowMs);
  if (!podcast || withPeerSubscribedAt(podcast, at) === podcast) return false;
  try {
    await io.writeRow(at);
  } catch {
    const error = new Error('Could not save a show membership time.');
    error.name = MEMBERSHIP_NOT_SAVED;
    throw error;
  }
  io.applyLive(at);
  return true;
}

/**
 * The HTTP validators a refresh sends. None when the refresh bypasses the cache, and none while
 * the row waits for its first episodes: a 304 would leave a restored show empty.
 */
export function refreshValidators(
  podcast: Pick<Podcast, 'etag' | 'lastModified' | 'awaitingFirstEpisodes'>,
  bypassConditionalCache: boolean
): { etag?: string; lastModified?: string } {
  if (bypassConditionalCache || podcast.awaitingFirstEpisodes) return {};
  return { etag: podcast.etag, lastModified: podcast.lastModified };
}

/**
 * What a refresh announces and sends to the Archive for its new episodes. The first stored
 * episodes of a show (a row saved without them: a subscribe cut short, an offline restore) are
 * its back catalogue, as on a fresh subscribe: no notification and no per-episode Archive. A
 * downloaded episode is still archived by the download path.
 */
export function refreshNewEpisodeEffects(
  newEpisodes: readonly Episode[],
  isFirstEpisodeStore: boolean,
  notificationsEnabled: boolean
): { notify: boolean; archive: Episode[] } {
  if (isFirstEpisodeStore) return { notify: false, archive: [] };
  return { notify: notificationsEnabled && newEpisodes.length > 0, archive: [...newEpisodes] };
}

/**
 * A refresh rebuilds its show from the episodes it started with. One added to the show while
 * it ran (downloaded back from the Archive) is not in the feed, so it is kept as it is live.
 * One the refresh started with stays the refresh's to keep or leave out.
 */
export function withEpisodesAddedDuringRefresh(
  refreshed: Episode[],
  liveShowEpisodes: readonly Episode[],
  idsAtStart: ReadonlySet<string>
): Episode[] {
  const refreshedIds = new Set(refreshed.map((episode) => episode.id));
  const added = liveShowEpisodes.filter(
    (episode) => !idsAtStart.has(episode.id) && !refreshedIds.has(episode.id)
  );
  return added.length > 0 ? [...refreshed, ...added] : refreshed;
}

/** A playlist edit, applied to the live record so overlapping edits build on each other. */
export function withPlaylistPatch(
  playlist: Playlist,
  patch: Partial<Playlist>,
  nowMs: number
): Playlist {
  return { ...playlist, ...patch, updatedAt: nowMs };
}

/**
 * A subscribe or membership time learned from elsewhere, bounded: a time more than a day
 * ahead is a wrong clock, so it counts as a day ahead. 0 (no time) when it is missing, not
 * finite, or 0 or less.
 */
export function boundedLearnedTime(at: number | undefined, nowMs: number): number {
  if (at === undefined || !Number.isFinite(at) || at <= 0) return 0;
  return Math.min(at, nowMs + MAX_TIME_AHEAD_MS);
}

/**
 * The membership a subscribe learns for a show already here: the later of the learned subscribe
 * time and membership time, both bounded. A backup from before v7, and a Pear peer, send only a
 * subscribe time, and it is a membership time too. Undefined when neither is valid.
 */
export function learnedMembershipTime(
  remoteSubscribedAt: number | undefined,
  remotePeerSubscribedAt: number | undefined,
  nowMs: number
): number | undefined {
  const at = Math.max(
    boundedLearnedTime(remoteSubscribedAt, nowMs),
    boundedLearnedTime(remotePeerSubscribedAt, nowMs)
  );
  return at > 0 ? at : undefined;
}

/**
 * A show restored from a backup keeps its original subscribe time, so "Newest only" stays
 * anchored to it; its membership time, so an older Pear tombstone cannot remove it again;
 * and its settings revision, so untouched defaults (revision 0) never beat another device's
 * real edits.
 */
export function restoredShowAnchors(
  show: Pick<Podcast, 'subscribedAt' | 'updatedAt' | 'peerSubscribedAt'>,
  nowMs = Date.now()
): {
  remoteSubscribedAt: number | undefined;
  remotePeerSubscribedAt: number | undefined;
  remoteUpdatedAt: number | undefined;
} {
  return {
    remoteSubscribedAt: show.subscribedAt || undefined,
    remotePeerSubscribedAt: restoredPeerSubscribedAt(
      show.peerSubscribedAt,
      show.subscribedAt || 0,
      nowMs
    ),
    remoteUpdatedAt: show.updatedAt,
  };
}

export function removeEpisodeFromPlaylists(
  playlists: Playlist[],
  episodeId: string,
  nowMs: number
): { playlists: Playlist[]; changed: Playlist[] } {
  const changed: Playlist[] = [];
  const next = playlists.map((pl) => {
    if (!pl.manualEpisodeIds.includes(episodeId)) return pl;
    const updated: Playlist = {
      ...pl,
      manualEpisodeIds: pl.manualEpisodeIds.filter((id) => id !== episodeId),
      updatedAt: nowMs,
    };
    changed.push(updated);
    return updated;
  });
  return { playlists: changed.length > 0 ? next : playlists, changed };
}

/** Two overlapping imports both create the container; only the first may be kept. */
export function appendPodcastOnce(podcasts: Podcast[], podcast: Podcast): Podcast[] {
  return podcasts.some((p) => p.id === podcast.id) ? podcasts : [...podcasts, podcast];
}

/** Why a new subscription was refused; restores match on it to skip the show. */
export const REUSED_FEED_ADDRESS_ERROR = 'ReusedFeedAddressError';
export const REUSED_FEED_ADDRESS_MESSAGE =
  "Spruce can't add this feed because another show in your library used this address before it moved.";

/**
 * Whether a new subscription would overwrite another show. A show keeps the id derived from
 * the address it was first subscribed at when its feed moves, so the row saved under a new
 * subscription's id (`savedFeedUrl`, read from the database) can belong to a show now at
 * another address. Same feed: the same show, which the normal path updates.
 */
export function isReusedFeedAddress(savedFeedUrl: string | null | undefined, feedUrl: string): boolean {
  return savedFeedUrl != null && normalizeFeedUrl(savedFeedUrl) !== normalizeFeedUrl(feedUrl);
}

/** A refused subscription (`isReusedFeedAddress`), naming the library show that holds its id. */
export interface ReusedFeedAddressError extends Error {
  /** The moved show's address now. */
  movedShowFeedUrl?: string;
  /** The moved show's podcast id: the id the refused feed would get. */
  movedShowId?: string;
}

export function reusedFeedAddressError(movedShowFeedUrl?: string, movedShowId?: string): ReusedFeedAddressError {
  const error: ReusedFeedAddressError = new Error(REUSED_FEED_ADDRESS_MESSAGE);
  error.name = REUSED_FEED_ADDRESS_ERROR;
  if (movedShowFeedUrl) error.movedShowFeedUrl = movedShowFeedUrl;
  if (movedShowId) error.movedShowId = movedShowId;
  return error;
}

export function isReusedFeedAddressError(error: unknown): error is ReusedFeedAddressError {
  return error instanceof Error && error.name === REUSED_FEED_ADDRESS_ERROR;
}

/** The restore summary's note on shows skipped by `isReusedFeedAddress`; empty when none. */
export function skippedRestoreShowsNote(skipped: number): string {
  if (skipped <= 0) return '';
  const shows = skipped === 1 ? '1 show was' : `${skipped} shows were`;
  return ` ${shows} skipped: another show in your library used its feed address before it moved.`;
}
