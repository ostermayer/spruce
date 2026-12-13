# Module: store

Files: `src/store/usePineStore.ts` (zustand), `src/models/types.ts`, `src/engine/playlists/smartPlaylistEngine.ts`.
Second store: `usePineNotesStore` in `src/engine/notes/notesService.ts` (see [notes.md](notes.md)).

## Purpose

`usePineStore` is the single source of truth for the library, playback, downloads, settings, sync and backup. Screens read it with selectors (`usePineStore((s) => s.podcasts)`) and call its actions. Engine modules stay pure; the store wires them to SQLite, the file system, the player and the network.

Rule decisions live in pure modules, and the store only applies them (see "Pure rules the store calls" below). A new rule goes into a pure module with a test, not into the store.

## Exports

| Export | Purpose |
|---|---|
| `usePineStore` | `create<PineStoreState>(...)` |
| `PineStoreState`, `PlaybackState`, `PearRuntimeState` | State types |
| `IMPORTED_MEDIA_PODCAST_ID` | `'pod_imported_local_media'`, the pseudo-podcast that holds imported files |
| `selectPodcastsById(podcasts)` | `Record<id, Podcast>` helper (used by the CarPlay bridge) |
| `stableId` | Re-export from `src/engine/utils/formatters.ts` |

## State

| Field | Content |
|---|---|
| `podcasts`, `episodes`, `playlists`, `settings`, `stats` | Library and settings, hydrated from `PineDatabase.loadAll()` |
| `syncActions`, `subscriptionDeltas`, `tombstones` | gPodder outbox and P2P deletion tombstones (`unsubscribedFeeds`, `deletedPlaylists`, `deletedBookmarks`) |
| `downloadProgressById`, `downloadMetricsById`, `silentStreamCacheById`, `networkBlockKind` | High-frequency download state kept outside `episodes` |
| `playback: PlaybackState` | Current episode, queue, active playlist, media type, position, speed, volume, sleep timer, clip end, Smart Skip segment and notice, error |
| `pearRuntime` | Pear swarm `status`, `peerCount`, `lastError` |
| `pendingDismissUndo` | `{ episodeId, title, expiresAtMs }` while the swipe-Delete Undo is offered (see [library.md](library.md)) |
| `initialized`, `isRefreshingAll`, `refreshingPodcastIds`, `isRefreshingArtwork`, `isSyncingGPodder`, `artworkCacheEpoch`, `podcastIndexConfigured`, `logs` | UI flags and diagnostics |

## Actions (grouped as in `PineStoreState`)

| Group | Actions |
|---|---|
| Lifecycle | `initialize`, `addLog`, `clearLogs` |
| Subscriptions and refresh | `subscribeToFeed`, `unsubscribeFromPodcast`, `refreshPodcast`, `refreshDuePodcasts`, `refreshAllPodcasts`, `refreshPodcastArtwork`, `refreshAllArtwork`, `savePodcastIndexCredentials`, `clearPodcastIndexCredentials`, `getPodcastIndexCredentials`, `updatePodcastSettings`, `setPodcastPriorityLevel`, `markAllEpisodesPlayed`, `batchMarkEpisodesPlayed`, `batchSetEpisodesLocked`, `batchDeleteEpisodeDownloads`, `batchDownloadEpisodes`, `cycleEpisodeListSize` |
| Episodes | `toggleEpisodePlayed`, `setEpisodePlayed` (with a `trigger`: `manual`, `threshold`, `finished`), `dismissEpisode`, `undoDismissEpisode`, `toggleEpisodeStarred`, `addBookmark`, `deleteBookmark`, `loadExternalChaptersForEpisode`, `refreshAppIconBadge` |
| Downloads | `downloadEpisode`, `drainQueuedDownloads`, `toggleDownloadQueuePaused`, `cancelDownload`, `deleteDownload`, `deleteImportedEpisode`, `deleteAllPlayedDownloads`, `deleteAllDownloads`, `deleteDownloadsForPodcast`, `previewRetentionCleanup`, `runRetentionCleanupForPodcast`, `runRetentionCleanupAll`, `importLocalMediaFile`, `importMediaFromUrl` |
| Playlists | `createPlaylist`, `updatePlaylist`, `deletePlaylist`, `reorderPlaylists`, `addEpisodeToManualPlaylist`, `removeEpisodeFromManualPlaylist`, `moveEpisodeInManualPlaylistById` |
| Playback | `playEpisode`, `playEpisodeClip`, `setActiveClipEndMs`, `clearClipEnd`, `armClipEnd`, `playPlaylist`, `playArchivedEpisode`, `playNextInQueue`, `addToQueueEnd`, `removeFromQueue`, `togglePlayPause`, `pausePlayback`, `seekToMs`, `skipForward`, `skipBackward`, `skipToNextChapter`, `skipToPreviousChapter`, `playNextEpisode`, `playPreviousEpisode`, `setPlaybackSpeed`, `clearCurrentPodcastSpeedOverride`, `cyclePlaybackSpeed`, `setSmartSpeedEnabled`, `setVoiceBoostEnabled`, `setSmartSkipMode`, `skipActiveAdSegment`, `undoLastSmartSkip`, `dismissSmartSkipNotice`, `setPlayerVolume`, `toggleContinuousPlayForActiveContext`, `setSleepTimer`, `extendSleepTimer`, `switchCurrentEpisodeMediaVariant` |
| Cloud backup | `setCloudBackupCategoryEnabled`, `runCloudBackupNow`, `restoreFromCloudBackupSnapshot`, `restoreFromOsCloudBackup` |
| Pear sync | `createPearSyncGroup`, `joinPearSyncGroup`, `triggerPearSyncNow`, `leavePearSyncGroup`, `getPearSyncKeyForDisplay` |
| Settings, OPML, backup, gPodder | `updateGlobalSettings`, `importOpmlXml`, `exportOpmlXml`, `exportFullBackupJson`, `importFullBackupJson`, `syncWithGPodder` |

