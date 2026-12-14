import { Alert } from 'react-native';
import { create } from 'zustand';
import { Episode } from '../../models/types';
import { usePineStore } from '../../store/usePineStore';
import {
  canDownloadOnCurrentNetwork,
  cancelEpisodeDownload,
  deleteLocalMediaFile,
  downloadEpisodeMedia,
} from '../../engine/downloads/downloadManager';
import { ARCHIVE_TRANSFER_ID_PREFIX } from '../../engine/downloads/transferPolicy';
import { ArchivedEpisodeItem, usePineNotesStore } from '../../engine/notes/notesService';
import { currentArchiveLink, requireArchiveLink } from '../../engine/notes/archiveLink';
import { confirmForWallet, walletEpoch } from '../../engine/notes/walletEpoch';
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
import { commitRestore, libraryDownloadNotice, RestoreTarget } from './archiveRestoreCommit';
import { alertArchiveFailure } from './archiveFailureAlert';

const ERROR_TITLE = "Couldn't download episode";
const OFFLINE_MESSAGE = "You're offline. Connect to the internet and try again.";
const CELLULAR_MESSAGE =
  'Wi-Fi Only Downloads is on and you are using cellular data. Download this episode over cellular?';
const SWITCHED_TO_CELLULAR_MESSAGE =
  'Wi-Fi Only Downloads is on and you switched to cellular. Download it again on Wi-Fi, or download it over cellular now.';
const PROGRESS_STEP = 0.01;
const EPISODE_GONE_MESSAGE = 'This episode is no longer in your library. Try again.';

/**
 * Archive transfers download under their own ID, one per restore: their file is never the
 * library download's, nor one an earlier restore of the same copy left with a library
 * episode. A rollback deletes only the Archive's own file; a launch sweeps any a killed
 * restore left (`sweepOrphanArchiveTransfers`).
 */
function newTransferId(episodeKey: string): string {
  const attempt = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return `${ARCHIVE_TRANSFER_ID_PREFIX}${episodeKey}:${attempt}`;
}

/** Archive downloads in progress: 0..1 by archive key. */
export const useArchiveDownloads = create<{ progressByKey: Record<string, number> }>(() => ({
  progressByKey: {},
}));
type StopReason = 'cancelled' | 'cellular' | 'wallet_changed';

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

