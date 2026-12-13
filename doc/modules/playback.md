# Module: playback

Files: `src/engine/playback/audioController.ts`, `silenceTrimmer.ts`, `voiceBoost.ts`, `smartSkip.ts`, `chapterNavigation.ts`, `playerGestures.ts`, and the pure rule modules `queueSelection.ts`, `queueEdits.ts`, `playlistQueue.ts`, `showContinuation.ts`, `showQueue.ts`, `pendingPlays.ts`, `startPosition.ts`, `gpodderMarkHold.ts`, `playbackTransitions.ts`, `clipWindow.ts`, `playbackGuards.ts`, `volumeAdjustment.ts`.
Native parts: `scripts/patch-expo-audio-voice-boost.js` (iOS tap DSP and Smart Speed meter) and `modules/pine-system-volume/` (see [native-modules.md](native-modules.md)).
Orchestration: playback actions in `src/store/usePineStore.ts` (`playEpisode`, `playArchivedEpisode`, `togglePlayPause`, `seekToMs`, `playNextInQueue`, `addToQueueEnd`, `removeFromQueue`, `setSmartSkipMode`, `setSleepTimer`, ...).

## Purpose

Play audio and video episodes through one controller, pick the next episode, choose where an episode starts, and apply Smart Speed (silence trimming), Voice Boost (leveling), Smart Skip (ad skipping), chapters and player gestures.

## audioController

`export const audioController = new PinePlaybackController()`.

| Method | Behavior |
|---|---|
| `loadAndPlay(params)` | Loads an episode into `expo-audio` (audio) or a singleton `expo-video` player from `createVideoPlayer` (video). Returns `{ generation, effectiveRate, superseded }`. `overrideMediaUrl` / `overrideMediaType` play an alternate enclosure or an Archive Mode URL. |
| `play()`, `pause()`, `stopAndClear()`, `seekToMs(ms)` | Transport. A seek requested before `isLoaded` is applied once the item loads. `pause()` cancels a pending auto-play. |
| `applyPlaybackRate(rate)` | Sets the base rate. Smart Speed boosts on top of it. |
| `setSmartSpeed(enabled)`, `setSmartSpeedLevel(level)`, `requestSmartSpeedPermission()` | Turns sampling on or off. On Android, `RECORD_AUDIO` is asked at most once per app run and only while the app is on screen (`shouldPromptForSmartSpeedPermission`); `initialize()` and the headless task never prompt. |
| `setVoiceBoost(enabled)` | Drives native Voice Boost, or the JS fallback leveler when native boost is not available. |
| `setVolumeAdjustment(adj)`, `setUserVolume(v)`, `getBaseVolume()`, `restoreBaseVolume()`, `setFadeFactor(f)`, `setVolume(v)` | Volume. `volumeFromAdjustment` (`formatters.ts`) maps -3, -2, -1, 0 to 0.4, 0.6, 0.8, 1.0. `setFadeFactor` is the sleep-timer fade. |
| `updateLockScreenOptions(...)` | Lock-screen artwork and remote skip intervals for both backends. |
| `setStatusListener(cb)`, `setSmartSpeedListener(cb)` | The store registers one listener each. |
| `getActiveVideoPlayer()`, `getGeneration()`, `getActiveEpisodeId()`, `ensureAudioMode()`, `dispose()` | Helpers. `getActiveEpisodeId()` is the episode the player holds now; a load in flight owns it already (round 9). |

Re-exports from `chapterNavigation.ts`: `findActiveChapterIndex` (also as `getActiveChapterIndex`), `findActiveTimestampIndex`, `getNextChapter`, `getPreviousChapter`, `sortChaptersByStart`.

Status events carry `PlaybackStatusCallbackPayload` (`generation`, `episodeId`, `positionMs`, `durationMs`, `isPlaying`, `didJustFinish`, `effectivePlaybackRate`, `error`, ...). Each `loadAndPlay` increments `generation`. The store ignores events whose generation is not current. The controller also drops events from the previous item before the new one is in place (`playbackGuards.ts`).

## Next episode (`queueSelection.ts`, `queueEdits.ts`, `playlistQueue.ts`, `showContinuation.ts`, `showQueue.ts`, pure)

Product rule (ADR-014, ADR-038): an explicit Play Next or the user's queue order always wins. Every queue advances by position. A smart playlist with Priority Play keeps its upcoming part in priority order, and its history and current episode never move, so Next never returns to an entry it passed. A manual playlist keeps the listener's order; an entry the listener took out of it leaves the history too, so Loop Lists never wraps to it. Automatic advance (completion and Next) passes over entries played or archived since they were queued, except Play Next and Add to Queue placements and manual playlists. An episode the user removed from the queue never comes back as the next one.

Continuous Play from a show (ADR-038). Auto-advance and the Next button pick the next episode in this order:

