import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_ICON_CHOICE, type IconChoice } from '../appIcons/catalog';
import {
  APP_ICON_SWITCH_ERROR,
  applyFinished,
  applyStarted,
  canApply,
  createSingleFlightIconSwitcher,
  initialPickerState,
  selectColor,
  selectPicture,
  syncCurrentIcon,
  type NativeAppIconAdapter,
} from '../appIcons/pickerModel';

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('App icon picker state model', () => {
  it('opens on the current icon with Use This Icon disabled, and enables only when selection differs', () => {
    const start = initialPickerState(DEFAULT_ICON_CHOICE);
    assert.deepEqual(start.current, DEFAULT_ICON_CHOICE);
    assert.deepEqual(start.selected, DEFAULT_ICON_CHOICE);
    assert.equal(start.applying, false);
    assert.equal(start.error, null);
    assert.equal(canApply(start), false);

    // Changing picture enables apply without touching current
    const pickedPic = selectPicture(start, 'nightSky');
    assert.deepEqual(pickedPic.selected, { picture: 'nightSky', color: 'forest' });
    assert.deepEqual(pickedPic.current, DEFAULT_ICON_CHOICE);
    assert.equal(canApply(pickedPic), true);

    // Changing color updates selected and keeps apply enabled
    const pickedCol = selectColor(pickedPic, 'ember');
    assert.deepEqual(pickedCol.selected, { picture: 'nightSky', color: 'ember' });
    assert.equal(canApply(pickedCol), true);

    // Returning to the current pair disables apply again
    const backToStart = selectColor(selectPicture(pickedCol, 'classic'), 'forest');
    assert.equal(canApply(backToStart), false);
  });

  it('disables apply and ignores selection edits while a switch is in flight (Review Focus 4)', () => {
    const dirty = selectColor(selectPicture(initialPickerState(DEFAULT_ICON_CHOICE), 'nightSky'), 'ember');
    assert.equal(canApply(dirty), true);

    const applying = applyStarted(dirty);
    assert.equal(applying.applying, true);
    assert.equal(applying.error, null);
    assert.equal(canApply(applying), false);

    // Second applyStarted while in flight is a no-op
    assert.strictEqual(applyStarted(applying), applying);
    // Selection edits while switching are ignored so applyFinished commits what was requested
    assert.strictEqual(selectPicture(applying, 'retro'), applying);
    assert.strictEqual(selectColor(applying, 'ocean'), applying);
  });

  it('keeps selection and current icon and sets the exact error message on failure (Review Focus 1)', () => {
    const current: IconChoice = { picture: 'classic', color: 'forest' };
    const selected: IconChoice = { picture: 'nightSky', color: 'ember' };
    const applying = applyStarted(selectColor(selectPicture(initialPickerState(current), selected.picture), selected.color));

    const failed = applyFinished(applying, false);
    assert.equal(failed.applying, false);
    assert.equal(failed.error, APP_ICON_SWITCH_ERROR);
    assert.equal(failed.error, "Couldn't change the icon. Try again.");
    assert.deepEqual(failed.current, current);
    assert.deepEqual(failed.selected, selected);
    assert.equal(canApply(failed), true);

    // Browsing clears a previous error
    const cleared = selectColor(failed, 'ocean');
    assert.equal(cleared.error, null);
  });

  it('moves current icon to the applied choice and disables apply on success', () => {
    const applying = applyStarted(
      selectColor(selectPicture(initialPickerState(DEFAULT_ICON_CHOICE), 'winter'), 'snow')
    );
    const done = applyFinished(applying, true);
    assert.equal(done.applying, false);
    assert.equal(done.error, null);
    assert.deepEqual(done.current, { picture: 'winter', color: 'snow' });
    assert.deepEqual(done.selected, { picture: 'winter', color: 'snow' });
    assert.equal(canApply(done), false);
  });

  it('syncs external current icon changes cleanly without wiping an active browse or mid-flight switch', () => {
    const idle = initialPickerState(DEFAULT_ICON_CHOICE);
    const syncedIdle = syncCurrentIcon(idle, { picture: 'retro', color: 'aurora' });
    assert.deepEqual(syncedIdle.current, { picture: 'retro', color: 'aurora' });
    assert.deepEqual(syncedIdle.selected, { picture: 'retro', color: 'aurora' });

    // If user is browsing another icon, keep selected while updating current
    const browsing = selectPicture(idle, 'pixel');
    const syncedBrowsing = syncCurrentIcon(browsing, { picture: 'retro', color: 'aurora' });
    assert.deepEqual(syncedBrowsing.current, { picture: 'retro', color: 'aurora' });
    assert.deepEqual(syncedBrowsing.selected, { picture: 'pixel', color: 'forest' });

    // Never interrupts an in-flight switch
    const applying = applyStarted(browsing);
    assert.strictEqual(syncCurrentIcon(applying, { picture: 'retro', color: 'aurora' }), applying);
  });
});

