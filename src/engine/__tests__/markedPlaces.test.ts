import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MarkedPlaces, restoredPlaceOnUnmark } from '../playback/markedPlaces';

const HOUR = 3_600_000;

describe("MarkedPlaces: the place the check box's Mark Played took, for this session (B2)", () => {
  it('remembers a place and gives it once', () => {
    const places = new MarkedPlaces();
    places.remember('a', 600_000);
    assert.equal(places.take('b'), undefined);
    assert.equal(places.take('a'), 600_000);
    assert.equal(places.take('a'), undefined);
  });

  it('no place, forget and forgetAll leave nothing', () => {
    const places = new MarkedPlaces();
    places.remember('a', 600_000);
    places.remember('a', 0);
    assert.equal(places.take('a'), undefined);
    places.remember('nan', Number.NaN);
    assert.equal(places.take('nan'), undefined);
    places.remember('c', 1);
    places.remember('d', 2);
    places.remember('e', 3);
    places.forget('c');
    places.forgetAll(['d', 'x']);
    assert.deepEqual([places.take('c'), places.take('d'), places.take('e')], [undefined, undefined, 3]);
  });
});

describe('restoredPlaceOnUnmark: the near-end rules of the live path', () => {
  it('gives a place back below the threshold, outside the finished tail and Skip Outro', () => {
    assert.deepEqual(restoredPlaceOnUnmark(600_000, HOUR, 95), { positionMs: 600_000, durationMs: HOUR });
    assert.equal(restoredPlaceOnUnmark(3_420_000, HOUR, 95), undefined, 'exactly 95%');
    assert.deepEqual(restoredPlaceOnUnmark(3_419_000, HOUR, 95), { positionMs: 3_419_000, durationMs: HOUR });
    assert.equal(restoredPlaceOnUnmark(3_000_000, HOUR, 80), undefined, 'a lower threshold');
    // A short episode below the threshold, but within its last 10 s.
    assert.equal(restoredPlaceOnUnmark(16_000, 25_000, 95), undefined);
    assert.equal(restoredPlaceOnUnmark(3_200_000, HOUR, 95, { skipOutroSeconds: 450 }), undefined);
    assert.deepEqual(restoredPlaceOnUnmark(3_200_000, HOUR, 95, { skipOutroSeconds: 0 }), {
      positionMs: 3_200_000,
      durationMs: HOUR,
    });
  });

  it('keeps below what a gPodder peer reads as played, and none of unknown length (round 1, Astra F6)', () => {
    const edge = 3_059_600;
    assert.deepEqual(restoredPlaceOnUnmark(edge, HOUR, 95), { positionMs: edge, durationMs: HOUR });
    assert.equal(restoredPlaceOnUnmark(edge, HOUR, 95, { gpodder: true }), undefined);
    // A peer would judge play(570, total 0) against its own length, and could read it as played.
    assert.equal(restoredPlaceOnUnmark(570_000, 0, 95), undefined);
    assert.equal(restoredPlaceOnUnmark(570_000, Number.NaN, 95), undefined);
    assert.equal(restoredPlaceOnUnmark(undefined, HOUR, 95), undefined);
    assert.equal(restoredPlaceOnUnmark(0, HOUR, 95), undefined);
  });
});
