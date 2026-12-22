# Module: library

Files: `src/engine/library/backlog.ts`, `src/engine/library/libraryEdits.ts`, `src/engine/library/lookupIndex.ts`, `src/engine/library/podcastPriority.ts`. All are pure (no Expo or React Native imports) and compiled by `tsconfig.test.json`.
Callers: `src/store/usePineStore.ts`, `smartPlaylistEngine.ts`, `retentionRules.ts`, `carplayModel.ts`, `confirmationCopy.ts`, and the screens that count or label unplayed episodes (`_layout.tsx`, `(tabs)/podcasts.tsx`, `podcast/[id].tsx`, `episode/[id].tsx`, `playlist/[id].tsx`, `EpisodeRow.tsx`, `EpisodeActionSheet.tsx`).

## Purpose

Library rules that several screens and the store must apply the same way: which episodes count as unplayed ("Newest only"), bulk played/unplayed marks, the swipe-Delete Undo snapshot, small list edits, and show priority levels.

## `backlog.ts`: "Newest only"

Product rule (ADR-011): when the listener subscribes to a show, only its newest episode counts as unplayed. Older episodes stay in the show's All list with `isPlayed = false`, but they are left out of unplayed counts, the Unplayed playlist, the icon badge, CarPlay's Unplayed tab and auto-download until the listener touches them. The rule is computed on every read and never written, so it creates no gPodder or Pear action.

| Export | Behavior |
|---|---|
| `episodeListDate(episode)` | `pubDate`, else `addedAt`. The date lists sort by. |
| `buildBacklogIndex(podcasts, episodes)` | `BacklogIndex`: per show, the newest episode dated at or before `subscribedAt`. Ties fall back to season, episode number, then id, so exactly one episode wins. |
| `getBacklogIndex(podcasts, episodes)` | Same index, cached in a `WeakMap` per (`episodes` array, `podcasts` array or record). One index per library snapshot. |
| `isBackCatalogueEpisode(episode, index)` | True for an episode dated at or before the show's newest-at-subscribe episode (and not that episode), touched or not. |
| `isBacklogEpisode(episode, index)` | True for an untouched, unplayed back-catalogue episode (`isBackCatalogueEpisode`). |
| `countsAsUnplayed(episode, index)` | `!isPlayed && !isBacklogEpisode`. Used for counts, the Unplayed playlist, the badge and auto-download. |
| `nextPlayedForToggle(episode, isBacklog)` | The Mark toggle on a backlog episode adds it to Unplayed (`false`); any other episode flips. |
| `anchoredSubscribeTimes(subscribedAt, anchor, episodes)` | A gPodder add whose backlog starts at an earlier `anchor`: `{ subscribedAt: anchor, peerSubscribedAt: subscribedAt }`, so membership stays at the subscribe time. Only when every episode has a real `pubDate` and one is at or before the anchor; otherwise `{ subscribedAt }`. An undated episode lists at its fetch time, after any anchor, so it would count as new; with no episode at or before the anchor, none would mark the line. Used by `subscribeToFeed` (`backlogAnchor`). |
| `withQueueTouch(episode, nowMs)` | Play Next and Add to Queue: sets `listenerTouchedAt`. Returns the episode itself when it is played or already marked. A downloaded episode is still marked, because a download can be deleted. `updatedAt` stays as it is (ADR-040). |
| `withPlayTouch(episode, nowMs)` | Confirmed playback start: sets `listenerTouchedAt` with the same local-only rule as `withQueueTouch` (`updatedAt` stays untouched), so a back-catalogue episode counts as unplayed right away while playing, before pause or seek commits a live position. |
| `isConfirmedPlaybackStart(status, context)` | True once per player generation either on sustained feed-video confirmation (`audioController.hasConfirmedVideoStart`, covering iOS metadata-start where `readyToPlay` stays absent) or on a loaded, playing, non-buffering status without error/finish/start-seek/app-seek/pause-echo whose position advances past the generation's observed loaded baseline (cleared synchronously on app-initiated `seekPlayer` seeks and seeded on the landing status, start seek, forward keyframe snap, or paused native seek). |

