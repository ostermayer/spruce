/**
 * Expo Config Plugin: Native iOS iCloud Device Backup & Android Google Auto Backup.
 *
 * Strictly configures OS-level lost-phone backup & restore (NEVER hand-edit ios/ or android/):
 *  - Android:
 *      - Sets `android:allowBackup="true"`, `android:fullBackupContent="@xml/pine_backup_rules"`,
 *        and `android:dataExtractionRules="@xml/pine_data_extraction_rules"` (Android 12+ / API 31+)
 *      - Includes Expo SQLite database (`files/SQLite/pine_podcasts.db*`), compact recovery snapshot
 *        (`files/pine_cloud_backup.json`), standard `databases/`, and non-sensitive shared prefs
 *      - Excludes large offline episode media (`files/pine_media`), Pear RocksDB store
 *        (`files/pine_pear_store`), and hardware-bound Android Keystore prefs (`SecureStore.xml`)
 *        so backups stay tiny and reliably fit inside Android's 25 MB Auto Backup quota.
 *  - iOS:
 *      - Documents/SQLite/pine_podcasts.db* and Documents/pine_cloud_backup.json are included in
 *        standard iOS iCloud Device Backup automatically.
 *      - Injects an idempotent AppDelegate startup helper setting `isExcludedFromBackup = true`
 *        (`NSURLIsExcludedFromBackupKey`) on `Documents/pine_media` and `Documents/pine_pear_store`
 *        in compliance with Apple iOS Data Storage Guidelines (App Store Guideline 2.23).
 */

const fs = require('fs');
const path = require('path');
const {
  AndroidConfig,
  withAndroidManifest,
  withAppDelegate,
  withDangerousMod,
  withEntitlementsPlist,
} = require('@expo/config-plugins');

const FULL_BACKUP_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<full-backup-content>
    <!-- Strict domain="file" allowlist: backs up Notes DB (SQLite/pine_notes.db*), Obsidian .md notes
         (pine_notes/), toggle-filtered Cloud Backup snapshot (pine_cloud_backup.json), and anonymous credit key.
         Podcasts SQLite DB (pine_podcasts.db*) is explicitly excluded so the 4 in-app Cloud Backup category
         toggles strictly govern what podcast data is backed up! Large media (pine_media/) & Pear store excluded. -->
    <include domain="file" path="SQLite" />
    <include domain="file" path="pine_notes" />
    <include domain="file" path="pine_cloud_backup.json" />
    <include domain="file" path="pine_notes_credit_key_v1.json" />
    <include domain="file" path="pine_zapstore_unlock_receipt_v1.json" />
    <include domain="database" path="." />
    <include domain="sharedpref" path="." />

    <!-- Exclude raw podcasts SQLite DB so Cloud Backup's 4 category toggles are strictly respected -->
    <exclude domain="file" path="SQLite/pine_podcasts.db" />
    <exclude domain="file" path="SQLite/pine_podcasts.db-wal" />
    <exclude domain="file" path="SQLite/pine_podcasts.db-shm" />
    <exclude domain="file" path="SQLite/pine_podcasts.db-journal" />
    <exclude domain="database" path="pine_podcasts.db" />
    <exclude domain="database" path="pine_podcasts.db-wal" />
    <exclude domain="database" path="pine_podcasts.db-shm" />
    <exclude domain="database" path="pine_podcasts.db-journal" />

    <!-- Exclude hardware-bound Android Keystore prefs (included via sharedpref path=".") -->
    <exclude domain="sharedpref" path="SecureStore" />
    <exclude domain="sharedpref" path="SecureStore.xml" />
