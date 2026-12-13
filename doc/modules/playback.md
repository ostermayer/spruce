# Module: playback

Files: `src/engine/playback/audioController.ts`, `silenceTrimmer.ts`, `silenceThreshold.ts`, `smartSpeedProfiles.ts`, `pcmLevel.ts`, `voiceBoost.ts`, `smartSkip.ts`, `chapterNavigation.ts`, `playerGestures.ts`, and the pure rule modules `queueSelection.ts`, `startPosition.ts`, `heldEnd.ts`, `playbackTransitions.ts`, `playbackGuards.ts`, `volumeAdjustment.ts`.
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
| `getActiveVideoPlayer()`, `getGeneration()`, `ensureAudioMode()`, `dispose()` | Helpers. |

Re-exports from `chapterNavigation.ts`: `findActiveChapterIndex` (also as `getActiveChapterIndex`), `findActiveTimestampIndex`, `getNextChapter`, `getPreviousChapter`, `sortChaptersByStart`.

Status events carry `PlaybackStatusCallbackPayload` (`generation`, `episodeId`, `positionMs`, `durationMs`, `isPlaying`, `didJustFinish`, `effectivePlaybackRate`, `error`, ...). Each `loadAndPlay` increments `generation`. The store ignores events whose generation is not current. The controller also drops events from the previous item before the new one is in place (`playbackGuards.ts`).

## Next episode (`queueSelection.ts`, pure)

Product rule (ADR-014): an explicit Play Next or the user's queue order always wins. Priority Play only chooses among app-picked episodes (a smart playlist or the show list), never inside a manual playlist. An episode the user removed from the queue never comes back as the next one.

| Export | Behavior |
|---|---|
| `QueueEdits`, `EMPTY_QUEUE_EDITS` | `{ pinnedIds, removedIds }`: Play Next / Add to Queue placements and X removals. |
| `resolveNextEpisode(input)` | `NextEpisodeSelection` (`nextId`, `queueIds`, `looped`). With Priority Play and an active playlist, the playlist is evaluated again and merged with the pins (`mergeRefreshedQueue`). A pinned episode right after the current one plays first; else Priority Play picks by podcast priority among unplayed, unpinned app-picked episodes; else the next queue item. `allowLoop` wraps to the start. |
| `mergeRefreshedQueue(previous, refreshed, currentId, pinned)` | Play Next items stay right after the current episode, Add to Queue items stay at the end. |
| `pinQueueEpisode`, `removeQueueEpisode`, `consumePinnedEpisode`, `clearQueueRemoval`, `reinsertQueueEpisode` | Edits. A pin is consumed when the episode starts. Undo of a swipe Delete clears the removal and reinserts at the old index. |
| `MAX_PERSISTED_QUEUE_EDITS` (200), `sanitizeQueueEdits(raw, knownIds)`, `compactQueueEdits(edits)` | Queue edits are saved with the playback session (`kv_store` `playback_session.queueEdits`) and restored on launch, minus unknown ids. |
| `QueueEditAction` | An explicit edit: `{ kind: 'play_next' \| 'add_to_end' \| 'remove' \| 'restore', episodeId }` (Play Next, Add to Queue, the X button or swipe Delete, Undo). |
| `applyQueueEditAction(queue, currentId, action)` | The queue after one edit. Play Next goes right after the current episode (first when the current one is not queued); Add to Queue appends once; `remove` filters; `restore` leaves the order to the caller, which knows the old index. |
| `recordQueueEditAction(edits, action)` | The pins and removals after one edit: `play_next` and `add_to_end` pin, `remove` removes, `restore` clears the removal. |
| `QueueEditLog`, `EMPTY_QUEUE_EDIT_LOG`, `appendQueueEditLog(log, action)`, `queueEditActionsAfter(log, seq)`, `MAX_LOGGED_QUEUE_EDITS` (100) | Explicit edits in order, numbered so a load can find the ones made after it began. |
| `queueEditMarkForLoad(log, requestedAt?)` | Where a load starts reading the log. `playArchivedEpisode` passes the position from its tap (`playEpisode` option `queueEditsSince`), so edits made while its Archive link loads are replayed too. |
| `replayQueueEditActions(loadedQueue, loadedEpisodeId, actions)` | A load takes seconds and commits a queue built before it began. The edits made meanwhile are replayed onto that queue in order, so Play Next, Add to Queue and removals survive. A `restore` after a `remove` in the same window puts the episode back where the removal took it. The loading episode stays put. |
| `queueEditsFromActions(actions)` | The pins and removals of a new queue: only the edits made while it loaded. |