describe('Single-flight native switch controller (Review Focus 1 & 4)', () => {
  it('runs only one native switch when tapped twice quickly', async () => {
    let nativeCalls = 0;
    let activeIcon: string | null = null;
    let resolveNative!: (val: string | null) => void;

    const adapter: NativeAppIconAdapter = {
      getAppIconName: () => activeIcon,
      setAlternateAppIcon: (name) => {
        nativeCalls += 1;
        return new Promise<string | null>((resolve) => {
          resolveNative = (v) => {
            activeIcon = v;
            resolve(v);
          };
        });
      },
    };

    const switcher = createSingleFlightIconSwitcher(adapter);
    const first = switcher.apply({ picture: 'nightSky', color: 'ember' });
    const second = switcher.apply({ picture: 'nightSky', color: 'ember' });

    assert.equal(switcher.isApplying(), true);
    assert.equal(nativeCalls, 1, 'second quick tap must not trigger a second native call');
    assert.deepEqual(await second, { status: 'ignored' });

    resolveNative('NightSkyEmber');
    assert.deepEqual(await first, { status: 'ok' });
    assert.equal(switcher.isApplying(), false);
  });

  it('reports failed when native rejects (iOS background refusal) or silently fails to change (Android catch bug)', async () => {
    // 1. iOS rejection
    const rejectingAdapter: NativeAppIconAdapter = {
      getAppIconName: () => null,
      setAlternateAppIcon: async () => {
        throw new Error('Application is not active');
      },
    };
    const iosSwitcher = createSingleFlightIconSwitcher(rejectingAdapter);
    assert.deepEqual(await iosSwitcher.apply({ picture: 'nightSky', color: 'ember' }), {
      status: 'failed',
    });
    assert.equal(iosSwitcher.isApplying(), false);

    // 2. Android Kotlin silent catch: resolves requested name while getAppIconName() still reports previous icon
    const silentAndroidFailAdapter: NativeAppIconAdapter = {
      getAppIconName: () => null,
      setAlternateAppIcon: async (name) => name,
    };
    const androidSwitcher = createSingleFlightIconSwitcher(silentAndroidFailAdapter);
    assert.deepEqual(await androidSwitcher.apply({ picture: 'nightSky', color: 'ember' }), {
      status: 'failed',
    });

    // 3. Reset back to default (null) also detects silent failure when old alternate stays enabled
    const stuckAlternateAdapter: NativeAppIconAdapter = {
      getAppIconName: () => 'NightSkyEmber',
      setAlternateAppIcon: async (name) => name,
    };
    const resetSwitcher = createSingleFlightIconSwitcher(stuckAlternateAdapter);
    assert.deepEqual(await resetSwitcher.apply(DEFAULT_ICON_CHOICE), {
      status: 'failed',
    });

    // 4. Successful reset to default (null) succeeds
    let currentName: string | null = 'NightSkyEmber';
    const workingAdapter: NativeAppIconAdapter = {
      getAppIconName: () => currentName,
      setAlternateAppIcon: async (name) => {
        currentName = name;
        return name;
      },
    };
    const workingSwitcher = createSingleFlightIconSwitcher(workingAdapter);
    assert.deepEqual(await workingSwitcher.apply(DEFAULT_ICON_CHOICE), {
      status: 'ok',
    });
    assert.equal(currentName, null);
  });
});

describe('App icon storage & copy invariants', () => {
  it('stores no icon choice in SQLite, settings, backups, or sync', () => {
    for (const rel of [
      'src/engine/appIcons/catalog.ts',
      'src/engine/appIcons/pickerModel.ts',
      'src/components/useAppIcon.ts',
      'src/app/settings/app-icon.tsx',
    ]) {
      if (!fs.existsSync(path.join(ROOT, rel))) continue;
      const src = read(rel);
      assert.doesNotMatch(
        src,
        /PineDatabase|AsyncStorage|SecureStore|updateGlobalSettings|expo-sqlite/,
        `${rel} must not persist the icon choice`
      );
    }
    assert.doesNotMatch(read('src/models/types.ts'), /appIcon/i);
  });
});

it('fails a reset when verification is unavailable or ambiguous', async () => {
  for (const readName of [() => undefined, () => '', () => { throw Error('two aliases'); }]) {
    const switcher = createSingleFlightIconSwitcher({
      setAlternateAppIcon: async () => null,
      getAppIconName: readName,
    });
    assert.equal((await switcher.apply(DEFAULT_ICON_CHOICE)).status, 'failed');
  }
});

it('shares the switch across navigation and refreshes the returning screen at completion', async () => {
  let finish!: () => void;
  let name: string | null = null;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const switcher = createSingleFlightIconSwitcher({
    getAppIconName: () => name,
    setAlternateAppIcon: async next => { await pending; name = next; return next; },
  });
  const seen: (string | null)[] = [];
  const unsubscribe = switcher.subscribe(() => seen.push(name));
  const first = switcher.apply({ picture: 'nightSky', color: 'ember' });
  unsubscribe();
  const returned: (string | null)[] = [];
  switcher.subscribe(() => returned.push(name));
  assert.equal(switcher.isApplying(), true);
  assert.equal((await switcher.apply(DEFAULT_ICON_CHOICE)).status, 'ignored');
  finish();
  assert.equal((await first).status, 'ok');
  assert.deepEqual(seen, [null]);
  assert.deepEqual(returned, ['NightSkyEmber']);
});