"Touched" (`hasListenerTouch`): `positionMs > 0`, starred, `downloadStatus !== 'not_downloaded'`, a bookmark, `updatedAt > 0` (any user edit; schema v5 keeps `updatedAt = 0` for untouched rows, see [storage.md](storage.md)), or `listenerTouchedAt > 0` (queued or started playing on this device; schema v6, never synced).

The line is this device's own `subscribedAt`. A Pear peer's later re-subscribe goes to `peerSubscribedAt`, which only membership reads (ADR-040, [sync.md](sync.md)).

Where the rule applies:

| Place | Call |
|---|---|
| Unplayed and other smart playlists | `evaluatePlaylist` passes `getBacklogIndex` to `episodeMatchesSmartRules` unless `playStatus` is `any` |
| Auto-download | `selectEpisodesForAutoDownload` builds a one-show index and skips backlog episodes |
| Icon badge | `syncAppIconBadge` in the store (`countsAsUnplayed`) |
| Podcasts tab sections and counts | `(tabs)/podcasts.tsx` |
| Shortcut deep links `play`, `play-podcast` | `_layout.tsx` picks the newest episode that `countsAsUnplayed` |
| Row status dot | `EpisodeRow` hides the unplayed dot for a backlog episode |
| Mark actions | `toggleEpisodePlayed`, `markAllEpisodesPlayed`, `batchMarkEpisodesPlayed` |
| Queue touch | `playNextInQueue`, `addToQueueEnd` call `touchQueuedEpisode` (`withQueueTouch`, `markEpisodeListenerTouched`, badge) |
| Play start touch | `audioController.setStatusListener` calls `touchPlayedEpisode` once per generation on confirmed playback (`isConfirmedPlaybackStart`, `withPlayTouch`, `markEpisodeListenerTouched`, sequenced badge — including sustained iOS feed-video metadata-start via `hasConfirmedVideoStart`), and `showInlineVideoPosition` touches once per visible main-video playing inline YouTube session (`InlineTransport.isMainPlaying()`, never ads, covered starts, or synthetic seeks); leaves `updatedAt` and sync alone. Note (accepted, GLM F1): the SQLite touch write is fire-and-forget on `runSerialized`, so a force-kill before it lands loses the touch until the 12 s periodic position save persists position soon after. |
| CarPlay Unplayed tab | `buildCarPlayLibrarySnapshot` |
| Show queue | `buildShowQueueIds` (`playback/showQueue.ts`) leaves backlog episodes out unless the started episode is in the back catalogue (see [playback.md](playback.md)) |

Accepted play-touch trade-offs: a native scrub while paused (feed video sends no paused `timeUpdate`, so the first Play status reports the scrubbed position) and a short initial seek that lands inside the landing tolerance can count as a play touch when Play follows and the stream then fails without advancing; the only effect is that an episode the listener started shows in Unplayed (`updatedAt` and sync stay untouched).

## `libraryEdits.ts`

