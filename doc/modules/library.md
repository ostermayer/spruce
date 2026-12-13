# Module: library

Files: `src/engine/library/backlog.ts`, `src/engine/library/libraryEdits.ts`. Both are pure (no Expo or React Native imports) and compiled by `tsconfig.test.json`.
Callers: `src/store/usePineStore.ts`, `smartPlaylistEngine.ts`, `retentionRules.ts`, `carplayModel.ts`, `confirmationCopy.ts`, and the screens that count or label unplayed episodes (`_layout.tsx`, `(tabs)/podcasts.tsx`, `podcast/[id].tsx`, `episode/[id].tsx`, `playlist/[id].tsx`, `EpisodeRow.tsx`, `EpisodeActionSheet.tsx`).

## Purpose

Library rules that several screens and the store must apply the same way: which episodes count as unplayed ("Newest only"), bulk played/unplayed marks, the swipe-Delete Undo snapshot, and small list edits.

## `backlog.ts`: "Newest only"

Product rule (ADR-011): when the listener subscribes to a show, only its newest episode counts as unplayed. Older episodes stay in the show's All list with `isPlayed = false`, but they are left out of unplayed counts, the Unplayed playlist, the icon badge, CarPlay's Unplayed tab and auto-download until the listener touches them. The rule is computed on every read and never written, so it creates no gPodder or Pear action.

| Export | Behavior |
|---|---|
| `episodeListDate(episode)` | `pubDate`, else `addedAt`. The date lists sort by. |
| `buildBacklogIndex(podcasts, episodes)` | `BacklogIndex`: per show, the newest episode dated at or before `subscribedAt`. Ties fall back to season, episode number, then id, so exactly one episode wins. |
| `getBacklogIndex(podcasts, episodes)` | Same index, cached in a `WeakMap` per (`episodes` array, `podcasts` array or record). One index per library snapshot. |
| `isBacklogEpisode(episode, index)` | True for an untouched, unplayed episode dated at or before the show's newest-at-subscribe episode (and not that episode). |
| `countsAsUnplayed(episode, index)` | `!isPlayed && !isBacklogEpisode`. Used for counts, the Unplayed playlist, the badge and auto-download. |
| `nextPlayedForToggle(episode, isBacklog)` | The Mark toggle on a backlog episode adds it to Unplayed (`false`); any other episode flips. |

"Touched" (`hasListenerTouch`): `positionMs > 0`, starred, `downloadStatus !== 'not_downloaded'`, a bookmark, or `updatedAt > 0` (any user edit; schema v5 keeps `updatedAt = 0` for untouched rows, see [storage.md](storage.md)).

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
| CarPlay Unplayed tab | `buildCarPlayLibrarySnapshot` |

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
| `withLiveShowSettings(refreshed, live)` | A feed refresh keeps the live settings, their revision and `subscribedAt`, so a settings edit made during the refresh survives. Returns `refreshed` itself when nothing changed. Used by `refreshPodcast`. |
| `withEpisodesAddedDuringRefresh(refreshed, liveShowEpisodes, idsAtStart)` | A feed refresh rebuilds its show from the episodes it read at its start; an episode added to the show while it ran (downloaded back from the Archive) is kept as it is live. An episode the refresh started with stays the refresh's to keep or leave out, and none is doubled. Returns `refreshed` itself when nothing was added. Used by `refreshPodcast`. |
| `withPlaylistPatch(playlist, patch, nowMs)` | A playlist edit on the live record, so overlapping edits build on each other. Used by `updatePlaylist`. |
| `restoredShowAnchors(show)` | `{ remoteSubscribedAt, remoteUpdatedAt }` for a show restored from a backup: the original subscribe time keeps "Newest only" anchored for a show the restore adds (`subscribeToFeed` ignores it for a show already subscribed, which keeps its own), and the settings revision (0 for untouched defaults) never beats another device's real edits. Used by `restoreFromCloudBackupSnapshot` and `importFullBackupJson`. |
| `isReusedFeedAddress(savedFeedUrl, feedUrl)` | True when the podcast row saved under a new subscription's id has another feed (`normalizeFeedUrl`). `subscribeToFeed` checks both the row in SQLite (`PineDatabase.loadPodcastFeedUrl`; memory is empty before launch loads the library) and the show in memory (a feed move updates memory before its queued database write runs), through `movedShowHoldingId`. It checks before the fetch, with the id the parse will derive (`stableId('pod', normalizeFeedUrl(cleanUrl))`), so a dead or offline old address is refused, not failed as a network error (whose restore fallback would overwrite the moved show), and no login goes to it. It checks again after the fetch, as a refresh can move a show while the request runs. A show keeps the id derived from the address it was first subscribed at when its feed moves, so a new show at that old address would overwrite it. `subscribeToFeed` then throws `reusedFeedAddressError(movedShowFeedUrl)` (`REUSED_FEED_ADDRESS_MESSAGE`) before it writes anything; `movedShowFeedUrl` is the address of the show that holds the id (memory first, then SQLite), and `movedShowId` is that id. Ids stay derived from the feed on every device. |
| `isReusedFeedAddressError(error)`, `skippedRestoreShowsNote(skipped)` | Restores match the refusal, skip the show without its offline fallback, count it in `podcastsSkipped`, and give its episode states to the moved show only when the backup record is that same show from before its move; otherwise they are dropped (`statesOfSkippedShows`, `skippedShowStatesTarget`; see [sync.md](sync.md)); the note adds that count to the restore alert. A gPodder remote add refused this way is dropped from the pending adds (not retried) and logged once without its URL. |
| `removeEpisodeFromPlaylists(playlists, episodeId, nowMs)` | Removes a deleted episode from manual playlists. |
| `appendPodcastOnce(podcasts, podcast)` | Adds the Imported Media container only once when two imports overlap. |

