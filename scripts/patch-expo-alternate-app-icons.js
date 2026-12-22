// expo-alternate-app-icons 11.0.0. Keep the public synchronous getter and
// async setter. An OS lookup failure must reach the picker as an error.
const fs = require('node:fs');
const path = require('node:path');
const { applyAnchoredEdits, runPatchCli, writeFileAtomically } = require('./lib/anchoredPatch');

const android = 'android/src/main/java/expo/modules/alternateappicons/ExpoAlternateAppIconsModule.kt';
const ios = 'ios/ExpoAlternateAppIconsModule.swift';

const context = '    val pm = appContext.reactContext?.packageManager ?: ';
const packageName = '    val packageName = appContext.reactContext?.packageName ?: ';
const requireContext = [
  '    val context = checkNotNull(appContext.reactContext)',
  '    val pm = context.packageManager',
  '    val packageName = context.packageName',
].join('\n');
const silentCatch = '    } catch (e: Exception) {\n      e.printStackTrace()\n    }';

const patches = [
  [android, [
    ['read context', context + 'return null\n' + packageName + 'return null\n\n    try {',
      requireContext + '\n    val activeNames = mutableListOf<String>()\n    run {'],
    ['explicit alias',
      '            if (name == DEFAULT_ALIAS_NAME) return null\n            return name.substring(MAIN_ACTIVITY_NAME.length)',
      '            activeNames.add(name)'],
    ['implicit default', '            // Default alias is implicitly enabled at first\n            return null',
      '            activeNames.add(name)'],
    ['verify exactly one alias', silentCatch + '\n    return null',
      '    }\n    val active = activeNames.single()\n    return if (active == DEFAULT_ALIAS_NAME) null else active.substring(MAIN_ACTIVITY_NAME.length)'],
    ['write context', context + 'return@withContext icon\n' + packageName + 'return@withContext icon',
      requireContext],
    ['propagate switch errors', '    try {\n      val packageInfo = pm.getPackageInfo(',
      '    run {\n      val packageInfo = pm.getPackageInfo('],
    ['enable before disabling', '      aliasActivities.forEach { activityInfo ->',
      "      aliasActivities.sortedBy { if (it.name.substringAfterLast('.') == targetAliasName) 0 else 1 }.forEach { activityInfo ->"],
    ['reject failed switches', silentCatch + '\n\n    return@withContext', '    }\n\n    return@withContext'],
  ]],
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

function patchIcons(dir) {
  const writes = [];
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
    patchIcons(process.argv[2] || path.join(__dirname, '../node_modules/expo-alternate-app-icons')));
}
