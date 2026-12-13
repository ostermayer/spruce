# Smart Speed stage 2: native lookahead (plan, 2026-12-12)

Status: planned. Stage 1 (wake rule and adaptive threshold in `silenceTrimmer.ts`) is the interim fix.
This plan needs a measurement spike on a real iPhone first, and listening tests on both platforms.

## Why stage 1 is not enough

Smart Speed decides in JavaScript, after the audio is already playing:

- **iOS.** The tap writes one RMS value per buffer into an atomic. `PineSmartSpeedMeter.swift` polls it every 50 ms. JS then calls `setPlaybackRate`. The rate drops back only after speech is measured, so the first syllable after a trimmed pause plays fast.
- **Android.** expo-audio's `Visualizer` delivers 8-bit samples at about 10 Hz. One 8-bit step is about -42 dBFS, near every preset threshold. The rate change reaches Media3 Sonic after audio already queued in the AudioTrack.
- **Both.** Rate steps are hard (no ramp). Breaths and music beds near the threshold get time-stretched.

The fix is to decide on media time in the native audio path, with lookahead. Only the interior of a confirmed silence is shortened; guard bands on both sides stay at 1x.

## Shared spec (pure TypeScript, Node-tested)

`src/engine/playback/smartSpeedPlanner.ts`:

- `LevelFrame { tMs, rmsDb, peakDb }` every 10 ms, measured on a copy high-passed at about 100 Hz.
- Noise floor tracker: falls with a 0.25 s time constant, rises with 6 s, clamp [-96, -40] dBFS.
- Speech level tracker: rises with 1 s, falls with 8 s, clamp [-50, -6] dBFS.
- Threshold: `clamp(min(floor + Mf, speech - Ms), -72, absCeil)`. A frame is active if `rms > thr` or `peak > thr + 15 dB`.
- Streaming planner: a frame may be compressed only if it is at least the tail guard after the last active frame and the next head guard (plus crossfade) is already known to be silent. Short regions are left alone. The interior is compressed by factor k, up to a maximum interior output. No trimming for 2 s after start or seek. A seek resets the planner.
- `realizeRate()` (iOS) and `realizeSplices()` (Android).
- The C and Kotlin ports are line-by-line copies, checked against golden vectors that the TypeScript tests export.

Starting presets (tune by ear):

| Parameter | Gentle | Balanced | Strong |
|---|---|---|---|
| Minimum silence | 700 ms | 500 ms | 350 ms |
| Tail guard | 150 ms | 120 ms | 90 ms |
| Head guard | 120 ms | 100 ms | 80 ms |
| Minimum interior | 250 ms | 180 ms | 120 ms |
| Interior compression k | 1.75 | 2.5 | 4.0 |
| Maximum interior output | 1000 ms | 600 ms | 300 ms |
| Floor margin Mf | 4 dB | 6 dB | 8 dB |
| Speech margin Ms | 38 dB | 34 dB | 30 dB |
| Absolute ceiling | -50 dBFS | -47 dBFS | -44 dBFS |

## Android (first: biggest gain, lowest risk)

- In `modules/pine-system-volume/android` (Media3 is already a compile-only dependency):
  - `SmartSpeedCore.kt`: the planner port, with JVM unit tests.
  - `PineSmartSpeedAudioProcessor : BaseAudioProcessor`: holds back about 170-200 ms, drops 40 ms blocks inside silences with 5-10 ms equal-power crossfades. `flush()` resets region state.
  - `PineAudioProcessorChain : AudioProcessorChain`: Pine, then Sonic. `getSkippedOutputFrameCount` reports removed frames, so ExoPlayer's position stays correct.
- New patch `scripts/expo-audio-voice-boost/audioPlayerKtEdits.js`: give the ExoPlayer builder a renderers factory whose audio sink uses the Pine chain (loaded by reflection, default chain otherwise). Add a ProGuard keep rule.
- Toggle with `exoPlayer.skipSilenceEnabled`. Read time saved on the existing 500 ms status tick.
- Remove the Visualizer and the Smart Speed RECORD_AUDIO prompt. Voice search still uses the permission.

