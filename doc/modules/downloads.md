# Module: downloads

Files: `src/engine/downloads/downloadManager.ts`, `downloadSlots.ts`, `transferPolicy.ts`, `networkPolicy.ts`, `retentionRules.ts`, `urlImportUtils.ts`, `diskSpace.ts`. UI helpers: `src/components/downloadNow.ts`, `src/components/useDeviceFreeSpace.ts`.
Orchestration: `downloadEpisode`, `drainQueuedDownloads`, `toggleDownloadQueuePaused`, `cancelDownload`, `deleteDownload`, `runRetentionCleanupForPodcast`, `runRetentionCleanupAll`, `importMediaFromUrl`, `importLocalMediaFile` in `src/store/usePineStore.ts`.

## Purpose

Download episode media to the device, respect the Wi-Fi-only policy, choose what to auto-download, and delete files that retention rules no longer need.

## Public API

### `downloadManager.ts` (uses `expo-file-system`, `expo-network`, `expo-sharing`)

| Export | Behavior |
|---|---|
| `downloadEpisodeMedia(episode, podcast, feedPassword, { onProgress }, { useSlot })` | Waits for a slot (unless `useSlot` is `false`), downloads with `DownloadTask` to one stable `<id>.part` file per episode, then moves it to `<id><ext>`. Returns `DownloadOutcome` (`cancelled`, `paused`, `localFileUri`, `fileSizeBytes`). Throws for HLS (`.m3u8`), an empty body or an HTML page. |
| `cancelEpisodeDownload(id)` | The user's Cancel or Delete: stops the transfer and deletes its partial file and resume state. |
| `pauseEpisodeDownload(id)` | Network block or queue pause: stops the transfer but keeps the partial file and resume state, so the next attempt resumes. |
| `isDownloadActive(id)`, `getActiveDownloadCount()` | Transfer state. |
| `onStorageChanged(listener)` | Calls `listener` shortly after Spruce's files change the space they take: an episode transfer or URL import settled (finished, failed, cancelled or paused: its partial file moved, deleted or kept), a local import was copied (`copyImportedMediaFile`), or this module deleted a file or folder (`deleteLocalMediaFile`, a Cancel's partial file, a sweep, `deletePearStorageDirectory`; every file delete goes through `safeDeleteFile`). A burst gives one call, `STORAGE_CHANGE_COALESCE_MS` (250 ms) after its first change (`CoalescedSignal`), so a caller's rollback delete right after a settle is on disk when it comes. Returns the unsubscribe. The free-space row rereads on it. |
| `setMaxConcurrentDownloads(n)` | Slot count, from `settings.concurrentDownloads` (1 to 3). Default 2. |
| `sweepStalePartFiles(resumableEpisodeIds)` | Deletes `.part` and `.resume.json` files of killed or abandoned transfers; keeps those of still-queued episodes. |
| `reconcileMediaDirectoryOnStartup(episodes)` | Consolidates cold-start missing-file detection, stale `.part`/`.resume.json` sweeps, and orphan Archive restore sweeps into one `Directory.list()` pass (`planStartupMediaReconciliation`), taking the O(1) Set fast path for present files while confirming every directory-list miss and external/`%`-encoded URI with `localFileExists` (and falling back to per-file checks if listing fails or returns empty) while preserving live transfers. Runs from `initialize()`. |
| `getMediaDirectoryUri()` | Current `pine_media/` URI, used to rebase stored paths. |
| `canDownloadOnCurrentNetwork(wifiOnly)`, `canStreamOnCurrentNetwork(wifiOnly)`, `getCachedNetworkDownloadBlock(wifiOnly)`, `subscribeToNetworkState(cb)` | Network checks. State is cached for 2.5 s (`NETWORK_CACHE_TTL_MS`). |
| `deleteLocalMediaFile(uri)`, `localFileExists(uri)` | File helpers. |
| `copyImportedMediaFile(...)`, `downloadDirectMediaToLibrary({ rawUrl, customTitle, episodeId, onProgress })` | Local file import and direct-URL import into `pine_media/`. Direct import rejects HTML pages. A copy that fails midway deletes what it wrote. If the store's database write for either import fails, the store deletes the imported file (`discardImportedFile`): no sweep looks for `imported_` or URL-import files. |
| `getDeviceDiskInfo()` | Async. `{ availableDiskBytes, totalDiskBytes }`, 0 when unknown. Free space is the figure the phone's Settings shows (see `diskSpace.ts`); total space is `Paths.totalDiskSpace`. |
| `getPearStoragePath()`, `deletePearStorageDirectory()` | The Pear store directory (`pine_pear_store`). |
| `shareTextAsFile(...)`, `readTextFileFromUri(uri)` | Export through the share sheet (cache `pine_exports/`) and file reads, including Android `content://`. |
| `isHlsStreamUrl` | Re-export from `networkPolicy.ts`. |