| Export | Behavior |
|---|---|
| `DISMISS_UNDO_WINDOW_MS` | 5000. How long the swipe-Delete Undo stays before the file is deleted. |
| `needsPlayedStateChange(episode, played, isBacklog)` | Mark played: only unplayed episodes. Mark unplayed: played episodes, episodes with a saved position, and backlog episodes. |
| `withPlayedState(episode, played, nowMs)` | Sets `isPlayed`, `playedAt`, `positionMs` (duration when played, 0 when unplayed) and `updatedAt`. |
| `applyBulkPlayedState(episodes, isTarget, played, nowMs, isBacklog)` | Returns `{ episodes, changed }`. The same array comes back when nothing changed. |
| `DismissSnapshot`, `captureDismissSnapshot(episode, { livePositionMs, queueIds, syncOn })` | Played state, position, revision (`updatedAt`), queue index and `syncOnAtSwipe` before a swipe Delete. Uses the player's live position for the playing episode, because the row's position is written only every 3.5 s. |
| `syncCarriesEpisodeStates(settings)` | True when a paired Pear sync or gPodder is on, so a played state may leave the device. |
| `restoreDismissSnapshot(episode, snapshot, { nowMs, syncOn })` | Undo: restores played state and position exactly. The revision goes back to the snapshot's, so an untouched back-catalogue episode stays out of Unplayed. When sync was on at the swipe or is on now, the revision moves to `nowMs` instead, so the swipe's synced played state cannot win the next sync. |
| `withPodcastSettingsPatch(podcast, patch, { hasPassword, revision })` | A show's settings edit, applied to the live record so fields another writer changed meanwhile survive. `hasPassword` changes only with a password edit. Used by `updatePodcastSettings`. |
| `withLiveShowSettings(refreshed, live)` | A feed refresh keeps the live settings, their revision, `subscribedAt` and `peerSubscribedAt`, so a settings edit or a peer's re-subscribe made during the refresh survives. Returns `refreshed` itself when nothing changed. Used by `refreshPodcast`. |
| `withPeerSubscribedAt(podcast, at)` | A Pear peer's later re-subscribe: sets `peerSubscribedAt` and leaves `subscribedAt` (the backlog line) alone. Returns the show itself when `at` is not newer than `membershipSubscribedAt`, so it never lowers it. Used by the store's `raisePeerSubscribedAt`. |
| `learnedMembershipTime(remoteSubscribedAt, remotePeerSubscribedAt, nowMs)` | The membership a restore or a Pear subscribe learns for a show already here: the later of the two times, each through `boundedLearnedTime`; undefined when neither is valid. A backup from before v7 and a Pear peer send only a subscribe time, and it is a membership time too. Used by `subscribeToFeed`'s existing-show branch. |
| `restoredArtworkPatch(live, artworkUrl, nowMs)` | A restore's fallback artwork for a show here without any (read from the live record): only `artworkUrl` and `artworkUpdatedAt`. The store writes them with `patchPodcastArtwork` and spreads them over the live record, so a first-episode mark cleared or a membership raised while the write ran stays. |
| `raiseMembershipRowFirst(podcast, learnedAt, nowMs, { writeRow, applyLive })` | Raises a show's membership to a later learned time (bounded): the row first, then memory. A failed write changes neither and throws an error that `isMembershipNotSaved` recognizes, so a retry raises again and a restore does not count the show. Returns false when there is nothing to raise. Used by the store's `raisePeerMembership`. |
| `boundedLearnedTime(at, nowMs)` | A subscribe or membership time learned from elsewhere: clamped to at most a day ahead (`MAX_TIME_AHEAD_MS`); 0 (no time) when missing, not finite, or 0 or less. Used by `raisePeerSubscribedAt` and the new-show insert. |
| `withEpisodesAddedDuringRefresh(refreshed, liveShowEpisodes, idsAtStart)` | A feed refresh rebuilds its show from the episodes it read at its start; an episode added to the show while it ran (downloaded back from the Archive) is kept as it is live. An episode the refresh started with stays the refresh's to keep or leave out, and none is doubled. Returns `refreshed` itself when nothing was added. Used by `refreshPodcast`. |
| `refreshValidators(podcast, bypassConditionalCache)` | The `etag` and `lastModified` a refresh sends: none when it bypasses the cache, and none while the row waits for its first episodes (`awaitingFirstEpisodes`), so a restored show cannot get a 304 and stay empty. Used by `refreshPodcast`. |
| `refreshNewEpisodeEffects(newEpisodes, isFirstEpisodeStore, notificationsEnabled)` | What a refresh announces and sends to the Archive for its new episodes. The first stored episodes of a show (a row saved without them) are back catalogue, as on a fresh subscribe: no notification and no per-episode Archive. Used by `refreshPodcast` (ADR-040). |
| `withPlaylistPatch(playlist, patch, nowMs)` | A playlist edit on the live record, so overlapping edits build on each other. Used by `updatePlaylist`. |
| `restoredShowAnchors(show, nowMs?)` | `{ remoteSubscribedAt, remotePeerSubscribedAt, remoteUpdatedAt }` for a show restored from a backup: the original subscribe time keeps "Newest only" anchored, the membership time (checked by `restoredPeerSubscribedAt`) keeps an older Pear tombstone from removing the show again, and the settings revision (0 for untouched defaults) never beats another device's real edits. Used by `restoreFromCloudBackupSnapshot` and `importFullBackupJson`. For a show already here, `subscribeToFeed` raises its membership to `remotePeerSubscribedAt`; the line stays. |
| `isReusedFeedAddress(savedFeedUrl, feedUrl)` | True when the podcast row saved under a new subscription's id has another feed (`normalizeFeedUrl`). `subscribeToFeed` checks both the row in SQLite (`PineDatabase.loadPodcastFeedUrl`; memory is empty before launch loads the library) and the show in memory (a feed move updates memory before its queued database write runs), through `movedShowHoldingId`. It checks before the fetch, with the id the parse will derive (`stableId('pod', normalizeFeedUrl(cleanUrl))`), so a dead or offline old address is refused, not failed as a network error (whose restore fallback would overwrite the moved show), and no login goes to it. It checks again after the fetch, as a refresh can move a show while the request runs. A show keeps the id derived from the address it was first subscribed at when its feed moves, so a new show at that old address would overwrite it. `subscribeToFeed` then throws `reusedFeedAddressError(movedShowFeedUrl)` (`REUSED_FEED_ADDRESS_MESSAGE`) before it writes anything; `movedShowFeedUrl` is the address of the show that holds the id (memory first, then SQLite), and `movedShowId` is that id. Ids stay derived from the feed on every device. |
| `isReusedFeedAddressError(error)`, `skippedRestoreShowsNote(skipped)` | Restores match the refusal, skip the show without its offline fallback, count it in `podcastsSkipped`, and give its episode states to the moved show only when the backup record is that same show from before its move; otherwise they are dropped (`statesOfSkippedShows`, `skippedShowStatesTarget`; see [sync.md](sync.md)); the note adds that count to the restore alert. A gPodder remote add refused this way is dropped from the pending adds (not retried) and logged once without its URL. |
| `removeEpisodeFromPlaylists(playlists, episodeId, nowMs)` | Removes a deleted episode from manual playlists. |
| `appendPodcastOnce(podcasts, podcast)` | Adds the Imported Media container only once when two imports overlap. |