## Store flow: swipe Delete and Undo

1. `dismissEpisode(id)` finalizes any earlier pending dismiss, captures a `DismissSnapshot`, stops playback if the episode is current, removes it from the queue (`editQueue({ kind: 'remove' })`, which also logs the edit for a load in progress), cancels a queued download, and marks it played with `skipNotesCapture: true`.
2. It sets `pendingDismissUndo` (`{ episodeId, title, expiresAtMs }`). `DismissUndoHud` (mounted in `_layout.tsx`) shows the Undo button above the tab bar and mini player.
3. `undoDismissEpisode()` restores the snapshot (`restoreDismissSnapshot`), records a `restore` queue edit (clears the removal and logs it), puts the episode back at its queue index (`reinsertQueueEpisode`), writes the restored revision as is, and sends a gPodder action when the episode is unplayed again.
4. When the window ends, `finalizePendingDismiss` deletes the file.

## Edge cases

- A show without `subscribedAt` (`0`) and imported media keep the old behavior: every unplayed episode counts.
- Undated episodes share `addedAt`; the tie-break still picks one newest episode.
- A Pear peer can raise `subscribedAt` (`raisePeerSubscribedAt` in the store), which moves the backlog line forward. See [../roadmap.md](../roadmap.md).
- Subscriptions added by gPodder sync get `subscribedAt = now`, so their backlog starts at that moment. A show that a cloud backup or full JSON backup restore adds keeps the backup's `subscribedAt` when the backup has one (`restoredShowAnchors`); without one, a show whose feed loads starts its backlog at the restore. When the feed cannot be fetched (offline, say), the restore saves the show from the backup record as it is and keeps the backup's `subscribedAt`. The two formats differ when the record has none. A full JSON restore fills it with 0, so that show has no backlog line and every unplayed episode counts. A cloud snapshot keeps it missing, so the offline fallback cannot save that show (`subscribed_at` is `NOT NULL`), and it is not restored. A show already subscribed keeps its own `subscribedAt`.
- Queuing a backlog episode does not count as a touch.
- With Device Sync or gPodder on, Undo of a swipe Delete moves the episode's revision forward, and any revision counts as a touch: an untouched back-catalogue episode then shows as unplayed. See [../roadmap.md](../roadmap.md), Known limitations.

## Tests

- `src/engine/__tests__/fixes-ui.test.ts`: "X07 Newest only: a new subscription counts only its newest episode as unplayed".
- `src/engine/__tests__/playback.test.ts`: "played state edits", "library edits (E39a, E44)", "swipe Delete safety and Undo (UI-10)".
- `src/engine/__tests__/native.test.ts`: "CarPlay \"Newest only\" unplayed rule".

The store wiring has no automated tests.
