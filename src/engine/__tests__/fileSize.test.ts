import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatFileSize, formatKilobytes } from '../utils/formatters';

describe('formatFileSize (decimal units, as the phone shows sizes)', () => {
  it('is empty for zero, negative and non-finite sizes', () => {
    for (const bytes of [0, -1, NaN, Infinity]) {
      assert.equal(formatFileSize(bytes), '', String(bytes));
    }
  });

  it('shows bytes below 1,000', () => {
    assert.equal(formatFileSize(999), '999 B');
  });

  it('starts KB, MB and GB at 1,000, 1,000,000 and 1,000,000,000 bytes', () => {
    assert.equal(formatFileSize(1_000), '1 KB');
    assert.equal(formatFileSize(1_000_000), '1.0 MB');
    assert.equal(formatFileSize(1_000_000_000), '1.00 GB');
  });

  it('keeps today\'s decimals: whole KB, one MB decimal, two GB decimals', () => {
    assert.equal(formatFileSize(1_500_000), '1.5 MB');
    assert.equal(formatFileSize(59_000_000_000), '59.00 GB');
  });

  it('stays in the lower unit just under a boundary', () => {
    assert.equal(formatFileSize(999_000), '999 KB');
    assert.equal(formatFileSize(999_499), '999 KB');
    assert.equal(formatFileSize(999_000_000), '999.0 MB');
    assert.equal(formatFileSize(999_949_999), '999.9 MB');
    assert.equal(formatFileSize(999_994_999_999), '999.99 GB');
  });

  it('picks the unit after rounding: never "1000 KB" or "1000.0 MB"', () => {
    assert.equal(formatFileSize(999.4), '999 B');
    assert.equal(formatFileSize(999.6), '1 KB');
    assert.equal(formatFileSize(999_500), '1.0 MB');
    assert.equal(formatFileSize(999_999), '1.0 MB');
    assert.equal(formatFileSize(999_950_000), '1.00 GB');
    assert.equal(formatFileSize(999_999_999), '1.00 GB');
    assert.equal(formatFileSize(999_995_000_000), '1.00 TB');
  });

  it('rounds midpoints half up on the byte count, in every unit', () => {
    assert.equal(formatFileSize(1_500), '2 KB');
    assert.equal(formatFileSize(2_500), '3 KB');
    assert.equal(formatFileSize(1_149_999), '1.1 MB');
    assert.equal(formatFileSize(1_150_000), '1.2 MB');
    assert.equal(formatFileSize(1_050_000), '1.1 MB');
    assert.equal(formatFileSize(1_014_999_999), '1.01 GB');
    assert.equal(formatFileSize(1_015_000_000), '1.02 GB');
    assert.equal(formatFileSize(1_005_000_000), '1.01 GB');
    assert.equal(formatFileSize(1_015_000_000_000), '1.02 TB');
    assert.equal(formatFileSize(1_005_000_000_000), '1.01 TB');
  });

  it('shows TB from 1,000 GB, with two decimals like GB', () => {
    assert.equal(formatFileSize(1_000_000_000_000), '1.00 TB');
    assert.equal(formatFileSize(1_200_000_000_000), '1.20 TB');
    assert.equal(formatFileSize(2_000_000_000_000), '2.00 TB');
  });
});

describe('formatKilobytes', () => {
  it('rounds to whole decimal KB', () => {
    assert.equal(formatKilobytes(12_345), '12 KB');
    assert.equal(formatKilobytes(1_500_000), '1500 KB');
  });

  it('shows at least 1 KB', () => {
    assert.equal(formatKilobytes(400), '1 KB');
    assert.equal(formatKilobytes(0), '1 KB');
    assert.equal(formatKilobytes(NaN), '1 KB');
  });
});
