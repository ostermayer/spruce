/**
 * AntennaPod & Downcast-inspired Offline Download & Local Media File Manager.
 * Uses Expo SDK 58 `expo-file-system` (`Paths`, `Directory`, `File`, `DownloadTask`; the legacy
 * `getFreeDiskStorageAsync` for free space) and `expo-network` with:
 *  - Coalesced, cached network state (never stampedes iOS NWPathMonitor)
 *  - Configurable bounded download concurrency (`1..3`) with episode-keyed cancellable waiters
 *  - Slot-leak-proof try/finally around every post-acquire operation
 *  - One stable `<id>.part` file per episode, promoted atomically on completion
 *  - Pause keeps the partial file and its resume state; only Cancel/Delete discard them
 *  - Empty or HTML (captive portal) bodies are rejected before they become "downloaded"
 *  - No-progress stall watchdog (prevents frozen servers from wedging slots forever)
 *  - Origin-scoped HTTPS Basic Auth and Android `content://` safe reading
 */

import {
  Directory,
  DownloadPauseState,
  DownloadProgress,
  DownloadTask,
  DownloadTaskOptions,
  File,
  Paths,
} from 'expo-file-system';
import { getFreeDiskStorageAsync } from 'expo-file-system/legacy';
import * as Network from 'expo-network';
import * as Sharing from 'expo-sharing';
import { Episode, MediaType, Podcast } from '../../models/types';
import { buildScopedBasicAuthHeader } from '../utils/formatters';
import {
  inferImportedMediaMetadata,
  looksLikeHtmlDocument,
  validateDirectMediaUrl,
  validateDownloadedMediaHeaders,
} from './urlImportUtils';
import { fetchWithTimeout } from '../discovery/podcastIndexClient';
import {
  evaluateNetworkDownloadPolicy,
  evaluateNetworkStreamPolicy,
  getNetworkDownloadBlockKind,
  isHlsStreamUrl,
  NetworkBlockKind,
  SimpleNetworkState,
} from './networkPolicy';
import { DownloadSlotGate } from './downloadSlots';
import { CoalescedSignal, isKnownByteCount, readFreeDiskBytes } from './diskSpace';
import {
  mediaFileBaseName,
  partFileName,
  planStartupMediaReconciliation,
  resumeStateFileName,
  selectOrphanArchiveTransfers,
  selectStalePartFiles,
  shouldSniffDownloadForHtml,
  validateDownloadedPayload,
} from './transferPolicy';

export { isHlsStreamUrl };

const MEDIA_DIR_NAME = 'pine_media';
const EXPORT_DIR_NAME = 'pine_exports';
const PEAR_DIR_NAME = 'pine_pear_store';
const NETWORK_CACHE_TTL_MS = 2500;
const STALL_WATCHDOG_MS = 180_000; // 3 minutes without progress -> cancel & fail cleanly
const STALL_CHECK_INTERVAL_MS = 30_000; // Single 30s sweep across all active transfers

interface StallWatchdogEntry {
  lastProgressAt: number;
  stalled: boolean;
  onStall: () => void;
}

const activeWatchdogs = new Set<StallWatchdogEntry>();
let stallSweepInterval: ReturnType<typeof setInterval> | null = null;

function stopStallSweepIfIdle(): void {
  if (activeWatchdogs.size === 0 && stallSweepInterval !== null) {
    clearInterval(stallSweepInterval);
    stallSweepInterval = null;
  }
}

function ensureStallSweepRunning(): void {
  if (stallSweepInterval !== null || activeWatchdogs.size === 0) return;
  stallSweepInterval = setInterval(() => {
    const now = Date.now();
    for (const entry of Array.from(activeWatchdogs)) {
      if (now - entry.lastProgressAt >= STALL_WATCHDOG_MS) {
        entry.stalled = true;
        activeWatchdogs.delete(entry);
        try {
          entry.onStall();
        } catch {
          // ignore
        }
      }
    }
    stopStallSweepIfIdle();
  }, STALL_CHECK_INTERVAL_MS);
}

interface TransferEntry {
  token: number;
  task: DownloadTask | null;
  /** Resolves once the transfer settled; a new attempt waits for a stopping one. */
  settled: Promise<void>;
}

