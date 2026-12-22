/**
 * Pure download-transfer rules: which transfers a network change or a queue pause stops,
 * whether a finished transfer still matches its episode, how a refreshed enclosure URL keeps
 * or re-queues a download, which leftover partial files are stale, and how a stored media
 * path follows the app container when iOS moves it.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { Episode } from '../../models/types';
import { NetworkBlockKind } from './networkPolicy';
import { looksLikeHtmlDocument } from './urlImportUtils';

export type TransferStopReason = 'network' | 'user_pause';

export interface ActiveTransferSets {
  activeIds: readonly string[];
  /** Stream caches that run quietly while an episode streams. */
  silentIds: ReadonlySet<string>;
  /** Downloads the user confirmed over cellular ("Download Anyway"). */
  wifiBypassIds: ReadonlySet<string>;
}

export interface TransferStopPlan {
  /** Visible downloads: pause, keep the partial file, and return to the queue. */
  pauseIds: string[];
  /** Silent stream caches: cancel; they restart the next time the episode streams. */
  cancelIds: string[];
}

const EMPTY_STOP_PLAN: TransferStopPlan = { pauseIds: [], cancelIds: [] };

/**
 * Network events repeat without a real transition (Android capability updates, iOS path
 * updates), so only a change into a blocking state may stop transfers.
 */
export function shouldStopTransfersOnNetworkChange(
  previous: NetworkBlockKind | null,
  next: NetworkBlockKind
): boolean {
  return next !== 'none' && next !== previous;
}

export function selectTransfersToStop(
  transfers: ActiveTransferSets,
  block: NetworkBlockKind,
  reason: TransferStopReason
): TransferStopPlan {
  const visible = transfers.activeIds.filter((id) => !transfers.silentIds.has(id));
  if (reason === 'user_pause') {
    return { pauseIds: visible, cancelIds: [] };
  }
  if (block === 'none') return EMPTY_STOP_PLAN;
  const silent = transfers.activeIds.filter((id) => transfers.silentIds.has(id));
  const pauseIds =
    block === 'wifi_only'
      ? visible.filter((id) => !transfers.wifiBypassIds.has(id))
      : visible;
  return { pauseIds, cancelIds: silent };
}

// Ad-measurement prefixes that wrap the real enclosure URL and rotate between refreshes.
const TRACKING_PREFIX_PATTERNS: readonly RegExp[] = [
  /^(?:dts|www)\.podtrac\.com\/(?:pts\/)?redirect\.[a-z0-9]+\//i,
  /^chtbl\.com\/track\/[^/]+\//i,
  /^chrt\.fm\/track\/[^/]+\//i,
  /^pdst\.fm\/e\//i,
  /^op3\.dev\/e(?:,[^/]*)?\//i,
  /^prfx\.byspotify\.com\/e\//i,
  /^verifi\.podscribe\.com\/rss\/p\//i,
  /^mgln\.ai\/e\/[^/]+\//i,
  /^arttrk\.com\/p\/[^/]+\//i,
  /^pfx\.vpixl\.com\/[^/]+\//i,
];

