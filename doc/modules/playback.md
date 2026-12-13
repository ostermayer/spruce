# Module: playback

Files: `src/engine/playback/audioController.ts`, `silenceTrimmer.ts`, `voiceBoost.ts`, `smartSkip.ts`, `chapterNavigation.ts`, `playerGestures.ts`, and the pure rule modules `queueSelection.ts`, `startPosition.ts`, `heldEnd.ts`, `playbackTransitions.ts`, `playbackGuards.ts`, `volumeAdjustment.ts`.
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
- Session-only archive episodes (see [notes.md](notes.md)) play like library episodes but write no stats and no Notes capture. Their position goes to the on-device archive progress map, not the episodes table (`persistEpisodePosition` in the store).

## Tests

- `src/engine/__tests__/playback.test.ts`: next episode and queue edits (E45, UI-13, E57), start position (E46, E58), Smart Skip (E47 to E50), played state edits, playback transitions (E31, E52, E55, E61 to E63), volume adjustment range.
- `src/engine/__tests__/native.test.ts`: stale player events (NAT-02), the sample tap (NAT-04), Android video Voice Boost (NAT-08), fallback leveler volume (NAT-11).
- `src/engine/__tests__/engine.test.ts`: `silenceTrimmer`, `voiceBoost`, `smartSkip` detectors and lookups, `chapterNavigation`, `resolvePlayerTapZone`, `clampSpeedForMediaType`.
- `src/engine/__tests__/notes.test.ts`: ad segment normalization and DAI audio-hash lookups.
- `src/engine/__tests__/showNotes.test.ts` (run through `fixes-ui.test.ts`): `parseShowNotes` on the ATP 720 notes (`fixtures/atp720ShowNotes.ts`), paragraphs, ordered lists, timestamps, plain-text fallback, hostile input, and `stripHtmlToText` line structure. `ShowNotesView` has no automated tests.
- `audioController.ts` and the native DSP have no automated tests beyond the patch tests in `scripts/__tests__/patch-scripts.test.js`.