### `downloadSlots.ts` (pure)

`MIN_CONCURRENT_DOWNLOADS` (1), `MAX_CONCURRENT_DOWNLOADS` (3), `DEFAULT_CONCURRENT_DOWNLOADS` (2), `clampConcurrentDownloads(n)`, and `DownloadSlotGate`:

- `acquire(episodeId, { useSlot })` resolves a `SlotLease`. A transfer that skips the store's limit (a stream cache) also skips the gate, so a row the store marks "downloading" never waits at 0%.
- `release()` is idempotent; a second call never frees a slot twice.
- `cancelWaiters(episodeId)` resolves that episode's waiters with a denied lease.
- `setLimit(n)` clamps to 1..3 and starts waiters when room opens.

### `transferPolicy.ts` (pure)

| Export | Behavior |
|---|---|
| `shouldStopTransfersOnNetworkChange(previous, next)` | True only on a change into a blocking state. Repeated network events with no real transition stop nothing. |
| `selectTransfersToStop({ activeIds, silentIds, wifiBypassIds }, block, reason)` | `TransferStopPlan`. A queue pause (`user_pause`) pauses visible downloads. A network block pauses visible downloads (except "Download Anyway" ones on `wifi_only`) and cancels silent stream caches. |
| `canonicalMediaUrl(url)`, `isSameMediaSource(a, b)` | Enclosure identity without scheme, query, fragment and known tracking prefixes (Podtrac, Chartable, `pdst.fm`, OP3, Spotify `prfx`, Podscribe, Magellan, `arttrk`, `vpixl`). |
| `shouldCommitDownload(downloadedFrom, current)` | A finished transfer is committed only while the episode still points at the same media. |
| `planRefreshedDownload(existing, incoming, isCurrent)` | What a feed refresh does when the enclosure URL changes: `unchanged`, `keep` (rotated token or tracking prefix; or the current, starred or in-progress episode), `requeue` (unplayed, real change) or `reset`. Deletes the old file only for `requeue` or `reset` of a downloaded file. |
| `refreshedDownloadFields(existing, plan)` | Download columns after that plan. |
| `rebaseMediaUri(stored, mediaDirUri)` | Rebuilds a `pine_media/` path when iOS moves the app container on update or restore. |
| `mediaFileBaseName`, `mediaDirFileName`, `partFileName`, `resumeStateFileName`, `selectStalePartFiles`, `planStartupMediaReconciliation` | File naming, stale-partial rules, and single-listing startup media reconciliation. |
| `HTML_SNIFF_MAX_BYTES` (512 KB), `shouldSniffDownloadForHtml`, `validateDownloadedPayload` | Captive portals answer 200 with a small HTML page; such bodies and empty bodies fail with a plain message. |

### `diskSpace.ts` (pure)

`readFreeDiskBytes({ readSettingsFreeBytes, readStrictFreeBytes })`, `chooseFreeDiskBytes(settings, strict)`, `isKnownByteCount(n)`, `FreeSpaceReadings`, `CoalescedSignal`.

