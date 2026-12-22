const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  AndroidConfig,
  compileModsAsync,
} = require('@expo/config-plugins');
const {
  withAndroidManifestUpdate,
} = require('expo-alternate-app-icons/plugin/build/android/withAndroidManifestUpdate');
const withAppIconAliases = require('../withAppIconAliases');
const {
  isLauncherIntentFilter,
  stripAppIconAliasIntentFilters,
} = withAppIconAliases;

const REPO_ROOT = path.resolve(__dirname, '../..');

const SPRUCE_OPML_INTENT_FILTER = {
  action: 'VIEW',
  category: ['DEFAULT', 'BROWSABLE'],
  data: [
    { mimeType: 'text/x-opml' },
    { mimeType: 'text/xml' },
    { mimeType: 'application/xml' },
    { pathPattern: '.*\\.opml' },
  ],
};

function makeBaseConfig() {
  return {
    name: 'Spruce',
    slug: 'spruce',
    scheme: ['spruce', 'pine'],
    android: {
      package: 'com.spruceapp.player',
      intentFilters: [SPRUCE_OPML_INTENT_FILTER],
    },
  };
}

function collectDataAttr(intentFilters, attr) {
  return (intentFilters || []).flatMap((filter) =>
    (filter.data || [])
      .map((datum) => datum?.$?.[attr])
      .filter((value) => typeof value === 'string')
  );
}