/** Every transfer from its first slot request until it settles, keyed by episode id. */
const transfers = new Map<string, TransferEntry>();
const cancelledTokens = new Set<number>();
const pausedTokens = new Set<number>();
// Matches GlobalSettings.concurrentDownloads (1..3)
const slotGate = new DownloadSlotGate();
/** Partial files of URL imports in flight; the startup sweep must not touch them. */
const activeImportPartNames = new Set<string>();
let nextTransferToken = 1;
/**
 * Long enough to take in a burst (a bulk delete, or a settle and the caller's rollback delete
 * right after it), short enough that the free-space row still feels immediate.
 */
const STORAGE_CHANGE_COALESCE_MS = 250;
const storageChanges = new CoalescedSignal(STORAGE_CHANGE_COALESCE_MS);

export function setMaxConcurrentDownloads(limit: number): void {
  slotGate.setLimit(limit);
}

/**
 * Calls `listener` shortly after Spruce's files change the space they take: a transfer or URL
 * import settled (its partial file moved, deleted or kept), a local import was copied, or this
 * module deleted a file or folder (a download, a partial file, a sweep, the Pear store).
 * Callers never announce their own changes: some change no status a screen sees (a Cancel with
 * no transfer running, a rollback right after a settle or a failed import save). A burst gives
 * one call, after the burst (`CoalescedSignal`). Returns the unsubscribe.
 */
export function onStorageChanged(listener: () => void): () => void {
  return storageChanges.subscribe(listener);
}

export function getActiveDownloadCount(): number {
  let count = 0;
  for (const entry of transfers.values()) if (entry.task) count++;
  return count;
}

function isStopping(entry: TransferEntry): boolean {
  return cancelledTokens.has(entry.token) || pausedTokens.has(entry.token);
}

/** An attempt stopped before its native transfer began; a Cancel also drops earlier bytes. */
function stoppedBeforeTransfer(episodeId: string, entry: TransferEntry): DownloadOutcome {
  if (cancelledTokens.has(entry.token)) {
    discardPartialTransfer(episodeId);
    return { cancelled: true };
  }
  return { cancelled: true, paused: true };
}