## Internals

Module-level variables coordinate async work outside React state:

| Variable | Use |
|---|---|
| `initInFlightPromise` | One `initialize()` at a time. A failed init does not set `initialized`, so a retry can recover. |
| `inFlightSubscribeByUrl`, `inFlightRefreshByPodcast`, `refreshGenByPodcast` | De-duplicate subscribes and refreshes; drop stale refresh results. |
| `activeDownloadTokens`, `pendingDownloadClaims`, `drainingQueueInFlight`, `pendingDrainRequested` | Download queue ownership. |
| `activePlaybackGen`, `playRequestCounter`, `clipOpSeq` | Drop superseded play requests and player events. |
| `queueEdits` | Play Next pins and queue removals (`QueueEdits`), saved with the playback session. |
| `passedEpisodeIds`, `fallbackAppendedIds` | The Continuous Play run: unplayed episodes passed with Next, and the ids the Unplayed fallback appended. Saved with the playback session (newest 500 each) and cleared by a new queue. |
| `queueWrapped` | Loop Lists wrapped the current queue (set when a loop step commits, `playEpisode` option `wrapsQueue`): Next and the advance then replay played entries by position. Saved with the playback session and cleared by a new queue. |
| `wifiBypassEpisodeIds` | "Download Anyway" downloads that survive later Wi-Fi-only network events. |
| `pendingDismissTimer`, `pendingDismissSnapshot` | The swipe-Delete Undo window. |
| `pendingEpisodeStates` | Restored and gPodder states waiting for their episode. |
| `archiveFallbackTriedForGen`, `usingArchivedMediaForGen`, `archiveLinkFetchedAtById` | One archive-copy retry per player generation (`archiveRecoveryKey`). |
| `notesListenAccumulatedMs` | Real listening time toward the 120 s Notes trigger. |
| `pearPushDebounceTimer`, `pearMergeChain` | Debounced Pear pushes (900 ms) and serialized remote merges. |
| `gpodderSyncFlight` | Single-flight gPodder sync (`createSingleFlight`). |
| `cloudBackupDebounceTimer`, `cloudBackupWriteChain`, `cloudBackupRestoreInFlight` | Debounced snapshot writes (1.5 s). |
| Smart Skip caches (`smartSkipCachedSegments`, `dismissedSmartSkipKeys`, ...) | Avoid recomputing ad segments on every tick. |

Helper closures inside `create()`: `raisePeerSubscribedAt`, `recordLog`, `scheduleSessionSave`, `schedulePearSnapshotPush`, `persistCloudBackupSnapshotNow`, `scheduleCloudBackupSnapshot`, `backfillPodcastArtworkAsync`, `backfillPodcastValueBlockAsync`, `enqueueGPodderAction`, `flushListeningStats`, `commitCurrentPositionToEpisodesList`, `syncAppIconBadge`, `pauseActiveDownloadsBackToQueue`, `applyRemotePearSnapshot`, `triggerPineNotesCapture`, `flushSmartSpeedSaved`, `getSmartSkipSegmentsForEpisode`, `restoreNotesCreditKeyFromSnapshot`, `syncSmartSkipPlaybackState`, `pauseActiveStreamForWifiPolicy`, `resolveNextEpisodeSelection`, `handleEpisodeCompleted`.