/** Stops an active archive transfer as soon as the recovery key changes or disconnects. */
function stopOnWalletChange(run: ArchiveRun, epoch: number): () => void {
  return usePineNotesStore.subscribe((state, previous) => {
    if (
      state.wallet.creditKey !== previous.wallet.creditKey ||
      !walletEpoch.isCurrent(epoch)
    ) {
      stopRun(run, 'wallet_changed');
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
  if (!episode) throw new Error(EPISODE_GONE_MESSAGE);
  return { kind: 'update', episode };
}

/**
 * What the transfer downloads as, under this restore's own transfer ID: the library episode
 * (its type names the file), checked right before bytes move, else a placeholder. A library
 * download that started or finished meanwhile wins, and this one stops.
 */
function transferBase(item: ArchivedEpisodeItem, plan: ArchiveRestorePlan, transferId: string): Episode {
  let base: Episode;
  if (plan.kind === 'update') {
    const episode = usePineStore.getState().episodes.find((e) => e.id === plan.episodeId);
    if (!episode) throw new Error(EPISODE_GONE_MESSAGE);
    const notice = libraryDownloadNotice(episode);
    if (notice) throw new Error(notice);
    base = episode;
  } else {
    const placeholder = { localFileUri: '', fileSizeBytes: 0 };
    base = buildRestoredEpisode({ item, podcastId: '', file: placeholder, description: '', nowMs: 0 });
  }
  return { ...base, id: transferId };
}

/**
 * Where the downloaded file goes, decided only once it is here: a show is added back after
 * the transfer, under the wallet still in use. The file goes when it has nowhere to go.
 */
async function targetForFile(
  item: ArchivedEpisodeItem,
  plan: ArchiveRestorePlan,
  file: RestoredFile,
  stillWanted: () => boolean
): Promise<RestoreTarget | null> {
  try {
    const target = stillWanted() ? await resolveTarget(item, plan) : null;
    if (target && stillWanted()) return target;
  } catch (err) {
    deleteLocalMediaFile(file.localFileUri);
    throw err;
  }
  deleteLocalMediaFile(file.localFileUri);
  return null;
}

/** Downloads the archived file, with one fresh link if the first may have expired. Null if stopped. */
async function transferArchivedFile(
  item: ArchivedEpisodeItem,
  baseNow: () => Episode,
  run: ArchiveRun,
  epoch: number
): Promise<RestoredFile | null> {
  for (let attempt = 0; ; attempt += 1) {
    if (run.stopped || !walletEpoch.isCurrent(epoch)) return null;
    const result = await usePineNotesStore
      .getState()
      .getArchivedMediaUrl(item.episodeKey, { ownKey: true });
    if (run.stopped || !walletEpoch.isCurrent(epoch)) return null;
    const link = requireArchiveLink(currentArchiveLink(result));
    const base = baseNow();
    const fetchedAt = Date.now();
    run.transferId = base.id;
    try {
      const outcome = await downloadEpisodeMedia({ ...base, mediaUrl: link }, undefined, undefined, {
        onProgress: (ratio) => {
          if (walletEpoch.isCurrent(epoch)) setProgress(item.episodeKey, ratio);
        },
      });
      if (outcome.paused) cancelEpisodeDownload(base.id);
      if (run.stopped === 'wallet_changed' || !walletEpoch.isCurrent(epoch)) {
        if (outcome.localFileUri) deleteLocalMediaFile(outcome.localFileUri);
        return null;
      }
      if (outcome.cancelled || !outcome.localFileUri) return null;
      return { localFileUri: outcome.localFileUri, fileSizeBytes: outcome.fileSizeBytes ?? 0 };
    } catch (err) {
      if (run.stopped || !walletEpoch.isCurrent(epoch)) return null;
      if (!shouldRetryWithFreshLink(attempt, Date.now() - fetchedAt)) throw err;
    } finally {
      run.transferId = null;
    }
  }
}

/** False when the network blocks the download; offers "Download Anyway" over cellular. */
async function networkAllows(
  bypassWifi: boolean,
  retryAnyway: () => void,
  epoch: number
): Promise<boolean> {
  if (bypassWifi) return walletEpoch.isCurrent(epoch);
  const net = await canDownloadOnCurrentNetwork(usePineStore.getState().settings.wifiOnlyDownloads);
  if (!walletEpoch.isCurrent(epoch)) return false;
  if (net.allowed) return true;
  if (net.offline) {
    Alert.alert(ERROR_TITLE, OFFLINE_MESSAGE);
  } else {
    Alert.alert('Wi-Fi Only Downloads', CELLULAR_MESSAGE, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Download Anyway',
        onPress: () => {
          if (walletEpoch.isCurrent(epoch)) retryAnyway();
        },
      },
    ]);
  }
  return false;
}

function reportStop(run: ArchiveRun, downloadAnyway: () => void, epoch: number): void {
  if (run.stopped !== 'cellular' || !walletEpoch.isCurrent(epoch)) return;
  Alert.alert('Download stopped', SWITCHED_TO_CELLULAR_MESSAGE, [
    { text: 'Cancel', style: 'cancel' },
    {
      text: 'Download Anyway',
      onPress: () => {
        if (walletEpoch.isCurrent(epoch)) downloadAnyway();
      },
    },
  ]);
}

async function runArchiveDownload(
  item: ArchivedEpisodeItem,
  show: ArchiveShow,
  plan: ArchiveRestorePlan,
  epoch: number,
  bypassWifi = false
): Promise<void> {
  if (!walletEpoch.isCurrent(epoch)) return;
  const key = item.episodeKey;
  if (runsByKey.has(key)) return;
  // Claimed before any wait, so a second tap cannot start a second transfer.
  const run: ArchiveRun = { transferId: null, stopped: null };
  runsByKey.set(key, run);
  let unwatchCellular = () => {};
  let unwatchWallet = () => {};
  const downloadAnyway = () => void runArchiveDownload(item, show, plan, epoch, true);
  try {
    // Watching starts before the check, so a move to cellular or key change during it is not missed.
    if (!bypassWifi) unwatchCellular = stopOnCellular(run);
    unwatchWallet = stopOnWalletChange(run, epoch);
    if (!(await networkAllows(bypassWifi, downloadAnyway, epoch))) return;
    if (run.stopped || !walletEpoch.isCurrent(epoch)) return reportStop(run, downloadAnyway, epoch);
    setProgress(key, 0);
    const transferId = newTransferId(key);
    const file = await transferArchivedFile(item, () => transferBase(item, plan, transferId), run, epoch);
    if (!file) return reportStop(run, downloadAnyway, epoch);
    // The file is here: a late cellular switch no longer throws it away, but a key change still does.
    unwatchCellular();
    const stillWanted = () => run.stopped !== 'cancelled' && walletEpoch.isCurrent(epoch);
    const target = await targetForFile(item, plan, file, stillWanted);
    if (!target) return;
    await commitRestore(item, show, target, file, epoch);
    if (!walletEpoch.isCurrent(epoch)) return;
    hapticNotification();
    if (target.kind === 'imported' && target.feedFailed) {
      Alert.alert(
        `Couldn't add “${show.title}”`,
        'Its feed did not load, so the episode was saved to Imported Media.'
      );
    }
  } catch (err) {
    if (walletEpoch.isCurrent(epoch)) alertArchiveFailure(ERROR_TITLE, err);
  } finally {
    unwatchCellular();
    unwatchWallet();
    runsByKey.delete(key);
    setProgress(key, null);
  }
}

/** Archive keys whose link is being checked before a prompt; another tap meanwhile does nothing. */
const linkChecks = new Set<string>();

/**
 * Asks the server for a link before any prompt, so an unpaid copy never offers to add its
 * show back. False, after an alert, when there is no link; quietly when the recovery key
 * changed meanwhile (the row was the old Archive's).
 */
async function archiveLinkAvailable(item: ArchivedEpisodeItem, epoch: number): Promise<boolean> {
  linkChecks.add(item.episodeKey);
  try {
    const result = await usePineNotesStore
      .getState()
      .getArchivedMediaUrl(item.episodeKey, { ownKey: true });
    if (!walletEpoch.isCurrent(epoch)) return false;
    requireArchiveLink(currentArchiveLink(result));
    return true;
  } catch (err) {
    if (walletEpoch.isCurrent(epoch)) alertArchiveFailure(ERROR_TITLE, err);
    return false;
  } finally {
    linkChecks.delete(item.episodeKey);
  }
}

/** Offers a show that left the library back first, then downloads. */
function offerArchiveDownload(
  item: ArchivedEpisodeItem,
  show: ArchiveShow,
  plan: ArchiveRestorePlan,
  epoch: number
): void {
  if (!walletEpoch.isCurrent(epoch)) return;
  const start = (chosen: ArchiveRestorePlan) => {
    if (walletEpoch.isCurrent(epoch)) void runArchiveDownload(item, show, chosen, epoch);
  };
  if (plan.kind === 'resubscribe') {
    return confirmForWallet(
      walletEpoch,
      (onConfirm) =>
        Alert.alert(
          `Add “${show.title}” back to your library?`,
          'The episode is added to the show as unplayed. Or save just this episode to Imported Media.',
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Imported Media Only',
              onPress: () => start({ kind: 'imported' }),
            },
            { text: 'Add Show', onPress: onConfirm },
          ]
        ),
      () => start(plan)
    );
  }
  if (plan.kind === 'imported') {
    return confirmForWallet(
      walletEpoch,
      (onConfirm) =>
        Alert.alert(
          'Save to Imported Media?',
          `“${show.title}” is not in your library, so this episode is saved to Imported Media.`,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Save', onPress: onConfirm },
          ]
        ),
      () => start(plan)
    );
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
  const epoch = walletEpoch.current();
  const plan = planFor(item, show);
  if (plan.kind === 'update') {
    const notice = libraryDownloadNotice(usePineStore.getState().episodes.find((e) => e.id === plan.episodeId));
    if (notice) return Alert.alert('Download', notice);
  }
  if (plan.kind === 'resubscribe' || plan.kind === 'imported') {
    void archiveLinkAvailable(item, epoch).then((ok) => ok && offerArchiveDownload(item, show, plan, epoch));
    return;
  }
  offerArchiveDownload(item, show, plan, epoch);
}

/** Stops a download at any step: while the link loads, the show is added, or bytes move. */
export function cancelArchiveDownload(episodeKey: string): void {
  const run = runsByKey.get(episodeKey);
  if (run) stopRun(run, 'cancelled');
}