Store use: `editQueue(action)` applies an edit to Up Next and records it; `recordQueueEdit(action)` records only (updates `queueEdits` and appends to the log). `playNextInQueue`, `addToQueueEnd`, `removeFromQueue` and `dismissEpisode` call `editQueue`; `undoDismissEpisode` records a `restore` and reinserts the episode itself. `playEpisode` marks the log (`queueEditMark`) when a load begins; at commit it replays the later edits (`replayQueueEditActions`) and, unless `keepQueueEdits`, rebuilds `queueEdits` from them before consuming the started episode's pin. Also: `resolveNextEpisodeSelection` (auto-advance and Next), `initialize` (sanitize), `scheduleSessionSave` (compact).

## Start position (`startPosition.ts`, pure)

| Export | Behavior |
|---|---|
| `FINISHED_TAIL_MS` (10 s), `resolveResumePositionMs(episode)` | A played episode keeps its position (the mark-played threshold, for example 95%, is not "the end"). It restarts from 0 only within 10 s of its end or with an unknown duration. |
| `SKIP_INTRO_END_GUARD_MS` (5 s), `resolveStartPositionMs({ episode, explicitStartMs, skipIntroSeconds })` | Explicit start wins. Skip Intro applies only to a fresh start and only when it leaves at least 5 s. Returns `{ startMs, skipIntroApplied }`. |
| `correctSkipIntroStart(startMs, actualDurationMs)` | When Skip Intro was applied with an unknown duration, the real duration can show the episode is too short; returns 0 then. |
| `PendingStart`, `pendingStartOf(gen, startMs)`, `settleStartPosition(pending, status, lastPositionMs)` | A load that starts past 0 reports an early position (0 while it prepares) until its seek lands. Until then the store uses the start for every save and commit, so a resume point is never erased. Nothing is pending for a start at 0. A status with no real position (not loaded, or with an error: an expired archive link reports 0) keeps the last live position, so a failing player never saves 0 over the listener's place. |
| `pendingStartAfterSeek(pending, gen, playerLoaded, targetMs)` | The start to protect after a seek: none when the player has loaded and nothing is pending; otherwise the seek target. A seek made before the resume seek landed (whose native seek may have failed) stays pending until a status reaches it. |
| `START_SEEK_TOLERANCE_MS` (2 s), `START_SEEK_FAILED_PROGRESS_MS` (5 s), `hasStartSeekLanded(startMs, status)` | Landed only on a loaded status without an error: at or past the start less 2 s, or steady playback (loaded, playing, not buffering) at 5 s or more while still short of the start, which means the native seek failed and real progress wins. "Playing" alone never counts: a Pause and Play while the stream prepares reports playing at 0. |

The store protects the start of every load that commits a generation (`beginLoadAt`). A seek before the player has loaded, or before its start has landed, makes its target the new start (`seekPlayer`, `pendingStartAfterSeek`); a seek on a loaded player with nothing pending clears it. While a start is pending, the played threshold, Skip Outro and the Notes listening count wait for a real position.

## Held end (`heldEnd.ts`, pure)

