import { Alert } from 'react-native';
import { create } from 'zustand';
import { Episode } from '../../models/types';
import { usePineStore } from '../../store/usePineStore';
import {
  canDownloadOnCurrentNetwork,
  cancelEpisodeDownload,
  downloadEpisodeMedia,
} from '../../engine/downloads/downloadManager';
import { ArchivedEpisodeItem, usePineNotesStore } from '../../engine/notes/notesService';
import { requireArchiveLink } from '../../engine/notes/archiveLink';
import { findLibraryEpisodeForArchive } from '../../engine/notes/archiveIdentity';
import { ArchiveShow } from '../../engine/notes/archiveShows';
import {
  ArchiveRestorePlan,
  buildRestoredEpisode,
  planArchiveRestore,
  RestoredFile,
  shouldRetryWithFreshLink,
} from '../../engine/notes/archiveRestore';
import { hapticNotification } from '../../engine/utils/haptics';
import { commitRestore, RestoreTarget } from './archiveRestoreCommit';
import { alertArchiveFailure } from './archiveFailureAlert';

const ERROR_TITLE = "Couldn't download episode";
const OFFLINE_MESSAGE = "You're offline. Connect to the internet and try again.";
const CELLULAR_MESSAGE =
  'Wi-Fi Only Downloads is on and you are using cellular data. Download this episode over cellular?';
const SWITCHED_TO_CELLULAR_MESSAGE =
  'Wi-Fi Only Downloads is on and you switched to cellular. Download it again on Wi-Fi, or download it over cellular now.';
const PROGRESS_STEP = 0.01;

/** Archive downloads in progress: 0..1 by archive key. */
export const useArchiveDownloads = create<{ progressByKey: Record<string, number> }>(() => ({
  progressByKey: {},
}));
type StopReason = 'cancelled' | 'cellular';

/** One archive download, from the first tap until its file is in the library. */
interface ArchiveRun {
  /** The episode ID the download manager uses, once bytes are moving. */
  transferId: string | null;
  stopped: StopReason | null;
}

const runsByKey = new Map<string, ArchiveRun>();

function stopRun(run: ArchiveRun, reason: StopReason): void {
  if (run.stopped) return;
  run.stopped = reason;
  if (run.transferId) cancelEpisodeDownload(run.transferId);
}

/** Wi-Fi Only Downloads also stops a running transfer when the phone moves to cellular. */
function stopOnCellular(run: ArchiveRun): () => void {
  return usePineStore.subscribe((state, previous) => {
    if (state.networkBlockKind === 'wifi_only' && previous.networkBlockKind !== 'wifi_only') {
      stopRun(run, 'cellular');
    }
  });
}

function setProgress(episodeKey: string, progress: number | null): void {
  const previous = useArchiveDownloads.getState().progressByKey[episodeKey];
  // Whole percents are all the row shows; finer updates would only re-render it.
  if (progress !== null && previous !== undefined && Math.abs(progress - previous) < PROGRESS_STEP) return;
  useArchiveDownloads.setState((s) => {
    const next = { ...s.progressByKey };
    if (progress === null) delete next[episodeKey];
    else next[episodeKey] = progress;
    return { progressByKey: next };
  });
}

function libraryEpisodeFor(item: ArchivedEpisodeItem, show: ArchiveShow): Episode | undefined {
  const { podcasts, episodes } = usePineStore.getState();
  const archived = usePineNotesStore.getState().archivedEpisodes;
  const showPodcasts = podcasts.filter((p) => p.id === show.podcastId);
  // The show's own episodes first: hashing the whole library is the slow, rare fallback.
  return (
    findLibraryEpisodeForArchive(item, showPodcasts, episodes, archived) ??
    findLibraryEpisodeForArchive(item, podcasts, episodes, archived)
  );
}

function planFor(item: ArchivedEpisodeItem, show: ArchiveShow): ArchiveRestorePlan {
  return planArchiveRestore({
    libraryEpisodeId: libraryEpisodeFor(item, show)?.id,
    libraryPodcastId: show.podcastId,
    feedUrl: item.feedUrl ?? show.feedUrl,
  });
}

