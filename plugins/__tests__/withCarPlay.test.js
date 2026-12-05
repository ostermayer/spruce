const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { injectCarPlayAppDelegate } = require('../withCarPlay');

// The SDK 58 template AppDelegate.swift before any config plugin edits it.
const SDK58_APP_DELEGATE = `import Foundation
internal import Expo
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

function appDelegateClassBody(src) {
  return src.slice(src.indexOf('class AppDelegate'), src.indexOf('class ReactNativeDelegate'));
}

describe('withCarPlay AppDelegate injection (NAT-05)', () => {
  it('boots the headless runtime and releases it when the phone window scene connects', () => {
    const out = injectCarPlayAppDelegate(SDK58_APP_DELEGATE);
    const body = appDelegateClassBody(out);
    assert.match(body, /registerCarPlayRuntimeBootstrap\(\)\n {4}return super\.application/);
    assert.match(body, /SpruceCarPlayEnsureRuntimeNotification/);
    assert.match(body, /forName: UIScene\.willConnectNotification/);
    assert.match(body, /guard note\.object is UIWindowScene else \{ return \}/);
    assert.match(body, /self\?\.carPlayHeadlessRootView = nil/);
  });

  it('is idempotent', () => {
    const once = injectCarPlayAppDelegate(SDK58_APP_DELEGATE);
    assert.equal(injectCarPlayAppDelegate(once), once);
    assert.equal(once.split('func registerCarPlayRuntimeBootstrap()').length - 1, 1);
    assert.equal(once.split('UIScene.willConnectNotification').length - 1, 1);
  });

  it('fails loudly when the template changes shape', () => {
    assert.throws(
      () => injectCarPlayAppDelegate(SDK58_APP_DELEGATE.replace('return super.application', 'return true //')),
      /didFinishLaunchingWithOptions/
    );
    assert.throws(
      () => injectCarPlayAppDelegate(SDK58_APP_DELEGATE.replace('class ReactNativeDelegate', 'final class RND')),
      /class boundary/
    );
  });
});