## iOS

- **Phase 0 spike (1-2 days, debug logging only, on a real device).** Log per tap callback: frame count, the time range from `GetSourceAudio`, host time and the item timebase. Measure how far the tap runs ahead of the speaker, whether AVPlayer re-requests earlier audio after a rate change, whether a rate step is audible in silence (click-track file), and whether a stream stalls when the rate rises. These set the delay D and the actuation lead.
- New `scripts/expo-audio-voice-boost/smartSpeedDsp.js`: the C engine. It measures every 10 ms, runs the planner, and keeps a delay ring allocated in `tapPrepare` (no allocation or `log`/`pow` per sample).
- `tapProcessorEdits.js` (marker V8; `OLDER_PATCH_MARKER` must also cover V7): analyze the source, push it into the ring, write delayed frames out, then run Voice Boost on the output. D starts near 300 ms. Grow D by stretching room tone in the first silence; shrink it near the item's end so the last D of audio is not lost. Re-align by media time if AVPlayer re-requests audio.
- Actuator thread in patched `AudioPlayer.swift`: sets `ref.rate = base × k` (cap 3.0) at transitions, under a lock shared with pause, play and `setPlaybackRate` (a rate above 0 starts a paused player).
- `AudioModule.swift`: set `audioTimePitchAlgorithm` only when it changes.
- Report saved time and the trimming flag in `currentStatus`; delete the 20 Hz meter poll.
- Rejected: removing samples in the tap (AVPlayer's clock drifts), an `AVMutableComposition` with scaled ranges (changes the timeline app-wide). An `AVSampleBufferAudioRenderer` engine only if Phase 0 shows rate steps glitch even inside silence.

## JS after stage 2

Remove the trimmer, the Smart Speed branch of `handleAudioSample`, the RMS listener and the Android permission flow from `audioController.ts`. Add `setNativeSmartSpeedConfig({ enabled, level })`. Saved-time deltas still feed `onSmartSpeedCallback`. If the native engine is missing, report Smart Speed as unsupported. Update `smartSpeedPreview.ts` to the new pause formula.

## Tests

- Pure TypeScript, on synthetic level envelopes: onset after long silence keeps the head guard at 1x; ramped "s" onset; trailing consonant; plosive closure; breaths; music bed and fade; high noise floor; quiet master; digital silence; floor tracking (NAT-23); short clicks; boundary pause lengths; a property test that nothing within one head guard of an active frame is compressed; rate and splice realization; seek resets; preview timelines.
- Patch-script tests: anchors apply to pristine expo-audio 58.0.12; V7 upgrades to V8; a clang harness checks golden vectors, the delay, ring wrap and seek reset, and that the render path has no `malloc`, `log10f`, `powf` or ObjC calls. Kotlin JVM tests run in Gradle.
- By ear, on devices: solo monologue, fast crosstalk, soft narrator, quiet and loud masters, phone interviews with hum and with gated silence, narrative shows with music beds, field recordings, long comic pauses, a panned guest, mp4 on the audio backend, stream vs download, HLS; at 1.0x, 1.5x and 2.0x on each preset; over speaker, AirPods, CarPlay and AirPlay. Objective check: record the output, align it to the source, and confirm every active frame plays at 1x.

## Risks

- More anchored expo-audio files means more work on each expo-audio upgrade (the install fails loudly, ADR-020).
- iOS: the lock screen shows the boosted rate during trims, and AVPlayer time runs up to D ahead of the heard audio (transcript highlight, chapter sleep, resume point).
- Android: the position jumps forward by removed frames.
- Battery: removes the iOS 20 Hz timer and the Android Visualizer; adds O(n) work in the render path. Consider coalescing Now Playing updates on rate changes.
- Voice Boost shares the iOS tap: analyze the source, boost the delayed output.