/** Adds the show back, then finds the episode in its feed. A feed that fails goes to Imported Media. */
async function resubscribeTarget(item: ArchivedEpisodeItem, feedUrl: string): Promise<RestoreTarget> {
  try {
    // No auto-download: it would claim this episode first and stop the archive transfer.
    const podcast = await usePineStore.getState().subscribeToFeed(feedUrl, undefined, { skipAutoDownload: true });
    const episode = findLibraryEpisodeForArchive(
      { ...item, feedUrl },
      [podcast],
      usePineStore.getState().episodes,
      usePineNotesStore.getState().archivedEpisodes
    );
    return episode ? { kind: 'update', episode } : { kind: 'insert', podcastId: podcast.id };
  } catch {
    return { kind: 'imported', feedFailed: true };
  }
}

async function resolveTarget(item: ArchivedEpisodeItem, plan: ArchiveRestorePlan): Promise<RestoreTarget> {
  if (plan.kind === 'resubscribe') return resubscribeTarget(item, plan.feedUrl);
  if (plan.kind === 'insert') return { kind: 'insert', podcastId: plan.podcastId };
  if (plan.kind === 'imported') return { kind: 'imported' };
  const episode = usePineStore.getState().episodes.find((e) => e.id === plan.episodeId);
  if (!episode) throw new Error('This episode is no longer in your library. Try again.');
  return { kind: 'update', episode };
}

function transferBase(item: ArchivedEpisodeItem, target: RestoreTarget): Episode {
  if (target.kind === 'update') return target.episode;
  const placeholder = { localFileUri: '', fileSizeBytes: 0 };
  return buildRestoredEpisode({ item, podcastId: '', file: placeholder, description: '', nowMs: 0 });
}

/** Downloads the archived file, with one fresh link if the first may have expired. Null if stopped. */
async function transferArchivedFile(
  item: ArchivedEpisodeItem,
  base: Episode,
  run: ArchiveRun
): Promise<RestoredFile | null> {
  for (let attempt = 0; ; attempt += 1) {
    const result = await usePineNotesStore.getState().getArchivedMediaUrl(item.episodeKey);
    if (run.stopped) return null;
    const link = requireArchiveLink(result);
    const fetchedAt = Date.now();
    run.transferId = base.id;
    try {
      const outcome = await downloadEpisodeMedia({ ...base, mediaUrl: link }, undefined, undefined, {
        onProgress: (ratio) => setProgress(item.episodeKey, ratio),
      });
      if (outcome.paused) cancelEpisodeDownload(base.id);
      if (outcome.cancelled || !outcome.localFileUri) return null;
      return { localFileUri: outcome.localFileUri, fileSizeBytes: outcome.fileSizeBytes ?? 0 };
    } catch (err) {
      if (run.stopped) return null;
      if (!shouldRetryWithFreshLink(attempt, Date.now() - fetchedAt)) throw err;
    } finally {
      run.transferId = null;
    }
  }
}

/** False when the network blocks the download; offers "Download Anyway" over cellular. */
async function networkAllows(bypassWifi: boolean, retryAnyway: () => void): Promise<boolean> {
  if (bypassWifi) return true;
  const net = await canDownloadOnCurrentNetwork(usePineStore.getState().settings.wifiOnlyDownloads);
  if (net.allowed) return true;
  if (net.offline) {
    Alert.alert(ERROR_TITLE, OFFLINE_MESSAGE);
  } else {
    Alert.alert('Wi-Fi Only Downloads', CELLULAR_MESSAGE, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Download Anyway', onPress: retryAnyway },
    ]);
  }
  return false;
}

function reportStop(run: ArchiveRun, downloadAnyway: () => void): void {
  if (run.stopped !== 'cellular') return;
  Alert.alert('Download stopped', SWITCHED_TO_CELLULAR_MESSAGE, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Download Anyway', onPress: downloadAnyway },
  ]);
}