| Export | Behavior |
|---|---|
| `HeldEnd`, `positionToSave(held, episodeId, positionMs, durationMs)` | A session-only archive stream marked played while loaded (Mark Played, Skip Outro, its end) is saved at its end: every save of that episode (a tick, a pause, the background, the commit when another play is refused or fails to load, the next switch) gets the end, not the player's position, also once the player was cleared. The end is the longest length known: at the mark (`HeldEnd.endMs`: the player's, the episode's, or the one saved on this device, since an expired link's error status reports none), reported by a status of the held episode since (`heldEndAfterStatus` raises `endMs`; a status with no length never lowers it), or passed in (the player's, else the episode's). The position at the mark is never taken for the end: with no length known at all, the player's position is saved until a status reports one. |
| `HELD_END_JUMP_MS` (5 s), `LastStatus`, `heldEndAfterStatus(held, status, last, nowMs, appSeekMs)` | A seek from the lock screen or CarPlay reaches the player, not the store. A status of the held episode ends the hold when it jumped either way: more than 5 s past the farthest the player could have gone since the last status of the same load (its position plus the time since at `AUDIO_MAX_SPEED`, 2×, since statuses report the base rate and Smart Speed plays faster), or more than 5 s behind the last position (playback never moves back, and a stall or a pause the app did not see stays put). A status that landed where the app itself last seeked (a resume-back rewind, Smart Skip) keeps it. |

