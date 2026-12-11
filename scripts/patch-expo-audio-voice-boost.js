/**
 * Postinstall patch for expo-audio (Expo SDK 58):
 *  1. iOS `AudioTapProcessor.m` — Spruce Voice Boost DSP (linear-domain peak follower, zero
 *     per-sample log10f/powf) and real-time-safe atomic Smart Speed RMS meter.
 *  2. iOS `AudioPlayer.swift` — Event-driven `MPNowPlayingInfoCenter` updates (stops 2–4 Hz
 *     XPC thrash during screen-off playback) and `AVAudioSession` reactivation on remote play.
 *  3. Android `BaseAudioPlayer.kt` — Cancels `updateJob` when playback pauses/stops/ends and
 *     restarts it on `onIsPlayingChanged(true)`.
 *
 * Each target uses anchored edits (scripts/expo-audio-voice-boost/*), so upstream code outside
 * the anchors is preserved. Idempotent: files carrying the current marker are left untouched.
 * Fails install with exit code 1 and writes nothing if a file is missing or an anchor breaks.
 *
 * Usage: node scripts/patch-expo-audio-voice-boost.js [path/to/expo-audio]
 */
const fs = require('fs');
const path = require('path');
const {
  applyAnchoredEdits,
  readPackageVersion,
  runPatchCli,
  writeFileAtomically,
} = require('./lib/anchoredPatch');
const { MARKER, TAP_PROCESSOR_EDITS } = require('./expo-audio-voice-boost/tapProcessorEdits');
const {
  AUDIO_PLAYER_SWIFT_MARKER,
  AUDIO_PLAYER_SWIFT_V1_MARKER,
  AUDIO_PLAYER_SWIFT_EDITS,
  AUDIO_PLAYER_SWIFT_UPGRADE_V1_EDITS,
} = require('./expo-audio-voice-boost/audioPlayerSwiftEdits');
const {
  BASE_AUDIO_PLAYER_KT_MARKER,
  BASE_AUDIO_PLAYER_KT_EDITS,
} = require('./expo-audio-voice-boost/baseAudioPlayerKtEdits');

const SCRIPT_NAME = 'patch-expo-audio-voice-boost';
const DEFAULT_PACKAGE_DIR = path.join(__dirname, '..', 'node_modules', 'expo-audio');
const VENDORED_VERSION = '58.0.12';
const VENDORED_UPSTREAM = path.join(
  __dirname,
  'vendor',
  `expo-audio-${VENDORED_VERSION}`,
  'AudioTapProcessor.m'
);
// V1-V4 replaced the whole file; V5-V6 are earlier versions of these anchored edits.
const OLDER_PATCH_MARKER = /PINE_VOICE_BOOST_DSP_V[1-6]\b/;

const BASE_AUDIO_PLAYER_KT_RELATIVE = path.join(
  'android',
  'src',
  'main',
  'java',
  'expo',
  'modules',
  'audio',
  'BaseAudioPlayer.kt'
);

/** An older Spruce patch is replaced by the upstream text of the same expo-audio version. */
function upstreamSource(current, version) {
  if (!OLDER_PATCH_MARKER.test(current)) return current;
  if (version !== VENDORED_VERSION) {
    throw new Error(
      `AudioTapProcessor.m carries an older Spruce patch, and expo-audio is ${version}, not ` +
        `${VENDORED_VERSION}. Reinstall it, then install again: rm -rf node_modules/expo-audio && npm install`
    );
  }
  return fs.readFileSync(VENDORED_UPSTREAM, 'utf8');
}

/** @returns {string} what happened, for the install log */
function patchTapProcessor(packageDir) {
  const file = path.join(packageDir, 'ios', 'AudioTapProcessor.m');
  const version = readPackageVersion(packageDir);
  if (!fs.existsSync(file)) {
    throw new Error(`${file} is missing (expo-audio ${version}). iOS Voice Boost cannot be patched.`);
  }
  const current = fs.readFileSync(file, 'utf8');
  if (current.includes(MARKER)) {
    return `AudioTapProcessor.m already has ${MARKER}.`;
  }
  const result = applyAnchoredEdits(upstreamSource(current, version), TAP_PROCESSOR_EDITS);
  if (!result.ok) {
    throw new Error(
      `expo-audio ${version} changed AudioTapProcessor.m. These anchors no longer match: ` +
        `${result.unmatched.join('; ')}. The file was not changed. Update ` +
        'scripts/expo-audio-voice-boost/tapProcessorEdits.js for this expo-audio version.'
    );
  }
  writeFileAtomically(file, result.output);
  return `Applied ${MARKER} to expo-audio ${version} AudioTapProcessor.m.`;
}

function patchAnchoredTarget({
  packageDir,
  relativePath,
  label,
  marker,
  edits,
  editsModuleHint,
  upgradeFrom,
}) {
  const file = path.join(packageDir, relativePath);
  const version = readPackageVersion(packageDir);
  if (!fs.existsSync(file)) {
    throw new Error(`${file} is missing (expo-audio ${version}). ${label} cannot be patched.`);
  }
  const current = fs.readFileSync(file, 'utf8');
  if (current.includes(marker)) {
    return `${label} already has ${marker}.`;
  }
  const activeEdits =
    upgradeFrom && current.includes(upgradeFrom.marker) ? upgradeFrom.edits : edits;
  const result = applyAnchoredEdits(current, activeEdits);
  if (!result.ok) {
    throw new Error(
      `expo-audio ${version} changed ${label}. These anchors no longer match: ` +
        `${result.unmatched.join('; ')}. The file was not changed. Update ` +
        `${editsModuleHint} for this expo-audio version.`
    );
  }
  writeFileAtomically(file, result.output);
  return `Applied ${marker} to expo-audio ${version} ${label}.`;
}

function patchAudioPlayerSwift(packageDir) {
  return patchAnchoredTarget({
    packageDir,
    relativePath: path.join('ios', 'AudioPlayer.swift'),
    label: 'AudioPlayer.swift',
    marker: AUDIO_PLAYER_SWIFT_MARKER,
    edits: AUDIO_PLAYER_SWIFT_EDITS,
    editsModuleHint: 'scripts/expo-audio-voice-boost/audioPlayerSwiftEdits.js',
    upgradeFrom: {
      marker: AUDIO_PLAYER_SWIFT_V1_MARKER,
      edits: AUDIO_PLAYER_SWIFT_UPGRADE_V1_EDITS,
    },
  });
}

function patchBaseAudioPlayerKt(packageDir) {
  return patchAnchoredTarget({
    packageDir,
    relativePath: BASE_AUDIO_PLAYER_KT_RELATIVE,
    label: 'BaseAudioPlayer.kt',
    marker: BASE_AUDIO_PLAYER_KT_MARKER,
    edits: BASE_AUDIO_PLAYER_KT_EDITS,
    editsModuleHint: 'scripts/expo-audio-voice-boost/baseAudioPlayerKtEdits.js',
  });
}

/** @returns {string} combined install log for all expo-audio patches */
function patchExpoAudio(packageDir) {
  const results = [
    patchTapProcessor(packageDir),
    patchAudioPlayerSwift(packageDir),
    patchBaseAudioPlayerKt(packageDir),
  ];
  return results.join(' ');
}

if (require.main === module) {
  runPatchCli(SCRIPT_NAME, () => patchExpoAudio(process.argv[2] || DEFAULT_PACKAGE_DIR));
}

module.exports = {
  patchTapProcessor,
  patchAudioPlayerSwift,
  patchBaseAudioPlayerKt,
  patchExpoAudio,
  BASE_AUDIO_PLAYER_KT_RELATIVE,
};