## `lookupIndex.ts`: shared `WeakMap` indexes

Pure `WeakMap`-keyed lookup helpers shared across `usePineStore.ts`, `smartPlaylistEngine.ts`, `carplayModel.ts`, `notesService.ts`, `daiAlignStore.ts`, `player.tsx`, and `podcast/[id]/settings.tsx` so hot paths never allocate fresh maps or run O(N) `.find()` scans per tick:

| Export | Behavior |
|---|---|
| `buildPodcastsMap(podcasts)` | Returns one cached `Record<string, Podcast>` per `podcasts` array identity, so `getBacklogIndex(podcastsById, episodes)` hits its inner `WeakMap` across every caller. |
| `getEpisodesByIdMap(episodes)`, `findEpisodeById(episodes, id)` | Cached `ReadonlyMap<string, Episode>` per `episodes` array for O(1) lookup by episode id. |
| `getPodcastsByIdMap(podcasts)`, `findPodcastById(podcasts, id)` | Cached `ReadonlyMap<string, Podcast>` per `podcasts` array for O(1) lookup by podcast id. |
| `getVideoPodcastIds(episodes)`, `podcastHasVideoEpisodes(episodes, podcastId)` | Cached `ReadonlySet<string>` of podcast ids containing at least one video episode, per `episodes` array. |

## `podcastPriority.ts`: show priority levels

Product rule (ADR-042): every show has one of seven levels, Top, High, Medium High, Medium, Normal, Low or Last. New and existing shows are Normal.