function getMediaDirectory(): Directory {
  const dir = new Directory(Paths.document, MEDIA_DIR_NAME);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

/** Current absolute URI of the media folder; iOS can move it when the app updates. */
export function getMediaDirectoryUri(): string {
  return getMediaDirectory().uri;
}

function getExportDirectory(): Directory {
  const dir = new Directory(Paths.cache, EXPORT_DIR_NAME);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

function inferExtension(url: string, mimeType: string, mediaType: MediaType): string {
  const cleanUrl = url.split('?')[0].toLowerCase();
  const match = cleanUrl.match(/\.(mp3|m4a|aac|ogg|opus|wav|flac|mp4|m4v|mov|webm)$/);
  if (match) return `.${match[1]}`;

  const mime = mimeType.toLowerCase();
  if (mime.includes('x-m4v')) return '.m4v';
  if (mime.includes('mp4') || mime.includes('m4a')) return mediaType === 'video' ? '.mp4' : '.m4a';
  if (mime.includes('ogg')) return '.ogg';
  if (mime.includes('opus')) return '.opus';
  if (mime.includes('wav')) return '.wav';
  if (mime.includes('webm')) return '.webm';
  if (mime.includes('quicktime')) return '.mov';
  return mediaType === 'video' ? '.mp4' : '.mp3';
}

// Coalesced & cached network state so concurrent downloads NEVER stampede iOS NWPathMonitor.
let cachedNetworkState: SimpleNetworkState | null = null;
let cachedNetworkAt = 0;
let inFlightNetworkCheck: Promise<SimpleNetworkState | null> | null = null;

async function getCoalescedNetworkState(
  forceRefresh = false
): Promise<SimpleNetworkState | null> {
  const now = Date.now();
  if (!forceRefresh && cachedNetworkState && now - cachedNetworkAt < NETWORK_CACHE_TTL_MS) {
    return cachedNetworkState;
  }
  if (inFlightNetworkCheck) return inFlightNetworkCheck;

  inFlightNetworkCheck = Network.getNetworkStateAsync()
    .then((state) => {
      cachedNetworkState = state;
      cachedNetworkAt = Date.now();
      return state;
    })
    .catch(() => cachedNetworkState)
    .finally(() => {
      inFlightNetworkCheck = null;
    });

  return inFlightNetworkCheck;
}

export function getCachedNetworkDownloadBlock(wifiOnly: boolean): NetworkBlockKind {
  return getNetworkDownloadBlockKind(cachedNetworkState, wifiOnly);
}

export async function canDownloadOnCurrentNetwork(
  wifiOnly: boolean
): Promise<{ allowed: boolean; wifiBlocked?: boolean; offline?: boolean; reason?: string }> {
  let state = await getCoalescedNetworkState();
  if (!state) {
    state = await getCoalescedNetworkState(true);
  }
  return evaluateNetworkDownloadPolicy(state, wifiOnly);
}

export async function canStreamOnCurrentNetwork(
  wifiOnlyStreaming: boolean
): Promise<{ allowed: boolean; reason?: string }> {
  const state = await getCoalescedNetworkState();
  return evaluateNetworkStreamPolicy(state, wifiOnlyStreaming);
}

/**
 * Subscribes to ALL network transitions (reconnect, drop to cellular, offline) so the
 * store can keep UI labels reactive, drain queues on reconnect, and pause cellular
 * transfers if Wi-Fi Only is enabled.
 */
export function subscribeToNetworkState(
  onChange: (state: SimpleNetworkState) => void
): () => void {
  getCoalescedNetworkState(true)
    .then((st) => {
      if (st) onChange(st);
    })
    .catch(() => {});
  const sub = Network.addNetworkStateListener((evt) => {
    cachedNetworkState = evt;
    cachedNetworkAt = Date.now();
    onChange(evt);
  });
  return () => sub.remove();
}

export interface DownloadCallbacks {
  onProgress: (progress: number, bytesWritten: number, totalBytes: number) => void;
}

export interface DownloadOutcome {
  cancelled: boolean;
  /** True when a pause stopped the transfer; its partial file is kept for the next attempt. */
  paused?: boolean;
  localFileUri?: string;
  fileSizeBytes?: number;
}

export interface DownloadMediaOptions {
  /** False for transfers the store lets skip its concurrency limit (stream caches). */
  useSlot?: boolean;
}

const STALL_ERROR_MESSAGE = 'Download timed out (no data received for 3 minutes).';

/** Every file this module deletes goes through here, so each delete that frees space is told. */
function safeDeleteFile(file: File): void {
  try {
    if (!file.exists) return;
    file.delete();
    storageChanges.schedule();
  } catch {
    // ignore cleanup errors
  }
}

function releaseTask(task: DownloadTask | null): void {
  try {
    task?.release();
  } catch {
    // ignore
  }
}

function discardPartialTransfer(episodeId: string): void {
  try {
    const dir = getMediaDirectory();
    safeDeleteFile(new File(dir, partFileName(episodeId)));
    safeDeleteFile(new File(dir, resumeStateFileName(episodeId)));
  } catch {
    // ignore cleanup errors
  }
}

interface SavedResumeState {
  url: string;
  fileUri: string;
  resumeData: string;
}

function readResumeState(episodeId: string, url: string, partFile: File): DownloadPauseState | null {
  try {
    const file = new File(getMediaDirectory(), resumeStateFileName(episodeId));
    if (!file.exists) return null;
    const saved = JSON.parse(file.textSync()) as Partial<SavedResumeState>;
    if (saved.url !== url || saved.fileUri !== partFile.uri || !saved.resumeData) return null;
    return { url, fileUri: partFile.uri, isDirectory: false, resumeData: saved.resumeData };
  } catch {
    return null;
  }
}

/** Saves resume data without request headers, so no credential is written to disk. */
async function persistResumeState(episodeId: string, task: DownloadTask | null): Promise<void> {
  try {
    if (!task || task.state !== 'paused') return;
    const { url, fileUri, resumeData } = task.savable();
    if (!resumeData) return;
    const saved: SavedResumeState = { url, fileUri, resumeData };
    const file = new File(getMediaDirectory(), resumeStateFileName(episodeId));
    file.create({ overwrite: true });
    await file.write(JSON.stringify(saved));
  } catch {
    // Without saved state the next attempt starts from byte 0.
  }
}

function buildDownloadHeaders(
  episode: Episode,
  podcast: Podcast | undefined,
  feedPassword: string | undefined
): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'SprucePodcastPlayer/1.0',
  };
  const authHeader = buildScopedBasicAuthHeader(
    episode.mediaUrl,
    podcast?.feedUrl,
    podcast?.settings.username,
    feedPassword
  );
  if (authHeader) headers.Authorization = authHeader;
  return headers;
}

