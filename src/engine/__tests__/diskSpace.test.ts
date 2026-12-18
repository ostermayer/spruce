import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  chooseFreeDiskBytes,
  FreeSpaceReadings,
  FreeSpaceSources,
  isKnownByteCount,
  readFreeDiskBytes,
} from '../downloads/diskSpace';

const GB = 1_000_000_000;
const SETTINGS_FREE = 59 * GB;
const STRICT_FREE = 12.3 * GB;
const INVALID_READINGS: unknown[] = [0, -1, NaN, Infinity, -Infinity, null, undefined, '59'];

function sources(
  settings: () => Promise<number>,
  strict: () => number = () => STRICT_FREE
): FreeSpaceSources & { strictReads: () => number } {
  let strictReads = 0;
  return {
    readSettingsFreeBytes: settings,
    readStrictFreeBytes: () => {
      strictReads += 1;
      return strict();
    },
    strictReads: () => strictReads,
  };
}

describe('isKnownByteCount', () => {
  it('accepts finite counts above zero', () => {
    assert.equal(isKnownByteCount(1), true);
    assert.equal(isKnownByteCount(SETTINGS_FREE), true);
  });

  it('rejects zero, negatives, non-finite and non-numbers', () => {
    for (const value of INVALID_READINGS) {
      assert.equal(isKnownByteCount(value), false, String(value));
    }
  });
});

describe('chooseFreeDiskBytes', () => {
  it('prefers the Settings figure', () => {
    assert.equal(chooseFreeDiskBytes(SETTINGS_FREE, STRICT_FREE), SETTINGS_FREE);
  });

  it('falls back to the strict figure for every invalid Settings figure', () => {
    for (const value of INVALID_READINGS) {
      assert.equal(chooseFreeDiskBytes(value, STRICT_FREE), STRICT_FREE, String(value));
    }
  });

  it('is 0 (unknown) when both figures are invalid', () => {
    for (const value of INVALID_READINGS) {
      assert.equal(chooseFreeDiskBytes(value, value), 0, String(value));
    }
  });
});

describe('readFreeDiskBytes', () => {
  it('uses the Settings figure and skips the strict read', async () => {
    const src = sources(async () => SETTINGS_FREE);
    assert.equal(await readFreeDiskBytes(src), SETTINGS_FREE);
    assert.equal(src.strictReads(), 0);
  });

  it('falls back when the Settings read rejects', async () => {
    const src = sources(() => Promise.reject(new Error('CannotDetermineDiskCapacity')));
    assert.equal(await readFreeDiskBytes(src), STRICT_FREE);
    assert.equal(src.strictReads(), 1);
  });

  it('falls back when the Settings read throws before it returns a promise', async () => {
    const src = sources(() => {
      throw new Error('UnavailabilityError');
    });
    assert.equal(await readFreeDiskBytes(src), STRICT_FREE);
  });

  it('falls back for zero, negative and non-finite Settings figures', async () => {
    for (const value of [0, -1, NaN, Infinity]) {
      assert.equal(await readFreeDiskBytes(sources(async () => value)), STRICT_FREE, String(value));
    }
  });

  it('is 0 when the Settings read rejects and the strict read throws', async () => {
    const src = sources(
      () => Promise.reject(new Error('no legacy module')),
      () => {
        throw new Error('no document directory');
      }
    );
    assert.equal(await readFreeDiskBytes(src), 0);
  });

  it('is 0 when both figures are invalid', async () => {
    assert.equal(await readFreeDiskBytes(sources(async () => NaN, () => 0)), 0);
  });
});

/** A read the test settles by hand, to finish reads out of order. */
function deferredRead(): {
  read: () => Promise<number>;
  resolve: (bytes: number) => void;
  reject: (err: Error) => void;
} {
  let resolve: (bytes: number) => void = () => {};
  let reject: (err: Error) => void = () => {};
  const promise = new Promise<number>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { read: () => promise, resolve, reject };
}

