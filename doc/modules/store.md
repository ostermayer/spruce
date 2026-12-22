# Module: store

Files: `src/store/usePineStore.ts` (zustand), `src/models/types.ts`, `src/engine/playlists/smartPlaylistEngine.ts`.
Second store: `usePineNotesStore` in `src/engine/notes/notesService.ts` (see [notes.md](notes.md)).

## Purpose

`usePineStore` is the single source of truth for the library, playback, downloads, settings, sync and backup. Screens read it with selectors (`usePineStore((s) => s.podcasts)`) and call its actions. Engine modules stay pure; the store wires them to SQLite, the file system, the player and the network.

Rule decisions live in pure modules, and the store only applies them (see "Pure rules the store calls" below). A new rule goes into a pure module with a test, not into the store.

## Show previews and local episodes

`saveHiddenEpisode(parsed, episodeId, directoryIdentity?)` serializes writes per normalized feed URL. It saves only the requested episode and reuses an existing row. `subscribeToFeed` waits for earlier saves and fetches before promotion. Its metadata update keeps live progress and files. A forced refresh can only update saved episodes of a hidden show. Background refresh, new-episode alerts and automatic episode selection skip it.

`sweepHiddenShows` runs on launch, download removal and playback completion. Downloads, transfers, Up Next, playback, unfinished progress, stars, bookmarks and manual playlist entries keep a show. When the last reason goes away, cleanup drops the local rows including played history. Notes and Archive use their own keys. See [ADR-054](../decisions.md#adr-054-keep-a-hidden-show-for-individual-episodes-saved-from-a-preview).

## Exports

| Export | Purpose |
|---|---|
| `usePineStore` | `create<PineStoreState>(...)` |
| `PineStoreState`, `PlaybackState`, `PearRuntimeState` | State types |
| `IMPORTED_MEDIA_PODCAST_ID` | `'pod_imported_local_media'`, the pseudo-podcast that holds imported files |
| `selectPodcastsById(podcasts)` | `WeakMap`-memoized `Record<id, Podcast>` helper (delegates to `buildPodcastsMap` in `lookupIndex.ts`) |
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
| `directoryIdentities` | iTunes ids, GUIDs and feeds of shows added from a directory row, by podcast id; device-only (see [discovery.md](discovery.md)) |
| `initialized`, `isRefreshingAll`, `refreshingPodcastIds`, `isRefreshingArtwork`, `isSyncingGPodder`, `artworkCacheEpoch`, `podcastIndexConfigured`, `logs` | UI flags and diagnostics |

## Actions (grouped as in `PineStoreState`)

| Group | Actions |
|---|---|
| Lifecycle | `initialize`, `addLog`, `clearLogs` |
| Subscriptions and refresh | `subscribeToFeed`, `unsubscribeFromPodcast`, `rememberDirectoryIdentity`, `ensureDirectoryIdentitiesLoaded`, `refreshPodcast`, `refreshDuePodcasts`, `refreshAllPodcasts`, `refreshPodcastArtwork`, `refreshAllArtwork`, `savePodcastIndexCredentials`, `clearPodcastIndexCredentials`, `getPodcastIndexCredentials`, `updatePodcastSettings`, `setPodcastPriorityLevel`, `markAllEpisodesPlayed`, `batchMarkEpisodesPlayed`, `batchSetEpisodesLocked`, `batchDeleteEpisodeDownloads`, `batchDownloadEpisodes`, `cycleEpisodeListSize` |
| Episodes | `toggleEpisodePlayed`, `setEpisodePlayed` (with a `trigger`: `manual`, `threshold`, `finished`), `dismissEpisode`, `undoDismissEpisode`, `toggleEpisodeStarred`, `addBookmark`, `deleteBookmark`, `loadChaptersForEpisode`, `refreshAppIconBadge` |
| Downloads | `downloadEpisode`, `drainQueuedDownloads`, `toggleDownloadQueuePaused`, `cancelDownload`, `deleteDownload`, `deleteImportedEpisode`, `deleteAllPlayedDownloads`, `deleteAllDownloads`, `deleteDownloadsForPodcast`, `previewRetentionCleanup`, `runRetentionCleanupForPodcast`, `runRetentionCleanupAll`, `importLocalMediaFile`, `importMediaFromUrl` |
| Playlists | `createPlaylist`, `updatePlaylist`, `deletePlaylist`, `reorderPlaylists`, `addEpisodeToManualPlaylist`, `removeEpisodeFromManualPlaylist`, `moveEpisodeInManualPlaylistById` |
| Playback | `playEpisode`, `playEpisodeClip`, `setActiveClipEndMs`, `clearClipEnd`, `armClipEnd`, `playPlaylist`, `playArchivedEpisode`, `playNextInQueue`, `addToQueueEnd`, `removeFromQueue`, `togglePlayPause`, `pausePlayback`, `seekToMs`, `skipForward`, `skipBackward`, `skipToNextChapter`, `skipToPreviousChapter`, `playNextEpisode`, `playPreviousEpisode`, `setPlaybackSpeed`, `clearCurrentPodcastSpeedOverride`, `cyclePlaybackSpeed`, `setSmartSpeedEnabled`, `setVoiceBoostEnabled`, `setSmartSkipMode`, `skipActiveAdSegment`, `undoLastSmartSkip`, `dismissSmartSkipNotice`, `toggleContinuousPlayForActiveContext`, `setSleepTimer`, `extendSleepTimer`, `switchCurrentEpisodeMediaVariant` |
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

Helper closures inside `create()`: `raisePeerSubscribedAt`, `raisePeerMembership`, `startInitialSubscribeDownloads`, `applyLocalListenerTouch`, `touchQueuedEpisode`, `touchPlayedEpisode`, `recordLog`, `scheduleSessionSave`, `schedulePearSnapshotPush`, `persistCloudBackupSnapshotNow`, `scheduleCloudBackupSnapshot`, `backfillPodcastArtworkAsync`, `backfillPodcastValueBlockAsync`, `enqueueGPodderAction`, `flushListeningStats`, `commitCurrentPositionToEpisodesList`, `syncAppIconBadge`, `pauseActiveDownloadsBackToQueue`, `applyRemotePearSnapshot`, `triggerPineNotesCapture`, `flushSmartSpeedSaved`, `getSmartSkipSegmentsForEpisode`, `restoreNotesCreditKeyFromSnapshot`, `syncSmartSkipPlaybackState`, `pauseActiveStreamForWifiPolicy`, `resolveNextEpisodeSelection`, `handleEpisodeCompleted`.

The store registers two `audioController` listeners at creation (`setSmartSpeedListener`, `setStatusListener`) and the Pear listeners (`pearSyncClient.setListeners`). See [playback.md](playback.md) and [sync.md](sync.md).

Write pattern for most actions: compute the new row, `await PineDatabase.<narrow update>`, then `set()`, then schedule a Pear push and a cloud backup snapshot. Re-read `get()` after every `await` before committing, because state may have changed. Library mutations use the functional helpers in `libraryState.ts` inside `set((s) => ...)`, so they never write arrays captured before an await.

## Pure rules the store calls

| Module | Store call sites |
|---|---|
| `library/backlog.ts` | `syncAppIconBadge` (checks `showTabBadges` before `getBacklogIndex`, counts in a zero-alloc loop, coalesces bursts by 100 ms only while foreground-active with immediate submission in background and on startup / `handleAppBackground` / `refreshAppIconBadge` / badge toggle / notifying refreshes, skips routine Android `setBadgeCountAsync(0)` when badges are disabled so `notificationManager.cancelAll()` cannot wipe episode alerts, flushes pending badge writes before Android notifications, and keeps `badgeSyncSeq` serialization against stale permission awaits in `setAppBadgeCount`), `toggleEpisodePlayed`, `markAllEpisodesPlayed`, `batchMarkEpisodesPlayed`, `touchQueuedEpisode` (Play Next, Add to Queue), `setStatusListener` / `showInlineVideoPosition` via `touchPlayedEpisode` (`isConfirmedPlaybackStart`, `withPlayTouch`, marks `listenerTouchedAt` once per playing generation or inline session without touching `updatedAt`), `subscribeToFeed` (`anchoredSubscribeTimes`) (also used by `evaluatePlaylist` and auto-download) |
| `library/libraryEdits.ts` | `setEpisodePlayed`, the bulk marks, `dismissEpisode`, `undoDismissEpisode`, playlist cleanup on delete, imported-media container creation, `refreshPodcast` (live settings), `raisePeerSubscribedAt` (`withPeerSubscribedAt`, `boundedLearnedTime`), backup restores (`restoredShowAnchors`) |
| `playback/queueSelection.ts` | `resolveNextEpisodeSelection` |
| `playback/queueEdits.ts` | `playNextInQueue`, `addToQueueEnd`, `removeFromQueue`, `playEpisode`, `initialize` (restore queue edits) |
| `playback/pendingPlays.ts` | `PendingPlaySlot`: the play request still loading, owned by its request (`trackPendingPlay` around `playEpisode`, `playArchivedEpisode`, `switchCurrentEpisodeMediaVariant`) |
| `playback/startPosition.ts` | `playEpisode` (`resolveStartPositionMs`, `startCheckFor`), the status listener (`correctLoadedStart`, `reachesSkipOutro`, `settleStartPosition`), loads and seeks (`pendingStartOf`, `pendingStartAfterSeek`), position writes (`progressForSave`) |
| `playback/heldEnd.ts` | `persistEpisodePosition` and `commitCurrentPositionToEpisodesList` (`positionToSave`, after `progressForSave`), the status listener (`heldEndAfterStatus`) |
| `playback/advanceTarget.ts` | `advanceWantedNow` (via `advanceStillWanted`), selection (`isAdvanceTarget`), the Unplayed fallback (`isFallbackTarget`) |
| `playback/gpodderMarkHold.ts` | `setEpisodePlayed` (mark durations, ticket and commit), `enqueueGPodderPlay`, the status listener, `togglePlayPause`, external resumes, `moveLiveMarker` |
| `playback/playbackTransitions.ts` | `togglePlayPause` (clip end, Resume-Back), the status listener (outside pauses), load commit, `setEpisodePlayed` (`isListenedForNotes`) |
| `downloads/transferPolicy.ts` | `initialize` (rebase paths, network listener), `pauseActiveDownloadsBackToQueue`, `downloadEpisode` (commit check), `refreshPodcast` (changed enclosures) |
| `downloads/retentionRules.ts` | auto-download after refresh, `previewRetentionCleanup`, retention cleanup |
| `notes/archivePlayback.ts` | `playArchivedEpisode`, stream error recovery, session-only guards (no stats, no download), on-device archive progress (`persistEpisodePosition`) |
| `sync/pearApply.ts`, `sync/libraryState.ts`, `sync/pendingEpisodeStates.ts` | `applyRemotePearSnapshot`, `unsubscribeFromPodcast`, snapshot builders, refresh and subscribe (pending states) |
| `sync/gpodderSync.ts`, `sync/gpodderCredentials.ts` | `syncWithGPodder` (`gpodderAddSubscribedAt` and `planAnchoredRemoteAdds` for remote adds), `toggleEpisodePlayed` and bulk marks (state actions), gPodder settings |
| `storage/cloudBackupModel.ts` | `restoreFromCloudBackupSnapshot` (`shouldAdoptRestoredCreditKey`, read after `initializeNotes` so it compares with the key stored on this device; if Notes cannot load, nothing is adopted and backups keep the backup's key; the key itself goes in use only through the notes service's `adoptBackupCreditKey`, which saves it first, also offline, and rechecks the rule before an offline adoption). A backup key that should be in use but is not stays in later backup writes, ahead of the key in use (`unadoptedBackupKey`, `backupCreditKey`), until the next key change, so a later restore can still adopt it: one whose save failed (`not_saved`; the rule had chosen it over the key in use, if any), or with no key in use one that a wallet change won (`superseded`). Either needs no key change during its check (the wallet epoch taken before it): a key the listener removed or restored during the check is not overruled |

## Models (`src/models/types.ts`)

Key types: `Podcast`, `Episode`, `Playlist`, `SmartPlaylistRules`, `PodcastOverrideSettings`, `GlobalSettings`, `DirectoryPodcast`, `Chapter`, `TranscriptCue`, `EpisodeBookmark`, `SleepTimerMode`, `SmartSkipMode`, `SmartSpeedLevel`, `CloudBackupConfig`, `PearSyncConfig`, `GPodderSyncConfig`.
Defaults: `DEFAULT_GLOBAL_SETTINGS`, `DEFAULT_PODCAST_SETTINGS`. Speed limits: `AUDIO_MIN_SPEED` 0.5, `AUDIO_MAX_SPEED` 2.0, `VIDEO_MAX_SPEED` 3.0. Helper: `getEpisodePlayStatus`.
Per-podcast settings use `'global'` to inherit; `resolveEffectivePlaybackRules` and `resolveEffectiveDownloadRules` resolve them.

## Playlists (`smartPlaylistEngine.ts`)

| Export | Behavior |
|---|---|
| `DEFAULT_SMART_RULES` | Default rule set for new smart playlists |
| `createBuiltInPlaylists()` | Built-ins: Unplayed, Downloaded, In Progress, Recent (7 Days), Starred, Video Podcasts |
| `episodeMatchesSmartRules(episode, rules, nowMs, backlog?)` | Zero-allocation short-circuiting matcher: podcast include/exclude scope (hoisted to a `Set` by playlist evaluators), then `all`/`any` matching evaluating cheap scalar checks (download, media type, starred, age, duration) before `isBacklogEpisode` / play status. With a backlog index, "unplayed" uses `countsAsUnplayed` ("Newest only"). |
| `matchesSmartRulesApartFromPlayStatus(episode, rules, nowMs)` | The same zero-allocation rules with the play status check counted as met. Loop Lists replays a smart playlist's entry only while it holds (round 16). |
| `countPlaylistMatches(params)` | Live preview match count without sorting (respecting `rules.maxEpisodes` and manual playlists via `getEpisodesByIdMap`). Used by `PlaylistEditorScreen` without `name`/`icon`/`sortOrder` deps. |
| `evaluatePlaylistSummary(playlist, episodes, podcastsById, nowMs)` | Computes `{ count, totalRemainingMs }` for `PlaylistsTabScreen`, skipping sorting whenever order cannot change membership (manual playlists or smart playlists without `maxEpisodes`). |
| `evaluatePlaylist(playlist, episodes, podcastsById, nowMs)` | Manual playlists short-circuit when empty and resolve via `getEpisodesByIdMap` (following `manualEpisodeIds` when `sortOrder === 'manual'`, else sorted); smart playlists hoist `podcastIds` into a `Set`, filter without intermediate arrays, sort and apply `maxEpisodes`. Passes `getBacklogIndex` unless `playStatus` is `any`. |
| `sortEpisodesForPlaylist`, `sortByPriorityThenNewest` | Sorting. Precomputes per-show integer priority ranks (`priorityRank`) and collation-equivalent show title ranks once over `podcastsById` (~300 shows) instead of running `localeCompare` or `priorityRank` per comparison. Every order except manual ends on the episode id, so equal keys sort the same way after a refresh reorders the library and an episode limit keeps the same episodes. |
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

The setting has no field of its own: a choice writes `pl_unplayed`'s `sortOrder` through `updatePlaylist`, so the playlist's own sort sheet, Pear sync and backups see the same value (ADR-042). The row is hidden when `pl_unplayed` is missing.

## Edge cases

- The status listener runs about every 250 ms. It must stay cheap; position goes to SQLite at most every 3.5 s.
- `dismissEpisode` marks an episode played with `skipNotesCapture`, so a swipe-delete never starts a paid transcription. A manual Mark Played (`trigger: 'manual'`) never starts one either.
- `unsubscribeFromPodcast` records a tombstone so Pear peers do not re-add the feed.
- Session-only archive episodes live in `episodes` with the pseudo show `archive-playback`. They have no database row; guards keep them out of stats, downloads and Notes. `persistEpisodePosition` is the one place positions are saved: it sends theirs to the on-device archive progress map through `ArchiveProgressKeeper` (kv `archive_playback_progress_v1`; see notes.md), and every other episode's to `updateEpisodePlaybackPosition`. Its callers first pass the live position through `positionForSave` (a completion's saved end, ADR-041); it then applies the stream's held end. `setEpisodePlayed` passes the mark itself. The 12 s save reads the played state from the store, since the played threshold may have changed it in the same tick. `unappliedStart` holds a load's start until its seek lands: every load that commits a generation sets it (`beginLoadAt`), a seek clears it once the player has loaded and nothing is pending, and otherwise becomes the new start (`seekPlayer`, `pendingStartAfterSeek`), so a seek made before the resume seek landed is still protected if its native seek fails, and the status listener reads each status through `settleStartSeek` (`settleStartPosition` in `startPosition.ts`), so saves, pause and sleep-timer commits and `playback` updates use the resume point instead of the player's early 0. A status that is not loaded or carries an error (an expired archive link reports 0) keeps the last live position, so neither the live nor the saved position moves to 0. A stream marked played while loaded keeps its end through `heldEnd` (`heldEnd.ts`, the longest length known: the player's, the episode's, or `archiveProgress.knownDurationMs`), not through `unappliedStart`: every save of that episode gets the end, also after the player was cleared (a failed load), until a listener seek (also a jump a status shows, saved at once), Mark Unplayed or a new play of that episode, so playing on never moves the played mark. `deadArchiveSource` marks a generation whose archive link renewal was refused (or, for a stream, got no answer): its status events keep that message, a seek made meanwhile is kept as its `resumeMs`, and `togglePlayPause` reloads it (`reloadDeadArchiveSource`) at the last position or that seek. A refusal for payment resolves with the credits message in the player (transport controls drop errors); other refusals throw. A reload starts at the live position, a real 0 included (`livePositionOr`), and a Notes clip on that episode keeps its end while the start is inside it (`resumeClipEndMs`). A newest play refused before its load (an unpaid restored copy) shows the credits message only for a retry of the current episode or with nothing loaded (`activePlaybackGen === 0`; `stopForRefusedPlay`): the current position is committed and becomes the live position, so a later commit agrees, while a gPodder mark hold and a saved end of that episode stay (`syncLivePlaybackRef` with `keepHolds`: nothing played); the player is cleared (so no status of the old item replaces the message), and the next Play loads the current episode again. Another loaded episode, playing or paused, keeps its player, generation, variant and place (the refused play never reached the player), and the play only throws: callers that alert still show it, and CarPlay could not say why playback stopped. The player shows its "Playing" HUD for a gesture on an errored player only once playback starts. A library episode reloads library-first: `playEpisode` tries its publisher, so an unpaid copy never blocks a publisher that has recovered, and keeps its own archive fallback. Only a session stream asks for a link first; the link reaches the load through the stream's episode (`rememberArchiveLink`), so it is not asked for twice. Mid-play recovery takes `playRequestCounter` when it asks: after a newer play, pause or resume its answer is dropped and the ask counts as not made, since a newer play still loading reports the same generation and a late refusal must not pause it. It marks a generation tried only on a link or a 402; a library episode's ask with no answer may go again on a later error after `ARCHIVE_RECOVERY_RETRY_MS` (15 s). An Archive row's choice of copy (`preferArchiveCopy`) names the key of every link request for its episode, a restored copy's own link too. `forgetArchiveProgress(key, epoch)` drops a deleted item's entry for the session, and that row's choice of copy; `archiveListChanged(keys)` (the notes service calls it for every new Archive list) lets a key listed again save progress again. Archive progress writes carry the wallet epoch (`walletEpoch.ts`): `setEpisodePlayed` takes it before its seek, so a Mark Unplayed that outlives a key change saves nothing. A key change while a restored copy's download asks for its link is a cancel (`ArchiveKeyChangedError`): no saved failure, no log, no alert. Every archive link is checked against the wallet epoch right where it is used (`currentArchiveLink`, `requireArchiveLink`), also after a wait: `playEpisode` checks a restored copy's link, and the link of its archive fallback after a failed load, again after the Wi-Fi Only wait, with no wait before the load. A stale one ends the play quietly, or leaves the failed load's own error. `setArchiveProgressWallet(creditKey)` tells the progress map the wallet of the key now (only a one-way tag is kept); the key-change subscriber calls it at every change, also when a key appears, so another wallet's saved progress goes even when the old key was never read. `clearArchiveProgress` empties the map at once and removes the session-only streams; the notes service's module-level key-change subscriber calls it right after it advances the epoch, when a recovery key is disconnected or replaced. It cancels a play in flight only when that play is for a stream (`archiveStreamReqId`); the archive answers of other plays are dropped by the epoch, so a library play goes on: it stops the current stream with `stopPlaybackOfRemovedEpisodes(streams, false)`, which leaves other requests alone, unlike a delete or an unsubscribe. It notes no listener action either, so a library Next or Notes play still loading (`stillWanted`) goes on; the removed stream's own completion still yields, since it is no longer the current episode (`completionMayAdvance`).
- The playback store and the notes store import each other, so neither initializer touches the other module while it is built: cross-store wiring runs later (the wallet backup callback is registered in `initialize`; the notes service subscribes to this store in `initializeNotes`). `storeStartup.test.ts` loads both real modules in both orders with the app's Babel preset.
- A video speed above 2x saves 2.0 as the global audio default (E56, open decision).
- `updateGlobalSettings` gates `audioController.updateLockScreenOptions` / `applyPlaybackRate` on relevant changed playback/lock-screen keys (`defaultPlaybackSpeed`, `skipForwardSeconds`, `skipBackwardSeconds`, `lockScreenArtwork`, `remoteMediaSkip`) and gates `scheduleCloudBackupSnapshot` via `shouldScheduleCloudBackupForSettingsChange`, so zero-diff Pear/gPodder sync timestamp writes do not trigger lock-screen scans or multi-MB backup rewrites; remote sync changes to backed-up data (`commitSyncedEpisodeStates`, `addPendingEpisodeStates`, `applyMergedPlaylists`, `raisePeerSubscribedAt`, `updatePodcastSettings`, `adoptMovedFeedUrl`) schedule Cloud Backup explicitly.
- `refreshFeedListings()` runs once per UI launch (`scheduleUiStartupMaintenanceOnce`) and once per foreground return (`_layout.tsx`, passing `{ skipFeedListings: true }` to `refreshDuePodcasts` while keeping listings reachable when `wifiOnlyRefresh` blocks refresh early); headless background refreshes still invoke it inside `refreshDuePodcasts` after the Wi-Fi check.
- `toggleEpisodeStarred` checks `episodeMatchesSmartRules` on the single starred episode before evaluating auto-download smart playlists.
- `initialize()` is also called by the headless background task; it must not depend on mounted UI.

## Tests

The store imports Expo modules and has no unit tests; `storeStartup.test.ts` only checks that it and the notes service start in either import order (packages stubbed, the app's own modules real) and that a key change reaches `clearArchiveProgress`. Its pure dependencies are tested: `engine.test.ts` ("Downcast Smart Playlist Engine": `createBuiltInPlaylists`, `DEFAULT_SMART_RULES`, `evaluatePlaylist`, `sortEpisodesForPlaylist`; `getEpisodePlayStatus`), `playback.test.ts`, `sync.test.ts`, `fixes-ui.test.ts`, `notes.test.ts`, `podcastPriority.test.ts` (levels, priority sorts, Unplayed Order mapping, the new-subscription default) and `priorityPlay.test.ts` (Priority Play order; see each module doc).
