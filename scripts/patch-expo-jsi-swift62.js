/**
 * Postinstall patch for expo-modules-jsi (Expo SDK 58) on Xcode 26.2 / Swift 6.2.
 * Wraps `slot` in Expo's own `UncheckedSendable` helper in JavaScriptObject.swift so
 * Swift 6.2 strict concurrency doesn't reject `nonisolated(unsafe) let slot` captured by
 * `JavaScriptActor.assumeIsolated`.
 *
 * Idempotent. It logs and exits 0 when the file is already patched or upstream removed the
 * pattern. It exits 1 when the file is missing or still has the pattern in a shape this
 * script does not recognize, because the iOS build would then fail with no hint.
 *
 * Usage: node scripts/patch-expo-jsi-swift62.js [path/to/expo-modules-jsi]
 */
const fs = require('fs');
const path = require('path');
const {
  applyAnchoredEdits,
  readPackageVersion,
  runPatchCli,
  writeFileAtomically,
} = require('./lib/anchoredPatch');

const SCRIPT_NAME = 'patch-expo-jsi-swift62';
const DEFAULT_PACKAGE_DIR = path.join(__dirname, '..', 'node_modules', 'expo-modules-jsi');
const RELATIVE_TARGET = path.join(
  'apple',
  'Sources',
  'ExpoModulesJSI',
  'Runtime',
  'Values',
  'JavaScriptObject.swift'
);
const UNSAFE_SLOT_PATTERN = 'nonisolated(unsafe) let slot';

const from = `    // The isolated closure below runs synchronously on this thread.
    nonisolated(unsafe) let slot = buffer.baseAddress!
    expo.emplaceUndefined(slot)
    defer {
      expo.destroyValues(slot, 1)
    }
    // The runtime can't be deallocated during a call on its JavaScript thread, so it's borrowed without
    // a retain.
    try runtime._withUnsafeGuaranteedRef { runtime in
      try JavaScriptActor.assumeIsolated {
        try encode(JavaScriptValue.Slot(slot), runtime)
      }
    }`;

const to = `    // The isolated closure below runs synchronously on this thread.
    let slot = buffer.baseAddress!
    let sendableSlot = UncheckedSendable(slot)
    expo.emplaceUndefined(slot)
    defer {
      expo.destroyValues(slot, 1)
    }
    // The runtime can't be deallocated during a call on its JavaScript thread, so it's borrowed without
    // a retain.
    try runtime._withUnsafeGuaranteedRef { runtime in
      try JavaScriptActor.assumeIsolated {
        try encode(JavaScriptValue.Slot(sendableSlot.value), runtime)
      }
    }`;

/** @returns {string} what happened, for the install log */
function patchJavaScriptObject(packageDir) {
  const file = path.join(packageDir, RELATIVE_TARGET);
  const version = readPackageVersion(packageDir);
  if (!fs.existsSync(file)) {
    throw new Error(`${file} is missing (expo-modules-jsi ${version}). Check whether the Swift 6.2 patch is still needed.`);
  }
  const original = fs.readFileSync(file, 'utf8');
  if (original.includes(to)) {
    return 'JavaScriptObject.swift is already patched.';
  }
  if (!original.includes(UNSAFE_SLOT_PATTERN)) {
    return `expo-modules-jsi ${version} no longer has \`${UNSAFE_SLOT_PATTERN}\`; no patch needed.`;
  }
  const result = applyAnchoredEdits(original, [
    { name: 'JavaScriptObject slot capture', anchor: from, replacement: to },
  ]);
  if (!result.ok) {
    throw new Error(
      `expo-modules-jsi ${version} still has \`${UNSAFE_SLOT_PATTERN}\` in a shape this script does not ` +
        'recognize, so the iOS build will fail on Swift 6.2. Update scripts/patch-expo-jsi-swift62.js. ' +
        'The file was not changed.'
    );
  }
  writeFileAtomically(file, result.output);
  return 'Applied Swift 6.2 UncheckedSendable patch.';
}

if (require.main === module) {
  runPatchCli(SCRIPT_NAME, () => patchJavaScriptObject(process.argv[2] || DEFAULT_PACKAGE_DIR));
}

module.exports = { patchJavaScriptObject, PATCH_FROM: from, PATCH_TO: to };
