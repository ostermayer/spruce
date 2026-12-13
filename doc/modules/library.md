# Module: library

Files: `src/engine/library/backlog.ts`, `src/engine/library/libraryEdits.ts`, `src/engine/library/podcastPriority.ts`. All are pure (no Expo or React Native imports) and compiled by `tsconfig.test.json`.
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
| Show queue | `buildShowQueueIds` (`playback/showQueue.ts`) leaves backlog episodes out unless the started episode is in the back catalogue (see [playback.md](playback.md)) |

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
| `restoredShowAnchors(show)` | `{ remoteSubscribedAt, remoteUpdatedAt }` for a show restored from a backup: the original subscribe time keeps "Newest only" anchored, and the settings revision (0 for untouched defaults) never beats another device's real edits. Used by `restoreFromCloudBackupSnapshot` and `importFullBackupJson`. |
| `removeEpisodeFromPlaylists(playlists, episodeId, nowMs)` | Removes a deleted episode from manual playlists. |
| `appendPodcastOnce(podcasts, podcast)` | Adds the Imported Media container only once when two imports overlap. |

## `podcastPriority.ts`: show priority levels

Product rule (ADR-039): every show has one of seven levels, Top, High, Medium High, Medium, Normal, Low or Last. New and existing shows are Normal.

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
- A Pear peer can raise `subscribedAt` (`raisePeerSubscribedAt` in the store), which moves the backlog line forward. See [../roadmap.md](../roadmap.md).
- Subscriptions added by gPodder sync or by a full JSON backup restore get `subscribedAt = now`, so their backlog starts at that moment. Cloud backup restore keeps the original `subscribedAt` when the snapshot has one.
- Queuing a backlog episode does not count as a touch.
- With Device Sync or gPodder on, Undo of a swipe Delete moves the episode's revision forward, and any revision counts as a touch: an untouched back-catalogue episode then shows as unplayed. See [../roadmap.md](../roadmap.md), Known limitations.

## Tests

- `src/engine/__tests__/fixes-ui.test.ts`: "X07 Newest only: a new subscription counts only its newest episode as unplayed".
- `src/engine/__tests__/playback.test.ts`: "played state edits", "library edits (E39a, E44)", "swipe Delete safety and Undo (UI-10)".
- `src/engine/__tests__/native.test.ts`: "CarPlay \"Newest only\" unplayed rule".
- `src/engine/__tests__/podcastPriority.test.ts`: levels, values and labels, old stored numbers, stepping, the Podcasts tab sort, `priority_then_newest` and `podcast_title` sorts, the id tie-break, the refresh order, the Priority Play order (`sortByPriorityKeepingOrder`), the new-subscription default and the priority-only patch.
- `src/engine/__tests__/priorityPlay.test.ts`: Priority Play through `planPlaylistStart`, `resolveNextEpisode` and `resolveContinuousNext`: the list order within a level, a tapped start at its place, a sort change during play (Next and Up Next), Previous, the order after a Loop Lists wrap, a High show first, Starred without Loop Lists, and the Unplayed fallback order.

The store wiring has no automated tests.
