import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { appVersionLabel } from '../utils/appVersion';

const config = { version: '1.0.4', ios: { buildNumber: '2' }, android: { versionCode: 12 } };

describe('appVersionLabel', () => {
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