`settings.priority` stores the level as a number, 1 (Top) to 7 (Last). Any other stored number reads as Normal: `undefined`, 100 (the old default), 10, 20, 30… (the old automatic order), 25, 50, 200, 999 (the old picker and Imported Media). The old picker's 1 reads as Top. There is no migration; a show's stored number changes only when the listener sets its level.

| Export | Behavior |
|---|---|
| `PodcastPriorityLevel`, `PRIORITY_LEVELS` | The seven levels, Top to Last, each `{ level, label, value }`. |
| `DEFAULT_PRIORITY_LEVEL`, `DEFAULT_PRIORITY_VALUE` | `'normal'`, 5. `DEFAULT_PODCAST_SETTINGS.priority` and `subscribeToFeed` use the value. |
| `priorityLevelOf(raw)` | The level a stored number means. |
| `priorityValueOf(level)`, `priorityLabelOf(level)` | The stored number and the label. |
| `priorityRank(podcastOrSettings)` | Sort key 1–7. A missing show ranks as Normal. Every priority sort uses it: `sortEpisodesForPlaylist`, `sortByPriorityKeepingOrder` (Priority Play), `selectDuePodcasts`, the Podcasts tab. |
| `stepPriority(level, step)` | One level toward Top (`RAISE_PRIORITY`) or Last (`LOWER_PRIORITY`), held at both ends. |
| `comparePodcastsByPriority(a, b)` | Podcasts tab Priority sort: level, then title A–Z. |
| `isPriorityOnlyPatch(patch)` | True when a settings patch changes only `priority`; `updatePodcastSettings` then leaves the player alone (no speed, Voice Boost or lock-screen reapply), so a level step never drops a session speed. |
| `priorityStepLabel(title, level, step)` | Accessibility label for the up and down buttons: "Raise <title> to High", "Lower <title> to Low"; just "Raise <title>" at Top (the button is then off). |

Where the listener sets a level:

| Place | How |
|---|---|
| Show settings → Priority | Picker with the seven levels. |
| Podcasts tab → Edit with the Priority sort | Up and down buttons step the level by one (`src/components/PriorityStepControls.tsx`). Each row shows "Priority: <level>". |

Both call the store action `setPodcastPriorityLevel(podcastId, level)`, which goes through `updatePodcastSettings`, so Pear sync and backups carry the change like any settings edit.

Priority Play puts higher-priority shows first. Within a level, the list keeps its own order, so with every show at the same level, Priority Play follows the list, such as Settings → Unplayed Order. `orderPlaylistQueue` and `orderSnapshot` apply this rule through `sortByPriorityKeepingOrder` in `smartPlaylistEngine.ts` (see [playback.md](playback.md)). A tapped episode starts at its place: unplayed episodes of a higher level before it play right after it, and the rest before it count as passed (`planPlaylistStart`). Up Next shows what Next plays: every play, a level change and a change of the playing list's order commit the refreshed queue (`refreshedUpcomingQueue`).

Pear applies a peer's settings, `priority` included, as any other settings edit. Known limitation: update every device. Reordering shows on an older version resets their priority levels to Normal, because the older version renumbers every show (10, 20…) and every such number reads as Normal here.

## Store flow: swipe Delete and Undo

1. `dismissEpisode(id)` finalizes any earlier pending dismiss, captures a `DismissSnapshot`, stops playback if the episode is current, removes it from the queue (`editQueue({ kind: 'remove' })`, which also logs the edit for a load in progress), cancels a queued download, and marks it played with `skipNotesCapture: true`.
2. It sets `pendingDismissUndo` (`{ episodeId, title, expiresAtMs }`). `DismissUndoHud` (mounted in `_layout.tsx`) shows the Undo button above the tab bar and mini player.
3. `undoDismissEpisode()` restores the snapshot (`restoreDismissSnapshot`), records a `restore` queue edit (clears the removal and logs it), puts the episode back at its queue index (`reinsertQueueEpisode`), writes the restored revision as is, and sends a gPodder action when the episode is unplayed again.
4. When the window ends, `finalizePendingDismiss` deletes the file.