function stripTrackingPrefixes(hostAndPath: string): string {
  let current = hostAndPath;
  // Prefixes nest (podtrac in front of chartable), so strip until none matches.
  let pattern = TRACKING_PREFIX_PATTERNS.find((p) => p.test(current));
  while (pattern) {
    current = current.replace(pattern, '').replace(/^https?:\/\//i, '');
    pattern = TRACKING_PREFIX_PATTERNS.find((p) => p.test(current));
  }
  return current;
}

/**
 * Canonical identity of an enclosure: scheme, query, fragment and known tracking prefixes
 * removed, host lower-cased. Two URLs with the same canonical form serve the same media.
 */
export function canonicalMediaUrl(url: string): string {
  const withoutScheme = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const withoutQuery = withoutScheme.split(/[?#]/)[0];
  const stripped = stripTrackingPrefixes(withoutQuery);
  const slash = stripped.indexOf('/');
  if (slash < 0) return stripped.toLowerCase();
  return stripped.slice(0, slash).toLowerCase() + stripped.slice(slash);
}

type MediaSource = Pick<Episode, 'mediaUrl' | 'mediaType'>;

export function isSameMediaSource(a: MediaSource, b: MediaSource): boolean {
  return a.mediaType === b.mediaType && canonicalMediaUrl(a.mediaUrl) === canonicalMediaUrl(b.mediaUrl);
}

/** A finished transfer may only be committed while the episode still points at that media. */
export function shouldCommitDownload(
  downloadedFrom: MediaSource,
  current: MediaSource | undefined
): boolean {
  return current !== undefined && isSameMediaSource(downloadedFrom, current);
}

export type RefreshedDownloadAction = 'unchanged' | 'keep' | 'requeue' | 'reset';

export interface RefreshedDownloadPlan {
  action: RefreshedDownloadAction;
  /** Delete the old local file (only when its media is gone for good). */
  deleteFile: boolean;
}

function isProtectedFromRefreshReset(existing: Episode, isCurrent: boolean): boolean {
  const inProgress = !existing.isPlayed && existing.positionMs > 0;
  return isCurrent || existing.isStarred || inProgress;
}

/**
 * Decides what a feed refresh does with a download when the enclosure URL changes.
 * A rotated token or tracking prefix keeps the file. A real media change never deletes the
 * file of the current, starred or in-progress episode, and re-queues an unplayed download.
 */
export function planRefreshedDownload(
  existing: Episode,
  incoming: MediaSource,
  isCurrent: boolean
): RefreshedDownloadPlan {
  if (existing.mediaUrl === incoming.mediaUrl && existing.mediaType === incoming.mediaType) {
    return { action: 'unchanged', deleteFile: false };
  }
  const sameMedia = isSameMediaSource(existing, incoming);
  switch (existing.downloadStatus) {
    case 'downloaded':
      if (sameMedia || isProtectedFromRefreshReset(existing, isCurrent)) {
        return { action: 'keep', deleteFile: false };
      }
      return { action: existing.isPlayed ? 'reset' : 'requeue', deleteFile: true };
    case 'queued':
    case 'downloading':
      return { action: sameMedia ? 'keep' : 'requeue', deleteFile: false };
    default:
      return { action: 'reset', deleteFile: false };
  }
}

export type DownloadStateFields = Pick<
  Episode,
  | 'downloadStatus'
  | 'downloadProgress'
  | 'downloadedAutomatically'
  | 'localFileUri'
  | 'downloadedAt'
  | 'downloadError'
>;

export function refreshedDownloadFields(
  existing: Episode,
  plan: RefreshedDownloadPlan
): DownloadStateFields {
  if (plan.action === 'unchanged' || plan.action === 'keep') {
    return {
      downloadStatus: existing.downloadStatus,
      downloadProgress: existing.downloadProgress,
      downloadedAutomatically: existing.downloadedAutomatically,
      localFileUri: existing.localFileUri,
      downloadedAt: existing.downloadedAt,
      downloadError: existing.downloadError,
    };
  }
  return {
    downloadStatus: plan.action === 'requeue' ? 'queued' : 'not_downloaded',
    downloadProgress: 0,
    downloadedAutomatically:
      plan.action === 'requeue' ? existing.downloadedAutomatically : false,
    localFileUri: undefined,
    downloadedAt: undefined,
    downloadError: undefined,
  };
}

const MEDIA_DIR_SEGMENT = '/pine_media/';

/**
 * iOS can move the app container on update or restore, which changes the absolute path of
 * every stored download. Rebuild a `pine_media` path against the current media directory.
 */
export function rebaseMediaUri(stored: string | undefined, mediaDirUri: string): string | undefined {
  if (!stored) return stored;
  const idx = stored.lastIndexOf(MEDIA_DIR_SEGMENT);
  if (idx < 0) return stored;
  const baseName = stored.slice(idx + MEDIA_DIR_SEGMENT.length);
  if (!baseName || baseName.includes('/')) return stored;
  const dir = mediaDirUri.endsWith('/') ? mediaDirUri : `${mediaDirUri}/`;
  return `${dir}${baseName}`;
}

/** A download's place inside the media folder: the same after iOS moves the app container. */
export function mediaPathInContainer(uri: string): string {
  const idx = uri.lastIndexOf(MEDIA_DIR_SEGMENT);
  return idx < 0 ? uri : uri.slice(idx);
}

/**
 * Extracts the direct filename inside `mediaDirUri` if `localFileUri` points straight to a file
 * in that directory (no subpath, query, fragment, or percent-encoding ambiguity). Returns `null`
 * for external/non-standard URIs so callers fall back to `localFileExists`.
 */
export function mediaDirFileName(
  localFileUri: string | undefined,
  mediaDirUri: string
): string | null {
  if (!localFileUri || !mediaDirUri) return null;
  const dir = mediaDirUri.endsWith('/') ? mediaDirUri : `${mediaDirUri}/`;
  if (!localFileUri.startsWith(dir)) return null;
  const baseName = localFileUri.slice(dir.length);
  if (
    !baseName ||
    baseName.includes('/') ||
    baseName.includes('?') ||
    baseName.includes('#') ||
    baseName.includes('%')
  ) {
    return null;
  }
  return baseName;
}

export interface StartupMediaReconciliationPlan {
  missingEpisodeIds: string[];
  stalePartFileNames: string[];
  orphanArchiveFileNames: string[];
}

/**
 * Pure single-pass startup reconciliation plan computed from one `Directory.list()` snapshot:
 *  - Detects downloaded episodes whose local file is missing (O(1) Set fast path for files present
 *    in `pine_media/`, always confirming directory-list misses and checking external or
 *    percent-encoded URIs with `checkFileExists` so empty/partial listings never clear downloads).
 *  - Selects stale `.part`/`.resume.json` files while keeping queued/downloading episodes,
 *    live transfers, and active URL imports.
 *  - Selects orphan Archive restore files while keeping every episode-referenced file and live
 *    transfers.
 */
export function planStartupMediaReconciliation(params: {
  episodes: readonly Pick<Episode, 'id' | 'downloadStatus' | 'localFileUri'>[];
  mediaDirUri: string;
  mediaFileNames: readonly string[];
  activeTransferEpisodeIds: Iterable<string>;
  activeImportPartNames: ReadonlySet<string>;
  checkFileExists: (localFileUri: string) => boolean;
}): StartupMediaReconciliationPlan {
  const presentFiles = new Set<string>(params.mediaFileNames);
  const activeTransferIds = Array.from(params.activeTransferEpisodeIds);
  const resumableEpisodeIds = new Set<string>(activeTransferIds);
  const referencedNames = new Set<string>();
  const missingEpisodeIds: string[] = [];

  for (let i = 0; i < params.episodes.length; i++) {
    const ep = params.episodes[i];
    const uri = ep.localFileUri;
    if (uri) {
      referencedNames.add(uri.slice(uri.lastIndexOf('/') + 1));
    }
    if (ep.downloadStatus === 'queued' || ep.downloadStatus === 'downloading') {
      resumableEpisodeIds.add(ep.id);
    } else if (ep.downloadStatus === 'downloaded') {
      if (!uri) {
        missingEpisodeIds.push(ep.id);
      } else {
        const directName = mediaDirFileName(uri, params.mediaDirUri);
        if (directName !== null && presentFiles.has(directName)) {
          // Fast path: file is present in the Directory.list() snapshot.
        } else if (!params.checkFileExists(uri)) {
          missingEpisodeIds.push(ep.id);
        }
      }
    }
  }

  const nonImportNames =
    params.activeImportPartNames.size === 0
      ? params.mediaFileNames
      : params.mediaFileNames.filter((name) => !params.activeImportPartNames.has(name));
  const stalePartFileNames = selectStalePartFiles(nonImportNames, resumableEpisodeIds);

  const rawOrphans = selectOrphanArchiveTransfers(params.mediaFileNames, referencedNames);
  let orphanArchiveFileNames = rawOrphans;
  if (rawOrphans.length > 0 && activeTransferIds.length > 0) {
    const runningBases = activeTransferIds.map(mediaFileBaseName);
    orphanArchiveFileNames = rawOrphans.filter(
      (name) => !runningBases.some((base) => name.startsWith(base))
    );
  }

  return {
    missingEpisodeIds,
    stalePartFileNames,
    orphanArchiveFileNames,
  };
}

export function mediaFileBaseName(episodeId: string): string {
  return episodeId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function partFileName(episodeId: string): string {
  return `${mediaFileBaseName(episodeId)}.part`;
}

export function resumeStateFileName(episodeId: string): string {
  return `${mediaFileBaseName(episodeId)}.resume.json`;
}

const PARTIAL_FILE_SUFFIXES = ['.part', '.resume.json'] as const;

/**
 * Leftover partial files from killed or abandoned transfers. Files of episodes that are
 * still queued are kept so their download resumes instead of starting at byte 0.
 */
export function selectStalePartFiles(
  fileNames: readonly string[],
  resumableEpisodeIds: Iterable<string>
): string[] {
  const keep = new Set<string>();
  for (const id of resumableEpisodeIds) {
    keep.add(partFileName(id));
    keep.add(resumeStateFileName(id));
  }
  return fileNames.filter(
    (name) => PARTIAL_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix)) && !keep.has(name)
  );
}

/** An Archive restore's transfer ID starts so: `archive-transfer:<key>:<attempt>`. */
export const ARCHIVE_TRANSFER_ID_PREFIX = 'archive-transfer:';

/**
 * Archive restore files no episode uses: a restore killed or stopped between its transfer and
 * its commit leaves its file behind, under a name no later restore reuses. A file an episode
 * references is never one of them; partial files are `selectStalePartFiles`'s.
 */
export function selectOrphanArchiveTransfers(
  fileNames: readonly string[],
  referencedNames: Iterable<string>
): string[] {
  const prefix = mediaFileBaseName(ARCHIVE_TRANSFER_ID_PREFIX);
  const referenced = new Set(referencedNames);
  return fileNames.filter(
    (name) =>
      name.startsWith(prefix) &&
      !referenced.has(name) &&
      !PARTIAL_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix))
  );
}

/** Captive portals and login pages answer 200 with a small HTML body. */
export const HTML_SNIFF_MAX_BYTES = 512 * 1024;

export function shouldSniffDownloadForHtml(sizeBytes: number): boolean {
  return sizeBytes > 0 && sizeBytes < HTML_SNIFF_MAX_BYTES;
}

export function validateDownloadedPayload(payload: {
  sizeBytes: number;
  leadingText?: string;
}): { ok: true } | { ok: false; error: string } {
  if (!(payload.sizeBytes > 0)) {
    return { ok: false, error: 'The server sent an empty file. Try again later.' };
  }
  if (payload.leadingText !== undefined && looksLikeHtmlDocument(payload.leadingText)) {
    return {
      ok: false,
      error:
        'The server sent a web page instead of the episode. Check your connection or sign-in, then try again.',
    };
  }
  return { ok: true };
}