it('marks the Use This Icon button selected for the current icon', () => {
  assert.match(read('src/app/settings/app-icon.tsx'),
    /accessibilityLabel="Use This Icon"\s+accessibilityState=\{\{[^}]*selected: isCurrent/);
});

it('keeps the last verified choice on lookup errors and permits repair even on a fresh ambiguous read', () => {
  let readable = false;
  const picker = createSingleFlightIconSwitcher({
    getAppIconName: () => { if (!readable) throw Error('ambiguous'); return 'RetroAurora'; },
    setAlternateAppIcon: async name => name,
  });
  picker.refresh();
  assert.equal(canApply(picker.getSnapshot()), true);
  readable = true;
  picker.refresh();
  assert.equal(canApply(picker.getSnapshot()), false);
  readable = false;
  picker.refresh();
  assert.equal(picker.getSnapshot().current.picture, 'retro');
  assert.equal(canApply(picker.getSnapshot()), true);
});

it('a returning picker sees the same pending reset, failure and retry after a read error', async () => {
  let reject!: () => void;
  let name: string | null = 'RetroAurora';
  let failed = false;
  const switcher = createSingleFlightIconSwitcher({
    getAppIconName: () => { if (failed) throw Error('lookup failed'); return name; },
    setAlternateAppIcon: async () => new Promise<string | null>((_, fail) => {
      reject = () => { failed = true; fail(Error('switch failed')); };
    }),
  });
  switcher.refresh();
  const first = switcher.apply(DEFAULT_ICON_CHOICE);
  switcher.endBrowse();
  const observed = switcher.getSnapshot();
  assert.equal(observed.applying, true);
  assert.deepEqual(observed.selected, DEFAULT_ICON_CHOICE);
  reject();
  assert.equal((await first).status, 'failed');
  switcher.refresh();
  const state = switcher.getSnapshot();
  assert.equal(state.current.picture, 'retro');
  assert.deepEqual(state.selected, DEFAULT_ICON_CHOICE);
  assert.equal(state.error, APP_ICON_SWITCH_ERROR);
  assert.ok(canApply(state));
  failed = false;
  name = null;
  switcher.refresh();
  assert.equal(canApply(switcher.getSnapshot()), false);
});

it('refreshes the Android badge after a verified switch, even if the picker unmounted', async () => {
  let updates = 0;
  let name: string | null = 'RetroAurora';
  const switcher = createSingleFlightIconSwitcher({
    getAppIconName: () => name,
    setAlternateAppIcon: async target => target,
    onApplied: () => { updates++; },
  });
  await switcher.apply(DEFAULT_ICON_CHOICE);
  assert.equal(updates, 0);
  name = null;
  const applied = switcher.apply(DEFAULT_ICON_CHOICE);
  switcher.endBrowse();
  await applied;
  assert.equal(updates, 1);
  assert.match(read('src/components/useAppIcon.ts'), /refreshAppIconBadge\(\)/);
});

it('allows repair back to the original icon immediately after a partial switch or failed verification', async () => {
  const target: IconChoice = { picture: 'nightSky', color: 'ember' };
  for (const reject of [true, false]) {
    for (const result of [undefined, '', 'Unknown', 'RetroAurora', 'ambiguous']) {
      let repair = false;
      const picker = createSingleFlightIconSwitcher({
        setAlternateAppIcon: async name => {
          if (reject && !repair) throw Error('partial switch');
          return name;
        },
        getAppIconName: () => {
          if (repair) return 'Default';
          if (result === 'ambiguous') throw Error('two aliases');
          return result;
        },
      });
      assert.equal((await picker.apply(target)).status, 'failed');
      assert.deepEqual(picker.getSnapshot().selected, target);
      assert.equal(picker.getSnapshot().error, APP_ICON_SWITCH_ERROR);
      picker.pickPicture('classic');
      picker.pickColor('forest');
      assert.ok(canApply(picker.getSnapshot()), 'repair must not need a focus change');
      repair = true;
      assert.equal((await picker.apply(DEFAULT_ICON_CHOICE)).status, 'ok');
      assert.equal(canApply(picker.getSnapshot()), false);
    }
  }
});

it('verifies the old icon after rejection before disabling an unnecessary reset', async () => {
  let reads = 0;
  const picker = createSingleFlightIconSwitcher({
    getAppIconName: () => { reads++; return null; },
    setAlternateAppIcon: async () => { throw Error('rejected'); },
  });
  await picker.apply({ picture: 'nightSky', color: 'ember' });
  assert.equal(reads, 1);
  picker.pickPicture('classic');
  picker.pickColor('forest');
  assert.equal(canApply(picker.getSnapshot()), false);
});