Free space comes from the legacy `getFreeDiskStorageAsync()` (`expo-file-system/legacy`). On iOS that is `volumeAvailableCapacityForImportantUsage`, the figure Settings shows, which counts space iOS frees on demand (purgeable caches, offloadable iCloud files). On Android it is `StatFs` on the data partition: the space free right now, without the app cache Android clears when space runs low. Android's Settings adds that cache (`StorageStatsManager.getFreeBytes`), so on Android Spruce can show less than Settings; matching it needs a native module (roadmap, Known limitations). `Paths.availableDiskSpace` (iOS `systemFreeSize`) leaves the purgeable space out and can read 11 GB where Settings reads 59 GB, so it is only the fallback: used when the legacy read throws, or returns 0, a negative or a non-finite number. Both invalid gives 0, and the screens hide the row. Sizes show in decimal units (`formatFileSize`, `formatKilobytes` in `formatters.ts`: 1 KB is 1,000 bytes, up to TB), as the phone's Settings and Files do, so the figure reads the same in both. `formatFileSize` rounds the byte count once, half up, to whole display steps (tenths of a MB, hundredths of a GB or TB) and picks the unit after rounding: 1,150,000 bytes reads "1.2 MB" (dividing into MB first gives 1.1499... and "1.1 MB"), and 999,500 bytes reads "1.0 MB", never "1000 KB".

`FreeSpaceReadings` holds the one figure both screens show (`useSyncExternalStore`). Each read gets a rising request id. A known reading shows only if its read started after the read now shown, so a late older read never overwrites a newer one. An unknown reading (0, a rejection or a throw) clears the figure, and the row hides, only if it comes from the newest read: a superseded failure never hides a figure that a newer read is about to replace. The figure stays while a read is in flight (no blink).

`useDeviceFreeSpace({ downloadedCount, downloadedBytes, unfinishedCount })` feeds the More tab's Storage Summary and the Storage screen. Only the focused screen reads (`useIsFocused`); the More tab, still mounted behind a pushed Storage screen, reads nothing. The focused screen reads:

- when it gains focus;
- when its downloads change: a finished or deleted download, or a cancel of a paused or failed one (its partial file is deleted before the status changes);
- when Spruce returns from the background (`AppState` `background` then `active`), for space freed in another app; a screen that gains focus while Spruce is already in the background starts from `AppState.currentState`, so its first return still reads;
- when Spruce's files change (`onStorageChanged`): a transfer settles (a cancelled active download or a failed one deletes its partial file only then, and a paused one keeps the bytes it wrote), or a file is added or deleted that no status change shows: a Cancel of a paused download during a feed refresh that keeps it queued, the store's or an Archive restore's rollback delete of a just-settled final file, a local import copy whose save then fails (and its rollback delete).