async function runArchiveDownload(
  item: ArchivedEpisodeItem,
  show: ArchiveShow,
  plan: ArchiveRestorePlan,
  bypassWifi = false
): Promise<void> {
  const key = item.episodeKey;
  if (runsByKey.has(key)) return;
  // Claimed before any wait, so a second tap cannot start a second transfer.
  const run: ArchiveRun = { transferId: null, stopped: null };
  runsByKey.set(key, run);
  let unwatch = () => {};
  const downloadAnyway = () => void runArchiveDownload(item, show, plan, true);
  try {
    // Watching starts before the check, so a move to cellular during it is not missed.
    if (!bypassWifi) unwatch = stopOnCellular(run);
    if (!(await networkAllows(bypassWifi, downloadAnyway))) return;
    if (run.stopped) return reportStop(run, downloadAnyway);
    setProgress(key, 0);
    const target = await resolveTarget(item, plan);
    const file = run.stopped ? null : await transferArchivedFile(item, transferBase(item, target), run);
    if (!file) return reportStop(run, downloadAnyway);
    // The file is here: a late Cancel no longer throws it away.
    unwatch();
    await commitRestore(item, show, target, file);
    hapticNotification();
    if (target.kind === 'imported' && target.feedFailed) {
      Alert.alert(
        `Couldn't add “${show.title}”`,
        'Its feed did not load, so the episode was saved to Imported Media.'
      );
    }
  } catch (err) {
    alertArchiveFailure(ERROR_TITLE, err);
  } finally {
    unwatch();
    runsByKey.delete(key);
    setProgress(key, null);
  }
}

function libraryDownloadNotice(episode: Episode | undefined): string | null {
  if (episode?.downloadStatus === 'downloaded') return 'This episode is already downloaded.';
  if (episode?.downloadStatus === 'downloading' || episode?.downloadStatus === 'queued') {
    return 'This episode is already downloading.';
  }
  return null;
}

/** Archive keys whose link is being checked before a prompt; another tap meanwhile does nothing. */
const linkChecks = new Set<string>();

/**
 * Asks the server for a link before any prompt, so an unpaid copy never offers to add its
 * show back. False, after an alert, when there is no link; quietly when the recovery key
 * changed meanwhile (the row was the old Archive's).
 */
async function archiveLinkAvailable(item: ArchivedEpisodeItem): Promise<boolean> {
  linkChecks.add(item.episodeKey);
  try {
    requireArchiveLink(await usePineNotesStore.getState().getArchivedMediaUrl(item.episodeKey));
    return true;
  } catch (err) {
    alertArchiveFailure(ERROR_TITLE, err);
    return false;
  } finally {
    linkChecks.delete(item.episodeKey);
  }
}

/** Offers a show that left the library back first, then downloads. */
function offerArchiveDownload(item: ArchivedEpisodeItem, show: ArchiveShow, plan: ArchiveRestorePlan): void {
  const start = (chosen: ArchiveRestorePlan) => void runArchiveDownload(item, show, chosen);
  if (plan.kind === 'resubscribe') {
    return Alert.alert(`Add “${show.title}” back to your library?`, 'The episode is added to the show as unplayed. Or save just this episode to Imported Media.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Imported Media Only', onPress: () => start({ kind: 'imported' }) },
      { text: 'Add Show', onPress: () => start(plan) },
    ]);
  }
  if (plan.kind === 'imported') {
    return Alert.alert('Save to Imported Media?', `“${show.title}” is not in your library, so this episode is saved to Imported Media.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Save', onPress: () => start(plan) },
    ]);
  }
  start(plan);
}

/**
 * Download: the archived file comes back as an unplayed episode under its show, as if it had
 * just appeared in the feed. A show that left the library is offered back first, once the
 * server has given a link (an unpaid copy gets none).
 */
export function requestArchiveDownload(item: ArchivedEpisodeItem, show: ArchiveShow): void {
  if (runsByKey.has(item.episodeKey) || linkChecks.has(item.episodeKey)) return;
  const plan = planFor(item, show);
  if (plan.kind === 'update') {
    const notice = libraryDownloadNotice(usePineStore.getState().episodes.find((e) => e.id === plan.episodeId));
    if (notice) return Alert.alert('Download', notice);
  }
  if (plan.kind === 'resubscribe' || plan.kind === 'imported') {
    void archiveLinkAvailable(item).then((ok) => ok && offerArchiveDownload(item, show, plan));
    return;
  }
  offerArchiveDownload(item, show, plan);
}

/** Stops a download at any step: while the link loads, the show is added, or bytes move. */
export function cancelArchiveDownload(episodeKey: string): void {
  const run = runsByKey.get(episodeKey);
  if (run) stopRun(run, 'cancelled');
}
