/**
 * A capture's copy already in the Archive, under any key it may have been archived with, so
 * Archive Now and Archive Mode never archive and charge an episode twice (ADR-026, ADR-032).
 */

import { ArchiveCopyIndex, archiveCopyIndex, guidlessFeedCopies, pairKey } from './archiveCopyIndex';
import {
  audioKeyCopies,
  AudioKeyKind,
  exactCaptureKey,
  findArchivedCopy,
  MatchedEpisode,
  MatchedShow,
} from './archiveIdentity';
import { ArchiveLibrary, feedIdentity } from './archiveLibrary';
import { ArchiveCapture, privateCaptureKey } from './captureKeys';
import { ArchivedEpisodeItem, canonicalizeUrlWithoutQuery, computeEpisodeKey } from './notesModel';

/**
 * The episode's copy already in the Archive, under any key it may have been archived with:
 * its feed key (or a restored copy's own key; `exactCaptureKey`), then the same feed identity
 * and guid (archived under http, now https, or back), then a copy of the same feed listed
 * without a guid, re-hashed with its address (`guidlessFeedCopies`, as the library matches it),
 * then a private feed's keys (`audioKeyCopy`). The guid is trimmed first, as the library's is.
 * For an episode in the library, `findCopyBeforeArchiving` takes the library's own answer.
 */
export function findArchivedCopyForCapture(
  input: ArchiveCapture,
  archived: readonly ArchivedEpisodeItem[]
): ArchivedEpisodeItem | undefined {
  if (archived.length === 0) return undefined;
  const index = archiveCopyIndex(archived);
  const capture = { ...input, episodeGuid: input.episodeGuid?.trim() };
  const exactKey = exactCaptureKey(capture);
  return (
    (exactKey === undefined ? undefined : index.byKey.get(exactKey)) ??
    feedGuidCopy(capture, index) ??
    guidlessFeedCopy(capture, index) ??
    audioKeyCopy(capture, index)
  );
}

/** A capture's episode as the library holds it, with what the library's own match needs. */
export interface LibraryCapture {
  episode: MatchedEpisode;
  podcast: MatchedShow | undefined;
  /** `archiveLibrary` of every library show, as the rows' "Archived" mark uses it. */
  library: ArchiveLibrary;
}

/**
 * The capture's copy already in the Archive, checked before it is archived and charged. An
 * episode in the library takes the library's own answer (`findArchivedCopy`, its row's
 * "Archived" mark, which also follows a show whose feed moved by its title), so nothing shown
 * as archived is archived again; any other capture is matched by its own keys.
 */
export function findCopyBeforeArchiving(
  input: ArchiveCapture,
  archived: readonly ArchivedEpisodeItem[],
  inLibrary: LibraryCapture | undefined
): ArchivedEpisodeItem | undefined {
  if (!inLibrary) return findArchivedCopyForCapture(input, archived);
  return findArchivedCopy(inLibrary.episode, inLibrary.podcast, archived, inLibrary.library);
}

function feedGuidCopy(input: ArchiveCapture, index: ArchiveCopyIndex): ArchivedEpisodeItem | undefined {
  const feed = feedIdentity(input.feedUrl);
  return feed && input.episodeGuid ? index.byFeedGuid.get(pairKey(feed, input.episodeGuid)) : undefined;
}

function guidlessFeedCopy(
  { feedUrl, episodeGuid: guid, mediaUrl }: ArchiveCapture,
  index: ArchiveCopyIndex
): ArchivedEpisodeItem | undefined {
  const feed = feedIdentity(feedUrl);
  if (!feedUrl || !feed || !guid) return undefined;
  // The exact key already covered the capture's own address.
  const covered = canonicalizeUrlWithoutQuery(feedUrl);
  const keyAt = (archivedFeed: string) => computeEpisodeKey({ feedUrl: archivedFeed, guid, mediaUrl });
  for (const copy of guidlessFeedCopies(index, feed, covered, keyAt)) return copy;
  return undefined;
}

/**
 * A private feed's copy, listed without a feed: by its private key, else by the v1 audio key
 * (`pine-ep-v1|media`) of a copy archived before private keys. The library's rule decides
 * either (`audioKeyCopies`), so capture and library agree on every such copy.
 */
function audioKeyCopy(input: ArchiveCapture, index: ArchiveCopyIndex): ArchivedEpisodeItem | undefined {
  const claim = { guid: input.episodeGuid, mediaUrl: input.mediaUrl };
  const keyOf = (kind: AudioKeyKind) =>
    kind === 'private' ? privateCaptureKey(input).episodeKey : computeEpisodeKey({ mediaUrl: input.mediaUrl });
  for (const copy of audioKeyCopies(index, claim, keyOf)) return copy;
  return undefined;
}