</full-backup-content>
`;

const DATA_EXTRACTION_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
    <cloud-backup>
        <!-- Strict domain="file" allowlist: backs up Notes DB, pine_notes/, and toggle-filtered pine_cloud_backup.json -->
        <include domain="file" path="SQLite" />
        <include domain="file" path="pine_notes" />
        <include domain="file" path="pine_cloud_backup.json" />
        <include domain="file" path="pine_notes_credit_key_v1.json" />
        <include domain="file" path="pine_zapstore_unlock_receipt_v1.json" />
        <include domain="database" path="." />
        <include domain="sharedpref" path="." />

        <!-- Exclude raw podcasts SQLite DB so the 4 Cloud Backup category toggles strictly govern backup scope -->
        <exclude domain="file" path="SQLite/pine_podcasts.db" />
        <exclude domain="file" path="SQLite/pine_podcasts.db-wal" />
        <exclude domain="file" path="SQLite/pine_podcasts.db-shm" />
        <exclude domain="file" path="SQLite/pine_podcasts.db-journal" />
        <exclude domain="database" path="pine_podcasts.db" />
        <exclude domain="database" path="pine_podcasts.db-wal" />
        <exclude domain="database" path="pine_podcasts.db-shm" />
        <exclude domain="database" path="pine_podcasts.db-journal" />

        <!-- Exclude hardware-bound Android Keystore prefs -->
        <exclude domain="sharedpref" path="SecureStore" />
        <exclude domain="sharedpref" path="SecureStore.xml" />
    </cloud-backup>
    <device-transfer>
        <!-- Same allowlist + podcast DB exclusion so toggle preferences are strictly honored -->
        <include domain="file" path="SQLite" />
        <include domain="file" path="pine_notes" />
        <include domain="file" path="pine_cloud_backup.json" />
        <include domain="file" path="pine_notes_credit_key_v1.json" />
        <include domain="file" path="pine_zapstore_unlock_receipt_v1.json" />
        <include domain="database" path="." />
        <include domain="sharedpref" path="." />
        <exclude domain="file" path="SQLite/pine_podcasts.db" />
        <exclude domain="file" path="SQLite/pine_podcasts.db-wal" />
        <exclude domain="file" path="SQLite/pine_podcasts.db-shm" />
        <exclude domain="file" path="SQLite/pine_podcasts.db-journal" />
        <exclude domain="database" path="pine_podcasts.db" />
        <exclude domain="database" path="pine_podcasts.db-wal" />
        <exclude domain="database" path="pine_podcasts.db-shm" />
        <exclude domain="database" path="pine_podcasts.db-journal" />
        <exclude domain="sharedpref" path="SecureStore" />
        <exclude domain="sharedpref" path="SecureStore.xml" />
    </device-transfer>
</data-extraction-rules>
`;

const IOS_BACKUP_MARKER = '// [withCloudBackup]';

// Android 11+ (API 30+) package visibility queries for Lightning wallets & Obsidian export
const APP_QUERY_SCHEMES = [
  'lightning',
  'bitcoin',
  'zeusln',
  'phoenix',
  'breez',
  'alby',
  'walletofsatoshi',
  'strike',
  'primal',
  'bluewallet',
  'obsidian',
];
const SPEECH_RECOGNITION_ACTION = 'android.speech.RecognitionService';

function withAndroidCloudBackup(config) {
  config = withAndroidManifest(config, (modConfig) => {
    const mainApp = AndroidConfig.Manifest.getMainApplicationOrThrow(modConfig.modResults);
    mainApp.$['android:allowBackup'] = 'true';
    mainApp.$['android:fullBackupContent'] = '@xml/pine_backup_rules';
    mainApp.$['android:dataExtractionRules'] = '@xml/pine_data_extraction_rules';

    const manifest = modConfig.modResults.manifest;
    if (!Array.isArray(manifest.queries) || manifest.queries.length === 0) {
      manifest.queries = [{}];
    }
    const primaryQueries = manifest.queries[0];
    if (!Array.isArray(primaryQueries.intent)) {
      primaryQueries.intent = [];
    }

    const existingSchemes = new Set();
    let hasRecognitionServiceQuery = false;
    for (const q of manifest.queries) {
      for (const intent of q.intent || []) {
        const actions = intent.action || [];
        if (actions.some((a) => a && a.$ && a.$['android:name'] === SPEECH_RECOGNITION_ACTION)) {
          hasRecognitionServiceQuery = true;
        }
        const hasViewAction = actions.some(
          (a) => a && a.$ && a.$['android:name'] === 'android.intent.action.VIEW'
        );
        if (!hasViewAction) continue;
        for (const d of intent.data || []) {
          const scheme = d && d.$ && d.$['android:scheme'];
          if (typeof scheme === 'string' && scheme) {
            existingSchemes.add(scheme.toLowerCase());
          }
        }
      }
    }

    for (const scheme of APP_QUERY_SCHEMES) {
      if (existingSchemes.has(scheme)) continue;
      primaryQueries.intent.push({
        action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
        data: [{ $: { 'android:scheme': scheme } }],
      });
      existingSchemes.add(scheme);
    }

    if (!hasRecognitionServiceQuery) {
      primaryQueries.intent.push({
        action: [{ $: { 'android:name': SPEECH_RECOGNITION_ACTION } }],
      });
    }

    return modConfig;
  });

  config = withDangerousMod(config, [
    'android',
    async (modConfig) => {
      const xmlDir = path.join(
        modConfig.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'xml'
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, 'pine_backup_rules.xml'),
        FULL_BACKUP_RULES_XML,
        'utf8'
      );
      fs.writeFileSync(
        path.join(xmlDir, 'pine_data_extraction_rules.xml'),
        DATA_EXTRACTION_RULES_XML,
        'utf8'
      );
      return modConfig;
    },
  ]);

  return config;
}

