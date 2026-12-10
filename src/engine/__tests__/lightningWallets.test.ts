import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  buildWalletDeepLink,
  EXTRA_QUERY_SCHEMES,
  LIGHTNING_QUERY_SCHEMES,
  LIGHTNING_WALLETS,
} from '../v4v/value4value';

const nodeRequire = createRequire(__filename);

interface WithCloudBackupPlugin {
  MAX_IOS_QUERY_SCHEMES: number;
  getIosQuerySchemes: () => string[];
  getAndroidQuerySchemes: () => string[];
  getAndroidWalletPackages: () => string[];
}

const withCloudBackup = nodeRequire(
  path.resolve(__dirname, '../../../plugins/withCloudBackup.js')
) as WithCloudBackupPlugin;

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SAMPLE_INVOICE = 'lnbc10u1p3examp2e023456789acdefghjklmnpqrstuvwxyz';

describe('lightningWallets.json (single wallet list)', () => {
  it('phoenix builds phoenix:lightning:<invoice>', () => {
    assert.equal(
      buildWalletDeepLink('phoenix', SAMPLE_INVOICE),
      `phoenix:lightning:${SAMPLE_INVOICE}`
    );
  });

  it('muun, glow and blink build their documented links', () => {
    assert.equal(buildWalletDeepLink('muun', SAMPLE_INVOICE), `muun:${SAMPLE_INVOICE}`);
    assert.equal(buildWalletDeepLink('glow', SAMPLE_INVOICE), `glow:${SAMPLE_INVOICE}`);
    assert.equal(buildWalletDeepLink('blink', SAMPLE_INVOICE), `blink://${SAMPLE_INVOICE}`);
  });

  it('keeps default, Wallet of Satoshi, Strike, Zeus (keysend), Alby Go and BlueWallet', () => {
    assert.equal(LIGHTNING_WALLETS[0].id, 'default');
    assert.equal(LIGHTNING_WALLETS[0].scheme, 'lightning');
    assert.equal(LIGHTNING_WALLETS[0].supportsKeysendDeepLink, true);

    assert.equal(
      buildWalletDeepLink('walletofsatoshi', SAMPLE_INVOICE),
      `walletofsatoshi:lightning:${SAMPLE_INVOICE}`
    );
    assert.equal(
      buildWalletDeepLink('strike', SAMPLE_INVOICE),
      `strike:lightning:${SAMPLE_INVOICE}`
    );
    assert.equal(
      buildWalletDeepLink('zeusln', SAMPLE_INVOICE),
      `zeusln:lightning:${SAMPLE_INVOICE}`
    );
    const zeus = LIGHTNING_WALLETS.find((w) => w.id === 'zeusln');
    assert.equal(zeus?.supportsKeysendDeepLink, true);

    assert.equal(buildWalletDeepLink('alby', SAMPLE_INVOICE), `alby:lightning:${SAMPLE_INVOICE}`);
    assert.equal(
      buildWalletDeepLink('bluewallet', SAMPLE_INVOICE),
      `bluewallet:lightning:${SAMPLE_INVOICE}`
    );
  });

  it('primal and breez are gone', () => {
    const ids = new Set(LIGHTNING_WALLETS.map((w) => w.id));
    const schemes = new Set(LIGHTNING_QUERY_SCHEMES);
    assert.equal(ids.has('primal'), false);
    assert.equal(ids.has('breez'), false);
    assert.equal(schemes.has('primal'), false);
    assert.equal(schemes.has('breez'), false);
    assert.equal(schemes.has(['obs', 'idian'].join('')), false);
    assert.throws(() => buildWalletDeepLink('primal', SAMPLE_INVOICE), /Unsupported wallet/);
    assert.throws(() => buildWalletDeepLink('breez', SAMPLE_INVOICE), /Unsupported wallet/);
  });

  it('iOS query schemes are unique and at most 25', () => {
    const iosSchemes = withCloudBackup.getIosQuerySchemes();
    assert.equal(iosSchemes.length, new Set(iosSchemes).size);
    assert.ok(iosSchemes.length > 0);
    assert.ok(iosSchemes.length <= 25, `expected <= 25 schemes, got ${iosSchemes.length}`);
    assert.equal(withCloudBackup.MAX_IOS_QUERY_SCHEMES, 25);
  });

  it('the plugin and the app read the same list', () => {
    const pluginIosSchemes = withCloudBackup.getIosQuerySchemes();
    const pluginAndroidSchemes = withCloudBackup.getAndroidQuerySchemes();
    const pluginAndroidPackages = withCloudBackup.getAndroidWalletPackages();

    assert.deepEqual(pluginIosSchemes, [...LIGHTNING_QUERY_SCHEMES]);
    assert.deepEqual(pluginAndroidSchemes, [...LIGHTNING_QUERY_SCHEMES]);

    const appAndroidPackages = LIGHTNING_WALLETS.map((w) => w.androidPackage).filter(
      (pkg): pkg is string => typeof pkg === 'string' && pkg.length > 0
    );
    assert.deepEqual(pluginAndroidPackages, appAndroidPackages);

    for (const wallet of LIGHTNING_WALLETS) {
      assert.ok(wallet.invoiceUrl.includes('{invoice}'), `${wallet.id} missing {invoice}`);
      assert.ok(
        wallet.verified === 'source' || wallet.verified === 'device-test',
        `${wallet.id} invalid verified value`
      );
      assert.ok(pluginIosSchemes.includes(wallet.scheme), `${wallet.scheme} missing from iOS list`);
    }
    for (const extra of EXTRA_QUERY_SCHEMES) {
      assert.ok(pluginIosSchemes.includes(extra), `${extra} missing from iOS list`);
    }
  });

  it('app.json does not carry a hand-written LSApplicationQueriesSchemes list', () => {
    const appJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'app.json'), 'utf8')
    ) as { expo?: { ios?: { infoPlist?: Record<string, unknown> } } };
    assert.equal('LSApplicationQueriesSchemes' in (appJson.expo?.ios?.infoPlist ?? {}), false);
  });
});
