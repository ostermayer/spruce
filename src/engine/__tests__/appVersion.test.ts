import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { appVersionLabel } from '../utils/appVersion';

const config = { version: '1.0.4', ios: { buildNumber: '2' }, android: { versionCode: 12 } };

describe('appVersionLabel', () => {
  it('uses installed versions and builds even when both config versions disagree', () => {
    const bundled = {
      ...config,
      ios: { ...config.ios, version: '1.0.5' },
      android: { ...config.android, version: '1.0.6' },
    };
    assert.equal(appVersionLabel(bundled, 'ios', { version: '1.1', build: '3.2' }), '1.1 (3.2)');
    assert.equal(appVersionLabel(bundled, 'android', { version: '1.2', build: '23' }), '1.2 (23)');
    assert.equal(appVersionLabel(null, 'ios', { version: ' 1.1 ', build: ' 3 ' }), '1.1 (3)');
  });

  it('falls back separately for a missing native version or build', () => {
    assert.equal(appVersionLabel(config, 'ios', { version: null, build: '4' }), '1.0.4 (4)');
    assert.equal(appVersionLabel(config, 'android', { version: '1.1', build: null }), '1.1 (12)');
    assert.equal(appVersionLabel(null, 'android', { version: null, build: '4' }), 'unknown');
  });

  it('prefers the matching platform override when native values are null or blank', () => {
    const overrides = {
      ...config,
      ios: { ...config.ios, version: ' 1.0.5 ' },
      android: { ...config.android, version: '1.0.6' },
    };
    assert.equal(appVersionLabel(overrides, 'ios', { version: '  ', build: '' }), '1.0.5 (2)');
    assert.equal(appVersionLabel(overrides, 'android', { version: null, build: null }), '1.0.6 (12)');
    assert.equal(appVersionLabel({ ...config, ios: { version: ' ' } }, 'ios'), '1.0.4');
    assert.equal(appVersionLabel(overrides, 'web'), '1.0.4');
  });

  it('accepts only a positive integer string for the installed Android build', () => {
    for (const build of ['', ' ', '0', '-1', '1.5', '1e3', '0x10', '12b', 'NaN', 'Infinity']) {
      assert.equal(appVersionLabel(config, 'android', { version: '1.1', build }), '1.1 (12)', build);
    }
    assert.equal(appVersionLabel(null, 'android', { version: '1.1', build: 'bad' }), '1.1');
    assert.equal(appVersionLabel(config, 'android', { version: '1.1', build: ' 24 ' }), '1.1 (24)');
  });

  it('uses the iOS build number on iOS', () => {
    assert.equal(appVersionLabel(config, 'ios'), '1.0.4 (2)');
  });

  it('uses the Android version code on Android', () => {
    assert.equal(appVersionLabel(config, 'android'), '1.0.4 (12)');
  });

  it('omits a missing build even when the other platform has one', () => {
    assert.equal(appVersionLabel({ ...config, ios: undefined }, 'ios'), '1.0.4');
    assert.equal(appVersionLabel({ ...config, android: {} }, 'android'), '1.0.4');
  });

  it('shows only the version on other platforms', () => {
    assert.equal(appVersionLabel(config, 'web'), '1.0.4');
  });

  it('shows unknown when the config or version is missing or blank', () => {
    assert.equal(appVersionLabel(null, 'android'), 'unknown');
    assert.equal(appVersionLabel(undefined, 'ios'), 'unknown');
    for (const version of [undefined, '', '  ']) {
      assert.equal(appVersionLabel({ ...config, version }, 'ios'), 'unknown');
    }
  });

  it('trims the version and iOS build and omits an empty build', () => {
    const version = ' 1.0.4 ';
    assert.equal(appVersionLabel({ version, ios: { buildNumber: ' 2.1 ' } }, 'ios'), '1.0.4 (2.1)');
    assert.equal(appVersionLabel({ version, ios: { buildNumber: '  ' } }, 'ios'), '1.0.4');
  });

  it('omits zero, negative, fractional and non-finite Android codes', () => {
    for (const versionCode of [0, -1, 1.5, Number.NaN, Infinity]) {
      assert.equal(appVersionLabel({ ...config, android: { versionCode } }, 'android'), '1.0.4');
    }
  });
});
