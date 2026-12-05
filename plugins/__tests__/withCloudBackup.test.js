const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { injectCloudBackupAppDelegate } = require('../withCloudBackup');

// The SDK 58 template AppDelegate.swift (`expo/template.tgz`) before any config plugin edits it.
const SDK58_APP_DELEGATE = `internal import Expo
import React
import ReactAppDependencyProvider

@main
class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {
  var window: UIWindow?

  var reactNativeDelegate: ExpoReactNativeFactoryDelegate?
  var reactNativeFactory: RCTReactNativeFactory?

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory

    // The window is created and React Native is started by \`SceneDelegate\` under the
    // scene-based life cycle (required by the iOS 27 SDK).
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}

class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {
  // Extension point for config-plugins

  override func sourceURL(for bridge: RCTBridge) -> URL? {
    // needed to return the correct URL for expo-dev-client.
    bridge.bundleURL ?? bundleURL()
  }
}
`;

const INJECTED = injectCloudBackupAppDelegate(SDK58_APP_DELEGATE);

function appDelegateClassBody(src) {
  return src.slice(src.indexOf('class AppDelegate'), src.indexOf('class ReactNativeDelegate'));
}

/** The code of one injected Swift method, without comments. */
function swiftMethod(name) {
  const start = INJECTED.indexOf(`func ${name}(`);
  assert.ok(start >= 0, `missing func ${name}`);
  return INJECTED.slice(start, INJECTED.indexOf('\n  }\n', start)).replace(/\/\/.*$/gm, '');
}

describe('withCloudBackup AppDelegate injection (R4-B3)', () => {
  it('configures the exclusions at launch, inside the AppDelegate class', () => {
    const body = appDelegateClassBody(INJECTED);
    assert.match(body, /configureICloudBackupExclusions\(\)\n {4}return super\.application/);
    assert.match(body, /private func configureICloudBackupExclusions\(\)/);
    assert.match(INJECTED, /^import Foundation\n/);
  });

  it('creates zero-length podcasts-database placeholders before it flags them', () => {
    const launch = swiftMethod('configureICloudBackupExclusions');
    const created = launch.indexOf('createPodcastsDatabasePlaceholders(in: sqliteDir)');
    assert.ok(created >= 0);
    assert.ok(created < launch.indexOf('excludePodcastsDatabaseFromICloudBackup(in: sqliteDir)'));
    const placeholders = swiftMethod('createPodcastsDatabasePlaceholders');
    assert.match(placeholders, /for suffix in \["", "-wal", "-shm"\]/);
    assert.match(placeholders, /"pine_podcasts\.db\\\(suffix\)"/);
  });

  it('never truncates an existing database file', () => {
    const placeholders = swiftMethod('createPodcastsDatabasePlaceholders');
    assert.match(placeholders, /Darwin\.open\(path, O_WRONLY \| O_CREAT \| O_EXCL, 0o644\)/);
    assert.doesNotMatch(placeholders, /O_TRUNC|createFile|write\(/);
  });

  it('flags every podcasts-database file, including a rollback journal', () => {
    const exclude = swiftMethod('excludePodcastsDatabaseFromICloudBackup');
    assert.match(exclude, /for suffix in \["", "-wal", "-shm", "-journal"\]/);
    assert.match(exclude, /excludeFromICloudBackup\(sqliteDir\.appendingPathComponent\("pine_podcasts\.db\\\(suffix\)"\)\)/);
  });

  it('keeps the notes database and the Cloud Backup snapshot in the backup', () => {
    const code = ['configureICloudBackupExclusions', 'createPodcastsDatabasePlaceholders', 'excludePodcastsDatabaseFromICloudBackup']
      .map(swiftMethod)
      .join('\n');
    assert.doesNotMatch(code, /pine_notes|pine_cloud_backup/);
    assert.doesNotMatch(code, /excludeFromICloudBackup\((sqliteDir|docs)\)/, 'never the whole SQLite or Documents folder');
    assert.match(code, /for folder in \["pine_media", "pine_pear_store"\]/);
  });

  it('is idempotent', () => {
    assert.equal(injectCloudBackupAppDelegate(INJECTED), INJECTED);
    assert.equal(INJECTED.split('func configureICloudBackupExclusions()').length - 1, 1);
    assert.equal(INJECTED.split('import Foundation').length - 1, 1);
  });

  it('fails loudly when the template changes shape', () => {
    assert.throws(
      () => injectCloudBackupAppDelegate(SDK58_APP_DELEGATE.replace('return super.application', 'return true //')),
      /didFinishLaunchingWithOptions/
    );
    assert.throws(
      () => injectCloudBackupAppDelegate(SDK58_APP_DELEGATE.replace('class ReactNativeDelegate', 'final class RND')),
      /class boundary/
    );
  });
});