describe('FreeSpaceReadings', () => {
  it('starts unknown and shows a finished read', async () => {
    const readings = new FreeSpaceReadings();
    assert.equal(readings.getSnapshot(), 0);
    await readings.refresh(async () => SETTINGS_FREE);
    assert.equal(readings.getSnapshot(), SETTINGS_FREE);
  });

  it('keeps the shown figure while a read is in flight', async () => {
    const readings = new FreeSpaceReadings();
    await readings.refresh(async () => SETTINGS_FREE);
    const pending = deferredRead();
    const done = readings.refresh(pending.read);
    assert.equal(readings.getSnapshot(), SETTINGS_FREE);
    pending.resolve(STRICT_FREE);
    await done;
    assert.equal(readings.getSnapshot(), STRICT_FREE);
  });

  it('drops an older read that finishes after a newer one', async () => {
    const readings = new FreeSpaceReadings();
    const older = deferredRead();
    const newer = deferredRead();
    const olderDone = readings.refresh(older.read);
    const newerDone = readings.refresh(newer.read);
    newer.resolve(48 * GB);
    await newerDone;
    older.resolve(58 * GB);
    await olderDone;
    assert.equal(readings.getSnapshot(), 48 * GB);
  });

  it('shows an older known read that finishes first (newer than the shown one), then the newer', async () => {
    const readings = new FreeSpaceReadings();
    await readings.refresh(async () => SETTINGS_FREE);
    const older = deferredRead();
    const newer = deferredRead();
    const olderDone = readings.refresh(older.read);
    const newerDone = readings.refresh(newer.read);
    older.resolve(58 * GB);
    await olderDone;
    assert.equal(readings.getSnapshot(), 58 * GB);
    newer.resolve(48 * GB);
    await newerDone;
    assert.equal(readings.getSnapshot(), 48 * GB);
  });

  it('a superseded unknown read never clears the figure while a newer read is pending', async () => {
    const unknownEndings: ((read: ReturnType<typeof deferredRead>) => void)[] = [
      (read) => read.resolve(0),
      (read) => read.resolve(NaN),
      (read) => read.reject(new Error('superseded failure')),
    ];
    for (const end of unknownEndings) {
      const readings = new FreeSpaceReadings();
      await readings.refresh(async () => SETTINGS_FREE);
      const older = deferredRead();
      const newer = deferredRead();
      const olderDone = readings.refresh(older.read);
      const newerDone = readings.refresh(newer.read);
      end(older);
      await olderDone;
      assert.equal(readings.getSnapshot(), SETTINGS_FREE);
      newer.resolve(58 * GB);
      await newerDone;
      assert.equal(readings.getSnapshot(), 58 * GB);
    }
  });

  it('the newest read clears the figure when unknown, and a late older known read stays dropped', async () => {
    const readings = new FreeSpaceReadings();
    await readings.refresh(async () => SETTINGS_FREE);
    const older = deferredRead();
    const newer = deferredRead();
    const olderDone = readings.refresh(older.read);
    const newerDone = readings.refresh(newer.read);
    newer.reject(new Error('no disk info'));
    await newerDone;
    assert.equal(readings.getSnapshot(), 0);
    older.resolve(58 * GB);
    await olderDone;
    assert.equal(readings.getSnapshot(), 0);
  });

  it('clears the figure when a finished read is unknown, rejects or throws', async () => {
    const unknownReads: (() => Promise<number>)[] = [
      async () => 0,
      async () => NaN,
      () => Promise.reject(new Error('no disk info')),
      () => {
        throw new Error('no module');
      },
    ];
    for (const read of unknownReads) {
      const readings = new FreeSpaceReadings();
      await readings.refresh(async () => SETTINGS_FREE);
      await readings.refresh(read);
      assert.equal(readings.getSnapshot(), 0);
    }
  });

  it('a late unknown read from before a newer known one does not clear it', async () => {
    const readings = new FreeSpaceReadings();
    const older = deferredRead();
    const olderDone = readings.refresh(older.read);
    await readings.refresh(async () => SETTINGS_FREE);
    older.reject(new Error('late failure'));
    await olderDone;
    assert.equal(readings.getSnapshot(), SETTINGS_FREE);
  });

  it('tells every subscriber about a change, once, and none after unsubscribe', async () => {
    const readings = new FreeSpaceReadings();
    let more = 0;
    let storage = 0;
    const stopMore = readings.subscribe(() => {
      more += 1;
    });
    readings.subscribe(() => {
      storage += 1;
    });
    await readings.refresh(async () => SETTINGS_FREE);
    await readings.refresh(async () => SETTINGS_FREE);
    assert.deepEqual([more, storage], [1, 1]);
    stopMore();
    await readings.refresh(async () => STRICT_FREE);
    assert.deepEqual([more, storage], [1, 2]);
  });
});