export function createStallWatchdog(onStall: () => void) {
  const entry: StallWatchdogEntry = {
    lastProgressAt: Date.now(),
    stalled: false,
    onStall,
  };
  const kick = () => {
    entry.lastProgressAt = Date.now();
    if (!entry.stalled && !activeWatchdogs.has(entry)) {
      activeWatchdogs.add(entry);
      ensureStallSweepRunning();
    }
  };
  const stop = () => {
    activeWatchdogs.delete(entry);
    stopStallSweepIfIdle();
  };
  return { kick, stop, isStalled: () => entry.stalled };
}

export function getActiveStallWatchdogCount(): number {
  return activeWatchdogs.size;
}

/** Captive portals and login pages answer 200 with an HTML body; never keep one as media. */
async function assertMediaPayload(file: File): Promise<void> {
  const sizeBytes = file.size || 0;
  let leadingText: string | undefined;
  if (shouldSniffDownloadForHtml(sizeBytes)) {
    try {
      leadingText = await file.text();
    } catch {
      // Binary media does not decode as UTF-8 text, so it is not HTML.
    }
  }
  const verdict = validateDownloadedPayload({ sizeBytes, leadingText });
  if (!verdict.ok) throw new Error(verdict.error);
}

/** Resumes from saved state when it matches this URL; otherwise starts at byte 0. */
async function startOrResumeTask(
  episodeId: string,
  url: string,
  partFile: File,
  taskOptions: DownloadTaskOptions,
  entry: TransferEntry,
  mustStop: () => boolean
): Promise<File | null> {
  const saved = readResumeState(episodeId, url, partFile);
  if (saved) {
    try {
      entry.task = DownloadTask.fromSavable(saved, taskOptions);
      return await entry.task.resumeAsync();
    } catch (err) {
      if (mustStop()) throw err;
      releaseTask(entry.task);
      entry.task = null;
    }
  }
  discardPartialTransfer(episodeId);
  entry.task = new DownloadTask(url, partFile, taskOptions);
  return entry.task.downloadAsync();
}

async function promoteToFinalFile(
  resultFile: File,
  episode: Episode,
  mediaDir: Directory
): Promise<DownloadOutcome> {
  await assertMediaPayload(resultFile);
  const ext = inferExtension(episode.mediaUrl, episode.mimeType, episode.mediaType);
  const finalFile = new File(mediaDir, `${mediaFileBaseName(episode.id)}${ext}`);
  safeDeleteFile(finalFile);
  await resultFile.move(finalFile);
  discardPartialTransfer(episode.id);
  return {
    cancelled: false,
    localFileUri: finalFile.uri,
    fileSizeBytes: finalFile.size || episode.fileSizeBytes || 0,
  };
}

async function runTransfer(
  episode: Episode,
  podcast: Podcast | undefined,
  feedPassword: string | undefined,
  callbacks: DownloadCallbacks,
  entry: TransferEntry
): Promise<DownloadOutcome> {
  const { token } = entry;
  if (isStopping(entry)) return { cancelled: true, paused: !cancelledTokens.has(token) };
  const mediaDir = getMediaDirectory();
  const partFile = new File(mediaDir, partFileName(episode.id));
  const watchdog = createStallWatchdog(() => entry.task?.cancel());
  const onProgress = (data: DownloadProgress) => {
    if (isStopping(entry)) return;
    watchdog.kick();
    const ratio =
      data.totalBytes > 0 ? Math.min(1, Math.max(0, data.bytesWritten / data.totalBytes)) : 0;
    callbacks.onProgress(ratio, data.bytesWritten, data.totalBytes);
  };
  const taskOptions = { headers: buildDownloadHeaders(episode, podcast, feedPassword), onProgress };
  const mustStop = () => isStopping(entry) || watchdog.isStalled();
  try {
    watchdog.kick();
    const result = await startOrResumeTask(episode.id, episode.mediaUrl, partFile, taskOptions, entry, mustStop);
    watchdog.stop();
    if (watchdog.isStalled()) throw new Error(STALL_ERROR_MESSAGE);
    if (cancelledTokens.has(token)) {
      discardPartialTransfer(episode.id);
      return { cancelled: true };
    }
    if (!result) {
      await persistResumeState(episode.id, entry.task);
      return { cancelled: true, paused: pausedTokens.has(token) };
    }
    return await promoteToFinalFile(result, episode, mediaDir);
  } catch (err) {
    watchdog.stop();
    if (pausedTokens.has(token) && !cancelledTokens.has(token)) {
      return { cancelled: true, paused: true };
    }
    discardPartialTransfer(episode.id);
    if (watchdog.isStalled()) throw new Error(STALL_ERROR_MESSAGE);
    if (cancelledTokens.has(token) || entry.task?.state === 'cancelled') return { cancelled: true };
    throw err;
  } finally {
    watchdog.stop();
    releaseTask(entry.task);
  }
}

