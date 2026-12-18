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
    assert.equal(formatFileSize(999_000_000), '999.0 MB');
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
