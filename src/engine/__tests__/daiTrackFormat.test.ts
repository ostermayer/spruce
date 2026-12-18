import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canonicalTimelineDigest,
  DAI_TRACK_HEADER_BYTES,
  DAI_TRACK_MAX_BYTES,
  decodeDaiTrack,
  encodeDaiTrack,
  expectedDaiTrackBytes,
  parseDaiTrackDescriptor,
} from '../playback/daiTrackFormat';
import { DAI_FP_HOP_SIZE, DAI_FP_SAMPLE_RATE } from '../playback/daiFingerprint';
import { randomFrames, rng } from './daiFixtures';

function sampleTrack(wordCount = 200, measuredDeltaSec = 0) {
  const sampleCount = (wordCount + 2) * DAI_FP_HOP_SIZE + 123;
  const words = randomFrames(wordCount, rng(9001));
  const quiet = new Uint8Array(wordCount);
  const active = new Uint8Array(wordCount).fill(1);
  quiet[0] = 1;
  quiet[wordCount - 1] = 1;
  active[0] = 0;
  active[17] = 0;
  const measuredDurationSec = sampleCount / DAI_FP_SAMPLE_RATE + measuredDeltaSec;
  const adSegments = [{ startSec: 10, endSec: 20 }];
  const possibleAdSegments = [{ startSec: 2, endSec: 5 }];
  return { sampleCount, measuredDurationSec, words, quiet, active, adSegments, possibleAdSegments };
}

describe('dai-track-v1 binary format (Revision 2)', () => {
  it('round-trips words, quiet mask, active mask, timeline digest and SHA-256 bit for bit', () => {
    const input = sampleTrack(205, 0.35);
    const { bytes, descriptor } = encodeDaiTrack(input);
    assert.equal(bytes.byteLength, expectedDaiTrackBytes(205));
    assert.equal(bytes.byteLength, descriptor.bytes);
    assert.equal(descriptor.v, 1);
    assert.equal(descriptor.words, 205);
    assert.deepEqual(parseDaiTrackDescriptor(descriptor), descriptor);

    const decoded = decodeDaiTrack(bytes, { sha256: descriptor.sha256, timelineDigest: descriptor.timelineDigest });
    assert.ok(decoded);
    assert.equal(decoded.sampleCount, input.sampleCount);
    assert.equal(decoded.wordCount, 205);
    assert.equal(decoded.measuredDurationMs, Math.round(input.measuredDurationSec * 1000));
    assert.equal(decoded.sha256, descriptor.sha256);
    assert.equal(decoded.timelineDigest, descriptor.timelineDigest);
    assert.deepEqual(decoded.words, input.words);
    assert.deepEqual(decoded.quiet, input.quiet);
    assert.deepEqual(decoded.active, input.active);
  });

  it('canonicalTimelineDigest is invariant to input span order and clamps to measuredDurationMs', () => {
    const a = canonicalTimelineDigest({
      measuredDurationSec: 120.4,
      adSegments: [{ startSec: 60, endSec: 90 }, { startSec: 0, endSec: 15 }],
      possibleAdSegments: [{ startSec: 110, endSec: 121 }],
    });
    const b = canonicalTimelineDigest({
      measuredDurationSec: 120.4,
      adSegments: [{ startSec: 0, endSec: 15 }, { startSec: 60, endSec: 90 }],
      possibleAdSegments: [{ startSec: 110, endSec: 120.4 }],
    });
    const c = canonicalTimelineDigest({
      measuredDurationSec: 120.4,
      adSegments: [{ startSec: 0, endSec: 16 }, { startSec: 60, endSec: 90 }],
      possibleAdSegments: [{ startSec: 110, endSec: 120.4 }],
    });
    assert.equal(a, b);
    assert.notEqual(a, c);
  });

  it('rejects bad magic, bad version, reserved bytes, non-zero trailing mask bits, digest mismatch and truncation', () => {
    const input = sampleTrack(205); // 205 % 8 = 5 -> top 3 bits of last mask byte must be 0
    const { bytes } = encodeDaiTrack(input);
    const maskBytes = Math.ceil(205 / 8);

    const badMagic = bytes.slice();
    badMagic[0] = 0x58;
    assert.equal(decodeDaiTrack(badMagic), null);

    const badVersion = bytes.slice();
    badVersion[4] = 2;
    assert.equal(decodeDaiTrack(badVersion), null);

    const badFlags = bytes.slice();
    badFlags[32] = 0x01; // missing HAS_ACTIVE_MASK
    assert.equal(decodeDaiTrack(badFlags), null);

    const badReserved = bytes.slice();
    badReserved[40] = 1;
    assert.equal(decodeDaiTrack(badReserved), null);

    const badQuietPad = bytes.slice();
    badQuietPad[DAI_TRACK_HEADER_BYTES + 205 * 2 + maskBytes - 1] |= 0x80;
    assert.equal(decodeDaiTrack(badQuietPad), null);

    const badActivePad = bytes.slice();
    badActivePad[DAI_TRACK_HEADER_BYTES + 205 * 2 + maskBytes * 2 - 1] |= 0x40;
    assert.equal(decodeDaiTrack(badActivePad), null);

    assert.equal(decodeDaiTrack(bytes.subarray(0, bytes.length - 1)), null);
    assert.equal(decodeDaiTrack(bytes, { sha256: '0'.repeat(64) }), null);
    assert.equal(decodeDaiTrack(bytes, { timelineDigest: 'f'.repeat(64) }), null);
  });

  it('rejects clock gap > 1 s and malformed lookup descriptors', () => {
    assert.throws(() => encodeDaiTrack(sampleTrack(200, 1.5)));
    assert.equal(parseDaiTrackDescriptor(null), null);
    assert.equal(parseDaiTrackDescriptor({ v: 2, sha256: 'a'.repeat(64), timelineDigest: 'b'.repeat(64), words: 200, bytes: expectedDaiTrackBytes(200) }), null);
    assert.equal(parseDaiTrackDescriptor({ v: 1, sha256: 'A'.repeat(64), timelineDigest: 'b'.repeat(64), words: 200, bytes: expectedDaiTrackBytes(200) }), null);
    assert.equal(parseDaiTrackDescriptor({ v: 1, sha256: 'a'.repeat(64), timelineDigest: 'b'.repeat(64), words: 200, bytes: expectedDaiTrackBytes(200) + 1 }), null);
    assert.equal(parseDaiTrackDescriptor({ v: 1, sha256: 'a'.repeat(64), timelineDigest: 'b'.repeat(64), words: 100, bytes: expectedDaiTrackBytes(100) }), null);
    assert.ok(expectedDaiTrackBytes(281250) < DAI_TRACK_MAX_BYTES);
  });
});
