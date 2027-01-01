import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  activeLineIndex,
  activeRow,
  IDENTITY_CLOCK,
  noteTranscriptClock,
  publisherTranscriptClock,
  toPlayingSec,
  toTranscriptSec,
  TranscriptClock,
  transcriptLines,
} from '../playback/transcriptFollow';
import {
  FollowInputs,
  followView,
  FollowState,
  initialFollowState,
  reduceFollow,
} from '../playback/transcriptFollowState';

const cue = (startMs: number, endMs: number) => ({ startMs, endMs });

describe('transcript follow: when a note may be followed', () => {
  const note = { measuredDurationSec: 3600, playingSec: 3600, otherCut: false };

  it('uses the same clock when both lengths are known and match', () => {
    assert.equal(noteTranscriptClock(note), IDENTITY_CLOCK);
    assert.equal(noteTranscriptClock({ ...note, playingSec: 3602 }), IDENTITY_CLOCK);
  });

  it('refuses a length mismatch, an unknown length and a divergent file', () => {
    assert.equal(noteTranscriptClock({ ...note, playingSec: 3602.1 }), null);
    assert.equal(noteTranscriptClock({ ...note, playingSec: 3597 }), null);
    for (const unknown of [undefined, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(noteTranscriptClock({ ...note, playingSec: unknown }), null);
      assert.equal(noteTranscriptClock({ ...note, measuredDurationSec: unknown }), null);
    }
    assert.equal(noteTranscriptClock({ ...note, otherCut: true }), null);
  });
});

describe('transcript follow: when a publisher transcript may be followed', () => {
  const cues = [cue(0, 4000), cue(5000, 9000), cue(590_000, 600_000)];
  const clock = (playingSec: number | undefined, otherCut = false, list = cues) =>
    publisherTranscriptClock({ cues: list, playingSec, otherCut });

  it('allows 2 s past the end and 30 s before it, and no more', () => {
    assert.equal(clock(600), IDENTITY_CLOCK);
    assert.equal(clock(598), IDENTITY_CLOCK);
    assert.equal(clock(597.9), null);
    assert.equal(clock(630), IDENTITY_CLOCK);
    assert.equal(clock(630.1), null);
  });

  it('refuses untimed or empty cues, an unknown length and a divergent file', () => {
    assert.equal(clock(600, false, [cue(0, 600_000), cue(0, 600_000)]), null);
    assert.equal(clock(600, false, []), null);
    assert.equal(clock(600, false, [cue(Number.NaN, Number.NaN)]), null);
    assert.equal(clock(undefined), null);
    assert.equal(clock(0), null);
    assert.equal(clock(600, true), null);
  });

  it('finds the last end in any order and ignores broken ends', () => {
    assert.equal(clock(600, false, [cue(590_000, 600_000), cue(1000, Number.NaN)]), IDENTITY_CLOCK);
  });
});

describe('transcript follow: the current line', () => {
  const { starts } = transcriptLines([0.5, 10, 20]);

  it('is the last line that started, also in a gap and after a seek back', () => {
    assert.equal(activeLineIndex(starts, 10), 1);
    assert.equal(activeLineIndex(starts, 19.99), 1);
    assert.equal(activeLineIndex(starts, 9000), 2);
    assert.equal(activeLineIndex(starts, 3), 0);
  });

  it('is none before the first line, in an empty list and at a broken position', () => {
    assert.equal(activeLineIndex(starts, 0.4), -1);
    assert.equal(activeLineIndex([], 5), -1);
    assert.equal(activeLineIndex(starts, Number.NaN), -1);
  });

  const row = (list: number[], sec: number) => activeRow(transcriptLines(list), IDENTITY_CLOCK, sec);

  it('names the row in the list as given: unsorted, equal and broken starts', () => {
    assert.equal(row([20, 0, 10], 12), 2);
    assert.equal(row([20, 0, 10], 25), 0);
    assert.equal(row([0, 10, 10, 20], 11), 2);
    assert.equal(row([0, Number.NaN, 10, Number.POSITIVE_INFINITY], 50), 2);
    assert.equal(row([Number.NaN], 50), -1);
  });

  it('takes a seek that lands a little before the line it was sent to', () => {
    assert.equal(row([0, 12.3454], 12.345), 1);
    assert.equal(row([0, 10], 9.95), 1);
    assert.equal(row([0, 10], 9.8), 0);
  });

  it('finds each of 5,000 lines', () => {
    const list = Array.from({ length: 5000 }, (_, i) => i * 2);
    const lines = transcriptLines(list);
    for (let i = 0; i < list.length; i++) assert.equal(activeRow(lines, IDENTITY_CLOCK, i * 2 + 1), i);
  });
});

describe('transcript follow: a clock with an ad between two spans', () => {
  // 0-100 s is the show, 100-130 s an ad the transcript leaves out, then the show again.
  const clock: TranscriptClock = {
    spans: [
      { playStartSec: 0, transcriptStartSec: 0, lengthSec: 100 },
      { playStartSec: 130, transcriptStartSec: 100, lengthSec: 50 },
    ],
  };
  const lines = transcriptLines([0, 90, 100, 120]);

  it('keeps the last line before the ad marked while the ad plays', () => {
    assert.equal(activeRow(lines, clock, 95), 1);
    assert.equal(activeRow(lines, clock, 115), 1);
    assert.equal(activeRow(lines, clock, 130), 2);
    assert.equal(activeRow(lines, clock, 151), 3);
  });

  it('maps a line to its play position, and nothing outside the spans', () => {
    assert.equal(toPlayingSec(clock, 90), 90);
    assert.equal(toPlayingSec(clock, 100), 130);
    assert.equal(toPlayingSec(clock, 120), 150);
    assert.equal(toPlayingSec(clock, 500), null);
    assert.equal(toTranscriptSec({ spans: [] }, 5), null);
    assert.equal(toTranscriptSec({ spans: [{ playStartSec: 10, transcriptStartSec: 0, lengthSec: 5 }] }, 5), null);
    assert.equal(toPlayingSec(IDENTITY_CLOCK, 1234.5), 1234.5);
  });
});

describe('transcript follow: the follow state', () => {
  const inputs = (over: Partial<FollowInputs> = {}): FollowInputs => ({
    episodeId: 'one',
    isCurrent: true,
    isOpen: true,
    targetSec: null,
    ...over,
  });
  const open = (over: Partial<FollowInputs> = {}) => initialFollowState(inputs(over));
  const set = (state: FollowState, over: Partial<FollowInputs>) =>
    reduceFollow(state, { type: 'inputs', inputs: inputs(over) });
  const drag = (state: FollowState) => reduceFollow(state, { type: 'drag' });
  const follow = (state: FollowState) => reduceFollow(state, { type: 'follow' });
  const view = (state: FollowState, over: Partial<Parameters<typeof followView>[1]> = {}) =>
    followView(state, { activeIndex: 3, searching: false, screenReader: false, ...over });

  it('follows when the tab opens, and returns the same state for the same inputs', () => {
    const state = open();
    assert.deepEqual(view(state), { autoScroll: true, showBackToNow: false });
    assert.equal(set(state, {}), state);
  });

  it('stops on a drag, and starts again with Back to now', () => {
    const dragged = drag(open());
    assert.deepEqual(view(dragged), { autoScroll: false, showBackToNow: true });
    assert.deepEqual(view(follow(dragged)), { autoScroll: true, showBackToNow: false });
  });

  it('follows again when the tab is opened again', () => {
    const closed = set(drag(open()), { isOpen: false });
    assert.equal(view(closed).showBackToNow, false);
    const neverOpen = open({ isOpen: false });
    assert.equal(drag(neverOpen), neverOpen, 'a drag on another tab changes nothing');
    assert.equal(view(set(closed, {})).autoScroll, true);
  });

  it('lets a jump target win until the listener follows', () => {
    for (const held of [open({ targetSec: 60 }), set(open(), { targetSec: 60 })]) {
      assert.deepEqual(view(held), { autoScroll: false, showBackToNow: true });
      assert.equal(view(drag(held)).autoScroll, false);
      // The screen drops its target when following starts.
      assert.equal(view(set(follow(held), { targetSec: null })).autoScroll, true);
    }
  });

  it('keeps a target through the start of playback, and takes a second target', () => {
    const waiting = open({ isCurrent: false, targetSec: 60 });
    assert.equal(view(set(waiting, { targetSec: 60 })).autoScroll, false);
    const followed = set(follow(waiting), { targetSec: null });
    assert.equal(view(set(followed, { targetSec: 60 })).autoScroll, false);
  });

  it('shows nothing with no current line, and starts afresh with another episode', () => {
    const dragged = drag(open());
    assert.deepEqual(view(dragged, { activeIndex: -1 }), { autoScroll: false, showBackToNow: false });
    const gone = set(dragged, { isCurrent: false });
    assert.equal(view(set(gone, {})).autoScroll, true);
    assert.equal(view(set(dragged, { episodeId: 'two' })).autoScroll, true);
  });

  it('never scrolls during a search, and goes on after it', () => {
    assert.deepEqual(view(open(), { searching: true }), { autoScroll: false, showBackToNow: false });
    assert.equal(view(open()).autoScroll, true);
  });

  it('never scrolls for a screen reader, and offers the button', () => {
    assert.deepEqual(view(open(), { screenReader: true }), { autoScroll: false, showBackToNow: true });
    // Not known yet: neither.
    assert.deepEqual(view(open(), { screenReader: null }), { autoScroll: false, showBackToNow: false });
  });
});