The store registers two `audioController` listeners at creation (`setSmartSpeedListener`, `setStatusListener`) and the Pear listeners (`pearSyncClient.setListeners`). See [playback.md](playback.md) and [sync.md](sync.md).

Write pattern for most actions: compute the new row, `await PineDatabase.<narrow update>`, then `set()`, then schedule a Pear push and a cloud backup snapshot. Re-read `get()` after every `await` before committing, because state may have changed. Library mutations use the functional helpers in `libraryState.ts` inside `set((s) => ...)`, so they never write arrays captured before an await.

## Pure rules the store calls

| Module | Store call sites |
|---|---|
| `library/backlog.ts` | `syncAppIconBadge`, `toggleEpisodePlayed`, `markAllEpisodesPlayed`, `batchMarkEpisodesPlayed` (also used by `evaluatePlaylist` and auto-download) |
| `library/libraryEdits.ts` | `setEpisodePlayed`, the bulk marks, `dismissEpisode`, `undoDismissEpisode`, playlist cleanup on delete, imported-media container creation |
| `playback/queueSelection.ts` | `resolveNextEpisodeSelection` |
| `playback/queueEdits.ts` | `playNextInQueue`, `addToQueueEnd`, `removeFromQueue`, `playEpisode`, `initialize` (restore queue edits) |
| `playback/pendingPlays.ts` | `PendingPlaySlot`: the play request still loading, owned by its request (`trackPendingPlay` around `playEpisode`, `playArchivedEpisode`, `switchCurrentEpisodeMediaVariant`) |
| `playback/startPosition.ts` | `playEpisode` (`resolveStartPositionMs`), the status listener (`correctSkipIntroStart`, `reachesSkipOutro`), position writes (`progressForSave`) |
| `playback/advanceTarget.ts` | `advanceWantedNow` (via `advanceStillWanted`), selection (`isAdvanceTarget`), the Unplayed fallback (`isFallbackTarget`) |
| `playback/gpodderMarkHold.ts` | `setEpisodePlayed` (mark durations, ticket and commit), `enqueueGPodderPlay`, the status listener, `togglePlayPause`, external resumes, `moveLiveMarker` |
| `playback/playbackTransitions.ts` | `togglePlayPause` (clip end, Resume-Back), the status listener (outside pauses), load commit, `setEpisodePlayed` (`isListenedForNotes`) |
| `downloads/transferPolicy.ts` | `initialize` (rebase paths, network listener), `pauseActiveDownloadsBackToQueue`, `downloadEpisode` (commit check), `refreshPodcast` (changed enclosures) |
| `downloads/retentionRules.ts` | auto-download after refresh, `previewRetentionCleanup`, retention cleanup |
| `notes/archivePlayback.ts` | `playArchivedEpisode`, stream error recovery, session-only guards (no stats, no position, no download) |
| `sync/pearApply.ts`, `sync/libraryState.ts`, `sync/pendingEpisodeStates.ts` | `applyRemotePearSnapshot`, `unsubscribeFromPodcast`, snapshot builders, refresh and subscribe (pending states) |
| `sync/gpodderSync.ts`, `sync/gpodderCredentials.ts` | `syncWithGPodder`, `toggleEpisodePlayed` and bulk marks (state actions), gPodder settings |
| `storage/cloudBackupModel.ts` | `restoreFromCloudBackupSnapshot` (`shouldAdoptRestoredCreditKey`) |

## Models (`src/models/types.ts`)

Key types: `Podcast`, `Episode`, `Playlist`, `SmartPlaylistRules`, `PodcastOverrideSettings`, `GlobalSettings`, `DirectoryPodcast`, `Chapter`, `TranscriptCue`, `EpisodeBookmark`, `SleepTimerMode`, `SmartSkipMode`, `SmartSpeedLevel`, `CloudBackupConfig`, `PearSyncConfig`, `GPodderSyncConfig`.
Defaults: `DEFAULT_GLOBAL_SETTINGS`, `DEFAULT_PODCAST_SETTINGS`. Speed limits: `AUDIO_MIN_SPEED` 0.5, `AUDIO_MAX_SPEED` 2.0, `VIDEO_MAX_SPEED` 3.0. Helper: `getEpisodePlayStatus`.
Per-podcast settings use `'global'` to inherit; `resolveEffectivePlaybackRules` and `resolveEffectiveDownloadRules` resolve them.

## Playlists (`smartPlaylistEngine.ts`)