export async function downloadEpisodeMedia(
  episode: Episode,
  podcast: Podcast | undefined,
  feedPassword: string | undefined,
  callbacks: DownloadCallbacks,
  options: DownloadMediaOptions = {}
): Promise<DownloadOutcome> {
  if (isHlsStreamUrl(episode.mediaUrl, episode.mimeType)) {
    throw new Error(
      'Adaptive HLS video streams (.m3u8) play directly online and cannot be downloaded as a single file.'
    );
  }
  const prior = transfers.get(episode.id);
  // Never start a duplicate native transfer for the same episode
  if (prior && !isStopping(prior)) return { cancelled: true };

  let markSettled: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    markSettled = resolve;
  });
  // Registered before any wait, so a Cancel or Pause during the wait stops this attempt.
  const entry: TransferEntry = { token: nextTransferToken++, task: null, settled };
  transfers.set(episode.id, entry);
  try {
    // A pausing or cancelling transfer still owns the partial file; wait until it settles.
    if (prior) await prior.settled;
    if (isStopping(entry)) return stoppedBeforeTransfer(episode.id, entry);
    const lease = await slotGate.acquire(episode.id, { useSlot: options.useSlot !== false });
    if (!lease.acquired) return stoppedBeforeTransfer(episode.id, entry);
    try {
      return await runTransfer(episode, podcast, feedPassword, callbacks, entry);
    } finally {
      lease.release();
    }
  } finally {
    if (transfers.get(episode.id) === entry) transfers.delete(episode.id);
    cancelledTokens.delete(entry.token);
    pausedTokens.delete(entry.token);
    markSettled();
    // A paused or finished transfer deletes nothing, yet its file grew while it ran.
    storageChanges.schedule();
  }
}

/** The user's Cancel or Delete: stop the transfer and discard its partial data. */
export function cancelEpisodeDownload(episodeId: string): void {
  const entry = transfers.get(episodeId);
  if (!entry) {
    discardPartialTransfer(episodeId);
    return;
  }
  cancelledTokens.add(entry.token);
  slotGate.cancelWaiters(episodeId);
  try {
    entry.task?.cancel();
  } catch {
    // ignore
  }
  // The partial file is deleted once the transfer settles.
}

/**
 * Network blocks and the queue pause: stop the transfer but keep its partial file and
 * resume state, so the next attempt continues where this one stopped.
 */
export function pauseEpisodeDownload(episodeId: string): void {
  const entry = transfers.get(episodeId);
  if (!entry || cancelledTokens.has(entry.token)) return;
  pausedTokens.add(entry.token);
  slotGate.cancelWaiters(episodeId);
  try {
    entry.task?.pause();
  } catch {
    // The transfer already finished or failed; it settles on its own.
  }
}

export function isDownloadActive(episodeId: string): boolean {
  return transfers.has(episodeId);
}

/**
 * Reconciles downloaded episode files, stale `.part`/`.resume.json` files, and orphan Archive
 * transfer files in a single `Directory.list()` pass instead of N synchronous `File.exists`
 * `stat()` calls plus two separate directory listings. Files present in the listing take the
 * O(1) fast path; every listing miss and external/percent-encoded URI is confirmed via
 * `localFileExists` so a transient or empty directory listing never clears download records.
 */