No polling. `CoalescedSignal` collapses a burst (a bulk delete, a settle and its rollback delete) into one read, made after the burst, so that read sees every delete in it; a delete after the read starts another. A finished download can read twice (the status change, then the settle's delayed read); both reads are cheap and the shared store shows one figure.

### `networkPolicy.ts` (pure)

`SimpleNetworkState`, `NetworkBlockKind` (`'none' | 'offline' | 'wifi_only'`), `isNetworkDefinitelyOffline`, `isNetworkDefinitelyCellular`, `getNetworkDownloadBlockKind`, `evaluateNetworkDownloadPolicy`, `evaluateNetworkStreamPolicy`, `isHlsStreamUrl`.

Rule: with Wi-Fi-only on, block only `CELLULAR` and offline. `UNKNOWN` and `VPN` are allowed, because iOS reports Wi-Fi plus a VPN or iCloud Private Relay tunnel as `UNKNOWN` or `VPN`. Whether this should fail closed is an open decision (E37, see [../roadmap.md](../roadmap.md)).

### `retentionRules.ts` (pure)

| Export | Behavior |
|---|---|
| `resolveEffectivePlaybackRules(podcast, settings, mediaType)` | Merges per-podcast overrides with global settings: speed, Voice Boost, Smart Skip mode, skip intro/outro, skip intervals. |
| `resolveEffectiveDownloadRules(podcast, settings)` | Resolves `'global'` for `autoDownload`, `episodesToKeep`, `autoDeletePlayed`. |
| `selectEpisodesForAutoDownload(podcast, episodes, settings, newIds, { isInitialSubscribe })` | `latest_1`, `latest_3`, `latest_5`, or `all_new`. Skips backlog episodes ("Newest only", see [library.md](library.md)). `all_new` takes only the newest episode on first subscribe. The count is capped by a numeric `episodesToKeep`. |
| `selectInitialSubscribeDownloads(podcast, episodes, settings, nowMs?)` | The first downloads of a new subscription (the store's `startInitialSubscribeDownloads`, used by `subscribeToFeed` and, after the backup's episode states apply, by the cloud restore for the shows it newly subscribed): as above with `isInitialSubscribe`, but with backlog as of `max(subscribedAt, now)`, so an anchored gPodder or restored line never widens the set (ADR-040). `refreshPodcast` uses it too for the first episode store of a row saved without its episodes (`awaitingFirstEpisodes`). Both callers pass the show's episodes as stored after the pending states apply. |
| `selectSmartPlaylistAutoDownloadIds(playlists, episodes, podcastsById, nowMs)` | Unplayed, not-downloaded episodes from smart playlists with `autoDownloadMatching`. |
| `selectEpisodesForRetentionCleanup(podcast, episodes, settings, currentId, nowMs)` | Files to delete. See protections below. |
| `planLibraryRetentionCleanup({ podcasts, episodes, settings, currentlyPlayingEpisodeId, nowMs })` | Scoped retention planning (single-podcast fast path without building a full-library map; multi-show path skips imported/ineligible shows and non-downloaded episodes). Used both for dry-run previews and single-pass `runRetentionCleanupAll`. HTTP `304 Not Modified` feed refreshes still run scoped per-show retention cleanup so time-dependent `autoDeletePlayed` deletions fire promptly. |
| `RetentionShield`, `retentionShieldIds(shield, playbackDefault)` | What a store cleanup keeps (`runRetentionCleanupForPodcast(podcastId, shield?)`): one id, a list, `null` for none, or `undefined` for the playback default (the current episode and any episode still loading). After an episode ends, the next episode is shielded too (see [playback.md](playback.md)). |
| `clampSpeedForMediaType`, `normalizeSmartSkipMode` | Helpers. `normalizeSmartSkipMode` maps the old boolean `smartSkip` to a mode. |

### `urlImportUtils.ts` (pure)

`validateDirectMediaUrl`, `extractFilenameFromContentDisposition`, `cleanMediaTitleFromFilename`, `normalizeContentType`, `validateDownloadedMediaHeaders`, `looksLikeHtmlDocument`, `inferImportedMediaMetadata`.

### `src/components/downloadNow.ts`

`requestDownloadNow(episodeId, errorTitle)`: "Download Now" and retry for one episode. Over cellular with Wi-Fi-only on it asks first; "Download Anyway" calls `downloadEpisode(id, { bypassWifiCheck: true })`.

## Internals

- **Slots.** `downloadManager` holds one `DownloadSlotGate`. The transfer is registered before any wait, so a Cancel or Pause during the wait stops it. All work after a slot is acquired runs inside `try/finally`, so a slot is always released.
- **Stable partial file.** Each episode has one `<id>.part` plus `<id>.resume.json` (resume data without request headers, so no credential is written to disk). Only a completed and validated transfer is moved to the final name.
- **Watchdog.** `STALL_WATCHDOG_MS` (180 s) without progress cancels the transfer and marks it failed.
- **Auth.** `buildScopedBasicAuthHeader` sends feed credentials only when the media URL has the same origin as the feed.
- **Progress.** The store keeps progress in `downloadProgressById` and `downloadMetricsById`, so progress ticks do not copy the `episodes` array.
- **Queue.** `downloadEpisode` claims the episode synchronously (`pendingDownloadClaims`, `activeDownloadTokens`) before any await, so `cancelDownload` can stop it at any point. Blocked downloads become `queued`. `drainQueuedDownloads` runs on network changes, app foreground, cold start and the background task.
- **Network changes.** `initialize()` subscribes to network state. Only a transition into a blocking state (`shouldStopTransfersOnNetworkChange`) calls `pauseActiveDownloadsBackToQueue('network', block)`, which applies `selectTransfersToStop`: visible downloads pause back to `queued`, silent stream caches are cancelled.
- **Stream cache.** `silentStreamCache: true` downloads the episode being streamed without showing it in the Downloads list, and skips the slot limit (`useSlot: false`). An explicit download promotes it.
- **Commit check.** A finished transfer is written only if `shouldCommitDownload` still matches the episode's media; a refresh that changed the enclosure mid-download discards it.
- **Restart recovery.** `initialize()` rebases stored paths (`rebaseMediaUri`), re-queues episodes stored as `downloading`, clears `downloaded` rows whose file is missing, and sweeps stale partial files.

## Retention protections

`selectEpisodesForRetentionCleanup` never deletes:

- imported media (`isImportedMedia`);
- starred episodes;
- the episode that is playing;
- a played episode with an unknown `playedAt` under a time-based rule;
- an unplayed episode the user downloaded by hand (`downloadedAutomatically === false`) when trimming to `episodesToKeep`;
- an unplayed episode the listener has started (`positionMs > 0`) when trimming to `episodesToKeep`.

`episodesToKeep === 'all_unplayed'` keeps every unplayed download. Played downloads then follow `autoDeletePlayed` (`never`, `immediately`, `after_24h`, `after_7d`, `after_30d`).

## Edge cases

- HLS episodes stream only. The UI must not offer a download for them.
- `downloadEpisode` ignores episodes of the imported-media podcast (`IMPORTED_MEDIA_PODCAST_ID`) and session-only archive episodes.
- On iOS, `Documents/pine_media/` is excluded from iCloud backup by the `withCloudBackup` AppDelegate helper. On Android it is outside the backup include list.
- A changed enclosure URL on refresh follows `planRefreshedDownload` (see [feeds.md](feeds.md)). A rotated tracking prefix or token keeps the file.
- Direct-URL import does not use the Wi-Fi-only check, the slot gate or Cancel. Whether it should is an open decision (E32).

## Tests

- `src/engine/__tests__/playback.test.ts`: "transfers: network changes and queue pause", "transfers: refreshed enclosure URLs", "transfers: partial files, container moves, payload checks", "transfers: concurrency gate", "retention (E36, UI-16)".
- `src/engine/__tests__/engine.test.ts`: "Downcast Auto-Download, Smart Playlist Auto-Download & Retention Rules", network policy cases, and URL import helpers.
- `src/engine/__tests__/diskSpace.test.ts`: the free-space choice and its fallback for invalid, rejected and thrown readings; `FreeSpaceReadings` ordering (late older reads dropped), no blink in flight, unknown clears only from the newest read (a superseded failure never clears), subscribers; `CoalescedSignal` (one call per burst after the delay, a new burst after it, no timer without listeners, listener isolation).
- `src/engine/__tests__/fileSize.test.ts`: decimal units, unit after rounding at every boundary, midpoints rounded half up in every unit, TB.
- `src/engine/__tests__/sync.test.ts`: "Free space: downloadManager announces every change to its files" loads `downloadManager.ts` on an in-memory disk: a Cancel with no transfer announces its deleted partial file, a bulk delete announces once, a missing file nothing, a settle announces, and a settle followed by a rollback delete reads once, after the delete; a local import copy announces, a copy that fails midway deletes what it wrote, and deleting the Pear store folder announces. The stall-watchdog test is in the same file.
- `src/engine/__tests__/storeStartup.test.ts`: "Free-space final check: a failed import save deletes the imported file" drives the real store: a failed episode write deletes a local import's copy, a failed show or episode write deletes a URL import's download, and a saved import keeps its file. The rest of `downloadManager.ts` has no automated tests.
