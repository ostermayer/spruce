import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  chooseFreeDiskBytes,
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