export function reconcileMediaDirectoryOnStartup(
  episodes: readonly Pick<Episode, 'id' | 'downloadStatus' | 'localFileUri'>[]
): {
  missingEpisodeIds: string[];
  deletedPartCount: number;
  deletedOrphanCount: number;
} {
  let mediaDir: Directory;
  const fileByName = new Map<string, File>();
  const mediaFileNames: string[] = [];
  try {
    mediaDir = getMediaDirectory();
    const files = mediaDir
      .list()
      .filter((entry): entry is File => entry instanceof File);
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      fileByName.set(file.name, file);
      mediaFileNames.push(file.name);
    }
  } catch {
    // If listing fails, fall back safely to per-episode existence checks and skip sweeps.
    const missingEpisodeIds: string[] = [];
    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      if (ep.downloadStatus === 'downloaded' && !localFileExists(ep.localFileUri)) {
        missingEpisodeIds.push(ep.id);
      }
    }
    return { missingEpisodeIds, deletedPartCount: 0, deletedOrphanCount: 0 };
  }

  const plan = planStartupMediaReconciliation({
    episodes,
    mediaDirUri: mediaDir.uri,
    mediaFileNames,
    activeTransferEpisodeIds: transfers.keys(),
    activeImportPartNames,
    checkFileExists: localFileExists,
  });

  for (let i = 0; i < plan.stalePartFileNames.length; i++) {
    const file = fileByName.get(plan.stalePartFileNames[i]);
    if (file) safeDeleteFile(file);
  }
  for (let i = 0; i < plan.orphanArchiveFileNames.length; i++) {
    const file = fileByName.get(plan.orphanArchiveFileNames[i]);
    if (file) safeDeleteFile(file);
  }

  return {
    missingEpisodeIds: plan.missingEpisodeIds,
    deletedPartCount: plan.stalePartFileNames.length,
    deletedOrphanCount: plan.orphanArchiveFileNames.length,
  };
}

/**
 * Deletes partial files left by killed or abandoned transfers. Partial files of episodes
 * that are still queued are kept so those downloads resume.
 */
export function sweepStalePartFiles(resumableEpisodeIds: Iterable<string>): number {
  try {
    const keep = new Set(resumableEpisodeIds);
    for (const id of transfers.keys()) keep.add(id);
    const files = getMediaDirectory()
      .list()
      .filter((entry): entry is File => entry instanceof File)
      .filter((file) => !activeImportPartNames.has(file.name));
    const stale = new Set(selectStalePartFiles(files.map((f) => f.name), keep));
    const doomed = files.filter((file) => stale.has(file.name));
    doomed.forEach(safeDeleteFile);
    return doomed.length;
  } catch {
    return 0;
  }
}

/**
 * Deletes Archive restore files no episode references (`selectOrphanArchiveTransfers`). Run
 * at launch, before any restore can be between its transfer and its commit; a running
 * transfer's files are kept all the same.
 */
export function sweepOrphanArchiveTransfers(referencedUris: Iterable<string | undefined>): number {
  try {
    const referenced = new Set<string>();
    for (const uri of referencedUris) if (uri) referenced.add(uri.slice(uri.lastIndexOf('/') + 1));
    const running = [...transfers.keys()].map(mediaFileBaseName);
    const files = getMediaDirectory()
      .list()
      .filter((entry): entry is File => entry instanceof File);
    const orphans = new Set(selectOrphanArchiveTransfers(files.map((f) => f.name), referenced));
    const doomed = files.filter(
      (file) => orphans.has(file.name) && !running.some((base) => file.name.startsWith(base))
    );
    doomed.forEach(safeDeleteFile);
    return doomed.length;
  } catch {
    return 0;
  }
}

export function deleteLocalMediaFile(localFileUri?: string): void {
  if (!localFileUri) return;
  try {
    safeDeleteFile(new File(localFileUri));
  } catch {
    // A malformed URI names no file to delete.
  }
}

export function localFileExists(localFileUri?: string): boolean {
  if (!localFileUri) return false;
  try {
    const file = new File(localFileUri);
    return file.exists;
  } catch {
    return false;
  }
}

