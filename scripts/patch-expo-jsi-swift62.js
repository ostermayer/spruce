/**
 * Idempotent postinstall patch for expo-modules-jsi (Expo SDK 58) on Xcode 26.2 / Swift 6.2.
 * Wraps `slot` in Expo's own `UncheckedSendable` helper in JavaScriptObject.swift so
 * Swift 6.2 strict concurrency doesn't reject `nonisolated(unsafe) let slot` captured by
 * `JavaScriptActor.assumeIsolated`. Safe no-op once upstream fixes it.
 */
const fs = require('fs');
const path = require('path');

const targetFile = path.join(
  __dirname,
  '..',
  'node_modules',
  'expo-modules-jsi',
  'apple',
  'Sources',
  'ExpoModulesJSI',
  'Runtime',
  'Values',
  'JavaScriptObject.swift'
);

if (!fs.existsSync(targetFile)) {
  process.exit(0);
}

const original = fs.readFileSync(targetFile, 'utf8');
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

if (original.includes(from)) {
  fs.writeFileSync(targetFile, original.replace(from, to), 'utf8');
  console.log('[patch-expo-jsi-swift62] Applied Swift 6.2 UncheckedSendable patch.');
}
