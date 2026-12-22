/**
 * Expo Config Plugin: Keep Android intent filters (OPML "Open with" and spruce:// / pine://
 * deep links) on MainActivity alone while every expo-alternate-app-icons activity-alias keeps
 * only its MAIN + LAUNCHER filter.
 *
 * Must be listed immediately after `expo-alternate-app-icons` in `app.json`.
 *
 * Why `withBaseMod` instead of `withAndroidManifest`:
 * `@expo/config-plugins`'s `withMod` runs its action BEFORE `nextMod`, so a plugin listed
 * after `expo-alternate-app-icons` would otherwise execute BEFORE `withAndroidManifestUpdate`
 * creates the `activity-alias` entries. Calling `await nextMod(...)` first guarantees we
 * strip non-launcher filters after `expo-alternate-app-icons` and Expo's built-in intent
 * filter / scheme mods have populated the manifest.
 */

const { AndroidConfig, withBaseMod } = require('@expo/config-plugins');

const ACTION_MAIN = 'android.intent.action.MAIN';
const CATEGORY_LAUNCHER = 'android.intent.category.LAUNCHER';
const DEFAULT_ALIAS_NAME = '.MainActivityDefault';

/**
 * True iff `intentFilter` is a pure MAIN + LAUNCHER intent-filter with no `<data>` elements.
 */
function isLauncherIntentFilter(intentFilter) {
  if (!intentFilter || typeof intentFilter !== 'object') return false;
  const actions = Array.isArray(intentFilter.action) ? intentFilter.action : [];
  const categories = Array.isArray(intentFilter.category) ? intentFilter.category : [];
  const data = Array.isArray(intentFilter.data) ? intentFilter.data : [];
  const onlyMain =
    actions.length === 1 && actions[0]?.$?.['android:name'] === ACTION_MAIN;
  const onlyLauncher =
    categories.length === 1 && categories[0]?.$?.['android:name'] === CATEGORY_LAUNCHER;
  return onlyMain && onlyLauncher && data.length === 0;
}

function hasMainAndLauncher(intentFilter) {
  if (!intentFilter || typeof intentFilter !== 'object') return false;
  const actions = Array.isArray(intentFilter.action) ? intentFilter.action : [];
  const categories = Array.isArray(intentFilter.category) ? intentFilter.category : [];
  const hasMain = actions.some((a) => a?.$?.['android:name'] === ACTION_MAIN);
  const hasLauncher = categories.some((c) => c?.$?.['android:name'] === CATEGORY_LAUNCHER);
  return hasMain && hasLauncher;
}

/**
 * Strips all non-launcher intent-filters from every `expo-alternate-app-icons` activity-alias
 * (`.MainActivityDefault` and `.MainActivity<IconName>`), failing loudly if the expected
 * manifest structure has changed. Idempotent.
 */
function stripAppIconAliasIntentFilters(androidManifest) {
  // Allow the badge dispatcher to identify the active launcher on Android 11+.
  const queries = androidManifest.manifest.queries ??= [];
  const home = 'android.intent.category.HOME';
  if (!queries.some(q => q.intent?.some(i => i.category?.some(c => c.$?.['android:name'] === home)))) {
    if (!queries.length) queries.push({});
    (queries[0].intent ??= []).push({
      action: [{ $: { 'android:name': ACTION_MAIN } }],
      category: [{ $: { 'android:name': home } }],
    });
  }
  const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(androidManifest);
  const mainActivityName = mainActivity?.$?.['android:name'] || '.MainActivity';

  const mainFilters = Array.isArray(mainActivity['intent-filter'])
    ? mainActivity['intent-filter']
    : [];
  if (mainFilters.some(hasMainAndLauncher)) {
    throw new Error(
      '[withAppIconAliases] MainActivity still carries a MAIN/LAUNCHER intent-filter; expected expo-alternate-app-icons to move launcher filters to activity-alias entries.'
    );
  }

  // PackageManager.getLaunchIntentForPackage prefers MAIN/INFO. Existing
  // playback and other notification intents then survive every alias change.
  const info = 'android.intent.category.INFO';
  if (!mainFilters.some(filter => filter.category?.some(c => c.$?.['android:name'] === info))) {
    mainActivity['intent-filter'] = [...mainFilters, {
      action: [{ $: { 'android:name': ACTION_MAIN } }],
      category: [{ $: { 'android:name': info } }],
    }];
  }

  const aliases = mainApplication['activity-alias'];
  if (!Array.isArray(aliases) || aliases.length === 0) {
    throw new Error(
      '[withAppIconAliases] Expected activity-alias entries from expo-alternate-app-icons in AndroidManifest.xml.'
    );
  }

  const appIconAliases = aliases.filter((alias) => {
    const name = alias?.$?.['android:name'];
    const target = alias?.$?.['android:targetActivity'];
    return (
      typeof name === 'string' &&
      name.startsWith('.MainActivity') &&
      (target === '.MainActivity' || target === mainActivityName)
    );
  });

  if (appIconAliases.length < 2) {
    throw new Error(
      `[withAppIconAliases] Expected .MainActivityDefault plus at least one alternate activity-alias targeting ${mainActivityName}, found ${appIconAliases.length}.`
    );
  }

  if (!appIconAliases.some((alias) => alias.$['android:name'] === DEFAULT_ALIAS_NAME)) {
    throw new Error(
      `[withAppIconAliases] Missing ${DEFAULT_ALIAS_NAME} activity-alias in AndroidManifest.xml.`
    );
  }

  for (const alias of appIconAliases) {
    const aliasName = alias.$['android:name'];
    const filters = alias['intent-filter'];
    if (!Array.isArray(filters)) {
      throw new Error(
        `[withAppIconAliases] Activity alias "${aliasName}" is missing intent-filter array.`
      );
    }
    const launcherFilters = filters.filter(isLauncherIntentFilter);
    if (launcherFilters.length !== 1) {
      throw new Error(
        `[withAppIconAliases] Activity alias "${aliasName}" expected exactly 1 MAIN/LAUNCHER intent-filter, found ${launcherFilters.length}.`
      );
    }
    alias['intent-filter'] = launcherFilters;

    // Prevent config_useRoundIcon Pixel/AOSP launchers from falling back to
    // <application android:roundIcon="@mipmap/ic_launcher_round"> when an alternate icon is active.
    if (aliasName === DEFAULT_ALIAS_NAME) {
      delete alias.$['android:icon'];
      delete alias.$['android:roundIcon'];
    } else {
      const iconRef = alias.$['android:icon'];
      if (typeof iconRef !== 'string' || iconRef.length === 0) {
        throw new Error(
          `[withAppIconAliases] Alternate activity alias "${aliasName}" is missing android:icon.`
        );
      }
      alias.$['android:roundIcon'] = iconRef;
    }
  }

  return androidManifest;
}

function withAppIconAliases(config) {
  return withBaseMod(config, {
    platform: 'android',
    mod: 'manifest',
    isProvider: false,
    async action({ modRequest: { nextMod, ...modRequest }, ...modConfig }) {
      const results = await nextMod({
        ...modConfig,
        modRequest,
      });
      results.modResults = stripAppIconAliasIntentFilters(results.modResults);
      return results;
    },
  });
}

module.exports = withAppIconAliases;
module.exports.isLauncherIntentFilter = isLauncherIntentFilter;
module.exports.stripAppIconAliasIntentFilters = stripAppIconAliasIntentFilters;