export async function copyImportedMediaFile(
  sourceUri: string,
  originalName: string,
  episodeId: string
): Promise<{ localFileUri: string; fileSizeBytes: number }> {
  const mediaDir = getMediaDirectory();
  const extMatch = originalName.toLowerCase().match(/\.[a-z0-9]{2,5}$/);
  const ext = extMatch ? extMatch[0] : '.mp3';
  const destFile = new File(mediaDir, `imported_${episodeId}${ext}`);
  safeDeleteFile(destFile);
  const sourceFile = new File(sourceUri);
  try {
    await sourceFile.copy(destFile);
  } catch (err) {
    // A copy that stops midway can leave part of the file, and no sweep looks for imports.
    safeDeleteFile(destFile);
    throw err;
  }
  storageChanges.schedule();
  return {
    localFileUri: destFile.uri,
    fileSizeBytes: destFile.size || 0,
  };
}

export interface DirectUrlMediaImportResult {
  normalizedUrl: string;
  localFileUri: string;
  fileSizeBytes: number;
  title: string;
  filename: string;
  mimeType: string;
  mediaType: MediaType;
}

/**
 * Validates and atomically downloads a direct audio/video URL into Pine's `pine_media/`
 * directory (`.part` -> final file), rejecting non-media HTML pages cleanly.
 */
export async function downloadDirectMediaToLibrary(params: {
  rawUrl: string;
  customTitle?: string;
  episodeId: string;
  onProgress?: (progress: number, bytesWritten: number, totalBytes: number) => void;
}): Promise<DirectUrlMediaImportResult> {
  const urlCheck = validateDirectMediaUrl(params.rawUrl);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) {
    throw new Error(urlCheck.error || 'Invalid media URL.');
  }

  let effectiveUrl = urlCheck.normalizedUrl;
  let contentType: string | null = null;
  let contentDisposition: string | null = null;

  // 1. Preflight HEAD (with fallback to 1-byte Range GET if server rejects HEAD) to validate HTTP 2xx + non-HTML
  try {
    let probeRes = await fetchWithTimeout(
      effectiveUrl,
      {
        method: 'HEAD',
        headers: { 'User-Agent': 'SprucePodcastPlayer/1.0' },
      },
      12_000
    );
    if (probeRes.status === 405 || probeRes.status === 501) {
      probeRes = await fetchWithTimeout(
        effectiveUrl,
        {
          method: 'GET',
          headers: {
            'User-Agent': 'SprucePodcastPlayer/1.0',
            Range: 'bytes=0-0',
          },
        },
        12_000
      );
    }
    if (probeRes.url && /^https?:\/\//i.test(probeRes.url)) {
      effectiveUrl = probeRes.url;
    }
    contentType = probeRes.headers.get('content-type');
    contentDisposition = probeRes.headers.get('content-disposition');

    const headerCheck = validateDownloadedMediaHeaders({
      status: probeRes.status,
      contentType,
      contentDisposition,
      url: effectiveUrl,
    });
    if (!headerCheck.ok) {
      throw new Error(headerCheck.error || 'URL is not a downloadable media file.');
    }
  } catch (err) {
    // Re-throw explicit HTTP/HTML validation rejections; ignore transient HEAD-unsupported network quirks and let DownloadTask verify
    if (
      err instanceof Error &&
      (err.message.includes('HTTP ') ||
        err.message.includes('web page (HTML)') ||
        err.message.includes('playable audio or video') ||
        err.message.includes('HLS/DASH'))
    ) {
      throw err;
    }
  }

  const meta = inferImportedMediaMetadata({
    url: effectiveUrl,
    customTitle: params.customTitle,
    contentDisposition,
    contentType,
  });

  const mediaDir = getMediaDirectory();
  const safeBase = params.episodeId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const partFile = new File(mediaDir, `imported_${safeBase}.part`);
  const finalFile = new File(mediaDir, `imported_${safeBase}${meta.extension}`);
  safeDeleteFile(partFile);
  activeImportPartNames.add(partFile.name);

  let task: DownloadTask | null = null;
  const watchdog = createStallWatchdog(() => {
    try {
      task?.cancel();
    } catch {
      // ignore
    }
  });

  try {
    task = new DownloadTask(effectiveUrl, partFile, {
      headers: { 'User-Agent': 'SprucePodcastPlayer/1.0' },
      onProgress: (data) => {
        watchdog.kick();
        const ratio =
          data.totalBytes > 0
            ? Math.min(1, Math.max(0, data.bytesWritten / data.totalBytes))
            : 0;
        params.onProgress?.(ratio, data.bytesWritten, data.totalBytes);
      },
    });
    watchdog.kick();
    const downloaded = await task.downloadAsync();
    watchdog.stop();
    if (watchdog.isStalled()) {
      safeDeleteFile(partFile);
      throw new Error('Download timed out while fetching media URL.');
    }
    if (!downloaded || !partFile.exists || (partFile.size || 0) === 0) {
      safeDeleteFile(partFile);
      throw new Error('Downloaded file was empty.');
    }

    // Defense-in-depth HTML sniff for any downloaded file under 512 KiB (catches HEAD/GET mismatches too)
    if ((partFile.size || 0) < 512 * 1024) {
      try {
        const leadingText = await partFile.text();
        if (looksLikeHtmlDocument(leadingText)) {
          safeDeleteFile(partFile);
          throw new Error(
            'That URL returned a web page (HTML), not an audio or video file. Paste a direct link to an MP3, M4A, or MP4 file.'
          );
        }
      } catch (sniffErr) {
        if (sniffErr instanceof Error && sniffErr.message.includes('web page (HTML)')) {
          throw sniffErr;
        }
        // Binary audio/video file failed UTF-8 text decode -> definitely not HTML!
      }
    }

    safeDeleteFile(finalFile);
    await downloaded.move(finalFile);
    params.onProgress?.(1, finalFile.size || 0, finalFile.size || 0);

    return {
      normalizedUrl: effectiveUrl,
      localFileUri: finalFile.uri,
      fileSizeBytes: finalFile.size || 0,
      title: meta.title,
      filename: meta.filename,
      mimeType: meta.mimeType,
      mediaType: meta.mediaType,
    };
  } catch (err) {
    safeDeleteFile(partFile);
    throw err;
  } finally {
    activeImportPartNames.delete(partFile.name);
    watchdog.stop();
    try {
      task?.release();
    } catch {
      // ignore
    }
    storageChanges.schedule();
  }
}

