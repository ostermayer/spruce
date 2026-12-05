/**
 * Postinstall patch: Spruce Voice Boost DSP and a real-time-safe Smart Speed meter inside
 * expo-audio's iOS MTAudioProcessingTap (node_modules/expo-audio/ios/AudioTapProcessor.m).
 *
 * The patch applies anchored edits (scripts/expo-audio-voice-boost/tapProcessorEdits.js), so
 * upstream code outside the anchors is kept. It is idempotent: a file that already carries the
 * marker is left alone. It fails the install with a non-zero exit when the file is missing or an
 * anchor no longer matches, and then it writes nothing. iOS reports native Voice Boost only when
 * the patched class is compiled in (PineSystemVolumeModule.swift), so JS falls back otherwise.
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

const SCRIPT_NAME = 'patch-expo-audio-voice-boost';
const DEFAULT_PACKAGE_DIR = path.join(__dirname, '..', 'node_modules', 'expo-audio');
const VENDORED_VERSION = '58.0.12';
const VENDORED_UPSTREAM = path.join(
  __dirname,
  'vendor',
  `expo-audio-${VENDORED_VERSION}`,
  'AudioTapProcessor.m'
);
// V1-V4 replaced the whole file; V5 is an earlier version of these anchored edits.
const OLDER_PATCH_MARKER = /PINE_VOICE_BOOST_DSP_V[1-5]\b/;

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

if (require.main === module) {
  runPatchCli(SCRIPT_NAME, () => patchTapProcessor(process.argv[2] || DEFAULT_PACKAGE_DIR));
}

module.exports = { patchTapProcessor };