## Edge cases

- Priority: a peer on an older version still sorts 1–7 correctly (lower number first), but it treats 1–7 as higher than its own default 100 and its automatic 10, 20, 30…, so its order can differ from this version's until it updates. A reorder there resets the shows' levels to Normal on every device (known limitation, [../roadmap.md](../roadmap.md)).
- Priority: Imported Media used to be stored as 999 (always last). It is Normal now, like every other show; the listener can set it to Last.

- A show without `subscribedAt` (`0`) and imported media keep the old behavior: every unplayed episode counts.
- Undated episodes share `addedAt`; the tie-break still picks one newest episode.
- A Pear peer's later re-subscribe raises `peerSubscribedAt` only (`raisePeerSubscribedAt` in the store), so this device keeps its own line. A line that a peer moved before schema v7 stays where it is (forward-only).
- A show added by an incremental gPodder pull starts its backlog at the previous gPodder sync (`gpodderAddSubscribedAt`), when every episode is dated and one is from before then (`anchoredSubscribeTimes`); a feed with any undated episode, or one whose episodes are all newer, starts at the subscribe time. Its membership time is the subscribe time (`peerSubscribedAt`). A retried add keeps its first anchor. The first pull is a library import and starts at "now", like OPML. Cloud and JSON backup restores keep the original `subscribedAt` when the backup has one, and a valid `peerSubscribedAt`; older backups without them start at the restore time.
- Queuing a backlog episode (Play Next, Add to Queue) is a touch on this device only. It stays in Unplayed after it leaves Up Next. Other devices see no change, because the touch is never synced.
- Refresh merges copy `listenerTouchedAt` and `peerSubscribedAt` by name, because they rebuild records from the parsed feed.
- A show that a cloud backup or full JSON backup restore adds keeps the backup's `subscribedAt` when the backup has one (`restoredShowAnchors`); without one, a show whose feed loads starts its backlog at the restore. When the feed cannot be fetched (offline, say), the restore saves the show from the backup record as it is and keeps the backup's `subscribedAt`. The two formats differ when the record has none. A full JSON restore fills it with 0, so that show has no backlog line and every unplayed episode counts. A cloud snapshot keeps it missing, so the offline fallback cannot save that show (`subscribed_at` is `NOT NULL`), and it is not restored. A show already subscribed keeps its own `subscribedAt`.
- With Device Sync or gPodder on, Undo of a swipe Delete moves the episode's revision forward, and any revision counts as a touch: an untouched back-catalogue episode then shows as unplayed. See [../roadmap.md](../roadmap.md), Known limitations.

## Tests

- `src/engine/__tests__/fixes-ui.test.ts`: "X07 Newest only: a new subscription counts only its newest episode as unplayed" (also the queue touch).
- `src/engine/__tests__/sync.test.ts`: "Pear apply" E05 (a peer re-subscribe never moves the line; `withPeerSubscribedAt`, `withLiveShowSettings`); a failed membership write leaves memory as it was (`raiseMembershipRowFirst`).
- `src/engine/__tests__/playback.test.ts`: "played state edits", "library edits (E39a, E44)", "swipe Delete safety and Undo (UI-10)".
- `src/engine/__tests__/native.test.ts`: "CarPlay \"Newest only\" unplayed rule".
- `src/engine/__tests__/podcastPriority.test.ts`: levels, values and labels, old stored numbers, stepping, the Podcasts tab sort, `priority_then_newest` and `podcast_title` sorts, the id tie-break, the refresh order, the Priority Play order (`sortByPriorityKeepingOrder`), the new-subscription default and the priority-only patch.
- `src/engine/__tests__/priorityPlay.test.ts`: Priority Play through `planPlaylistStart`, `resolveNextEpisode` and `resolveContinuousNext`: the list order within a level, a tapped start at its place, a sort change during play (Next and Up Next), Previous, the order after a Loop Lists wrap, a High show first, Starred without Loop Lists, and the Unplayed fallback order.

The store wiring has no automated tests.