describe('withAppIconAliases Android manifest plugin (Review Focus 2)', () => {
  it('keeps OPML and spruce/pine filters on MainActivity only and leaves only MAIN/LAUNCHER on every alias in real prebuild order', async () => {
    const alternateNames = ['ClassicMidnight', 'NightSkyEmber', 'RetroAurora'];

    // Real Expo prebuild order (see @expo/prebuild-config/build/getPrebuildConfig.js):
    // 1. User app.json plugins run first: expo-alternate-app-icons, then withAppIconAliases.
    // 2. Built-in Android plugins wrap after: withAndroidIntentFilters, then withScheme.
    let config = makeBaseConfig();
    config = withAndroidManifestUpdate(config, alternateNames);
    config = withAppIconAliases(config);
    config = AndroidConfig.IntentFilters.withAndroidIntentFilters(config);
    config = AndroidConfig.Scheme.withScheme(config);

    const compiled = await compileModsAsync(config, {
      // Use a clean fixture root even if the developer has a prebuilt android/.
      projectRoot: __dirname,
      platforms: ['android'],
      introspect: true,
    });

    const manifest = compiled._internal.modResults.android.manifest;
    const mainApp = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(manifest);

    // MainActivity keeps no launcher filter, exactly one OPML filter, and one spruce/pine scheme filter.
    const mainFilters = mainActivity['intent-filter'] || [];
    assert.equal(mainFilters.filter(isLauncherIntentFilter).length, 0);

    // PackageManager prefers MAIN/INFO over MAIN/LAUNCHER for notification taps.
    const home = manifest.manifest.queries.flatMap(q => q.intent || []).filter(i =>
      i.category?.some(c => c.$['android:name'] === 'android.intent.category.HOME'));
    assert.equal(home.length, 1);
    const info = mainFilters.filter(f =>
      f.category?.some(c => c.$['android:name'] === 'android.intent.category.INFO'));
    assert.equal(info.length, 1);
    assert.deepEqual(info[0].action, [{ $: { 'android:name': 'android.intent.action.MAIN' } }]);

    const opmlFilters = mainFilters.filter((f) =>
      collectDataAttr([f], 'android:mimeType').includes('text/x-opml')
    );
    assert.equal(opmlFilters.length, 1, 'MainActivity should have exactly one OPML intent filter');
    assert.deepEqual(collectDataAttr(opmlFilters, 'android:mimeType'), [
      'text/x-opml',
      'text/xml',
      'application/xml',
    ]);
    assert.deepEqual(collectDataAttr(opmlFilters, 'android:pathPattern'), ['.*\\.opml']);

    const schemeFilters = mainFilters.filter((f) =>
      collectDataAttr([f], 'android:scheme').includes('spruce')
    );
    assert.equal(schemeFilters.length, 1, 'MainActivity should have exactly one spruce/pine scheme filter');
    const schemes = collectDataAttr(schemeFilters, 'android:scheme');
    assert.ok(schemes.includes('spruce'));
    assert.ok(schemes.includes('pine'));

    // Every activity-alias (.MainActivityDefault + alternates) keeps ONLY MAIN + LAUNCHER.
    const aliases = mainApp['activity-alias'];
    assert.equal(aliases.length, 1 + alternateNames.length);
    assert.deepEqual(
      aliases.map((a) => a.$['android:name']),
      [
        '.MainActivityDefault',
        '.MainActivityClassicMidnight',
        '.MainActivityNightSkyEmber',
        '.MainActivityRetroAurora',
      ]
    );
    assert.equal(aliases[0].$['android:enabled'], 'true');
    assert.equal(aliases[0].$['android:icon'], undefined);
    assert.equal(aliases[0].$['android:roundIcon'], undefined);

    for (const alias of aliases) {
      const aliasName = alias.$['android:name'];
      const filters = alias['intent-filter'];
      assert.equal(
        filters.length,
        1,
        `${aliasName} should have exactly 1 intent-filter, got ${filters.length}`
      );
      assert.equal(
        isLauncherIntentFilter(filters[0]),
        true,
        `${aliasName} should keep only MAIN/LAUNCHER`
      );
      assert.deepEqual(collectDataAttr(filters, 'android:mimeType'), []);
      assert.deepEqual(collectDataAttr(filters, 'android:scheme'), []);
      if (aliasName !== '.MainActivityDefault') {
        assert.match(alias.$['android:icon'], /^@mipmap\/ic_launcher_[a-z0-9_]+$/);
        assert.equal(alias.$['android:roundIcon'], alias.$['android:icon']);
      }
    }

    // Across the entire manifest (activities + aliases), OPML and spruce/pine appear once each.
    const allComponents = [...(mainApp.activity || []), ...(mainApp['activity-alias'] || [])];
    const allFilters = allComponents.flatMap((c) => c['intent-filter'] || []);
    assert.equal(
      allFilters.filter((f) => collectDataAttr([f], 'android:mimeType').includes('text/x-opml')).length,
      1
    );
    assert.equal(
      allFilters.filter((f) => collectDataAttr([f], 'android:scheme').includes('spruce')).length,
      1
    );
    assert.equal(
      allFilters.filter((f) => collectDataAttr([f], 'android:scheme').includes('pine')).length,
      1
    );
  });

  it('also strips non-launcher filters when built-in plugins are applied before user plugins and is idempotent', async () => {
    let config = makeBaseConfig();
    config = AndroidConfig.IntentFilters.withAndroidIntentFilters(config);
    config = AndroidConfig.Scheme.withScheme(config);
    config = withAndroidManifestUpdate(config, ['WinterSnow']);
    config = withAppIconAliases(config);

    const compiled = await compileModsAsync(config, {
      // Use a clean fixture root even if the developer has a prebuilt android/.
      projectRoot: __dirname,
      platforms: ['android'],
      introspect: true,
    });
    const manifest = compiled._internal.modResults.android.manifest;
    const snapshot = JSON.stringify(manifest);

    // Running stripAppIconAliasIntentFilters a second time changes nothing.
    stripAppIconAliasIntentFilters(manifest);
    assert.equal(JSON.stringify(manifest), snapshot);
  });

  it('strips unexpected VIEW/scheme filters added directly onto an alias while preserving unrelated non-MainActivity aliases', () => {
    const manifest = {
      manifest: {
        application: [
          {
            $: { 'android:name': '.MainApplication' },
            activity: [
              {
                $: { 'android:name': '.MainActivity', 'android:launchMode': 'singleTask' },
                'intent-filter': [
                  {
                    action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
                    category: [
                      { $: { 'android:name': 'android.intent.category.DEFAULT' } },
                      { $: { 'android:name': 'android.intent.category.BROWSABLE' } },
                    ],
                    data: [{ $: { 'android:scheme': 'spruce' } }],
                  },
                ],
              },
            ],
            'activity-alias': [
              {
                $: {
                  'android:name': '.MainActivityDefault',
                  'android:enabled': 'true',
                  'android:targetActivity': '.MainActivity',
                },
                'intent-filter': [
                  {
                    action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                    category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
                  },
                  {
                    action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
                    category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
                    data: [{ $: { 'android:scheme': 'spruce' } }],
                  },
                ],
              },
              {
                $: {
                  'android:name': '.MainActivityPixelOcean',
                  'android:enabled': 'false',
                  'android:icon': '@mipmap/ic_launcher_pixel_ocean',
                  'android:targetActivity': '.MainActivity',
                },
                'intent-filter': [
                  {
                    action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                    category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
                  },
                  {
                    action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
                    data: [{ $: { 'android:mimeType': 'text/x-opml' } }],
                  },
                ],
              },
            ],
          },
        ],
      },
    };

    stripAppIconAliasIntentFilters(manifest);
    const [defaultAlias, pixelAlias] = manifest.manifest.application[0]['activity-alias'];
    assert.equal(defaultAlias['intent-filter'].length, 1);
    assert.equal(isLauncherIntentFilter(defaultAlias['intent-filter'][0]), true);
    assert.equal(defaultAlias.$['android:roundIcon'], undefined);
    assert.equal(pixelAlias['intent-filter'].length, 1);
    assert.equal(isLauncherIntentFilter(pixelAlias['intent-filter'][0]), true);
    assert.equal(pixelAlias.$['android:roundIcon'], '@mipmap/ic_launcher_pixel_ocean');
  });

  it('fails loudly when the manifest shape or alias invariants break', () => {
    const validManifest = () => ({
      manifest: {
        application: [
          {
            $: { 'android:name': '.MainApplication' },
            activity: [{ $: { 'android:name': '.MainActivity' }, 'intent-filter': [] }],
            'activity-alias': [
              {
                $: {
                  'android:name': '.MainActivityDefault',
                  'android:enabled': 'true',
                  'android:targetActivity': '.MainActivity',
                },
                'intent-filter': [
                  {
                    action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                    category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
                  },
                ],
              },
              {
                $: {
                  'android:name': '.MainActivityNightSkyEmber',
                  'android:enabled': 'false',
                  'android:icon': '@mipmap/ic_launcher_night_sky_ember',
                  'android:targetActivity': '.MainActivity',
                },
                'intent-filter': [
                  {
                    action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                    category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    // Missing activity-alias list entirely
    const noAliases = validManifest();
    delete noAliases.manifest.application[0]['activity-alias'];
    assert.throws(() => stripAppIconAliasIntentFilters(noAliases), /activity-alias/);

    // Missing .MainActivityDefault
    const noDefault = validManifest();
    noDefault.manifest.application[0]['activity-alias'].shift();
    assert.throws(() => stripAppIconAliasIntentFilters(noDefault), /MainActivityDefault/);

    // Alias missing MAIN/LAUNCHER filter
    const noLauncher = validManifest();
    noLauncher.manifest.application[0]['activity-alias'][1]['intent-filter'] = [
      { action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }] },
    ];
    assert.throws(() => stripAppIconAliasIntentFilters(noLauncher), /MAIN\/LAUNCHER/);

    // Alternate alias missing android:icon
    const noIcon = validManifest();
    delete noIcon.manifest.application[0]['activity-alias'][1].$['android:icon'];
    assert.throws(() => stripAppIconAliasIntentFilters(noIcon), /android:icon/);

    // MainActivity still has MAIN/LAUNCHER (would duplicate launcher icons)
    const dupLauncher = validManifest();
    dupLauncher.manifest.application[0].activity[0]['intent-filter'] = [
      {
        action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
        category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
      },
    ];
    assert.throws(() => stripAppIconAliasIntentFilters(dupLauncher), /MainActivity/);
  });

  it('is registered in app.json immediately after expo-alternate-app-icons with all 29 alternates', () => {
    const appJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'app.json'), 'utf8'));
    const plugins = appJson.expo.plugins;
    const altIndex = plugins.findIndex(
      (entry) => Array.isArray(entry) && entry[0] === 'expo-alternate-app-icons'
    );
    const aliasIndex = plugins.findIndex(
      (entry) => entry === './plugins/withAppIconAliases' || (Array.isArray(entry) && entry[0] === './plugins/withAppIconAliases')
    );

    assert.ok(altIndex >= 0, 'app.json must include expo-alternate-app-icons');
    assert.equal(
      aliasIndex,
      altIndex + 1,
      './plugins/withAppIconAliases must appear immediately after expo-alternate-app-icons'
    );
    const entries = plugins[altIndex][1];
    assert.equal(entries.length, 29, 'expo-alternate-app-icons must declare all 29 alternate icons');
  });
});