function withIosCloudBackup(config) {
  // Spruce uses local UNUserNotificationCenter notifications & app icon badges only (no remote APNs server).
  // Strip the unused `aps-environment` entitlement injected by `expo-notifications` so wildcard & personal
  // Apple Developer provisioning profiles sign `com.spruceapp.player` cleanly without Push capability errors.
  config = withEntitlementsPlist(config, (modConfig) => {
    if (modConfig.modResults && 'aps-environment' in modConfig.modResults) {
      delete modConfig.modResults['aps-environment'];
    }
    return modConfig;
  });

  return withAppDelegate(config, (modConfig) => {
    const src = modConfig.modResults.contents;
    if (src.includes(IOS_BACKUP_MARKER)) {
      return modConfig;
    }

    if (modConfig.modResults.language === 'swift') {
      const launchReturn =
        '    return super.application(application, didFinishLaunchingWithOptions: launchOptions)';
      const callSnippet = [
        `    ${IOS_BACKUP_MARKER} Exclude downloaded media & Pear RocksDB store from iCloud Device Backup`,
        '    excludeLargeDirectoriesFromICloudBackup()',
        launchReturn,
      ].join('\n');

      const helperMethod = [
        '',
        '  private func excludeLargeDirectoriesFromICloudBackup() {',
        '    let fm = FileManager.default',
        '    guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first else { return }',
        '    for folder in ["pine_media", "pine_pear_store"] {',
        '      var dirUrl = docs.appendingPathComponent(folder, isDirectory: true)',
        '      if !fm.fileExists(atPath: dirUrl.path) {',
        '        try? fm.createDirectory(at: dirUrl, withIntermediateDirectories: true)',
        '      }',
        '      var values = URLResourceValues()',
        '      values.isExcludedFromBackup = true',
        '      try? dirUrl.setResourceValues(values)',
        '    }',
        '    // Exclude raw podcasts SQLite files so the 4 in-app Cloud Backup toggles strictly control backup scope',
        '    // (SQLite/pine_notes.db*, pine_notes/, and toggle-filtered pine_cloud_backup.json remain backed up).',
        '    let sqliteDir = docs.appendingPathComponent("SQLite", isDirectory: true)',
        '    for name in ["pine_podcasts.db", "pine_podcasts.db-wal", "pine_podcasts.db-shm", "pine_podcasts.db-journal"] {',
        '      var fileUrl = sqliteDir.appendingPathComponent(name, isDirectory: false)',
        '      if fm.fileExists(atPath: fileUrl.path) {',
        '        var values = URLResourceValues()',
        '        values.isExcludedFromBackup = true',
        '        try? fileUrl.setResourceValues(values)',
        '      }',
        '    }',
        '  }',
      ].join('\n');

      if (!src.includes(launchReturn)) {
        throw new Error(
          '[withCloudBackup] Could not locate didFinishLaunchingWithOptions return statement in AppDelegate.swift.'
        );
      }

      let updated = src.replace(launchReturn, callSnippet);
      if (!/^import Foundation\b/m.test(updated)) {
        updated = `import Foundation\n${updated}`;
      }
      // Insert private helper method strictly inside AppDelegate class (before ReactNativeDelegate)
      const classBoundary = '\n}\n\nclass ReactNativeDelegate';
      if (!updated.includes(classBoundary)) {
        throw new Error(
          '[withCloudBackup] Could not locate AppDelegate class boundary before ReactNativeDelegate in AppDelegate.swift.'
        );
      }
      updated = updated.replace(classBoundary, `${helperMethod}${classBoundary}`);
      modConfig.modResults.contents = updated;
    }

    return modConfig;
  });
}

function withCloudBackup(config) {
  config = withAndroidCloudBackup(config);
  config = withIosCloudBackup(config);
  return config;
}

module.exports = withCloudBackup;