| Export | Behavior |
|---|---|
| `DEFAULT_SMART_RULES` | Default rule set for new smart playlists |
| `createBuiltInPlaylists()` | Built-ins: Unplayed, Downloaded, In Progress, Recent (7 Days), Starred, Video Podcasts |
| `episodeMatchesSmartRules(episode, rules, nowMs, backlog?)` | Podcast include/exclude scope, then `all`/`any` matching on play status, download, media type, starred, age, duration. With a backlog index, "unplayed" uses `countsAsUnplayed` ("Newest only"). |
| `matchesSmartRulesApartFromPlayStatus(episode, rules, nowMs)` | The same rules with the play status check counted as met. Loop Lists replays a smart playlist's entry only while it holds (round 16). |
| `evaluatePlaylist(playlist, episodes, podcastsById, nowMs)` | Manual playlists follow `manualEpisodeIds` when `sortOrder === 'manual'`, else they are sorted; smart playlists filter (skipping archived episodes), sort and apply `maxEpisodes`. Passes `getBacklogIndex` unless `playStatus` is `any`. |
| `sortEpisodesForPlaylist`, `sortByPriorityThenNewest` | Sorting. Priority orders read each show through `priorityRank` (see [library.md](library.md)), so Top comes first and old stored numbers sort as Normal. `podcast_title` sorts by show name A–Z, newest first within a show. Every order except manual ends on the episode id, so equal keys sort the same way after a refresh reorders the library and an episode limit keeps the same episodes. |
| `sortByPriorityKeepingOrder(episodes, podcastsById)` | Priority Play's order: a stable sort by `priorityRank` only. Higher-priority shows come first; within a level, the input keeps its own order (an index tie-break, so the result is the same on every JS engine). `orderPlaylistQueue` and `orderSnapshot` use it (see [playback.md](playback.md)). |
| `describeSmartRulesSummary(rules)` | One-line UI summary |

### Sort labels and Unplayed Order (`playlistSortOptions.ts`)

Pure (no Expo or React Native imports), compiled by `tsconfig.test.json`.

| Export | Behavior |
|---|---|
| `PLAYLIST_SORT_LABELS`, `PLAYLIST_SORT_OPTIONS` | One label per `PlaylistSortOrder`, shared by the playlist screen's sort sheet and the playlist editor. Priority orders read "Priority, then Newest" and "Priority, then Oldest". |
| `UNPLAYED_ORDER_OPTIONS` | Settings → Unplayed Order (next to Priority Play): Newest (`newest_first`), Oldest (`oldest_first`), Alphabetical (`podcast_title`), Priority (`priority_then_newest`). |
| `playlistSortLabel(sortOrder)` | The sort-sheet label of a stored order (the playlist editor's Sort row), looked up as an own key; an unknown value reads as Newest First (R6). |
| `unplayedSortOrderFor(order)` | The `sortOrder` a choice stores. |
| `unplayedOrderLabel(sortOrder)` | The Settings row value. An order chosen on the playlist screen that Settings does not offer shows its sort-sheet label; an unknown stored value (an inherited name like `'__proto__'` included) shows as Newest, so the row is never blank. |

The setting has no field of its own: a choice writes `pl_unplayed`'s `sortOrder` through `updatePlaylist`, so the playlist's own sort sheet, Pear sync and backups see the same value (ADR-039). The row is hidden when `pl_unplayed` is missing.

## Edge cases

- The status listener runs about every 250 ms. It must stay cheap; position goes to SQLite at most every 3.5 s.
- `dismissEpisode` marks an episode played with `skipNotesCapture`, so a swipe-delete never starts a paid transcription. A manual Mark Played (`trigger: 'manual'`) never starts one either.
- `unsubscribeFromPodcast` records a tombstone so Pear peers do not re-add the feed.
- Session-only archive episodes live in `episodes` with the pseudo show `archive-playback`. They have no database row; guards keep them out of stats, position writes, downloads and Notes.
- A video speed above 2x saves 2.0 as the global audio default (E56, open decision).
- `initialize()` is also called by the headless background task; it must not depend on mounted UI.

## Tests

The store imports Expo modules and has no automated tests. Its pure dependencies are tested: `engine.test.ts` ("Downcast Smart Playlist Engine": `createBuiltInPlaylists`, `DEFAULT_SMART_RULES`, `evaluatePlaylist`, `sortEpisodesForPlaylist`; `getEpisodePlayStatus`), `playback.test.ts`, `sync.test.ts`, `fixes-ui.test.ts`, `notes.test.ts`, `podcastPriority.test.ts` (levels, priority sorts, Unplayed Order mapping, the new-subscription default) and `priorityPlay.test.ts` (Priority Play order; see each module doc).
