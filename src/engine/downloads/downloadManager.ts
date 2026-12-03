/**
 * AntennaPod & Downcast-inspired Offline Download & Local Media File Manager.
 * Uses Expo SDK 58 `expo-file-system` (`Paths`, `Directory`, `File`, `DownloadTask`)
 * and `expo-network` with:
 *  - Coalesced, cached network state (never stampedes iOS NWPathMonitor)
 *  - Configurable bounded download concurrency (`1..3`) with episode-keyed cancellable waiters
 *  - Slot-leak-proof try/finally around every post-acquire operation
 *  - Unique per-transfer `.part` temp files promoted atomically on completion (zero file corruption!)
 *  - No-progress stall watchdog (prevents frozen servers from wedging slots forever)
 *  - Origin-scoped HTTPS Basic Auth and Android `content://` safe reading
 */

import { Directory, DownloadTask, File, Paths } from 'expo-file-system';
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

export { isHlsStreamUrl };

const MEDIA_DIR_NAME = 'pine_media';
const EXPORT_DIR_NAME = 'pine_exports';
const PEAR_DIR_NAME = 'pine_pear_store';
const NETWORK_CACHE_TTL_MS = 2500;
const STALL_WATCHDOG_MS = 180_000; // 3 minutes without progress -> cancel & fail cleanly

interface ActiveTransfer {
  task: DownloadTask;
  token: number;
  partFile: File;
}

interface QueuedSlotWaiter {
  episodeId: string;
  token: number;
  resolve: (acquired: boolean) => void;
}

const activeTransfers = new Map<string, ActiveTransfer>();
const cancelledTokens = new Set<number>();
const pendingWaiters: QueuedSlotWaiter[] = [];
let nextTransferToken = 1;

// Configurable bounded concurrency queue (matches GlobalSettings.concurrentDownloads: 1..3)
let maxConcurrentDownloads = 2;
let runningSlots = 0;

function pumpWaitQueue(): void {
  while (runningSlots < maxConcurrentDownloads && pendingWaiters.length > 0) {
    const next = pendingWaiters.shift();
    if (!next) break;
    if (cancelledTokens.has(next.token)) {
      cancelledTokens.delete(next.token);
      next.resolve(false);
      continue;
    }
    runningSlots++;
    next.resolve(true);
  }
}

export function setMaxConcurrentDownloads(limit: number): void {
  const clamped = Math.max(1, Math.min(3, Math.round(limit) || 2));
  maxConcurrentDownloads = clamped;
  pumpWaitQueue();
}

export function getActiveDownloadCount(): number {
  return activeTransfers.size;
}

async function acquireDownloadSlot(episodeId: string, token: number): Promise<boolean> {
  if (cancelledTokens.has(token)) {
    cancelledTokens.delete(token);
    return false;
  }
  if (runningSlots < maxConcurrentDownloads) {
    runningSlots++;
    return true;
  }
  return new Promise<boolean>((resolve) => {
    pendingWaiters.push({ episodeId, token, resolve });
  });
}

function releaseDownloadSlot(): void {
  runningSlots = Math.max(0, runningSlots - 1);
  pumpWaitQueue();
}

function getMediaDirectory(): Directory {
  const dir = new Directory(Paths.document, MEDIA_DIR_NAME);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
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
  localFileUri?: string;
  fileSizeBytes?: number;
}

function safeDeleteFile(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // ignore cleanup errors
  }
}

