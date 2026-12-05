/**
 * Expo Config Plugin: Apple CarPlay Audio (`CPTemplateApplicationScene`) for Spruce.
 *
 * Configures:
 *  1. `Info.plist`:
 *     - `UIApplicationSceneManifest.UIApplicationSupportsMultipleScenes = true`
 *     - `CPTemplateApplicationSceneSessionRoleApplication` -> `SpruceCarPlaySceneDelegate`
 *  2. `AppDelegate.swift`:
 *     - Observes `SpruceCarPlayEnsureRuntimeNotification` so cold-launching Spruce directly
 *       from a car's CarPlay head unit (while iPhone is locked) boots React Native headless
 *       without waiting for `SceneDelegate` to create a phone window.
 *     - Releases that headless surface when the phone window scene connects, so the app tree
 *       is never mounted twice.
 *  3. `Spruce.entitlements` (opt-in until Apple approves your CarPlay Audio request!):
 *     - Adds `com.apple.developer.carplay-audio = true` when either plugin option
 *       `enableEntitlement: true` OR env var `SPRUCE_ENABLE_CARPLAY_ENTITLEMENT=1` is set.
 *       Keeping it off by default allows physical-device builds to sign cleanly while waiting
 *       for Apple's CarPlay Audio entitlement approval (1–3 business days).
 */

const {
  withAppDelegate,
  withEntitlementsPlist,
  withInfoPlist,
} = require('@expo/config-plugins');

const CARPLAY_APPDELEGATE_MARKER = '// [withCarPlay]';
const LAUNCH_RETURN =
  '    return super.application(application, didFinishLaunchingWithOptions: launchOptions)';
const APPDELEGATE_CLASS_BOUNDARY = '\n}\n\nclass ReactNativeDelegate';

const HOOK_CALL = [
  `    ${CARPLAY_APPDELEGATE_MARKER} Observe CarPlay cold-start to boot RN runtime when phone window has not opened yet`,
  '    registerCarPlayRuntimeBootstrap()',
  LAUNCH_RETURN,
].join('\n');

// The headless surface mounts the whole app (RootLayout); the phone scene later starts its
// own surface on the same React host, so the helper releases the headless one at that point.
const HELPER_SNIPPET = [
  '',
  '  private var carPlayHeadlessRootView: UIView?',
  '',
  '  private func registerCarPlayRuntimeBootstrap() {',
  '    NotificationCenter.default.addObserver(',
  '      forName: Notification.Name("SpruceCarPlayEnsureRuntimeNotification"),',
  '      object: nil,',
  '      queue: .main',
  '    ) { [weak self] _ in',
  '      guard let self = self else { return }',
  '      // If the phone scene already created a window, React Native is already running.',
  '      if self.window != nil || self.carPlayHeadlessRootView != nil { return }',
  '      guard let factory = self.reactNativeFactory else { return }',
  '      self.carPlayHeadlessRootView = factory.rootViewFactory.view(',
  '        withModuleName: self.reactNativeFactoryModuleName,',
  '        initialProperties: nil,',
  '        launchOptions: nil',
  '      )',
  '    }',
  '    // The phone UI starts its own surface; releasing the headless view stops its surface',
  '    // (RCTSurfaceHostingView stops it in dealloc), so the app tree is never mounted twice.',
  '    NotificationCenter.default.addObserver(',
  '      forName: UIScene.willConnectNotification,',
  '      object: nil,',
  '      queue: .main',
  '    ) { [weak self] note in',
  '      guard note.object is UIWindowScene else { return }',
  '      self?.carPlayHeadlessRootView = nil',
  '    }',
  '  }',
].join('\n');

/**
 * Adds the CarPlay runtime bootstrap to the SDK 58 Swift AppDelegate. Pure and idempotent:
 * a source that already carries the marker is returned unchanged.
 */
function injectCarPlayAppDelegate(src) {
  if (src.includes(CARPLAY_APPDELEGATE_MARKER)) {
    return src;
  }
  if (!src.includes(LAUNCH_RETURN)) {
    throw new Error(
      '[withCarPlay] Could not locate didFinishLaunchingWithOptions return statement in AppDelegate.swift.'
    );
  }
  if (!src.includes(APPDELEGATE_CLASS_BOUNDARY)) {
    throw new Error(
      '[withCarPlay] Could not locate AppDelegate class boundary in AppDelegate.swift.'
    );
  }
  return src
    .replace(LAUNCH_RETURN, HOOK_CALL)
    .replace(APPDELEGATE_CLASS_BOUNDARY, `${HELPER_SNIPPET}${APPDELEGATE_CLASS_BOUNDARY}`);
}

function withCarPlay(config, props = {}) {
  const enableEntitlement =
    props.enableEntitlement === true ||
    process.env.SPRUCE_ENABLE_CARPLAY_ENTITLEMENT === '1';

  // 1. Register CPTemplateApplicationScene in Info.plist + enable multiple scenes
  config = withInfoPlist(config, (modConfig) => {
    const plist = modConfig.modResults;
    const manifest =
      plist.UIApplicationSceneManifest &&
      typeof plist.UIApplicationSceneManifest === 'object'
        ? plist.UIApplicationSceneManifest
        : {};

    manifest.UIApplicationSupportsMultipleScenes = true;

    const configs =
      manifest.UISceneConfigurations &&
      typeof manifest.UISceneConfigurations === 'object'
        ? manifest.UISceneConfigurations
        : {};

    const carPlayConfig = {
      UISceneClassName: 'CPTemplateApplicationScene',
      UISceneConfigurationName: 'CarPlay Configuration',
      UISceneDelegateClassName: 'SpruceCarPlaySceneDelegate',
    };

    const existingCarPlay = Array.isArray(
      configs.CPTemplateApplicationSceneSessionRoleApplication
    )
      ? configs.CPTemplateApplicationSceneSessionRoleApplication.filter(
          (item) =>
            item &&
            item.UISceneDelegateClassName !== 'SpruceCarPlaySceneDelegate' &&
            item.UISceneConfigurationName !== 'CarPlay Configuration'
        )
      : [];

    configs.CPTemplateApplicationSceneSessionRoleApplication = [
      carPlayConfig,
      ...existingCarPlay,
    ];

    manifest.UISceneConfigurations = configs;
    plist.UIApplicationSceneManifest = manifest;
    return modConfig;
  });

  // 2. Gate com.apple.developer.carplay-audio entitlement behind approval flag
  config = withEntitlementsPlist(config, (modConfig) => {
    if (enableEntitlement) {
      modConfig.modResults['com.apple.developer.carplay-audio'] = true;
    } else if ('com.apple.developer.carplay-audio' in modConfig.modResults) {
      delete modConfig.modResults['com.apple.developer.carplay-audio'];
    }
    return modConfig;
  });

  // 3. Inject headless RN runtime bootstrap for CarPlay cold-start while phone is locked
  config = withAppDelegate(config, (modConfig) => {
    if (modConfig.modResults.language !== 'swift') {
      return modConfig;
    }
    modConfig.modResults.contents = injectCarPlayAppDelegate(modConfig.modResults.contents);
    return modConfig;
  });

  return config;
}

module.exports = withCarPlay;
module.exports.injectCarPlayAppDelegate = injectCarPlayAppDelegate;