export interface DeviceDiskInfo {
  /** Free space as the phone's Settings shows it (`diskSpace.ts`); 0 when unknown. */
  availableDiskBytes: number;
  /** 0 when unknown. */
  totalDiskBytes: number;
}

export async function getDeviceDiskInfo(): Promise<DeviceDiskInfo> {
  const availableDiskBytes = await readFreeDiskBytes({
    readSettingsFreeBytes: getFreeDiskStorageAsync,
    readStrictFreeBytes: () => Paths.availableDiskSpace,
  });
  return { availableDiskBytes, totalDiskBytes: readTotalDiskBytes() };
}

function readTotalDiskBytes(): number {
  try {
    const total = Paths.totalDiskSpace;
    return isKnownByteCount(total) ? total : 0;
  } catch {
    return 0;
  }
}

export function getPearStoragePath(): string {
  const dir = new Directory(Paths.document, PEAR_DIR_NAME);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir.uri.replace(/^file:\/\//, '');
}

export function deletePearStorageDirectory(): void {
  try {
    const dir = new Directory(Paths.document, PEAR_DIR_NAME);
    if (dir.exists) {
      dir.delete();
      storageChanges.schedule();
    }
  } catch {
    // ignore cleanup failures
  }
}

export async function shareTextAsFile(
  filename: string,
  content: string,
  mimeType: string,
  dialogTitle: string
): Promise<void> {
  const exportDir = getExportDirectory();
  const file = new File(exportDir, filename);
  safeDeleteFile(file);
  file.create({ overwrite: true });
  await file.write(content);

  const canShare = await Sharing.isAvailableAsync();
  if (!canShare) {
    throw new Error('Native sharing is not available on this device.');
  }
  await Sharing.shareAsync(file.uri, {
    mimeType,
    dialogTitle,
  });
}

export async function readTextFileFromUri(uri: string): Promise<string> {
  try {
    const file = new File(uri);
    return await file.text();
  } catch (err) {
    // Android `content://` intents sometimes require copying into cache before reading text
    if (uri.startsWith('content://')) {
      const exportDir = getExportDirectory();
      const tempCopy = new File(exportDir, `incoming_${Date.now()}.tmp`);
      try {
        safeDeleteFile(tempCopy);
        const src = new File(uri);
        await src.copy(tempCopy);
        return await tempCopy.text();
      } finally {
        safeDeleteFile(tempCopy);
      }
    }
    throw err;
  }
}