1. The queue's own next episode, without looping (`resolveNextEpisode`: Play Next pins, then position).
2. The Unplayed fallback: only in show context (no playlist resolves, and the current episode is neither an Archive stream nor imported media, round 8; with no current episode, a dismissed one, no playlist is enough) and with a `pl_unplayed` playlist. Unplayed's unplayed episodes are appended to the queue, minus the current one, removed ones, imported media (a personal file never plays after a podcast on its own) and the ones the listener passed with Next this run (`passedIds`); the first of them plays. The run (`passedIds` and the ids the fallback appended) is saved with the session, at most `MAX_PERSISTED_RUN_IDS` (500) of each, the newest kept, and an id that left the library is dropped on restore (round 9). Every id a fallback appended this run must still be unplayed and not archived when Next or an advance picks it and when its load commits (`needsUnplayedAtCommit`, round 9): a sync can mark a later snapshot entry played while an earlier one plays. A Play Next or Add to Queue placement is exempt, and a listener's own Play on the row is unchanged. Round 10: a loop step is no longer exempt, since selection never replays such an entry. An id already in the history moves, so each id is in the queue once. The active playlist does not change, so the global Continuous Play setting and the player toggle keep governing the session. When the snapshot runs out, the fallback runs again on a fresh Unplayed evaluation, and the run ends when Unplayed has nothing left.
3. Loop Lists, when the caller allows it and Loop Lists is on: the next entry by position, played or not, and the start of the queue only after the last entry. Archived episodes, Archive streams and removed ones are skipped. The episode that just ended is never the wrap's pick: with nothing else to play, the list ends (round 16). On a smart playlist, a wrap target (the loop step and the wrapped walk) must still match the playlist's rules apart from play status (`matchesSmartRulesApartFromPlayStatus`, the refresh's rule check with the play status check counted as met), so a deleted download stays out of the Downloaded list (round 16). Listener placements are exempt; manual playlists and show queues have no rules to match.

Once a Loop Lists step has committed, the queue counts as wrapped (`queueWrapped` in the store, saved with the session) until a new queue starts (round 10). While Loop Lists is on, step 1 in a wrapped queue then follows the queue's order and plays played entries again, as base 6620441 did, so every entry stays reachable: with A and B played, Next goes A, B, C, A. A played entry played again this way is a loop step (`looped`: it starts at 0, and an advance drops it if Loop Lists is turned off during its load). Archived episodes and Archive streams stay out. The entries the Unplayed fallback appended keep the unplayed-only rule everywhere, in a wrapped queue and in the loop step too (`unplayedOnlyIds`), unless the listener placed them.
4. Stop.

The fallback comes before Loop Lists, so a listener who finishes a show hears new episodes before old ones repeat.

`queueSelection.ts` holds `resolveNextEpisode` and `mergeRefreshedQueue`; `queueEdits.ts` holds the edit model, from `QueueEdits` to `queueEditsFromActions`.

| Export | Behavior |
|---|---|
| `QueueEdits`, `EMPTY_QUEUE_EDITS` | `{ pinnedIds, appendedIds, removedIds }`: Play Next placements, Add to Queue placements, and X or swipe Delete removals. The latest placement of an id wins, so an id is in one list at most. A session saved before `appendedIds` existed loads with none. |
| `resolveNextEpisode(input)` | `NextEpisodeSelection` (`nextId`, `queueIds`, `looped`). With Priority Play and an active playlist, the playlist is evaluated again and merged (`mergeRefreshedQueue`). Repeated ids count once, the first. The next episode is the first entry after the current one (the whole queue when the current one is not in it) that is not played or archived; pins and manual playlists are exempt. With `allowLoop` and nothing found, the Loop Lists step above runs, with `looped: true` so it plays from the start. |
| `mergeRefreshedQueue(previous, refreshed, currentId, placements, rules?)` | The history and the current episode stay where they are. `rules.keepsPassed` picks the history entries that stay: all of them in a smart playlist, only the ones still in a manual playlist (round 7). The upcoming part is the refreshed list's entries not passed yet, in the refreshed list's own order (so a manual reorder counts at the next refresh), put in order by `rules.orderUpcoming` (priority in a smart playlist with Priority Play). An entry that left the playlist leaves the upcoming part, unless `rules.keepsLeaver` keeps it: with Loop Lists on (`NextEpisodeInput.loopLists`) in a smart playlist, a played entry that is not archived, removed or an Archive stream stays (an entry that left a manual playlist was taken out by the listener and goes), so after a wrap the list does not shrink to the few unplayed ones. `placements` (`QueuePlacements`: `playNext`, `appended`) stay whether the playlist still has them or not: Play Next items right after the current episode, Add to Queue items at the end. An empty refreshed list leaves the queue as it is. |
| `returnPassedPins(queue, currentId, placements, canPlay)` | A Play Next pin behind the current episode (the listener started a later Up Next entry) that can still play comes back at the end of the upcoming part, after the app's picks and before the trailing Add to Queue entries, as base's `trailingPinned` did (round 19). `resolveNextEpisode` applies it to every effective queue, merged or not, so the pin plays and is consumed. |
| `keepLiveQueueIds(queue, startedId, liveIds, removedIds)` | At a load's commit: drops ids that left the library or were removed while it loaded. |
| `pinQueueEpisode`, `appendQueueEpisode`, `removeQueueEpisode`, `consumePinnedEpisode`, `clearQueueRemoval`, `reinsertQueueEpisode` | Edits. Play Next pins, Add to Queue appends; each undoes a removal. A placement of either kind is consumed when the episode starts, and a removal clears it. Undo of a swipe Delete clears the removal and reinserts at the old index. |
| `isPlacedByListener(edits, id)` | A Play Next or Add to Queue placement: automatic advance and its load-time check honour it. |
| `dropQueuePins(edits)` | Clears both kinds of placement and keeps the removals. Used at the Unplayed handoff, where any placement left is stale. |
| `MAX_PERSISTED_QUEUE_EDITS` (200), `sanitizeQueueEdits(raw, knownIds)`, `compactQueueEdits(edits)` | Queue edits are saved with the playback session (`kv_store` `playback_session.queueEdits`) and restored on launch, minus unknown ids. |
| `QueueEditAction` | An explicit edit: `{ kind: 'play_next' \| 'add_to_end' \| 'remove' \| 'restore', episodeId }` (Play Next, Add to Queue, the X button or swipe Delete, Undo). |
| `applyQueueEditAction(queue, currentId, action)` | The queue after one edit. Play Next goes right after the current episode (first when the current one is not queued); Play Next on the current episode changes nothing (the store's `playNextInQueue` skips it, and the action sheet hides it); Add to Queue appends once, and moves an episode already in the queue to the end (round 12: an upcoming one too), while an upcoming or the current episode keeps its place; `remove` filters; `restore` leaves the order to the caller, which knows the old index. |
| `recordQueueEditAction(edits, action)` | The placements and removals after one edit: `play_next` pins, `add_to_end` appends, `remove` removes, `restore` clears the removal. |
| `applyQueueEdit(queue, currentId, edits, action)`, `EditedQueue` | One edit on a queue: `{ queue, edits }`, so the two always agree. Add to Queue moves any episode but the current one to the end (a new, an upcoming or a passed one alike) and records it as appended, so a Priority Play refresh keeps it there and a played entry of a smart playlist still plays (round 12; round 11 had left an upcoming one in place with no record). On the current episode it changes and records nothing; the action sheet hides Add to End there, as it hides Play Next, and `editQueue` does not log it. |
| `QueueEditLog`, `EMPTY_QUEUE_EDIT_LOG`, `appendQueueEditLog(log, action)`, `queueEditActionsAfter(log, seq)`, `MAX_LOGGED_QUEUE_EDITS` (100) | Explicit edits in order, numbered so a load can find the ones made after it began. |
| `queueEditMarkForLoad(log, requestedAt?)` | Where a load starts reading the log. `playArchivedEpisode` passes the position from its tap (`playEpisode` option `queueEditsSince`), so edits made while its Archive link loads are replayed too. |
| `replayQueueEdits(loadedQueue, loadedEpisodeId, actions)` | A load takes seconds and commits a queue built before it began. The edits made meanwhile are replayed onto that queue in order, so Play Next, Add to Queue and removals survive. A `restore` after a `remove` in the same window puts the episode back where the removal took it. The loading episode stays put. Returns `{ queue, edits }`: the edits are those a new queue keeps, recorded by `applyQueueEdit`'s rule against the loaded queue (round 11; it replaces `queueEditsFromActions`), and an edit of the loading episode is recorded as it is. |

`playlistQueue.ts`:

| Export | Behavior |
|---|---|
| `orderPlaylistQueue(playlist, list, podcastsById, priorityPlay)` | A smart playlist with Priority Play in priority order (`sortByPriorityThenNewest`, remaining ties in list order); any other list unchanged. |
| `planPlaylistStart({ playlist, list, podcastsById, priorityPlay, startEpisodeId?, inLibrary })` | `playPlaylist`'s start and queue. A tapped episode starts it; a tapped one that left the list since its row was drawn still plays, with the queue `[tapped, ...list]`. A tapped one that left the library starts the list as if no row was tapped (round 7). Otherwise a priority queue starts at its first unplayed entry and any other list at its first entry. A priority queue puts the start first, so every other entry is ahead of it. |

`showContinuation.ts`:

| Export | Behavior |
|---|---|
| `resolveContinuousNext(input, { playlists, passedIds? })` | `ContinuousNextSelection`: a `NextEpisodeSelection` plus `source: 'unplayed_fallback'` when the Unplayed fallback picked it. Runs the order above; `input.allowLoop` gates step 3; show context is no active playlist and a current episode that is not an Archive stream or imported media (none at all counts too), so a personal-file queue never joins podcasts and Loop Lists never wraps from a podcast back to a personal file. Fallback candidates are `evaluatePlaylist(Unplayed)` in Unplayed's order, minus `passedIds`, the current episode, `queueEdits.removedIds`, played or archived episodes (`isFallbackTarget`), and episodes of an imported-media podcast (`isImportedMedia`). With Priority Play and a smart Unplayed they are sorted once by `sortByPriorityThenNewest`. At most `MAX_UNPLAYED_SNAPSHOT` (200) are appended; the next run-out takes the rest. The new queue is the old one without the candidates, then the candidates; the first candidate plays, and the candidates come back as `appendedIds`. |
| `needsUnplayedAtCommit({ selection, nextId, appendedIds, placedByListener })` | Whether an advance or Next target must still be unplayed and not archived at commit: the fallback's own pick, or any id the fallback appended this run. Not for a listener placement (round 9; round 10: a loop step is checked too). |
| `MAX_PERSISTED_RUN_IDS` (500), `compactRunIds(ids)`, `sanitizeRunIds(raw, knownIds)` | The run saved with the session (`playback_session.passedIds` and `fallbackIds`): the newest 500, oldest first. On restore, only strings still in the library, each once (round 9). |
| `UNPLAYED_PLAYLIST_ID` | `'pl_unplayed'`, re-exported from `smartPlaylistEngine.ts`, which owns the built-in playlists. `launchRoute.ts` re-exports the same constant. |

`showQueue.ts`:

| Export | Behavior |
|---|---|
| `buildShowQueueIds(sortedEpisodes, startedId, backlog)` | The queue a show starts with when no explicit queue is passed (`playEpisode`) and from the show screen. It keeps the show's order. The started episode is always in it, at its place in that order, even when it is archived or played, so the next episode is the next by position. Other played or archived episodes never are. The untouched "Newest only" back catalogue (`isBacklogEpisode`) joins only when the started episode is itself in the back catalogue (`isBackCatalogueEpisode`, touched or not), so a binge from episode 1 still works and a new episode runs on into Unplayed. |

Store use: `editQueue(action)` applies an edit to Up Next and records it; `recordQueueEdit(action)` records only (updates `queueEdits` and appends to the log). `playNextInQueue`, `addToQueueEnd`, `removeFromQueue` and `dismissEpisode` call `editQueue`; `undoDismissEpisode` records a `restore` and reinserts the episode itself. `playEpisode` marks the log (`queueEditMark`) when a load begins; at commit it replays the later edits (`replayQueueEdits`) and, unless `keepQueueEdits`, takes `queueEdits` from that replay before consuming the started episode's pin. `editQueue` records through `applyQueueEdit`, so the queue and the record agree; Add to Queue on the current episode is a no-op that is not logged (round 12). Also: `resolveNextEpisodeSelection` (auto-advance and Next, through `resolveContinuousNext`), `initialize` (sanitize), `scheduleSessionSave` (compact).

Advancing: `startAdvance` drops stale placements after an Unplayed fallback (`dropQueuePins`) and calls `playEpisode` with the session's own playlist id, `keepQueueEdits` and a `stillWanted` check. Auto-advance passes `automatic: true`; Next is the listener's own request.

Completion guards (`handleEpisodeCompleted`):
- When the episode ends, it records `completionMarks()`: the controller generation, `playRequestCounter` and `listenerActionCounter`. It also notes whether a play request was still loading (`pendingPlay`).
- `noteListenerAction()` bumps `listenerActionCounter`. Callers: `seekToMs` (also skips and chapter jumps), `togglePlayPause`, `pausePlayback`, a same-episode `playEpisodeClip`, an external pause or resume (lock screen, CarPlay, headset; only once the item has played: its first playing status, the load's own start or its deferred seek's play, does not count, `externalChangeIsListenerAction` with `playedGen`), the duration and end-of-chapter sleep-timer pauses, `setSleepTimer` (any timer but Off), a manual Mark Played or Unplayed of the current episode (`setEpisodePlayed` with the default `manual` trigger, and the bulk marks), a Notes play tap (`noteListenerTap`), and `clearCurrentEpisode` (delete of imported media, dismiss or swipe Delete, unsubscribe; it also bumps `playRequestCounter`, so a load in flight is superseded and never commits audio the store no longer tracks). Completion's own mark (`trigger: 'finished'`) and the played threshold do not count.
- `pendingPlay` (`PendingPlaySlot` in `pendingPlays.ts`) is set by the wrappers around `playEpisode`, `playArchivedEpisode` and `switchCurrentEpisodeMediaVariant` until their promise settles. Only a request that claimed a request number takes the slot, and it frees the slot only while the slot is still its own, so a request that returned early never hides an older load. A Notes play tap holds the slot from the tap (`beginListenerTap()`, `holdForTap`) until its request or seek has started, and releases it again when the tap ends, so a completion that starts during its feed refresh, before the tap's request, yields too (round 8). `hasRequest` counts only a request, not a held tap; `canSeekInPlace` (same file) uses it, with the controller's generation and active episode, to decide whether a Notes tap may seek the current episode in place (round 9).
- After its awaits it advances only if `completionMayAdvance` holds. Otherwise the listener's action stands: no pause override and no new episode. The episode did end, so an end-of-episode or end-of-chapter timer is used up then, while the finished episode is still current.
- A finished item's last status never counts as playing, so the paused status after it cannot read as an external pause. Skip Outro sets `lastStatusPlaying` and the store to paused before its own pause, for the same reason. It also records `selfPauseGen`: for that generation, playing statuses still queued from before the pause are its echo, not a resume, until the first settled non-playing status (`selfPauseSettled`) or the end of the completion.
- While the next episode loads, `playEpisode` checks its `stillWanted` option at each load step, in the archive retry after a failed load, in the failure path and before the commit (`advanceStillWanted` in `playbackTransitions.ts`): no listener action since the end, Continuous Play still on, no duration sleep timer past its deadline, no end-of-episode or end-of-chapter timer set meanwhile (it is used up then: its episode has ended), Loop Lists still on for a loop step, and the next episode still in the library, subscribed, not removed, and not played or archived unless the listener placed it or Loop Lists replays it. A failed check stops quietly, with no message. A sleep timer past its deadline is expired then (the finished player sent no status to do it).
- A dropped load that already reached the native player (after the load, or in the failure path) clears the player and the lock screen with `stopAndClear` (`clearDroppedLoad`), unless a newer load owns the player by then. The store keeps its episode, paused at its live position (written to the episode list), with `activePlaybackGen = 0`, so the next Play loads it cold through the normal path. The lock screen never holds an episode the store does not show. A resume pressed during the load needs one more tap (round 6; round 5 reloaded the store's episode, a load path with races of its own). An advance dropped before its load reached the player (`abandoned`) leaves the finished episode in the player and pauses it.
- A conditional load (one that passes `stillWanted`: an advance, Next or a Notes play) is never committed paused. When a newer request was claimed during the load (a tap elsewhere, with no listener action), `classifyLoadOutcome` returns `drop` and the load is cleared like a dropped one (round 8).
- Wi-Fi Only streaming is checked before the load starts and again right before the controller load of a stream (and of the Archive fallback after a failed load), because the network can change during the Archive link wait (`streamAllowedNow`).
- Next checks `nextStillWanted` the same way: its target still in the library, subscribed and not removed, and no pause, resume or seek since. Continuous Play does not apply. A target the Unplayed fallback picked (`AdvanceTarget.fromFallback`) must also still be unplayed and not archived (`isFallbackTarget`), for Next and auto-advance alike, even when a sync marked it played during the load (round 7). Mark Played & Play Next skips the Next when the listener started something during the mark, or the episode is no longer current.
- The committed queue leaves out ids that left the library or were removed meanwhile (`keepLiveQueueIds`).
- Next records an unplayed current episode in `passedEpisodeIds`; a commit without `keepQueueEdits` (a new queue) clears it. With no current episode, Next resolves from the head of the queue by the same rules, and with nothing left there and no playlist it moves on to the Unplayed fallback.

Retention after an episode end: completion calls `setEpisodePlayed` with `skipRetention`, then runs one cleanup through `runRetentionCleanupQuietly` once the outcome is known. `completionRetentionShield` (in `playbackTransitions.ts`) builds the shield when the cleanup runs: the live current episode, a load in flight, the next episode after an advance, and every entry after the current one in the queue, whatever the outcome (a dropped advance's target is still queued). The finished episode goes only when it is none of those, so a listener who restarted it keeps its file. `runRetentionCleanupForPodcast(podcastId, shield?)` takes one id, a list, `null` (none) or nothing (the current and the loading episode; `retentionShieldIds` in `retentionRules.ts`). Every other `setEpisodePlayed` runs its cleanup quietly; for the current episode (a played threshold of 100% marks it at its end) the shield also keeps the episode the resolver would pick next (`currentEpisodeShield`). A finished episode that stays current (Continuous Play off) keeps its file at its end; when another episode's load commits, `cleanupReplacedEpisode` runs that played episode's show cleanup once, after the commit, with the same shield read then (round 11, `replacedEpisodeCleanup` in `playbackTransitions.ts`). A restart of the same episode owes none, and an auto-advance leaves it to its completion's own cleanup.

Finished episodes: `recordEpisodeFinished` marks the episode played, starts Notes capture and counts it. A failed write is logged and completion goes on with the advance and the cleanup. `playedMarkPosition` (in `startPosition.ts`) picks where a played mark leaves the episode. A completion (`trigger: 'finished'`) saves the end at the longest known duration: the player's live duration, the feed's or the live position, since a feed can understate it (the duration is saved too, round 7), and holds that end for saving (`holdSavedEnd`, round 13; rounds 9 and 12 had moved the live marker there instead). The live marker keeps following the player, so a Skip Backward after Skip Outro's pause seeks from where the player is, as base does. While the hold (`savedEndHold`: episode, item, end, and a duration of at least the end) matches the live load, every write of the current episode's position goes through `positionForSave` (`progressForSave` in `startPosition.ts`) and saves at least the end and its duration: the periodic SQLite write and its change check, the background write, the pause writes, the switch and dropped-load flushes (a dropped load flushes before its generation goes) and the list commit, and the gPodder play actions for the live position (`enqueueGPodderPlay`: an external pause, the switch and a pause in the app, round 14). A played mark of the live episode (manual, a completion or a swipe Delete; not the threshold mark, which reports the live point itself) holds back that episode's later gPodder play actions (`gpodderMarkHeldEpisodeId`, `gpodderPlaySeconds`, round 16, replacing round 15's total/total rule, whose own-action echo moved a replay to the end). So the switch's flush after Mark Played & Play Next never replaces the mark's total/total with the live point. The hold ends when the listener plays that episode again: every explicit play releases it directly (the in-app resume in `togglePlayPause`, which CarPlay's commands use too, and an `external_resume` from the lock screen, a headset, CarPlay's Now Playing or Android Auto, round 17), and a playing status after a paused one (not Skip Outro's echo: `markHoldAfterStatus`) is a second path. It also ends when the listener moves its live marker (a seek, a load of that episode), marks it unplayed or undoes its delete. A load of another episode leaves it, so the flush stays held back. A manual mark of the live episode reports the longest known duration, the feed's, the player's or a position reached (`liveMarkDurations`, round 17), so it sends 600/600 even without a feed duration. When the feed gives none, the played record takes only the player's known duration, never a position (round 18): a 30 s guess would fire Skip Outro at 0:31 and the completion's paid Notes capture. With no duration known at all it sets no hold (`markHoldsPlayActions`), so a later live point still replaces its 0/0. A release (a resume, a seek, a load, Mark Unplayed) while the mark's write is pending wins: the mark takes a ticket before its first await and sets the hold only if nothing was released and the same load still plays the episode (`GPodderMarkHold`, round 18). When the native load is cleared (a dropped, cancelled or failed load, or a failed media variant switch), the generation goes to 0 through `clearPlaybackGeneration`, and a hold of the live episode moves to generation 0 with it (`holdForClearedLoad`, round 14), so a later background write still saves the end and a replay starts at 0. So a late paused status, Skip Outro's earlier point or the player's shorter duration under a longer feed duration never undoes it, and a replay starts at 0. The hold ends on a playing status, a status from another load (`holdAfterStatus`; a playing status queued before Skip Outro's own pause landed is its echo and does not end it, round 15), or any position the app sets itself (`moveLiveMarker`: seeks, Resume-Back, clips, Smart Skip, Skip Intro, Mark Unplayed, a new load or a clear); a Skip Backward then saves the position it reached. A position write and a gPodder action never write a position past their own duration (`flushedProgress` in `startPosition.ts`, round 9). A threshold mark keeps the listener's position. A manual Mark Played saves the feed's end but leaves the live position where the player is, so Resume-Back seeks from there (round 6).

Failures: a failed auto-advance or Next pauses and sets `playbackError`, but only while no newer request owns playback (`pauseAfterFailedAdvance`). The message is sticky (`stickyPlaybackError`), and so is an error a status reports, such as a native start error after the load returned. Status updates do not clear it until the next play, resume or load, with one exception: a status error records where it hit (`streamErrorMark`), and a later status of the same generation that plays on past that point with no error clears it (`streamRecovered`). An advance failure has no such mark.

Notes clips: the clip end belongs to the episode it was set for (`clipEpisodeId`). A status from another episode clears the clip without pausing. A new clip end is armed once its seek or load has resolved for that generation: `playEpisode` at its commit, a same-episode `playEpisodeClip` after its seek, and a Notes seek through `armClipEnd(episodeId, intent)` after `seekToMs` resolved, while the clip's episode is current and the listener started nothing since (round 8: not the item, since the seek may have switched to the downloaded file). From then on any playing status at or past the end stops it (`clipBoundaryStep` in `clipWindow.ts`), even the first one after the seek of a short clip, at high speed or on video. A status inside the clip arms it too, so a clip resumed after a pause still stops. A status sent before the seek landed cannot use an unarmed end up. A clip that ends at the episode's end (within `FINISHED_TAIL_MS`, `clipEndsEpisode`) stops there (`stopAtClipEnd`), does not auto-advance, and uses up an end-of-episode or end-of-chapter sleep timer. Every clip stop records `clipStoppedAt` (`clipStopMark`): statuses from the same generation with no listener action since, and still near the stop, are its echo (`echoesClipStop`), so a playing status queued from before the pause starts no Skip Outro, and the player's finish that may still follow starts no completion (round 8). Near means at most `CLIP_ECHO_TOLERANCE_MS` (2 s) past the stop (the clip end, or the status that crossed it, if later), or, for a clip that ends the episode, its end. A status further on means the item played on (a headset resume the app could not see), so its finish is real (round 9). `playClipFromNote` passes the clip end to the play request itself (`playEpisode` option `clipEndMs`), so a superseded request never installs it, and the clip playing now keeps its end until the new play commits (a cancelled re-subscribe prompt changes nothing). The current episode, playing or paused, only seeks and plays on, as base does, while the player still holds it as the store's live item and no play request is loading (`canSeekCurrentInPlace`, round 9: the controller's generation and active episode match the store's, so an advance replacing the item makes the tap reload, and its newer request drops that advance), so its media variant stays (round 8): `setActiveClipEndMs(episodeId, endMs, generation)` installs the clip end right after the seek's synchronous part (which clears any older clip) and before any status from the new position is handled, so Skip Outro cannot fire inside a clip that ends in the outro. It applies only while that episode and controller generation (`getPlaybackGeneration()`, taken before the seek) still play, and returns the clip's window (`clipWindowSeq`). A seek that fails or is superseded clears that window with `clearClipEnd(clip)`, unless a newer clip replaced it. A cold-restored current episode, one whose player a dropped load cleared, or one an advance is replacing, is loaded again with the clip end, keeping its queue. Such a reload of the current episode (`clearedPlayerVariant`) keeps the Audio Only or Video variant on screen, as a normal Play after a dropped load does, and an episode that a silent stream cache is downloading streams instead of being refused by the Playable Downloads check. The old position-subscriber fallback in `notesService.ts` is gone: the store always has `setActiveClipEndMs`.

Play-intent mark: `getPlayIntentMark()` and `isPlayIntentCurrent(mark)` count only the listener: `listenerPlayCounter` (bumped through `claimPlayRequest('listener')` by `playEpisode`, `playArchivedEpisode` and the media variant switch) and `listenerActionCounter`. An auto-advance (`playEpisode` option `automatic: true`) bumps only `playRequestCounter`, which still decides load supersession, so it never cancels a note's play that waits on a feed refresh. A note's play counts as a listener action at the tap (`beginListenerTap()`, round 7), so a completion running during its feed refresh yields instead of starting a fallback episode, and it holds the pending-play slot until its request starts (round 8). It takes its mark after that, before any feed refresh or re-subscribe, and plays nothing (`superseded`) if the listener started something since; the same holds for the `Linking.openURL` fallback, and for a load the listener superseded. Its load also passes `stillWanted: () => noListenerActionSince(mark)`, so a seek, pause or other listener action during the load drops it like a dropped advance. The marks are the only way out of the store: the counters stay private.

Up Next taps: a tap on a row of the player's Up Next keeps the queue edits (`keepQueueEdits`). CarPlay does the same for a row of its Up Next list (`source: 'up_next'` on the native command) whose episode is in the queue after the current one (`isCarPlayUpNextTap` in `carplayModel.ts`, round 9). A tap in a show list, Unplayed or Downloads starts that list's own queue, as on base.

## Start position (`startPosition.ts`, pure)

| Export | Behavior |
|---|---|
| `FINISHED_TAIL_MS` (10 s), `resolveResumePositionMs(episode)` | A played episode keeps its position (the mark-played threshold, for example 95%, is not "the end"). It restarts from 0 only within 10 s of its end or with an unknown duration. |
| `SKIP_INTRO_END_GUARD_MS` (5 s), `resolveStartPositionMs({ episode, explicitStartMs, skipIntroSeconds })` | Explicit start wins. Skip Intro applies only to a fresh start and only when it leaves at least 5 s. Returns `{ startMs, skipIntroApplied }`. |
| `correctSkipIntroStart(startMs, actualDurationMs)` | When Skip Intro was applied with an unknown duration, the real duration can show the episode is too short; returns 0 then. |
| `reachesSkipOutro({ positionMs, durationMs, skipOutroSeconds })` | Skip Outro's cue: the last `skipOutroSeconds` of a known duration that leaves at least 5 s before the outro. Never with an unknown duration (round 18). |

## gPodder mark hold (`gpodderMarkHold.ts`, pure)

| Export | Behavior |
|---|---|
| `liveMarkDurations(episode, live)` | A manual mark of the live episode: `recordDurationMs` is the feed's duration, else the player's known one, never a position; `reportDurationMs` (the gPodder total only) is the longest known, the player's even over a shorter feed duration, positions included (rounds 17–19). |
| `markHoldsPlayActions(mark)` | A played, live, non-threshold mark that reported a total above 0 s holds back that episode's later play actions. |
| `gpodderPlaySeconds(heldId, episodeId, save)` | `null` for the held episode, else the saved progress in whole seconds. |
| `resumesPlayback(status)` | A playing status after a paused one, not Skip Outro's echo. |
| `GPodderMarkHold` | The held episode and a revision every `release` bumps. A mark takes a `ticket` (revision and playback generation) before its first await and `commit`s after its write: it holds only if nothing was released and the same load still plays the episode (round 18). `afterStatus` releases on a start or resume. |

## Notes clip windows (`clipWindow.ts`, pure)

| Export | Behavior |
|---|---|
| `resumeClipEndMs(clipEndMs, positionMs)` | A resumed clip keeps its end while playback is still inside it, so it still stops there (ADR-015). Used by `togglePlayPause`. |
| `clipBoundaryStep({ armed, clipEndMs, positionMs, isPlaying })` | `arm` when a status shows the player inside the clip, `stop` when an armed clip plays at or past its end, `wait` otherwise. The store also arms the end once the clip's seek or load resolved (`armClipEnd`). A status from before the clip's seek cannot use an unarmed end up. |
| `clipEndsEpisode(clipEndMs, durationMs)`, `CLIP_ECHO_TOLERANCE_MS`, `clipStopMark(...)`, `echoesClipStop(stop, status)` | A clip that stops within `FINISHED_TAIL_MS` of the end ends the episode. A status from the generation a clip stopped, with no listener action since, at most `CLIP_ECHO_TOLERANCE_MS` (2 s) past the stop (or at the end, for a clip that ends the episode), is that stop's echo: no Skip Outro, and a finish starts no completion (round 9: the position bound). |

## Playback transitions (`playbackTransitions.ts`, pure)

| Export | Behavior |
|---|---|
| `classifyExternalTransition(...)` | Detects play/pause changes made outside the app (lock screen, CarPlay, headset, interruptions). With `selfPausePending`, a playing status is the echo of the app's own pause, not a resume. |
| `selfPauseSettled(status)` | The app's own pause has landed: a loaded, settled status that is not playing. |
| `StreamErrorMark`, `streamRecovered(mark, status)` | A transient stream error is over once the same generation plays on past where it failed, with no error. |
| `completionRetentionShield`, `AdvanceTarget`, `nextStillWanted`, `AutoAdvanceCheck`, `advanceStillWanted` | The cleanup shield after an episode end, and the load-time checks of Next and auto-advance (see Completion guards). |
| `externalChangeIsListenerAction(transition, itemPlayedBefore)` | A pause or resume from outside the app counts as the listener's action only once the item has played; its first playing status is its load's own start. |
| `RESUME_BACK_MIN_PAUSE_MS` (5 s), `resolveResumeBackTargetMs(...)` | Resume-Back rewinds only after a pause longer than 5 s, including pauses from outside the app. |
| `classifyLoadOutcome`, `classifyLoadFailure` | A load that finished after the user paused is committed paused, unless it is conditional (`conditional: true`, it passes `stillWanted`): then it is dropped (`drop`). A failed load after a pause still clears its playback ownership without an error alert. |
| `CompletionMarks`, `completionMayAdvance(...)` | Auto-advance after an episode end only when no play request was loading at the end, the generation, play request and listener action numbers are unchanged, and the finished episode is still current. |
| `PlayedMarkTrigger` (`manual`, `threshold`, `finished`), `isListenedForNotes(trigger)` | Only real listening may start paid Notes capture. Manual Mark Played never spends credits (ADR-015). |
| `MIN_AUDIBLE_VOLUME` (0.05), `isLocalPlaybackSource`, `shouldPromptForSmartSpeedPermission` | Helpers. `computeLeveledVolume` is exported but has no runtime caller; the controller uses `fallbackLevelerVolume`. |

## Controller guards (`playbackGuards.ts`, pure)

| Export | Behavior |
|---|---|
| `isStaleAudioStatus(status, readLiveLoaded)` | After `replace()`, expo-audio can still deliver statuses of the outgoing item. Until the new item's first loaded status, a finish or a "loaded" status from a player that is not loaded is dropped. |
| `VideoEventGate`, `isSameVideoSource`, `acceptVideoEvent` | Video events count only once the current load's item is in the player (iOS resolves `replaceAsync` before AVPlayer swaps the item). |
| `needsNativeAudioTap`, `computeSamplingWanted` | iOS keeps the tap on for the whole audio item, paused or loading, because rebuilding it resets the Voice Boost AGC. Android runs its Visualizer only while a loaded item plays. |
| `videoVoiceBoostActive` | Android Voice Boost effects follow the video: off when it pauses remotely, ends or fails. |
| `fallbackLevelerVolume(base, gain, fade)` | Fallback leveler and fade volume: a muted player stays muted, never above 1, never below the audible floor or the user's own lower volume. |

## Volume adjustment (`volumeAdjustment.ts`, pure)

`VOLUME_ADJUSTMENT_MIN` (-3), `VOLUME_ADJUSTMENT_MAX` (0), `clampVolumeAdjustment`, `formatVolumeAdjustment`. Native output cannot go above 1.0, so steps above 0 did nothing; the Settings slider offers only -3..0 (ADR-015). `volumeFromAdjustment` still accepts +1..+3 from older settings and maps them to 1.0.

## Smart Speed (`silenceTrimmer.ts`)

Smart Speed raises the playback rate during silence. It never seeks.

| Export | Purpose |
|---|---|
| `SMART_SPEED_PROFILES` | `gentle`, `balanced`, `strong`. Gentle: enter at -45 dBFS, wake 6 dB higher, 550 ms minimum silence, 650 ms wake cooldown, 1.45x boost. |
| `SILENCE_ENTER_RMS`, `SPEECH_EXIT_RMS`, `MIN_SILENCE_HOLD_MS`, `WAKE_COOLDOWN_MS` | Gentle-profile constants kept for compatibility. |
| `rmsToDbfs`, `computePcmRms(channels)` | RMS of the loudest channel. Returns `null` for empty buffers. |
| `computeTrimBoostRate(baseRate, level)` | Boosted rate, capped at `AUDIO_MAX_SPEED` (2.0). |
| `SilenceTrimmer` | State machine. `processRms(rms, nowMs)` returns a `SilenceSampleDecision` with `nextRate`, `savedDeltaMs`, `isTrimming`. |

Level source: on iOS with the patched tap, the tap publishes an RMS level through C atomics and `PineSmartSpeedMeter.swift` polls it every 50 ms off the render thread, emitting `onSmartSpeedRms` (`addSmartSpeedRmsListener`). On Android, and on an iOS build without the patch, samples come from the `expo-audio` `audioSampleUpdate` event (the Visualizer on Android). The store adds `savedDeltaMs` to `settings.smartSpeedSavedSeconds`. The "adaptive room-noise floor" in `SilenceTrimmer` never changes the threshold (NAT-23, deferred).

## Voice Boost (`voiceBoost.ts` and native DSP)

Two stages: a slow speech-gated AGC toward -16 dBFS (from -12 dB to +14 dB, gain frozen below -50 dBFS), then vocal EQ (80 Hz high-pass, 200 Hz +1.5 dB, 3 kHz +2.5 dB), peak protection and a -1.0 dBFS soft limiter.

| Platform | Implementation |
|---|---|
| iOS | C code added to `expo-audio`'s `AudioTapProcessor.m` by anchored edits (`scripts/patch-expo-audio-voice-boost.js`, marker `PINE_VOICE_BOOST_DSP_V6`). The render callback is C only and real-time safe. `isNativeVoiceBoostSupported()` is true only when the patched `PineVoiceBoostTap` class is compiled in. |
| Android | `PineSystemVolumeModule.kt` attaches `DynamicsProcessing` (API 28+) or a `LoudnessEnhancer` fallback to the playing player's own audio session (`setNativeVoiceBoostTarget`), never to session 0. Without a known session id it reports unsupported. |
| Fallback | `VoiceBoostLeveler` in JS adjusts player volume from sample RMS when `isNativeVoiceBoostSupported()` is false. |

Exports: `VOICE_BOOST_SPECS`, `BiquadCoefficients`, `designHighPassBiquad`, `designPeakingEqBiquad`, `computeBidirectionalAgcTargetDb`, `computePeakProtectionDb`, `applySoftLimiter`, `VoiceBoostLeveler`. The TypeScript math is the reference spec for the native code; tests run against the TypeScript.

## Smart Skip (`smartSkip.ts`)

Pure module. Modes are `auto`, `manual`, `off` (`SmartSkipMode`), set globally or per podcast.

| Export | Purpose |
|---|---|
| `resolveEpisodeAdSegments({ aiSegments, chapters, transcript, durationSec })` | Merges three sources: AI segments with confidence >= 0.75, sponsor-titled chapters, and transcript cue patterns. Overlaps from different sources keep the bounds of the higher-priority source (`ai > chapter > transcript`); only same-source segments are joined. At most 12 segments, each 10 to 360 s. |
| `MIN_AUTO_SKIP_CONFIDENCE` | 0.75. Auto mode skips only segments at least this confident. A weak chapter match (an ad word inside a longer title, confidence 0.6) only offers the Skip Ad button. |
| `detectSponsorChapters`, `detectSponsorTranscriptSegments` | Source detectors. |
| `findSmartSkipTarget`, `findContainingAdSegment`, `findActiveManualAdSegment` | Lookups used on each status tick. |
| `isSmartSkipSegmentDismissed`, `makeSmartSkipSegmentKey` | Undo and rewind handling. A dismissed segment is not skipped again. |
| `resolveExactAudioHash({ hashByEpisodeId, hashByEpisodeKey, playingLocalFile })` | Exact audio-hash segments describe one file, so they apply only while the local file plays; a stream can carry different inserted ads. |
| `formatAdDurationShort` | UI label. |
| Types | `SmartSkipSource`, `SmartSkipRawSegment`, `SmartSkipSegment`, `SmartSkipNotice`, `SmartSkipDismissedRange`, `SmartSkipTranscriptCue` |

AI segments and exact audio-hash matches come from the notes store (`exactAdSegmentsByAudioHash`, `adSegmentsByKey`), filled by `/api/notes/ad-timestamps/lookup`. In `auto` mode the store seeks past the segment and sets `lastSmartSkipNotice` (the "Skipped Ad · Undo" pill). In `manual` mode it sets `activeAdSegment` for the "Skip Ad" button.

## Chapters and gestures

- `chapterNavigation.ts`: `sortChaptersByStart`, `findActiveChapterIndex`, `getNextChapter`, `getPreviousChapter`, `findActiveTimestampIndex`. Pure.
- Chapter sources: inline Podlove `psc:chapters`, show-notes timestamps, and Podcasting 2.0 JSON loaded on demand by `loadExternalChaptersForEpisode` (store) through `fetchExternalChapters`.
- `playerGestures.ts`: `resolvePlayerTapZone(x, stageWidth, edgeRatio = 0.35)` returns `'left' | 'center' | 'right'` (`PlayerTapZone`) for tap-to-skip and double-tap play/pause.
- `src/engine/utils/playbackDisplay.ts`: `resolveScrubberDurationMs` (player scrubber) and `isUntimedTranscript` (episode screen).

## Show notes

The player's Notes tab and the episode screen's Notes section show the same document. Both call `useShowNotes(episode, maxDurationMs, positionMs)` (`src/components/useShowNotes.ts`) and render `ShowNotesView` (`src/components/ShowNotesView.tsx`). Each screen passes its own text, link and timestamp styles and its own press handlers (open URL, seek).

Parsing is pure and lives in `src/engine/utils/`:

| Module | Exports | Behavior |
|---|---|---|
| `showNotesDocument.ts` | `parseShowNotes(html, plainFallback, maxDurationMs?)`, `showNoteTimestamps(doc)`, `activeShowNoteTimestampIndex(timestamps, positionMs)`, `MAX_SHOW_NOTES_CHARS` (256 KB), types `ShowNotesDocument`, `ShowNoteBlock`, `ShowNoteSegment` | Returns blocks: `paragraph`, `heading` or `listItem` with a 0-based `depth`, a `marker` (`•`, `◦`, `–` by depth, or `3.` in an ordered list) and segments. Segments are text, web link or timestamp, with `bold` / `italic` and a document-wide `index` that the highlight uses. |
| `showNotesBuilder.ts` | `ShowNotesBuilder`, `UNORDERED_LIST_MARKERS`, `MAX_LIST_DEPTH` (6), `LAYOUT_TAGS` | Token stream to blocks. `parseShowNotes` checks the surviving tokens for a layout tag, so a tag inside a comment or script does not count. |
| `htmlTokenizer.ts` | `tokenizeHtml`, `readAttribute` | Linear, forgiving tokenizer, also used by `stripHtmlToText`. Drops comments and the content of `script`, `style`, `title`, `iframe`, `noscript` (unclosed: the rest is hidden, as in a browser) and `head`, `template`, `svg`, `object` (unclosed: only the start tag goes). A `>` inside a quoted attribute value does not end a tag, unless a `<` comes first (broken markup). An unfinished tag (`x<y` with no `>`) stays text. |

Rules:

- HTML with a layout tag (`p`, `br`, `li`, `ul`, `ol`, `h1` to `h6`, `div`, `blockquote`, `tr`, and similar) collapses whitespace as a browser does: source newlines between tags never show. `<br>` is a line break; two in a row end the paragraph.
- A list item's own text and its nested list are separate blocks, parent first. Text after the nested list continues as a block at the item's depth with no marker. `<ol start>` sets the first number. An unclosed `<li>` ends at the next `<li>` or the end of the list.
- Only `http(s)` links become link segments; other links show their text. A link with no text (an image link) shows its address.
- Text with no layout tags, and `plainFallback` when there is no HTML, keep their line structure: a blank line splits paragraphs, a newline is a line break, and lines that start with `- `, `* ` or `• ` are list items. See ADR-023.
- Timestamps are found in text with `tokenizeShowNotes`; one later than `maxDurationMs` stays text.

`ShowNotesView` puts each list item in a row: an indent of 20 pt per depth, a fixed marker column, then the text, so wrapped lines align with the text (hanging indent). Blocks are 10 pt apart, list items 5 pt. Headings are 15% larger and bold. Bullets are hidden from screen readers; numbers are read. Links have `accessibilityRole="link"`, timestamps `"button"`, headings `"header"`.

## Store behavior on status ticks

The status listener in `usePineStore.ts`:

- writes `positionMs` to SQLite at most every 3.5 s, and on pause or finish;
- accumulates listening stats;
- calls `usePineNotesStore.getState().onEpisodeListened()` after 120 s of real listening;
- marks the episode played at the threshold with `trigger: 'threshold'`; a manual mark uses `manual` and never starts Notes capture;
- stops a clip at `clipEndMs`;
- evaluates Smart Skip and the Skip Outro rule;
- applies the sleep timer (`SleepTimerMode`: `off`, `duration`, `end_of_episode`, `end_of_chapter`);
- detects pauses and resumes made outside the app (`classifyExternalTransition`) and applies Resume-Back;
- on a stream error, asks `archiveRecoveryKey` (see [notes.md](notes.md)) whether to retry once with an Archive Mode link.

## Edge cases

- `AUDIO_MAX_SPEED` is 2.0 and `VIDEO_MAX_SPEED` is 3.0 (`src/models/types.ts`). `clampSpeedForMediaType` applies the cap. A video speed above 2x also changes the audio default to 2.0 (E56, open decision).
- Smart Speed and the JS leveler run only on the audio backend. Video has neither.
- The iOS patch fails the install loudly when an anchor no longer matches an `expo-audio` update; it never ships a half-patched file. See [native-modules.md](native-modules.md).
- `pause()` resets the silence trimmer and restores the base rate, so a Smart Speed boost never sticks. `stopAndClear()` also resets the Voice Boost leveler.
- Session-only archive episodes (see [notes.md](notes.md)) play like library episodes but write no stats, no position and no Notes capture.

## Tests

- `src/engine/__tests__/playback.test.ts`: next episode and queue edits (E45, UI-13, E57), continuous play from a show (1.0.2), traversal without ping-pong or replays, Loop Lists, smart queue order, the Unplayed fallback's passed episodes, completion guards and cleanup, advance checks, retention shields, round 4 (Play Next and Add to Queue kept apart on a refresh, Next and auto-advance re-checks, Skip Outro's echo, stream recovery, archived show starts, stale playlist taps, removed loop targets, the snapshot bound, store wiring), round 5 and 6 (the player cleared after a dropped load, an item's first play not counted as a resume, manual marks that keep the live position, clip ends armed when their seek resolves, a cleared current episode superseding a load, the upcoming queue in the completion shield, Play Next on the current episode, Loop Lists and the playlist order on a refresh, the pending-play slot, clip arming and clip ends at the episode end, played marks without a feed duration, Next with nothing current, end-of-episode timers during an advance, store wiring), CarPlay Up Next taps, Add to End on a queued episode, the show queue and the back catalogue, start position (E46, E58), Smart Skip (E47 to E50), played state edits, playback transitions (E31, E52, E55, E61 to E63), volume adjustment range.
- `src/engine/__tests__/native.test.ts`: stale player events (NAT-02), the sample tap (NAT-04), Android video Voice Boost (NAT-08), fallback leveler volume (NAT-11).
- `src/engine/__tests__/engine.test.ts`: `silenceTrimmer`, `voiceBoost`, `smartSkip` detectors and lookups, `chapterNavigation`, `resolvePlayerTapZone`, `clampSpeedForMediaType`.
- `src/engine/__tests__/notes.test.ts`: ad segment normalization and DAI audio-hash lookups.
- `src/engine/__tests__/showNotes.test.ts` (run through `fixes-ui.test.ts`): `parseShowNotes` on the ATP 720 notes (`fixtures/atp720ShowNotes.ts`), paragraphs, ordered lists, timestamps, plain-text fallback, hostile input, and `stripHtmlToText` line structure. `ShowNotesView` has no automated tests.
- `audioController.ts` and the native DSP have no automated tests beyond the patch tests in `scripts/__tests__/patch-scripts.test.js`.