export async function downloadEpisodeMedia(
  episode: Episode,
  podcast: Podcast | undefined,
  feedPassword: string | undefined,
  callbacks: DownloadCallbacks
): Promise<DownloadOutcome> {
  if (isHlsStreamUrl(episode.mediaUrl, episode.mimeType)) {
    throw new Error(
      'Adaptive HLS video streams (.m3u8) play directly online and cannot be downloaded as a single file.'
    );
  }
  // Never start a duplicate native transfer for the same episode
  if (
    activeTransfers.has(episode.id) ||
    pendingWaiters.some((w) => w.episodeId === episode.id)
  ) {
    return { cancelled: true };
  }

  const token = nextTransferToken++;
  const acquired = await acquireDownloadSlot(episode.id, token);
  if (!acquired) {
    return { cancelled: true };
  }

  // EVERYTHING after acquiring a slot lives inside try/finally so a slot can NEVER leak!
  let task: DownloadTask | null = null;
  let partFile: File | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let stalledByWatchdog = false;

  const resetWatchdog = () => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      stalledByWatchdog = true;
      try {
        task?.cancel();
      } catch {
        // ignore
      }
    }, STALL_WATCHDOG_MS);
  };

  try {
    if (cancelledTokens.has(token) || activeTransfers.has(episode.id)) {
      return { cancelled: true };
    }

    const mediaDir = getMediaDirectory();
    const ext = inferExtension(episode.mediaUrl, episode.mimeType, episode.mediaType);
    const safeBase = episode.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    const finalFile = new File(mediaDir, `${safeBase}${ext}`);
    // Write to an isolated per-transfer temp file so concurrent retries/cancels can never corrupt finalFile!
    partFile = new File(mediaDir, `${safeBase}.${token}.part`);
    safeDeleteFile(partFile);

    const headers: Record<string, string> = {
      'User-Agent': 'PinePodcastPlayer/1.0 (AntennaPod-Engine)',
    };
    const authHeader = buildScopedBasicAuthHeader(
      episode.mediaUrl,
      podcast?.feedUrl,
      podcast?.settings.username,
      feedPassword
    );
    if (authHeader) {
      headers.Authorization = authHeader;
    }

    task = new DownloadTask(episode.mediaUrl, partFile, {
      headers,
      onProgress: (data) => {
        if (cancelledTokens.has(token)) return;
        resetWatchdog();
        const ratio =
          data.totalBytes > 0
            ? Math.min(1, Math.max(0, data.bytesWritten / data.totalBytes))
            : 0;
        callbacks.onProgress(ratio, data.bytesWritten, data.totalBytes);
      },
    });

    activeTransfers.set(episode.id, { task, token, partFile });
    resetWatchdog();

    const resultFile = await task.downloadAsync();
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }

    if (stalledByWatchdog) {
      safeDeleteFile(partFile);
      throw new Error('Download timed out (no data received for 3 minutes).');
    }

    if (cancelledTokens.has(token) || task.state === 'cancelled' || !resultFile) {
      safeDeleteFile(partFile);
      return { cancelled: true };
    }

    // Atomically promote completed `.part` file into the final media path
    safeDeleteFile(finalFile);
    await resultFile.move(finalFile);

    const size = finalFile.size || episode.fileSizeBytes || 0;
    return {
      cancelled: false,
      localFileUri: finalFile.uri,
      fileSizeBytes: size,
    };
  } catch (err) {
    if (partFile) safeDeleteFile(partFile);
    if (stalledByWatchdog) {
      throw new Error('Download timed out (no data received for 3 minutes).');
    }
    if (cancelledTokens.has(token) || task?.state === 'cancelled') {
      return { cancelled: true };
    }
    throw err;
  } finally {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    const current = activeTransfers.get(episode.id);
    if (current?.token === token) {
      activeTransfers.delete(episode.id);
    }
    cancelledTokens.delete(token);
    try {
      task?.release();
    } catch {
      // ignore
    }
    releaseDownloadSlot();
  }
}

export function cancelEpisodeDownload(episodeId: string): void {
  // Cancel any pending slot waiter immediately
  for (let i = pendingWaiters.length - 1; i >= 0; i--) {
    if (pendingWaiters[i].episodeId === episodeId) {
      const [waiter] = pendingWaiters.splice(i, 1);
      cancelledTokens.add(waiter.token);
      waiter.resolve(false);
    }
  }

  const active = activeTransfers.get(episodeId);
  if (!active) return;
  cancelledTokens.add(active.token);
  try {
    active.task.cancel();
  } catch {
    // ignore
  }
  activeTransfers.delete(episodeId);
  // Temp `.part` cleanup runs safely once downloadAsync settles in finally/catch
}

export function isDownloadActive(episodeId: string): boolean {
  return (
    activeTransfers.has(episodeId) ||
    pendingWaiters.some((w) => w.episodeId === episodeId)
  );
}

export function deleteLocalMediaFile(localFileUri?: string): void {
  if (!localFileUri) return;
  try {
    const file = new File(localFileUri);
    if (file.exists) {
      file.delete();
    }
  } catch {
    // ignore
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
  await sourceFile.copy(destFile);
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
        headers: { 'User-Agent': 'PinePodcastPlayer/1.0 (AntennaPod-Engine)' },
      },
      12_000
    );
    if (probeRes.status === 405 || probeRes.status === 501) {
      probeRes = await fetchWithTimeout(
        effectiveUrl,
        {
          method: 'GET',
          headers: {
            'User-Agent': 'PinePodcastPlayer/1.0 (AntennaPod-Engine)',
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

  let task: DownloadTask | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let stalled = false;

  const resetWatchdog = () => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      stalled = true;
      try {
        task?.cancel();
      } catch {
        // ignore
      }
    }, STALL_WATCHDOG_MS);
  };

  try {
    task = new DownloadTask(effectiveUrl, partFile, {
      headers: { 'User-Agent': 'PinePodcastPlayer/1.0 (AntennaPod-Engine)' },
      onProgress: (data) => {
        resetWatchdog();
        const ratio =
          data.totalBytes > 0
            ? Math.min(1, Math.max(0, data.bytesWritten / data.totalBytes))
            : 0;
        params.onProgress?.(ratio, data.bytesWritten, data.totalBytes);
      },
    });
    resetWatchdog();
    const downloaded = await task.downloadAsync();
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    if (stalled) {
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
    if (watchdogTimer) clearTimeout(watchdogTimer);
    try {
      task?.release();
    } catch {
      // ignore
    }
  }
}

export function getDeviceDiskInfo(): {
  availableDiskBytes: number;
  totalDiskBytes: number;
} {
  let availableDiskBytes = 0;
  let totalDiskBytes = 0;
  try {
    availableDiskBytes = Paths.availableDiskSpace;
    totalDiskBytes = Paths.totalDiskSpace;
  } catch {
    // ignore
  }
  return { availableDiskBytes, totalDiskBytes };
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
