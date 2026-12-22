// expo-alternate-app-icons 11.0.0. Keep the public synchronous getter and
// async setter. An OS lookup failure must reach the picker as an error.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { applyAnchoredEdits, runPatchCli, writeFileAtomically } = require('./lib/anchoredPatch');

const android = 'android/src/main/java/expo/modules/alternateappicons/ExpoAlternateAppIconsModule.kt';
const ios = 'ios/ExpoAlternateAppIconsModule.swift';

// Both pristine 11.0.0 and the previous Spruce patch have the same module
// registration. Only replace the private methods after it, never the interface.
const androidSources = [
  '17229beb301efcf12ec9aacb13d54360125d50e16d6a853d2a5fef9449a9279b',
  '1bb58cf3da690c135e3073013236ce21f7aca5619142a761761d60b5873a1d2a',
];
const badge = 'android/src/main/java/expo/modules/notifications/badge/BadgeHelper.kt';
const previousBadge = '2e4740b08f781177df9e1ae2e7a4962b4ae46497d9edffbcd71f35209023347c';
const badgeSources = ['876e6b023095228b84a9ac181c05021f1b0c1f1afff6115bd57a4c1e0b42414e', previousBadge];

function replaceMethods(writes, file, hashes, anchor, template) {
  const source = fs.readFileSync(file, 'utf8');
  const methods = fs.readFileSync(path.join(__dirname, 'app-icons', template), 'utf8');
  if (source.endsWith(methods)) return;
  const digest = crypto.createHash('sha256').update(source).digest('hex');
  if (digest === previousBadge) anchor = '  // Spruce launcher badges.';
  if (!hashes.includes(digest) || !source.includes(anchor)) {
    throw new Error(file + ' changed upstream. Check the Spruce launcher patch.');
  }
  let prefix = source.slice(0, source.indexOf(anchor));
  if (template === 'launcherBadge.kt') {
    prefix = prefix.replace('import me.leolin.shortcutbadger.ShortcutBadgeException\nimport me.leolin.shortcutbadger.ShortcutBadger',
      ['import android.content.ComponentName', 'import android.content.Intent',
        'import android.content.pm.PackageManager', 'import me.leolin.shortcutbadger.Badger',
        'import me.leolin.shortcutbadger.impl.*'].join('\n'));
  }
  writes.push([file, prefix + methods]);
}

const patches = [
  [ios, [
    // setAlternateAppIcon already uses Task { @MainActor in ... }.
    ['main actor support check', '    private var supportsAlternateIcons = UIApplication.shared.supportsAlternateIcons;',
      [
        '    private func onMain<T: Sendable>(_ read: @MainActor () -> T) -> T {',
        '        if Thread.isMainThread { return MainActor.assumeIsolated(read) }',
        '        return DispatchQueue.main.sync(execute: read)',
        '    }',
        '',
        '    private var supportsAlternateIcons: Bool {',
        '        onMain { UIApplication.shared.supportsAlternateIcons }',
        '    }',
      ].join('\n')],
    ['main actor icon read', 'return UIApplication.shared.alternateIconName;',
      'return onMain { UIApplication.shared.alternateIconName }'],
  ]],
];

function patchIcons(dir, notifications) {
  const writes = [];
  replaceMethods(writes, path.join(dir, android), androidSources, '  private fun getAppIconName()', 'aliasSwitch.kt');
  replaceMethods(writes, path.join(notifications, badge), badgeSources, '  fun setBadgeCount(', 'launcherBadge.kt');
  for (const [relative, steps] of patches) {
    const file = path.join(dir, relative);
    const text = fs.readFileSync(file, 'utf8');
    const edits = steps.map(([name, anchor, replacement]) => ({ name, anchor, replacement }));
    if (edits.every(edit => text.includes(edit.replacement))) continue;
    const result = applyAnchoredEdits(text, edits);
    if (!result.ok) throw new Error(relative + ' changed upstream, check ' + result.unmatched.join(', '));
    writes.push([file, result.output]);
  }
  for (const [file, output] of writes) writeFileAtomically(file, output);
  return writes.length ? 'Updated native icon handling.' : 'Already patched.';
}

if (require.main === module) {
  runPatchCli('patch-expo-alternate-app-icons', () =>
    patchIcons(process.argv[2] || path.join(__dirname, '../node_modules/expo-alternate-app-icons'),
      process.argv[3] || path.join(__dirname, '../node_modules/expo-notifications')));
}