A pending start cannot do this: real progress releases it, so the next playing tick would save the live position over the played mark and the stream would reopen mid-episode. The store sets `heldEnd` in `setEpisodePlayed` and clears it only for its own episode: on a listener seek (`seekToMs`, a Notes clip, or a jump seen in a status; `seekPlayer` records the app's own seeks as `lastAppSeek`), Mark Unplayed (single or bulk), a new play of that episode (`playEpisode`, once its load commits) or a recovery key change (`clearArchiveProgress`). A reload of the same episode (a dead link, a variant switch) keeps it, and its first status starts a new comparison (`lastStatus` is per load). A jump seen in a status saves the new place at once (`commitCurrentPositionToEpisodesList`), so a scrub while paused is not lost. `persistEpisodePosition` and `commitCurrentPositionToEpisodesList` apply it, whatever the player generation.

## Playback transitions (`playbackTransitions.ts`, pure)

| Export | Behavior |
|---|---|
| `resumeClipEndMs(clipEndMs, positionMs)` | A resumed clip keeps its end while playback is still inside it, so it still stops there (ADR-015). Used by `togglePlayPause`. |
| `classifyExternalTransition(...)` | Detects play/pause changes made outside the app (lock screen, CarPlay, headset, interruptions). |
| `RESUME_BACK_MIN_PAUSE_MS` (5 s), `resolveResumeBackTargetMs(...)` | Resume-Back rewinds only after a pause longer than 5 s, including pauses from outside the app. |
| `classifyLoadOutcome`, `classifyLoadFailure` | A load that finished after the user paused is committed paused; a failed load after a pause still clears its playback ownership without an error alert. |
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

## Smart Speed (`silenceTrimmer.ts`, `silenceThreshold.ts`, `smartSpeedProfiles.ts`, `pcmLevel.ts`)

Smart Speed raises the playback rate during long pauses. It never seeks.

| Export | Purpose |
|---|---|
| `SMART_SPEED_PROFILES` (`smartSpeedProfiles.ts`) | `gentle`, `balanced`, `strong`: threshold ceiling and margins, hold, cooldown, boost (table below). |
| `normalizeSmartSpeedLevel(level)`, `smartSpeedProfile(level)` (`smartSpeedProfiles.ts`) | A known level, else Gentle. Only own keys count, so a stored `"constructor"` or `"__proto__"` cannot reach `Object.prototype`. The settings load (`database.ts`), backup restore (`normalizeBackupSettings`) and `updateGlobalSettings` (cloud restore) use it too. |
| `SILENCE_ENTER_RMS`, `MIN_SILENCE_HOLD_MS`, `WAKE_COOLDOWN_MS` (`smartSpeedProfiles.ts`) | Gentle-profile constants kept for compatibility. `SILENCE_ENTER_RMS` is the Gentle ceiling. |
| `rmsToDbfs`, `computePcmRms(channels)` (`pcmLevel.ts`) | RMS of the loudest channel. Returns `null` for empty buffers. |
| `computeTrimBoostRate(baseRate, level)` (`smartSpeedProfiles.ts`) | Boosted rate, capped at `AUDIO_MAX_SPEED` (2.0). |
| `SilenceTrimmer` | State machine. `processRms(rms, nowMs)` returns a `SilenceSampleDecision` with `nextRate`, `savedDeltaMs`, `isTrimming`. `reset()` ends a boost and restarts silence timing; it keeps the learned levels and the post-wake cooldown. `resetForSeek()` also clears the cooldown (a seek or a reload). `resetForNewEpisode()` also forgets the learned levels and clears the speech-before-boost flag. `wakeForStall(nowMs)` ends a boost after `METER_STALL_MS` (1 s) without a level; `wakeForLostBoost(nowMs)` ends a boost the player lost, as a gap wake, after 500 ms without a level or once it is 4 s old. `boostFailed(nowMs)` undoes a boost the player refused. `getTargetRate()` is the rate the player should have now: the boost while trimming, else the base rate. `debugState()` returns `{ floorDb, speechDb, thresholdDb }` for tests. |
| `AdaptiveThreshold` (`silenceThreshold.ts`) | Learns the room-tone floor and the speech level, and gives the threshold for a preset. |

Algorithm (stage 1, 2026-12-12, ADR-039):

- Each RMS frame is compared with a threshold learned from the episode:
  `threshold = clamp(min(floor + floorMargin, speech - speechMargin), -72 dBFS, enterDb)`.
  The frame is judged against the levels learned before it, then teaches the trackers.
- **Floor** (room tone): starts at -60 dBFS. Only frames more than 20 dB below the speech level teach it. Gating on the speech level, not on the threshold, lets a floor that starts too low rise to the real room tone. It falls with a 250 ms time constant and rises with 6 s. Clamp [-80, -40].
- **Speech level**: starts at -20 dBFS. Only frames more than 15 dB above the floor teach it. It rises with 1 s and falls with 8 s. Clamp [-50, -6].
- Digital silence (below -80 dBFS: inserted-ad gaps, gated audio, Android's 8-bit zero frames) teaches neither level, so it cannot drag the floor under the room tone. It is still judged against the threshold, so it still trims.
- **Boost cap**: a boost ends after 4 s (`MAX_BOOST_MS`), whatever the meter sends, with only the capped frame interval counted as saved. A broken meter (exact zeros from a detached Android Visualizer, hiss under the threshold) would otherwise keep speech fast. Each boost also needs speech heard since the previous one: a boost sets `needsSpeechBeforeBoost` when it starts, and only a level above the threshold (or `resetForNewEpisode()`) clears it. The flag survives `reset()`, `resetForSeek()` and same-episode reloads, and every way a boost ends (cap, stall, stale levels, refused boost). A healthy meter hears speech between two pauses and loses nothing; a meter that hears no speech boosts at most once, for at most about 4 s, until a level above the threshold arrives. A single spike above the threshold allows one more boost. Exact zeros are plain silence (digital silence, hard gates) and trim like any other.
- Smoothing uses the elapsed time (`1 - exp(-dt / tau)`, `dt` capped at 200 ms). The first frame after a reset teaches nothing, so a pause does not count as time.
- **Enter**: `minSilenceHoldMs` of audio at or below the threshold. The hold sums the frame intervals, each capped at 200 ms (`MAX_FRAME_GAP_MS`), not wall time. An empty buffer (`rms` null, passed through by `handleAudioSample`), an invalid frame, or a gap of more than 500 ms (`TRIM_LEVEL_GAP_MS`) since the previous frame ends the silent run, so a stall or a meter outage cannot fill it. **Wake**: the first frame above the threshold. There is no upward hysteresis, so a soft onset gets the base rate back at once. The wake frame's interval still counts as time saved. While trimming, a level that comes more than 500 ms after the previous level also wakes the trimmer (speech may have played unheard), and only 200 ms of that gap counts as saved. Empty buffers in between do not hide the gap. Both gap rules use 500 ms because Android's Visualizer (about 10 levels a second) can jitter past 200 ms; a smaller gap would keep trimming from starting and make long pauses flutter. A meter slower than one level per 500 ms never starts a boost and cannot hold one. After a wake, `wakeCooldownMs` must pass before the trimmer looks for silence again.
- **Stalled meter**: on each playback status update while effectively playing, `audioController` calls `wakeForStall`. If the trimmer is trimming and no level came for 1 s (iOS tap gone after a route change, Android Visualizer released, only empty buffers), it restores the base rate. The boosted time since the last level counts as saved, up to 1.5 s (one stall plus one status interval). Status updates keep arriving in the background, where JS timers do not run on Android.
- **Expected rate**: the controller sets every audio rate through `applyExpectedAudioRate()`, which applies `getTargetRate()`. If `setPlaybackRate` throws on a boost, the controller calls `boostFailed`: no saved time, and the cooldown applies. Any refusal (boost, restore, manual rate change) sets `pendingBaseRate`. While it is set and the trimmer is not trimming, meter frames retry the expected rate at most every 250 ms, so a refused restore lasts about 250 ms. Every native audio play (`play()`, the load autoplay, the deferred-seek autoplay) goes through `startAudioPlayback()`, which applies the expected rate first, so speech never resumes at a boost. Each status update while effectively playing first runs the stall check, then compares `status.playbackRate` with the expected rate and applies the expected rate when they differ by more than 0.01: a refused change, or an iOS media-services reset that put an old boost back. If the player has lost the boost (whatever rate it reports) while the trimmer still trims, and no level came for 500 ms (the meter may have stopped on speech) or the boost is 4 s old (the cap, which frames alone check), the controller ends the boost as a gap wake instead of applying it again. A playing status at the expected rate clears `pendingBaseRate`: the refusal is settled, so one refusal cannot keep statuses setting the rate. Every rate write is confirmed by the next playing status that shows it: each write that works (speed setting, preset change, boost, restore, the load's re-apply) sets `rateUnconfirmed`. iOS `expo-audio` writes the rate to AVPlayer only while it plays: while AVPlayer waits (a rebuffer, even one JS has no status for yet), the write is only cached, and AVPlayer resumes at its old requested rate. So after a write, each playing status applies the expected rate if it reports another one, until a status at the expected rate clears the flag while no boost runs. A status can be queued before the write and still show the old rate, however late it arrives, so a status at the expected rate only makes the controller check the live player: it reads `audioPlayer.playing` and `audioPlayer.playbackRate` (on iOS, `playing` is false while AVPlayer waits, and `playbackRate` is `ref.rate` while it plays). Only a player that plays at the expected rate clears this flag or `pendingBaseRate`. A player that waits, is paused or cannot be read keeps both flags and gets no write; a live rate that differs gets the expected rate again. The live properties are read only there, while a flag is set, never on every status or frame: Android reads them on the main thread. Statuses set the rate only while Smart Speed is on, a refused change is pending (`pendingBaseRate`), or a write is unconfirmed (`rateUnconfirmed`); with Smart Speed off and both flags clear, the rate is set as before Smart Speed, by the load and the speed setting, so an external controller's rate stays. A status without a rate retries a pending refusal. The once-per-load rate re-apply on the first loaded status also uses the expected rate, so a boost that started before that status survives.
- **Rebuffering**: Android reports `playing` while ExoPlayer buffers. A status that shows buffering or not loaded calls `reset()`, trimming or not: the silent run ends, any boost ends with no saved time, and the frame clock starts over. Smart Speed then ignores levels until a status shows playback again (playing, loaded, not buffering), so a rebuffer can neither count toward the hold nor flip rates. `loadAndPlay()` and `stopAndClear()` clear that wait, so a new item's first levels count. The post-wake cooldown survives the rebuffer. The first playing status after the wait applies the expected rate once, whatever rate it reports, while Smart Speed is on, a refused change is pending, or a write is unconfirmed: iOS `expo-audio` writes the rate only while playing, and AVPlayer resumes at its requested rate, which can be an old boost. Later statuses confirm it (see Expected rate).
- **Position jump**: a lock-screen skip or scrub seeks the native player without `seekToMs()`. Each loaded status is compared with the position the previous one predicts (previous position + elapsed time x rate; no movement while paused or buffering). A difference of more than 2 s (`POSITION_JUMP_MS`) calls `reset()`, which ends the silent run and any boost and keeps the cooldown. In the same status the rate is then set once: the restore if a boost was on. If there was no boost, or the player refused the restore, the status goes on to the stall check and the rate check (an iOS media reset can put an old boost back). `loadAndPlay()` and `seekToMs()` start a new baseline and clear the cooldown.
- **Preset change**: a new level ends any boost (`reset()`, learned levels kept).
- **Time**: the controller passes `performance.now()`, so a wall-clock step cannot block the stall check or the cooldown. A frame whose time is not finite is ignored. A wake with a non-finite time still ends the boost but does not set the cooldown (+Infinity would block trimming for good).
- `enterDb` is a ceiling: the threshold never goes above the fixed level of earlier versions, so Smart Speed never trims more than before. On a normal master (speech -20, room tone -60) the floor margin decides: Gentle -54, Balanced -52, Strong -50 dBFS. Silence and speech at those levels trim on the same frames as before. A quiet master (speech -32, room tone -62) gets -56 / -54 / -52. A noisy room (floor -48) hits the ceiling.

| Preset | `enterDb` (ceiling) | `floorMarginDb` | `speechMarginDb` | Hold | Cooldown | Boost |
|---|---|---|---|---|---|---|
| gentle | -45 | 6 | 22 | 550 ms | 650 ms | 1.45x |
| balanced | -43 | 8 | 20 | 450 ms | 500 ms | 1.6x |
| strong | -41 | 10 | 18 | 360 ms | 400 ms | 1.75x |

Known limits of stage 1:

- The decision happens after the audio plays: the rate drops back on the first frame that measures speech, so a syllable can still start fast (one meter frame, about 50 ms on iOS, about 100 ms on Android).
- A stalled meter is caught on the next status update after 1 s without frames, so speech can play boosted for up to about 1.5 s (status updates come every 500 ms).
- A pause longer than 4 s plays its remainder at the base rate (`MAX_BOOST_MS`).
- Stage 2 moves the decision into the native audio path with lookahead: [../plans/2026-12-12-smart-speed-native.md](../plans/2026-12-12-smart-speed-native.md).

Listening and device tests for stage 1:

- Noise-gated recordings (digital silence between phrases). The floor can learn from soft word starts, but the threshold stays capped at the old preset's enter level, so it is never worse than the old preset. Exact zeros are plain silence, so gated pauses trim; like any pause, one longer than 4 s plays its remainder at the base rate (see Boost cap).
- Low-SNR recordings (phone interviews, about 18 dB between speech and room tone). The threshold stays at least the speech margin below speech, so Smart Speed may not trim there, where the old fixed preset did. Compare against the old preset before tuning `FLOOR_CANDIDATE_GAP_DB` or the speech margin.
- A speed set by an external media controller (Android Media3, Android Auto, a media key, Siri): with Smart Speed on, the app's rate replaces it at the next status update; with Smart Speed off, it stays, unless it comes before the first playing status after an app rate write, which puts the app's rate back once. Check both on device.

Level source: on iOS with the patched tap, the tap publishes an RMS level through C atomics and `PineSmartSpeedMeter.swift` polls it every 50 ms off the render thread, emitting `onSmartSpeedRms` (`addSmartSpeedRmsListener`). On Android, and on an iOS build without the patch, samples come from the `expo-audio` `audioSampleUpdate` event (the Visualizer on Android). The store adds `savedDeltaMs` to `settings.smartSpeedSavedSeconds`.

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
- `pause()`, a finished or failed item, and a seek reset the silence trimmer and restore the base rate, so a Smart Speed boost never sticks. The learned Smart Speed levels survive pause, seek and rate changes. `loadAndPlay()` keeps them when it reloads the same episode (download or stream-cache handoff, headless resume) and forgets them for another episode; either way it restores the base rate if a boost was on. `stopAndClear()` ends a boost the same way before it clears the episode (status updates without an episode skip every later recovery), and also resets the Voice Boost leveler.
- Session-only archive episodes (see [notes.md](notes.md)) play like library episodes but write no stats and no Notes capture. Their position goes to the on-device archive progress map, not the episodes table (`persistEpisodePosition` in the store).

## Tests

- `src/engine/__tests__/playback.test.ts`: next episode and queue edits (E45, UI-13, E57), start position (E46, E58), Smart Skip (E47 to E50), played state edits, playback transitions (E31, E52, E55, E61 to E63), volume adjustment range.
- `src/engine/__tests__/native.test.ts`: stale player events (NAT-02), the sample tap (NAT-04), Android video Voice Boost (NAT-08), fallback leveler volume (NAT-11).
- `src/engine/__tests__/engine.test.ts`: `silenceTrimmer` (soft onsets, NAT-23, quiet, normal and noisy masters, floor lock-out, breaths, cooldown, reset, the cooldown through `reset()` and `resetForSeek()`, digital silence, the 4 s boost cap (also for a boost the player lost), speech between two boosts after a stall, stale levels or a refused boost, Android 8-bit frames, empty buffers, frame gaps, jittery 300 ms frames, gap wakes, stalls, refused boosts, broken wake clocks, unknown levels, time saved), `voiceBoost`, `smartSkip` detectors and lookups, `chapterNavigation`, `resolvePlayerTapZone`, `clampSpeedForMediaType`.
- `src/engine/__tests__/notes.test.ts`: ad segment normalization and DAI audio-hash lookups.
- `src/engine/__tests__/showNotes.test.ts` (run through `fixes-ui.test.ts`): `parseShowNotes` on the ATP 720 notes (`fixtures/atp720ShowNotes.ts`), paragraphs, ordered lists, timestamps, plain-text fallback, hostile input, and `stripHtmlToText` line structure. `ShowNotesView` has no automated tests.
- `src/engine/__tests__/audioControllerBattery.test.ts`: loads `audioController.ts` with fake `expo-audio`, `expo-video` and native modules and a fake `performance.now()`. Covers the 500 ms update interval, sampling gates, video time-update intervals, audio session deactivation, and Smart Speed rates: a refused manual change, `play()` after a refused restore, an early boost on the first loaded status, a status with the wrong rate, `stopAndClear()`, Android buffering (short and long rebuffers), the stall check before the rate check, frame retries of a refused restore, the deferred-seek autoplay rate, position jumps (with a stale boost or a refused restore), the 4 s boost cap through a seek and a new episode, a lost boost with stale levels (also at a 1.25x base), no second boost after a stall without speech, no status rate calls with Smart Speed off, a refusal settled by a status at the expected rate, a lost boost at the 4 s cap, the rate after a rebuffer (also when Smart Speed is turned off during it), a restore or a speed change that AVPlayer cached while it waited (Smart Speed turned off before the buffering status), a queued status that shows the old rate, also 750 ms and 5 s late (the live player decides, and a refused restore is applied again), the cooldown through a rebuffer, and the first levels of a new item after a rebuffer.
- The native DSP has no automated tests beyond the patch tests in `scripts/__tests__/patch-scripts.test.js`.
