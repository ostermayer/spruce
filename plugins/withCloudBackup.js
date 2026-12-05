/**
 * Expo Config Plugin: Native iOS iCloud Device Backup & Android Google Auto Backup.
 *
 * Configures OS-level lost-phone backup & restore (never hand-edit ios/ or android/).
 * Podcast data reaches the OS backup only through `pine_cloud_backup.json`, which the four
 * in-app Cloud Backup toggles filter; the podcasts database itself is excluded on both platforms.
 *  - Android:
 *      - Sets `android:allowBackup="true"`, `android:fullBackupContent="@xml/pine_backup_rules"`,
 *        and `android:dataExtractionRules="@xml/pine_data_extraction_rules"` (Android 12+ / API 31+).
 *      - Backs up the notes database (`files/SQLite/pine_notes.db*`), Obsidian notes
 *        (`files/pine_notes/`), `files/pine_cloud_backup.json`, the notes credit key, `databases/`,
 *        and shared prefs.
 *      - Excludes `pine_podcasts.db*` (files and databases domains) and the Keystore-bound
 *        `SecureStore` prefs. Downloaded media and the Pear store are not in the allowlist.
 *  - iOS:
 *      - Documents is in iCloud Device Backup by default, so the notes database, notes,
 *        `pine_cloud_backup.json` and the credit key are backed up.
 *      - An idempotent AppDelegate helper sets `isExcludedFromBackup` on `Documents/pine_media`,
 *        `Documents/pine_pear_store` and `Documents/SQLite/pine_podcasts.db*` at each launch,
 *        first creating zero-length podcasts-database placeholders so the database is excluded
 *        before SQLite writes it. `database.ts` flags the files again after every open.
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
const LAUNCH_RETURN =
  '    return super.application(application, didFinishLaunchingWithOptions: launchOptions)';
const APPDELEGATE_CLASS_BOUNDARY = '\n}\n\nclass ReactNativeDelegate';

const LAUNCH_CALL = [
  `    ${IOS_BACKUP_MARKER} Keep downloaded media, the Pear store and the podcasts database out of iCloud Device Backup`,
  '    configureICloudBackupExclusions()',
  LAUNCH_RETURN,
].join('\n');

// SQLite treats a zero-length file as absent and opens an existing file in place, so a flag set
// on a placeholder stays on the database SQLite later writes into it (checked against the SQLite
// that expo-sqlite bundles: first launch, checkpoint, crash recovery, reopen). SQLite recreates
// -wal/-shm only when it reopens the database after its last connection closed, and database.ts
// flags them again after every open (`excludePodcastDatabaseFromICloudBackup`).
// Only the podcasts database is excluded: SQLite/pine_notes.db* and pine_cloud_backup.json stay
// in the backup.
const HELPER_METHODS = [
  '',
  '  private func configureICloudBackupExclusions() {',
  '    guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }',
  '    for folder in ["pine_media", "pine_pear_store"] {',
  '      let dirUrl = docs.appendingPathComponent(folder, isDirectory: true)',
  '      try? FileManager.default.createDirectory(at: dirUrl, withIntermediateDirectories: true)',
  '      excludeFromICloudBackup(dirUrl)',
  '    }',
  '    let sqliteDir = docs.appendingPathComponent("SQLite", isDirectory: true)',
  '    createPodcastsDatabasePlaceholders(in: sqliteDir)',
  '    excludePodcastsDatabaseFromICloudBackup(in: sqliteDir)',
  '  }',
  '',
  '  // O_EXCL creates only a missing file: an existing database is never truncated.',
  '  private func createPodcastsDatabasePlaceholders(in sqliteDir: URL) {',
  '    try? FileManager.default.createDirectory(at: sqliteDir, withIntermediateDirectories: true)',
  '    for suffix in ["", "-wal", "-shm"] {',
  '      let path = sqliteDir.appendingPathComponent("pine_podcasts.db\\(suffix)").path',
  '      let fd = Darwin.open(path, O_WRONLY | O_CREAT | O_EXCL, 0o644)',
  '      if fd >= 0 { Darwin.close(fd) }',
  '    }',
  '  }',
  '',
  '  private func excludePodcastsDatabaseFromICloudBackup(in sqliteDir: URL) {',
  '    for suffix in ["", "-wal", "-shm", "-journal"] {',
  '      excludeFromICloudBackup(sqliteDir.appendingPathComponent("pine_podcasts.db\\(suffix)"))',
  '    }',
  '  }',
  '',
  '  // Fails, harmlessly, for a file SQLite has not created.',
  '  private func excludeFromICloudBackup(_ url: URL) {',
  '    var target = url',
  '    var values = URLResourceValues()',
  '    values.isExcludedFromBackup = true',
  '    try? target.setResourceValues(values)',
  '  }',
].join('\n');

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
    if (modConfig.modResults.language === 'swift') {
      modConfig.modResults.contents = injectCloudBackupAppDelegate(modConfig.modResults.contents);
    }
    return modConfig;
  });
}

/**
 * Adds the iCloud Device Backup exclusions to the SDK 58 Swift AppDelegate. Pure and idempotent:
 * a source that already carries the marker is returned unchanged.
 */
function injectCloudBackupAppDelegate(src) {
  if (src.includes(IOS_BACKUP_MARKER)) {
    return src;
  }
  if (!src.includes(LAUNCH_RETURN)) {
    throw new Error(
      '[withCloudBackup] Could not locate didFinishLaunchingWithOptions return statement in AppDelegate.swift.'
    );
  }
  if (!src.includes(APPDELEGATE_CLASS_BOUNDARY)) {
    throw new Error(
      '[withCloudBackup] Could not locate AppDelegate class boundary before ReactNativeDelegate in AppDelegate.swift.'
    );
  }
  const updated = src
    .replace(LAUNCH_RETURN, LAUNCH_CALL)
    .replace(APPDELEGATE_CLASS_BOUNDARY, `${HELPER_METHODS}${APPDELEGATE_CLASS_BOUNDARY}`);
  return /^import Foundation\b/m.test(updated) ? updated : `import Foundation\n${updated}`;
}

function withCloudBackup(config) {
  config = withAndroidCloudBackup(config);
  config = withIosCloudBackup(config);
  return config;
}

module.exports = withCloudBackup;
module.exports.injectCloudBackupAppDelegate = injectCloudBackupAppDelegate;
