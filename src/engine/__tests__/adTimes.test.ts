import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { captureEpisodeKey } from '../notes/archiveIdentity';
import {
  AD_ASK_ERROR_RETRY_MS,
  AD_ASK_FAILED_HOLD_MS,
  AD_ASK_MAX_COME_BACKS,
  AD_ASK_MAX_PER_EPISODE,
  AD_ASK_MAX_PER_RENEWAL,
  comeBackWaitMs,
  AD_ASK_RATE_LIMIT_HOLD_MS,
  AD_ASK_RECHECK_HOLD_MS,
  AD_ASK_ROUTE_MISSING_HOLD_MS,
  AdTimesAskInput,
  mayAskForAdTimes,
  nextUtcMidnightMs,
  planAdTimesAsk,
  recordForAdTimesAnswer,
  recordForAdTimesError,
} from '../notes/adTimesAsk';
import {
  AdTimesMaps,
  AdTimesUpdate,
  classifyLookup,
  holdsFinalAdTimes,
  lookupUpdate,
  planAdTimesUpdate,
  requestUpdate,
  withAdTimes,
} from '../notes/adTimesMaps';
import {
  AD_POLL_WINDOW_MS,
  AdPollOutcome,
  AdTimesPollers,
  adPollDelayMs,
  adAudienceChanged,
  anyAdPollAudience,
  isAdPollAudience,
} from '../notes/adTimesPolling';
import { AdTimesEpisode, AdTimesServiceDeps, createAdTimesService } from '../notes/adTimesService';
import {
  AdTimesRequestAnswer,
  AdTimesRequestPayload,
  AdTimestampsLookupResult,
  canonicalizeUrlWithoutQuery,
  computeEpisodeKey,
  lookupAdTimestampsApi,
  NoteAdSegment,
  NotesApiError,
  NotesFetchLike,
  requestAdTimestampsApi,
} from '../notes/notesModel';
import { findSmartSkipTarget, resolveFallbackEpisodeAdSegments } from '../playback/smartSkip';
import { parseDaiAnchors } from '../playback/daiAnchors';
import { randomFrames, rng, wireAnchors } from './daiFixtures';

const FEED = 'https://feeds.example.com/coin-stories.xml';
const GUID = 'coin-stories-ep-201';
const MEDIA = 'https://cdn.example.com/coin-stories/ep201.mp3';
const KEY = computeEpisodeKey({ feedUrl: FEED, guid: GUID });
const AUDIO_HASH = 'c'.repeat(64);
const START_MS = Date.UTC(2026, 11, 15, 12, 0, 0);
const NO_KEYS: ReadonlySet<string> = new Set();

const ad = (startSec: number, endSec: number, confidence = 0.95): NoteAdSegment => ({
  startSec,
  endSec,
  confidence,
  source: 'ai',
});

function publicEpisode(overrides: Partial<AdTimesEpisode> = {}): AdTimesEpisode {
  return {
    episodeId: 'ep-201',
    smartSkipMode: 'auto',
    feedUrl: FEED,
    episodeGuid: GUID,
    mediaUrl: MEDIA,
    ...overrides,
  };
}

function emptyMaps(): AdTimesMaps {
  return {
    exactAdSegmentsByAudioHash: {},
    exactPossibleAdSegmentsByAudioHash: {},
    adSegmentsByKey: {},
    possibleAdSegmentsByKey: {},
    adDurationSecByKey: {},
  };
}

/** A clock whose timers fire only when the test advances it; `skip` moves time with no timer. */
function fakeClock(startMs = START_MS) {
  let now = startMs;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number): unknown => {
      seq += 1;
      timers.set(seq, { at: now + ms, fn });
      return seq;
    },
    clearTimer: (handle: unknown) => {
      timers.delete(handle as number);
    },
    pendingTimers: () => timers.size,
    skip: (ms: number) => {
      now += ms;
    },
    flush,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

function jsonFetch(status: number, body: unknown, seen?: { url?: string; init?: Parameters<NotesFetchLike>[1] }, headers: Record<string, string> = {}): NotesFetchLike {
  return async (url, init) => {
    if (seen) {
      seen.url = url;
      seen.init = init;
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => JSON.stringify(body),
    };
  };
}

describe('ad times request and lookup API (phase B)', () => {
  const payload: AdTimesRequestPayload = { episodeKey: KEY, feedUrl: FEED, guid: GUID };

  it('posts only the public episode identity, with no credit key', async () => {
    const seen: { url?: string; init?: Parameters<NotesFetchLike>[1] } = {};
    await requestAdTimestampsApi({ payload, fetchImpl: jsonFetch(202, { status: 'pending', partial: false, retryAfterSec: 5 }, seen) });
    assert.equal(seen.url, 'https://spruceapp.fm/api/notes/ad-timestamps/request');
    assert.equal(seen.init?.method, 'POST');
    assert.equal(seen.init?.headers?.Authorization, undefined);
    assert.deepEqual(JSON.parse(seen.init?.body ?? '{}'), { ...payload, acceptsRedo: true });
  });

  it('reads ready, pending with the first minutes, and unavailable answers', async () => {
    const ready = await requestAdTimestampsApi({
      payload,
      fetchImpl: jsonFetch(200, { status: 'ready', adSegments: [ad(60, 120)], possibleAdSegments: [], durationSec: 3601.2, partial: false }),
    });
    assert.deepEqual(ready, { status: 'ready', adSegments: [ad(60, 120)], possibleAdSegments: [], durationSec: 3601.2 });

    const pending = await requestAdTimestampsApi({
      payload,
      fetchImpl: jsonFetch(202, { status: 'pending', partial: true, adSegments: [ad(30, 90)], retryAfterSec: 8 }),
    });
    assert.equal(pending.status, 'pending');
    assert.ok(pending.status === 'pending' && pending.partial && pending.retryAfterSec === 8);
    assert.deepEqual(pending.status === 'pending' ? pending.adSegments : [], [ad(30, 90)]);

    const noJob = await requestAdTimestampsApi({ payload, fetchImpl: jsonFetch(202, { partial: false }, undefined, { 'retry-after': '12' }) });
    assert.ok(noJob.status === 'pending' && !noJob.partial && noJob.retryAfterSec === 12);

    for (const reason of ['capped', 'failed', 'too_long', 'unverified'] as const) {
      const answer = await requestAdTimestampsApi({ payload, fetchImpl: jsonFetch(200, { status: 'unavailable', reason }) });
      assert.deepEqual(answer, { status: 'unavailable', reason });
    }
    const odd = await requestAdTimestampsApi({ payload, fetchImpl: jsonFetch(200, { status: 'unavailable', reason: 'later' }) });
    assert.deepEqual(odd, { status: 'unavailable', reason: 'unknown' });
    const capped = await requestAdTimestampsApi({
      payload,
      fetchImpl: jsonFetch(200, { status: 'unavailable', reason: 'capped', retryAfterSec: 120 }),
    });
    assert.deepEqual(capped, { status: 'unavailable', reason: 'capped', retryAfterSec: 120 });
  });

  it('honours unavailable over the ads and the 202 an answer also carries', async () => {
    const body = { status: 'unavailable', reason: 'failed', retryAfterSec: 600, partial: true, adSegments: [ad(30, 90)] };
    for (const status of [200, 202]) {
      const answer = await requestAdTimestampsApi({ payload, fetchImpl: jsonFetch(status, body) });
      assert.deepEqual(answer, { status: 'unavailable', reason: 'failed', retryAfterSec: 600 });
    }
  });

  it('throws the rate limit with its wait, a refusal as invalid input, and an unknown answer as an error', async () => {
    await assert.rejects(
      requestAdTimestampsApi({ payload, fetchImpl: jsonFetch(429, { error: 'RATE_LIMITED' }, undefined, { 'retry-after': '90' }) }),
      (err: unknown) => err instanceof NotesApiError && err.code === 'RATE_LIMITED' && err.retryAfterSec === 90
    );
    await assert.rejects(
      requestAdTimestampsApi({ payload, fetchImpl: jsonFetch(400, { error: 'PRIVATE_EPISODE' }) }),
      (err: unknown) => err instanceof NotesApiError && err.code === 'INVALID_INPUT'
    );
    await assert.rejects(
      requestAdTimestampsApi({ payload, fetchImpl: jsonFetch(200, { status: 'later' }) }),
      (err: unknown) => err instanceof NotesApiError && err.code === 'SERVER_ERROR'
    );
  });

  it('reads a partial and an unavailable job from the lookup', async () => {
    const partial = await lookupAdTimestampsApi({
      episodeKey: KEY,
      fetchImpl: jsonFetch(200, { hit: true, matchType: 'episodeKey', partial: true, adSegments: [ad(30, 90)], durationSec: 3600 }),
    });
    assert.equal(partial.partial, true);
    assert.equal(partial.durationSec, 3600);
    const final = await lookupAdTimestampsApi({
      episodeKey: KEY,
      fetchImpl: jsonFetch(200, { hit: true, matchType: 'episodeKey', partial: false, adSegments: [ad(30, 90)] }),
    });
    assert.equal(final.partial, undefined);
    const failed = await lookupAdTimestampsApi({ episodeKey: KEY, fetchImpl: jsonFetch(200, { hit: false, status: 'unavailable' }) });
    assert.equal(failed.unavailable, true);
    assert.equal(failed.unavailableReason, 'unknown');
  });

  it('reads the job status from the lookup: pending without ads, and the reason and wait of an unavailable one', async () => {
    const pending = await lookupAdTimestampsApi({
      episodeKey: KEY,
      fetchImpl: jsonFetch(200, { hit: false, matchType: null, adSegments: [], partial: false, status: 'pending' }, undefined, { 'retry-after': '5' }),
    });
    assert.equal(pending.pending, true);
    assert.equal(pending.retryAfterSec, 5);
    const capped = await lookupAdTimestampsApi({
      episodeKey: KEY,
      fetchImpl: jsonFetch(200, { hit: true, partial: true, adSegments: [ad(30, 90)], status: 'unavailable', reason: 'capped', retryAfterSec: 300 }),
    });
    assert.equal(capped.unavailable, true);
    assert.equal(capped.unavailableReason, 'capped');
    assert.equal(capped.retryAfterSec, 300);
    assert.equal(capped.pending, undefined);
  });

  it('reads whether the server may still find better times than these (ADR-061)', async () => {
    const body = { hit: true, matchType: 'episodeKey', adSegments: [ad(30, 90)] };
    const lookup = (extra: object) => lookupAdTimestampsApi({ episodeKey: KEY, fetchImpl: jsonFetch(200, { ...body, ...extra }) });
    const available = await lookup({ redo: 'available', retryAfterSec: 60 });
    assert.equal(available.redo, 'available');
    assert.equal(available.retryAfterSec, 60);
    assert.equal((await lookup({ redo: 'pending' })).redo, 'pending');
    for (const extra of [{}, { redo: true }, { redo: 'pending', partial: true }, { redo: 'pending', matchType: 'audioHash' }]) {
      assert.equal((await lookup(extra)).redo, undefined);
    }
    const payload = { episodeKey: KEY, feedUrl: FEED, guid: GUID };
    const ready = await requestAdTimestampsApi({ payload, fetchImpl: jsonFetch(200, { status: 'ready', adSegments: [ad(1, 60)], redo: 'available', retryAfterSec: 60 }) });
    assert.deepEqual(ready, { status: 'ready', adSegments: [ad(1, 60)], possibleAdSegments: [], redo: 'available', retryAfterSec: 60 });
  });

  it('tells the lookup it takes partial answers', async () => {
    const seen: { url?: string; init?: Parameters<NotesFetchLike>[1] } = {};
    await lookupAdTimestampsApi({ episodeKey: KEY, fetchImpl: jsonFetch(200, { hit: false, adSegments: [] }, seen) });
    assert.deepEqual(JSON.parse(seen.init?.body ?? '{}'), { episodeKey: KEY, acceptsPartial: true, acceptsRedo: true });
    await lookupAdTimestampsApi({ audioHash: AUDIO_HASH, fetchImpl: jsonFetch(200, { hit: false, adSegments: [] }, seen) });
    assert.deepEqual(JSON.parse(seen.init?.body ?? '{}'), { audioHash: AUDIO_HASH });
  });
});

describe('when to ask for ad times', () => {
  it('asks for a public episode with Smart Skip on, keyed as the store keys it', () => {
    for (const smartSkipMode of ['auto', 'manual'] as const) {
      const plan = planAdTimesAsk(publicEpisode({ smartSkipMode }));
      assert.ok(plan.ask);
      assert.equal(plan.episodeKey, captureEpisodeKey(publicEpisode()));
      assert.deepEqual(plan.payload, { episodeKey: KEY, feedUrl: FEED, guid: GUID });
    }
  });

  it('sends the feed as subscribed, so the server checks the same feed; the key is the canonical one', () => {
    const feedUrl = 'https://Feeds.example.com/show/';
    const plan = planAdTimesAsk(publicEpisode({ feedUrl, episodeGuid: ` ${GUID} ` }));
    assert.ok(plan.ask);
    assert.deepEqual(plan.payload, { episodeKey: computeEpisodeKey({ feedUrl: canonicalizeUrlWithoutQuery(feedUrl, true), guid: GUID }), feedUrl, guid: GUID });
    assert.equal(plan.episodeKey, captureEpisodeKey(publicEpisode({ feedUrl, episodeGuid: GUID })));
  });

  it('never asks with Smart Skip off, for a private feed, imported media or a local file', () => {
    const blocked: [Partial<AdTimesAskInput>, string][] = [
      [{ smartSkipMode: 'off' }, 'smart_skip_off'],
      [{ feedUrl: `${FEED}?token=secret` }, 'private'],
      [{ username: 'member' }, 'private'],
      [{ hasPassword: true }, 'private'],
      [{ isImportedMedia: true }, 'private'],
      [{ feedUrl: '' }, 'private'],
      [{ mediaUrl: 'file:///var/mobile/ep201.mp3' }, 'private'],
      [{ mediaUrl: '' }, 'not_web'],
      [{ episodeGuid: '  ' }, 'no_feed_identity'],
      [{ episodeGuid: `archived-copy:${'d'.repeat(64)}` }, 'key_mismatch'],
    ];
    for (const [overrides, reason] of blocked) {
      assert.deepEqual(planAdTimesAsk(publicEpisode(overrides)), { ask: false, reason }, JSON.stringify(overrides));
    }
  });

  it('never sends a GUID the app made up for an item without one, which can carry the audio link', () => {
    const derived = [
      'guid_0a1b2c3d4e5f6g',
      MEDIA,
      `${MEDIA}?listener_id=42`,
      'https://cdn.example.com/other/ep201-old.mp3',
      'https://cdn.example.com/download.php?id=1&listener_id=42'.replace('download.php', 'coin-stories/ep201.mp3'),
    ];
    for (const episodeGuid of derived) {
      assert.deepEqual(planAdTimesAsk(publicEpisode({ episodeGuid })), { ask: false, reason: 'derived_guid' }, episodeGuid);
    }
    // An audio address with no file extension: the same path is the same address.
    const script = 'https://cdn.example.com/download.php?id=201';
    assert.deepEqual(planAdTimesAsk(publicEpisode({ mediaUrl: script, episodeGuid: `${script}&listener_id=42` })), {
      ask: false,
      reason: 'derived_guid',
    });
    // A feed's own GUID: a tag, an opaque id, a permalink (WordPress keeps a query in it).
    for (const episodeGuid of ['tag:example.com,2026:201', 'a1b2c3', 'https://coinstories.example.com/?p=201', 'https://coinstories.example.com/episodes/201']) {
      assert.equal(planAdTimesAsk(publicEpisode({ episodeGuid })).ask, true, episodeGuid);
    }
  });

  it('drops the fragment of the feed address it sends', () => {
    const plan = planAdTimesAsk(publicEpisode({ feedUrl: `${FEED}#listener=42` }));
    assert.ok(plan.ask);
    assert.equal(plan.payload.feedUrl, FEED);
    assert.equal(plan.episodeKey, KEY);
  });

  it("never sends the audio link or a length, which can carry the listener's own cut", () => {
    const plan = planAdTimesAsk({ ...publicEpisode({ mediaUrl: `${MEDIA}?listener_id=client-42` }), durationSec: 3678 } as AdTimesEpisode);
    assert.ok(plan.ask);
    assert.deepEqual(Object.keys(plan.payload).sort(), ['episodeKey', 'feedUrl', 'guid']);
  });

  it('asks once per episode until its answer allows another ask', () => {
    assert.equal(mayAskForAdTimes(undefined, START_MS), true);
    assert.equal(mayAskForAdTimes({ kind: 'asking' }, START_MS), false);
    assert.equal(mayAskForAdTimes({ kind: 'ready' }, START_MS), false);
    assert.equal(mayAskForAdTimes({ kind: 'pending', sinceMs: START_MS }, START_MS + AD_POLL_WINDOW_MS - 1), false);
    assert.equal(mayAskForAdTimes({ kind: 'pending', sinceMs: START_MS }, START_MS + AD_POLL_WINDOW_MS), true);
    assert.equal(mayAskForAdTimes({ kind: 'held', untilMs: START_MS + 10 }, START_MS + 9), false);
    assert.equal(mayAskForAdTimes({ kind: 'held', untilMs: START_MS + 10 }, START_MS + 10), true);
  });

  it('waits out each unavailable reason as the server keeps it', () => {
    const ready: AdTimesRequestAnswer = { status: 'ready', adSegments: [], possibleAdSegments: [] };
    assert.deepEqual(recordForAdTimesAnswer(ready, START_MS), { kind: 'ready' });
    const pending: AdTimesRequestAnswer = { status: 'pending', partial: false, adSegments: [], possibleAdSegments: [] };
    assert.deepEqual(recordForAdTimesAnswer(pending, START_MS), { kind: 'pending', sinceMs: START_MS });
    const held = (reason: 'capped' | 'failed' | 'too_long' | 'unverified' | 'unknown') =>
      recordForAdTimesAnswer({ status: 'unavailable', reason }, START_MS);
    assert.deepEqual(held('capped'), { kind: 'held', untilMs: Date.UTC(2026, 11, 16) });
    assert.deepEqual(held('failed'), { kind: 'held', untilMs: START_MS + AD_ASK_FAILED_HOLD_MS });
    assert.deepEqual(held('too_long'), { kind: 'held', untilMs: Infinity });
    // A feed check that failed may pass later (the server forgets it after 10 minutes).
    assert.deepEqual(held('unverified'), { kind: 'held', untilMs: START_MS + AD_ASK_RECHECK_HOLD_MS });
    assert.deepEqual(held('unknown'), { kind: 'held', untilMs: START_MS + AD_ASK_RECHECK_HOLD_MS });
  });

  it('holds until the time the server gives, for every reason it can change', () => {
    const answer = (reason: 'capped' | 'failed' | 'unverified' | 'too_long') =>
      recordForAdTimesAnswer({ status: 'unavailable', reason, retryAfterSec: 120 }, START_MS);
    for (const reason of ['capped', 'failed', 'unverified'] as const) {
      assert.deepEqual(answer(reason), { kind: 'held', untilMs: START_MS + 120_000 }, reason);
    }
    assert.deepEqual(answer('too_long'), { kind: 'held', untilMs: Infinity });
  });

  it('finds the next 00:00 UTC', () => {
    assert.equal(nextUtcMidnightMs(Date.UTC(2026, 11, 15, 23, 59, 59)), Date.UTC(2026, 11, 16));
    assert.equal(nextUtcMidnightMs(Date.UTC(2026, 11, 31, 0, 0, 0)), Date.UTC(2027, 0, 1));
  });

  it("holds new asks for a rate limit's wait and retries the episode then; a missing route holds all, a refusal only this one", () => {
    const limited = recordForAdTimesError(new NotesApiError('RATE_LIMITED', 'x', { statusCode: 429, retryAfterSec: 120 }), START_MS);
    assert.deepEqual(limited, { record: null, holdAllUntilMs: START_MS + 120_000, retryAtMs: START_MS + 120_000, comeBackLater: true });
    // A busy server holds only this episode, for its wait (30 s when it names none).
    const busy = recordForAdTimesError(new NotesApiError('SERVER_ERROR', 'x', { statusCode: 503, serverCode: 'AD_JOBS_BUSY' }), START_MS);
    assert.deepEqual(busy, { record: null, retryAtMs: START_MS + 30_000, comeBackLater: true });
    const limitedNoWait = recordForAdTimesError(new NotesApiError('RATE_LIMITED', 'x', { statusCode: 429 }), START_MS);
    assert.equal(limitedNoWait.holdAllUntilMs, START_MS + AD_ASK_RATE_LIMIT_HOLD_MS);
    for (const statusCode of [404, 405, 501]) {
      const missing = recordForAdTimesError(new NotesApiError('SERVER_ERROR', 'x', { statusCode }), START_MS);
      assert.equal(missing.holdAllUntilMs, START_MS + AD_ASK_ROUTE_MISSING_HOLD_MS, String(statusCode));
      assert.equal(missing.retryAtMs, undefined);
    }
    const refused = recordForAdTimesError(new NotesApiError('INVALID_INPUT', 'x', { statusCode: 400 }), START_MS);
    assert.deepEqual(refused, { record: { kind: 'held', untilMs: Infinity } });
  });

  it('retries a transient failure later, never holding the episode for the session', () => {
    for (const err of [new NotesApiError('NETWORK', 'offline'), new NotesApiError('SERVER_ERROR', 'x', { statusCode: 503 }), new Error('boom')]) {
      const after = START_MS + AD_ASK_ERROR_RETRY_MS;
      assert.deepEqual(recordForAdTimesError(err, START_MS), { record: { kind: 'held', untilMs: after }, retryAtMs: after });
    }
    const busy = recordForAdTimesError(new NotesApiError('SERVER_ERROR', 'busy', { statusCode: 503, retryAfterSec: 30 }), START_MS);
    assert.deepEqual(busy, { record: { kind: 'held', untilMs: START_MS + 30_000 }, retryAtMs: START_MS + 30_000 });
  });
});

describe('when to poll for ad times', () => {
  it('waits 5 s, 10 s, then every 20 s, longer when the server asks', () => {
    assert.deepEqual([0, 1, 2, 3, 9].map((n) => adPollDelayMs(n)), [5_000, 10_000, 20_000, 20_000, 20_000]);
    assert.equal(adPollDelayMs(0, 30), 30_000);
    assert.equal(adPollDelayMs(2, 1), 20_000);
    assert.equal(adPollDelayMs(0, 86_400), AD_POLL_WINDOW_MS);
  });

  it('polls only for an episode playing, downloading or next in the queue', () => {
    const base = {
      episodeId: 'ep-1',
      currentEpisodeId: 'ep-9',
      isPlaying: true,
      downloading: false,
      nextEpisodeId: 'ep-8',
      appInBackground: false,
      smartSkipOn: true,
    };
    assert.equal(isAdPollAudience({ ...base, currentEpisodeId: 'ep-1' }), true);
    // A paused episode in the player is not about to be heard.
    assert.equal(isAdPollAudience({ ...base, currentEpisodeId: 'ep-1', isPlaying: false }), false);
    assert.equal(isAdPollAudience({ ...base, downloading: true }), true);
    assert.equal(isAdPollAudience({ ...base, nextEpisodeId: 'ep-1' }), true);
    assert.equal(isAdPollAudience(base), false);
    assert.equal(isAdPollAudience({ ...base, currentEpisodeId: 'ep-1', smartSkipOn: false }), false);
    // In the background only the episode that plays is polled.
    assert.equal(isAdPollAudience({ ...base, appInBackground: true, currentEpisodeId: 'ep-1' }), true);
    assert.equal(isAdPollAudience({ ...base, appInBackground: true, currentEpisodeId: 'ep-1', isPlaying: false }), false);
    assert.equal(isAdPollAudience({ ...base, appInBackground: true, downloading: true }), false);
    assert.equal(isAdPollAudience({ ...base, appInBackground: true, nextEpisodeId: 'ep-1' }), false);
  });
});

describe('who is about to hear an episode, as the player says now', () => {
  const view = (overrides: Partial<Parameters<typeof anyAdPollAudience>[1]> = {}) => ({
    currentEpisodeId: 'ep-1',
    isPlaying: true,
    nextEpisodeId: 'ep-2',
    appInBackground: false,
    episode: (id: string) => (id === 'gone' ? null : { eligible: true, downloading: id === 'ep-3' }),
    ...overrides,
  });

  it('reads each episode as it is now: gone, or no longer eligible, it is not polled', () => {
    assert.equal(anyAdPollAudience(new Set(['ep-1']), view()), true);
    assert.equal(anyAdPollAudience(new Set(['ep-2']), view()), true);
    assert.equal(anyAdPollAudience(new Set(['ep-3']), view()), true);
    assert.equal(anyAdPollAudience(new Set(['ep-4']), view()), false);
    assert.equal(anyAdPollAudience(new Set(['gone', 'ep-4']), view()), false);
    assert.equal(anyAdPollAudience(new Set(['ep-4', 'ep-1']), view()), true);
    // Smart Skip turned off, the show made private: no longer eligible.
    const ineligible = view({ episode: () => ({ eligible: false, downloading: true }) });
    assert.equal(anyAdPollAudience(new Set(['ep-1']), ineligible), false);
  });

  it('notices every change that can move the audience', () => {
    const base = {
      currentEpisodeId: 'ep-1',
      isPlaying: true,
      queueEpisodeIds: ['ep-1', 'ep-2'],
      episodes: [],
      podcasts: [],
      settings: {},
      playlists: [],
    };
    assert.equal(adAudienceChanged(base, { ...base }), false);
    for (const change of [
      { currentEpisodeId: 'ep-2' },
      { isPlaying: false },
      { queueEpisodeIds: ['ep-1', 'ep-3'] },
      { episodes: [] },
      { podcasts: [] },
      { settings: {} },
      { playlists: [] },
    ]) {
      assert.equal(adAudienceChanged(base, { ...base, ...change }), true, Object.keys(change)[0]);
    }
  });
});

/** Pollers over a fake clock; `answers` gives each poll's outcome in turn ('none' after). */
function pollerHarness(answers: AdPollOutcome['result'][] = []) {
  const clock = fakeClock();
  const pollTimes: number[] = [];
  const applied: number[] = [];
  let audience = true;
  const pollers = new AdTimesPollers({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isAudience: () => audience,
    poll: async () => {
      const at = clock.now();
      pollTimes.push(at - START_MS);
      return { result: answers.shift() ?? { kind: 'none' }, apply: () => applied.push(at - START_MS) };
    },
  });
  return {
    clock,
    pollers,
    pollTimes,
    applied,
    setAudience: (value: boolean) => {
      audience = value;
    },
  };
}

describe('the ad times poller', () => {
  it('polls at 5 s, 15 s, 35 s, 55 s and stops on a final answer', async () => {
    const h = pollerHarness([{ kind: 'none' }, { kind: 'partial' }, { kind: 'none' }, { kind: 'final' }]);
    assert.equal(h.pollers.start(KEY, 'ep-201', START_MS), true);
    await h.clock.advance(120_000);
    assert.deepEqual(h.pollTimes, [5_000, 15_000, 35_000, 55_000]);
    assert.deepEqual(h.applied, h.pollTimes);
    assert.equal(h.pollers.isPolling(KEY), false);
    assert.equal(h.clock.pendingTimers(), 0);
  });

  it('stops on an unavailable answer', async () => {
    const h = pollerHarness([{ kind: 'unavailable' }]);
    h.pollers.start(KEY, 'ep-201', START_MS);
    await h.clock.advance(60_000);
    assert.deepEqual(h.pollTimes, [5_000]);
    assert.equal(h.pollers.isPolling(KEY), false);
  });

  it('stops 10 minutes after the job was first seen pending', async () => {
    const h = pollerHarness();
    h.pollers.start(KEY, 'ep-201', START_MS);
    await h.clock.advance(15 * 60_000);
    assert.equal(h.pollers.isPolling(KEY), false);
    assert.equal(h.clock.pendingTimers(), 0);
    assert.ok(h.pollTimes.every((t) => t < AD_POLL_WINDOW_MS));
    assert.equal(h.pollTimes.length, 2 + Math.floor((AD_POLL_WINDOW_MS - 1 - 15_000) / 20_000));
    // A job seen pending 10 minutes ago is not polled again.
    assert.equal(h.pollers.start(KEY, 'ep-201', START_MS), false);
  });

  it('stops when nobody is about to hear the episode, and never starts for it', async () => {
    const h = pollerHarness();
    h.pollers.start(KEY, 'ep-201', START_MS);
    await h.clock.advance(5_000);
    h.setAudience(false);
    await h.clock.advance(60_000);
    assert.deepEqual(h.pollTimes, [5_000]);
    assert.equal(h.pollers.isPolling(KEY), false);
    assert.equal(h.pollers.start(KEY, 'ep-201', h.clock.now()), false);
  });

  it('runs one poller per episode', async () => {
    const h = pollerHarness();
    h.pollers.start(KEY, 'ep-201', START_MS);
    h.pollers.start(KEY, 'ep-201', START_MS);
    h.pollers.start(KEY, 'ep-copy', START_MS);
    assert.equal(h.clock.pendingTimers(), 1);
    await h.clock.advance(5_000);
    assert.deepEqual(h.pollTimes, [5_000]);
  });

  it('drops the answer of a poll cancelled while it ran', async () => {
    const clock = fakeClock();
    let release: (outcome: AdPollOutcome) => void = () => {};
    let applied = 0;
    const pollers = new AdTimesPollers({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      isAudience: () => true,
      poll: () => new Promise<AdPollOutcome>((resolve) => (release = resolve)),
    });
    pollers.start(KEY, 'ep-201', START_MS);
    await clock.advance(5_000);
    pollers.stop(KEY);
    release({ result: { kind: 'final' }, apply: () => (applied += 1) });
    await clock.flush();
    assert.equal(applied, 0);
    assert.equal(clock.pendingTimers(), 0);
  });

  it('runs a due poll from a status tick when timers do not fire (Android in the background)', async () => {
    const h = pollerHarness();
    h.pollers.start(KEY, 'ep-201', START_MS);
    h.clock.skip(4_999);
    h.pollers.pump();
    await h.clock.flush();
    assert.deepEqual(h.pollTimes, []);
    h.clock.skip(1);
    h.pollers.pump();
    h.pollers.pump();
    await h.clock.flush();
    assert.deepEqual(h.pollTimes, [5_000]);
  });

  it('honours a wait the server asked for after an error', async () => {
    const h = pollerHarness([{ kind: 'error', retryAfterSec: 60 }]);
    h.pollers.start(KEY, 'ep-201', START_MS);
    await h.clock.advance(70_000);
    assert.deepEqual(h.pollTimes, [5_000, 65_000]);
  });

  it('stops only the pollers nobody hears when the app goes to the background', () => {
    const clock = fakeClock();
    const heard = new Set(['ep-playing']);
    let inBackground = false;
    const pollers = new AdTimesPollers({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      isAudience: (ids) => !inBackground || [...ids].some((id) => heard.has(id)),
      poll: async () => ({ result: { kind: 'none' } }),
    });
    pollers.start('k-playing', 'ep-playing', START_MS);
    pollers.start('k-downloading', 'ep-downloading', START_MS);
    inBackground = true;
    pollers.stopUnheard();
    assert.equal(pollers.isPolling('k-playing'), true);
    assert.equal(pollers.isPolling('k-downloading'), false);
  });
});

describe('what Smart Skip keeps of an answer', () => {
  const update = (overrides: Partial<AdTimesUpdate> = {}): AdTimesUpdate => ({
    episodeKey: KEY,
    adSegments: [ad(120, 180)],
    possibleAdSegments: [],
    durationSec: 3600,
    partial: false,
    ...overrides,
  });

  it('saves a final, keeps a partial in memory, and never lets a partial replace a final', () => {
    assert.deepEqual(planAdTimesUpdate(update(), false), { apply: true, persist: true });
    assert.deepEqual(planAdTimesUpdate(update(), true), { apply: true, persist: true });
    assert.deepEqual(planAdTimesUpdate(update({ partial: true }), false), { apply: true, persist: false });
    assert.deepEqual(planAdTimesUpdate(update({ partial: true }), true), { apply: false, persist: false });
    assert.deepEqual(planAdTimesUpdate(update({ partial: true, adSegments: [] }), false), { apply: false, persist: false });
  });

  it('puts a partial under the episode key, so the length rule decides whether it auto-skips', () => {
    const patch = withAdTimes(emptyMaps(), update({ partial: true, audioHash: AUDIO_HASH }), false);
    assert.deepEqual(patch?.adSegmentsByKey, { [KEY]: [ad(120, 180)] });
    assert.deepEqual(patch?.adDurationSecByKey, { [KEY]: 3600 });
    assert.equal(patch?.exactAdSegmentsByAudioHash, undefined);
  });

  it("keeps an exact ad-free final, and leaves the episode's own ad times for a stream", () => {
    const maps = { ...emptyMaps(), ...withAdTimes(emptyMaps(), update({ partial: true }), false) };
    const patch = withAdTimes(maps, update({ audioHash: AUDIO_HASH, adSegments: [] }), true);
    assert.deepEqual(patch, {
      exactAdSegmentsByAudioHash: { [AUDIO_HASH]: [] },
      exactPossibleAdSegmentsByAudioHash: { [AUDIO_HASH]: [] },
    });
  });

  it('changes nothing for an empty episode final, unless it replaces a partial', () => {
    assert.equal(withAdTimes(emptyMaps(), update({ adSegments: [] }), false), null);
    const maps = { ...emptyMaps(), ...withAdTimes(emptyMaps(), update({ partial: true }), false) };
    const patch = withAdTimes(maps, update({ adSegments: [], durationSec: undefined }), true);
    assert.deepEqual(patch, { adSegmentsByKey: {}, possibleAdSegmentsByKey: {}, adDurationSecByKey: {} });
  });

  it('reads lookups and request answers as updates', () => {
    const hit: AdTimestampsLookupResult = { hit: true, matchType: 'episodeKey', adSegments: [ad(1, 60)], durationSec: 3600 };
    assert.equal(lookupUpdate(KEY, { hit: false, adSegments: [] }), null);
    assert.deepEqual(lookupUpdate(KEY, hit), { episodeKey: KEY, adSegments: [ad(1, 60)], possibleAdSegments: [], durationSec: 3600, partial: false });
    assert.equal(lookupUpdate(KEY, { ...hit, matchType: 'audioHash' }, AUDIO_HASH)?.audioHash, AUDIO_HASH);
    assert.equal(lookupUpdate(KEY, { ...hit, matchType: 'audioHash' }), null);
    assert.equal(lookupUpdate(KEY, { ...hit, matchType: undefined }), null);
    assert.equal(lookupUpdate(KEY, { hit: false, adSegments: [ad(1, 60)], partial: true })?.partial, true);

    const pending: AdTimesRequestAnswer = { status: 'pending', partial: true, adSegments: [ad(1, 60)], possibleAdSegments: [] };
    assert.equal(requestUpdate(KEY, pending)?.partial, true);
    assert.equal(requestUpdate(KEY, { status: 'ready', adSegments: [], possibleAdSegments: [] })?.partial, false);
    assert.equal(requestUpdate(KEY, { status: 'unavailable', reason: 'capped' }), null);
  });

  it('knows final ad times are on the device, but not a partial or times to renew', () => {
    const q = { held: 'none' as const, noteHasAdTimes: false, hasLocalFile: true };
    const exact = { ...emptyMaps(), exactAdSegmentsByAudioHash: { [AUDIO_HASH]: [] } };
    assert.equal(holdsFinalAdTimes(emptyMaps(), { ...q, held: 'final' }), true);
    for (const held of ['none', 'partial', 'renewing'] as const) {
      assert.equal(holdsFinalAdTimes(emptyMaps(), { ...q, held }), false);
      assert.equal(holdsFinalAdTimes(emptyMaps(), { ...q, held, noteHasAdTimes: true }), true);
      assert.equal(holdsFinalAdTimes(exact, { ...q, held, audioHash: AUDIO_HASH }), true);
      // A file's exact match says nothing of a stream of the episode (the download is gone).
      assert.equal(holdsFinalAdTimes(exact, { ...q, held, audioHash: AUDIO_HASH, hasLocalFile: false }), false);
    }
  });

  it('never takes a partial audio-hash match for an exact final', () => {
    const partialExact: AdTimestampsLookupResult = { hit: true, matchType: 'audioHash', partial: true, adSegments: [ad(1, 60)] };
    const update = lookupUpdate(KEY, partialExact, AUDIO_HASH);
    assert.equal(update?.partial, true);
    assert.equal(update?.audioHash, undefined);
    assert.equal(classifyLookup(KEY, { ...partialExact, unavailable: true, unavailableReason: 'capped' }, AUDIO_HASH).update?.audioHash, undefined);
  });

  it('reads what a lookup says about the job, the status first', () => {
    const partialAds = { hit: true, matchType: 'episodeKey' as const, adSegments: [ad(30, 90)], partial: true };
    assert.deepEqual(classifyLookup(KEY, { hit: false, adSegments: [], pending: true, retryAfterSec: 5 }), {
      update: null,
      job: 'pending',
      retryAfterSec: 5,
    });
    const running = classifyLookup(KEY, { ...partialAds, pending: true });
    assert.equal(running.job, 'pending');
    assert.equal(running.update?.partial, true);
    const failed = classifyLookup(KEY, { ...partialAds, unavailable: true, unavailableReason: 'failed', retryAfterSec: 600 });
    assert.equal(failed.job, 'unavailable');
    assert.equal(failed.reason, 'failed');
    assert.equal(failed.retryAfterSec, 600);
    assert.equal(failed.update?.partial, true);
    assert.equal(classifyLookup(KEY, { hit: false, adSegments: [], unavailable: true }).reason, 'unknown');
    assert.equal(classifyLookup(KEY, { hit: true, matchType: 'episodeKey', adSegments: [] }).job, 'final');
    // A miss, or a partial no job stands behind (a restart lost it): nothing runs.
    assert.equal(classifyLookup(KEY, { hit: false, adSegments: [] }).job, 'none');
    const orphan = classifyLookup(KEY, partialAds);
    assert.equal(orphan.job, 'none');
    assert.equal(orphan.update?.partial, true);
  });
});

describe('a partial then a final reach Smart Skip on the next tick', () => {
  const apply = (maps: AdTimesMaps, u: AdTimesUpdate, heldPartial: boolean): AdTimesMaps => ({
    ...maps,
    ...withAdTimes(maps, u, heldPartial),
  });
  /** The segments the player's tick resolves for this file, as `getSmartSkipSegmentsForEpisode` does. */
  const resolveFor = (maps: AdTimesMaps, playingDurationSec: number) =>
    resolveFallbackEpisodeAdSegments({
      playingDurationSec,
      clampDurationSec: playingDurationSec,
      cachedAdSegments: maps.adSegmentsByKey[KEY],
      cachedPossibleAdSegments: maps.possibleAdSegmentsByKey[KEY],
      cachedDurationSec: maps.adDurationSecByKey[KEY],
    });
  const partial: AdTimesUpdate = { episodeKey: KEY, adSegments: [ad(120, 180)], possibleAdSegments: [], durationSec: 3600, partial: true };

  it('skips an ad that arrives while the playhead is inside it', () => {
    let maps = emptyMaps();
    const playheadSec = 150;
    assert.equal(findSmartSkipTarget(playheadSec, resolveFor(maps, 3600.4).autoSkip, NO_KEYS), null);
    maps = apply(maps, partial, false);
    const target = findSmartSkipTarget(playheadSec, resolveFor(maps, 3600.4).autoSkip, NO_KEYS);
    assert.equal(target?.startSec, 120);
    assert.equal(target?.endSec, 180);
  });

  it('then the final adds the later ads, and a late partial changes nothing', () => {
    let maps = apply(emptyMaps(), partial, false);
    const final: AdTimesUpdate = { ...partial, adSegments: [ad(120, 180), ad(2400, 2460)], partial: false };
    maps = apply(maps, final, true);
    assert.equal(findSmartSkipTarget(2430, resolveFor(maps, 3600.4).autoSkip, NO_KEYS)?.startSec, 2400);
    const plan = planAdTimesUpdate(partial, true);
    assert.equal(plan.apply, false);
  });

  it('skips the rest of an ad the final extends past an automatic skip of its partial', () => {
    // The partial knew 570–600; auto-skip took it. At 601 the final says the ad runs to 640.
    const skipped = [{ startSec: 570, endSec: 600 }];
    const final = resolveFor(apply(emptyMaps(), { ...partial, adSegments: [ad(570, 640)], partial: false }, true), 3600.4).autoSkip;
    const target = findSmartSkipTarget(601, final, NO_KEYS, [], skipped);
    assert.equal(target?.endSec, 640);
    // Still once: an ad auto-skip took to its end is not taken again (the seek landed short).
    assert.equal(findSmartSkipTarget(600, final, NO_KEYS, [], [{ startSec: 570, endSec: 640 }]), null);
    // Nor one whose end the final moved by less than what a skip must leave.
    const nudged = [{ ...final[0], endSec: 601.5 }];
    assert.equal(findSmartSkipTarget(598, nudged, NO_KEYS, [], skipped), null);
    // A listener's dismissal or rewind still keeps the whole ad.
    assert.equal(findSmartSkipTarget(601, final, NO_KEYS, skipped), null);
  });

  it('never skips an ad twice when new final times replace the old ones as it plays (ADR-061)', () => {
    const resolve = (adSegments: NoteAdSegment[]) =>
      resolveFor(apply(emptyMaps(), { ...partial, adSegments, partial: false }, true), 3600.4).autoSkip;
    // The old times had an ad at 570-600; auto-skip took it and playback goes on from 600.
    const skipped = [{ startSec: 570, endSec: 600 }];
    for (const again of [ad(570, 600), ad(560, 595), ad(575, 601)]) {
      for (const positionSec of [598, 600, 601]) {
        assert.equal(findSmartSkipTarget(positionSec, resolve([again]), NO_KEYS, [], skipped), null);
      }
    }
    // In the show, new ads elsewhere move nothing, and an ad the listener undid stays undone.
    assert.equal(findSmartSkipTarget(700, resolve([ad(100, 160), ad(900, 960)]), NO_KEYS, [], skipped), null);
    assert.equal(findSmartSkipTarget(580, resolve([ad(565, 610)]), NO_KEYS, skipped), null);
  });

  it('keeps the 1.0.3 length rule: another cut gets the Skip Ad button, not an auto-skip', () => {
    const maps = apply(emptyMaps(), partial, false);
    const resolved = resolveFor(maps, 3500);
    assert.deepEqual(resolved.autoSkip, []);
    assert.equal(resolved.possible[0]?.startSec, 120);
    // With no length from the server, it is never auto-skipped either.
    const unmeasured = apply(emptyMaps(), { ...partial, durationSec: undefined }, false);
    assert.deepEqual(resolveFor(unmeasured, 3600).autoSkip, []);
  });
});

/** The service over fakes: every request, lookup and apply is recorded. */
function serviceHarness(options: {
  answers?: (AdTimesRequestAnswer | Error)[];
  lookups?: (AdTimestampsLookupResult | Error)[];
  holdsFinal?: boolean;
  /** The episode's times came from an older version: asked for once more. */
  renewing?: boolean;
  startMs?: number;
} = {}) {
  const clock = fakeClock(options.startMs);
  const requests: AdTimesRequestPayload[] = [];
  const lookups: number[] = [];
  const applied: AdTimesUpdate[] = [];
  const audience = new Set<string>(['ep-201']);
  /** The library as it is now: what a retry reads. */
  const library = new Map<string, AdTimesEpisode | null>([
    ['ep-201', publicEpisode()],
    ['ep-202', publicEpisode({ episodeId: 'ep-202', episodeGuid: 'coin-stories-ep-202' })],
  ]);
  let holdsFinal = options.holdsFinal ?? false;
  let renewing = options.renewing ?? false;
  const answers = options.answers ?? [];
  const lookupAnswers = options.lookups ?? [];
  const deps: AdTimesServiceDeps = {
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    request: async (payload) => {
      requests.push(payload);
      const next = answers.shift() ?? { status: 'pending', partial: false, adSegments: [], possibleAdSegments: [] };
      if (next instanceof Error) throw next;
      return next;
    },
    lookup: async () => {
      lookups.push(clock.now() - START_MS);
      // The job runs until an answer says otherwise.
      const next = lookupAnswers.shift() ?? { hit: false, adSegments: [], pending: true };
      if (next instanceof Error) throw next;
      return { result: next };
    },
    resolve: (episodeId) => library.get(episodeId) ?? null,
    holdsFinal: () => holdsFinal,
    isRenewal: () => renewing,
    apply: (u) => {
      applied.push(u);
      // As the store: older times without ads change nothing.
      if (u.redo && u.adSegments.length === 0) return;
      if (!u.partial) renewing = Boolean(u.redo);
      // As the store: an empty episode final keeps nothing, so nothing on the device says "done".
      if (!u.partial && !u.redo && (u.adSegments.length > 0 || u.possibleAdSegments.length > 0)) holdsFinal = true;
    },
    isAudience: (ids) => [...ids].some((id) => audience.has(id)),
  };
  return { clock, service: createAdTimesService(deps), requests, lookups, applied, audience, library };
}

describe('the ad times service', () => {
  it('asks at once for a public episode, and only once', async () => {
    const h = serviceHarness({ answers: [{ status: 'ready', adSegments: [ad(60, 120)], possibleAdSegments: [], durationSec: 3600 }] });
    const first = h.service.ask(publicEpisode());
    const second = h.service.ask(publicEpisode());
    await Promise.all([first, second]);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].episodeKey, KEY);
    assert.deepEqual(h.applied, [{ episodeKey: KEY, adSegments: [ad(60, 120)], possibleAdSegments: [], durationSec: 3600, partial: false }]);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
    assert.equal(h.clock.pendingTimers(), 0);
  });

  it('a ready answer to the ask brings the final’s anchors with one lookup (review round 2, Astra F14)', async () => {
    const anchors = parseDaiAnchors(wireAnchors({ frames: randomFrames(5000, rng(3)), blocks: [{ startSec: 30, endSec: 300 }] }))!;
    const final = { hit: true, matchType: 'episodeKey', adSegments: [ad(0, 30)], possibleAdSegments: [], durationSec: 320, daiAnchors: anchors } as AdTimestampsLookupResult;
    const h = serviceHarness({ answers: [{ status: 'ready', adSegments: [ad(0, 30)], possibleAdSegments: [], durationSec: 320 }], lookups: [final] });
    await h.service.ask(publicEpisode());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.lookups.length, 1);
    assert.equal(h.applied.at(-1)?.daiAnchors?.id, anchors.id);
  });

  it('brings the anchors for an exact match once a session, and again after a lookup that failed (final check, Carbon F2)', async () => {
    const anchors = parseDaiAnchors(wireAnchors({ frames: randomFrames(5000, rng(4)), blocks: [{ startSec: 30, endSec: 300 }] }))!;
    const final = { hit: true, matchType: 'episodeKey', adSegments: [ad(0, 30)], possibleAdSegments: [], durationSec: 320, daiAnchors: anchors } as AdTimestampsLookupResult;
    const h = serviceHarness({ lookups: [new Error('offline') as never, final] });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    h.service.fetchAnchorsOnce(KEY);
    h.service.fetchAnchorsOnce(KEY);
    await settle();
    assert.equal(h.lookups.length, 1, 'one lookup at a time');
    h.service.fetchAnchorsOnce(KEY);
    await settle();
    assert.equal(h.lookups.length, 2, 'asked again after a failure');
    assert.equal(h.applied.at(-1)?.daiAnchors?.id, anchors.id);
    h.service.fetchAnchorsOnce(KEY);
    await settle();
    assert.equal(h.lookups.length, 2, 'once a session after it answered');
  });

  it('sends nothing with Smart Skip off, for a private feed, imported media, or ad times on the device', async () => {
    const h = serviceHarness();
    await h.service.ask(publicEpisode({ smartSkipMode: 'off' }));
    await h.service.ask(publicEpisode({ feedUrl: `${FEED}?token=abc` }));
    await h.service.ask(publicEpisode({ isImportedMedia: true }));
    assert.equal(h.requests.length, 0);
    const held = serviceHarness({ holdsFinal: true });
    await held.service.ask(publicEpisode());
    assert.equal(held.requests.length, 0);
  });

  it('polls a pending job, applies the partial at once and the final, then stops', async () => {
    const h = serviceHarness({
      answers: [{ status: 'pending', partial: true, adSegments: [ad(120, 180)], possibleAdSegments: [], retryAfterSec: 5 }],
      lookups: [
        { hit: false, adSegments: [], pending: true },
        { hit: true, matchType: 'episodeKey', partial: true, pending: true, adSegments: [ad(120, 180), ad(400, 460)], durationSec: 3600 },
        { hit: true, matchType: 'episodeKey', adSegments: [ad(120, 180), ad(400, 460), ad(2400, 2460)], durationSec: 3600 },
      ],
    });
    await h.service.ask(publicEpisode());
    assert.deepEqual(h.applied.map((u) => [u.partial, u.adSegments.length]), [[true, 1]]);
    await h.clock.advance(10 * 60_000);
    assert.deepEqual(h.lookups, [5_000, 15_000, 35_000]);
    assert.deepEqual(h.applied.map((u) => [u.partial, u.adSegments.length]), [[true, 1], [true, 2], [false, 3]]);
    assert.equal(h.service.isPolling(KEY), false);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
  });

  it('asks for older ad times once a session, whatever the answer (ADR-061)', async () => {
    const refusals: AdTimesRequestAnswer[] = [{ status: 'unavailable', reason: 'capped', retryAfterSec: 60 }];
    const failures = [
      new Error('offline'),
      new NotesApiError('RATE_LIMITED', 'x', { statusCode: 429, retryAfterSec: 30 }),
      new NotesApiError('SERVER_ERROR', 'x', { statusCode: 503, retryAfterSec: 5, serverCode: 'AD_JOBS_BUSY' }),
    ];
    assert.equal(AD_ASK_MAX_PER_RENEWAL, 1);
    for (const answer of [...refusals, ...failures]) {
      const h = serviceHarness({ renewing: true, answers: [answer] });
      await h.service.ask(publicEpisode());
      await h.clock.advance(2 * 60 * 60_000);
      await h.service.ask(publicEpisode());
      assert.equal(h.requests.length, 1);
      assert.deepEqual(h.applied, []);
      assert.equal(h.clock.pendingTimers(), 0);
    }
  });

  it('polls a new search for older ad times to its final, and brings its anchors (ADR-061)', async () => {
    const old = { hit: true, matchType: 'episodeKey' as const, adSegments: [ad(1, 60)] };
    const h = serviceHarness({ renewing: true, lookups: [{ ...old, redo: 'pending', retryAfterSec: 30 }, { ...old, adSegments: [ad(5, 50)] }] });
    await h.service.ask(publicEpisode());
    await h.clock.advance(60 * 60_000);
    assert.deepEqual(h.lookups, [5_000, 35_000]);
    // The store decides what an older answer adds; the last word is the final's.
    assert.deepEqual(h.applied.filter((u) => !u.partial).map((u) => [u.redo, u.adSegments[0].startSec]), [['pending', 1], [undefined, 5]]);
    assert.equal(h.service.isPolling(KEY), false);
  });

  it('round 1: a redo answer settles no anchors: the final that follows still brings its own', async () => {
    const anchorsFor = (seed: number) =>
      parseDaiAnchors(wireAnchors({ frames: randomFrames(5000, rng(seed)), blocks: [{ startSec: 30, endSec: 300 }] }))!;
    const [older, newer] = [anchorsFor(7), anchorsFor(8)];
    const final = { hit: true, matchType: 'episodeKey' as const, adSegments: [ad(0, 30)], durationSec: 320 };
    const h = serviceHarness({
      renewing: true,
      answers: [{ status: 'ready', adSegments: [ad(0, 30)], possibleAdSegments: [], durationSec: 320 }],
      lookups: [{ ...final, daiAnchors: older, redo: 'available' }, { ...final, daiAnchors: newer }],
    });
    // The older record's lookup is still on its way when the ask answers the final.
    h.service.fetchAnchorsOnce(KEY);
    await h.service.ask(publicEpisode());
    await h.clock.flush();
    assert.equal(h.lookups.length, 2);
    assert.equal(h.applied.at(-1)?.daiAnchors?.id, newer.id);
  });

  it('round 2: the anchors lookup hands on every final for good, one without anchors or ads too', async () => {
    const h = serviceHarness({ renewing: true, lookups: [{ hit: true, matchType: 'episodeKey', adSegments: [], durationSec: 320 }] });
    h.service.fetchAnchorsOnce(KEY);
    await h.clock.flush();
    assert.deepEqual(h.applied.map((u) => [u.partial, u.redo, u.adSegments.length]), [[false, undefined, 0]]);
  });

  it("round 2: older times seen by the anchors lookup keep the server's wait, or its running search", async () => {
    const older = { hit: true, matchType: 'episodeKey' as const, adSegments: [ad(0, 30)], durationSec: 320 };
    const waits = serviceHarness({ renewing: true, lookups: [{ ...older, redo: 'available', retryAfterSec: 3600 }] });
    waits.service.fetchAnchorsOnce(KEY);
    await waits.clock.flush();
    await waits.service.ask(publicEpisode());
    assert.equal(waits.requests.length, 0);
    waits.clock.skip(3_600_000);
    await waits.service.ask(publicEpisode());
    assert.equal(waits.requests.length, 1);

    const runs = serviceHarness({ renewing: true, lookups: [{ ...older, redo: 'pending' }] });
    runs.service.fetchAnchorsOnce(KEY);
    await runs.clock.flush();
    await runs.service.ask(publicEpisode());
    assert.equal(runs.requests.length, 0, 'polled, not asked for');
    assert.equal(runs.service.isPolling(KEY), true);
  });

  it('round 2: a slow anchors lookup never stops the polls of an ask sent after it', async () => {
    const older = { hit: true, matchType: 'episodeKey' as const, adSegments: [ad(0, 30)], durationSec: 320 };
    const h = serviceHarness({ renewing: true, lookups: [{ ...older, redo: 'available', retryAfterSec: 3600 }] });
    h.service.fetchAnchorsOnce(KEY);
    await h.service.ask(publicEpisode());
    await h.clock.flush();
    assert.equal(h.service.isPolling(KEY), true);
  });

  it("final check: an answer without a wait, or with a shorter one, never shortens the server's wait", async () => {
    const older = { adSegments: [], possibleAdSegments: [], durationSec: 320, redo: 'available' as const };
    const h = serviceHarness({
      answers: [{ status: 'ready', ...older, retryAfterSec: 3600 }],
      lookups: [{ hit: true, matchType: 'episodeKey', ...older }],
    });
    await h.service.ask(publicEpisode());
    await h.clock.flush();
    assert.equal(h.lookups.length, 1, 'the anchors lookup, with no wait of its own');
    h.service.rest(KEY, 60);
    h.clock.skip(3_599_000);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
    h.clock.skip(1_000);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 2);
  });

  it('final check: a lookup that lands while the ask is on its way leaves the ask and its polls alone', async () => {
    const h = serviceHarness({ renewing: true });
    const asking = h.service.ask(publicEpisode());
    h.service.rest(KEY, 3600);
    assert.equal(h.service.isPending(KEY), true);
    await asking;
    await h.clock.advance(5_000);
    assert.deepEqual(h.lookups, [5_000]);
  });

  it('round 1: a lookup that says no search runs stops the poller and keeps its wait', async () => {
    const h = serviceHarness({ renewing: true });
    await h.service.ask(publicEpisode());
    assert.equal(h.service.isPolling(KEY), true);
    h.service.rest(KEY, 3600);
    assert.equal(h.service.isPolling(KEY), false);
    h.service.refresh();
    await h.clock.advance(3_599_000);
    assert.equal(h.lookups.length, 0);
  });

  it('stops polling when the new search failed, and does not ask again (ADR-061)', async () => {
    const old = { hit: true, matchType: 'episodeKey' as const, adSegments: [ad(1, 60)] };
    const h = serviceHarness({ renewing: true, lookups: [{ ...old, redo: 'available', retryAfterSec: 86_400 }] });
    await h.service.ask(publicEpisode());
    await h.clock.advance(60 * 60_000);
    await h.service.ask(publicEpisode());
    assert.deepEqual([h.lookups.length, h.requests.length], [1, 1]);
    assert.equal(h.clock.pendingTimers(), 0);
  });

  it('takes the anchors of old times, and those of the final that replaces them (ADR-061)', async () => {
    const anchorsFor = (seed: number) =>
      parseDaiAnchors(wireAnchors({ frames: randomFrames(5000, rng(seed)), blocks: [{ startSec: 30, endSec: 300 }] }))!;
    const [oldAnchors, newAnchors] = [anchorsFor(5), anchorsFor(6)];
    const final = { hit: true, matchType: 'episodeKey' as const, adSegments: [ad(0, 30)], durationSec: 320 };
    const h = serviceHarness({
      renewing: true,
      answers: [{ status: 'ready', adSegments: [ad(0, 30)], possibleAdSegments: [], durationSec: 320 }],
      lookups: [{ ...final, daiAnchors: oldAnchors, redo: 'available' }, { ...final, daiAnchors: newAnchors }],
    });
    h.service.fetchAnchorsOnce(KEY);
    await h.clock.flush();
    assert.equal(h.applied.at(-1)?.daiAnchors?.id, oldAnchors.id);
    await h.service.ask(publicEpisode());
    await h.clock.flush();
    assert.equal(h.applied.at(-1)?.daiAnchors?.id, newAnchors.id);
  });

  it('does not ask again for older ad times when their job is gone (ADR-061)', async () => {
    const h = serviceHarness({ renewing: true, lookups: [{ hit: true, matchType: 'episodeKey', partial: true, adSegments: [ad(1, 60)] }] });
    await h.service.ask(publicEpisode());
    await h.clock.advance(60 * 60_000);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
    assert.equal(h.service.isPolling(KEY), false);
  });

  it('waits as long as the pending answer asks before the first poll', async () => {
    const h = serviceHarness({ answers: [{ status: 'pending', partial: false, adSegments: [], possibleAdSegments: [], retryAfterSec: 30 }] });
    await h.service.ask(publicEpisode());
    await h.clock.advance(35_000);
    assert.deepEqual(h.lookups, [30_000]);
  });

  it('asks for a queued download without polling, then polls when its download starts', async () => {
    const h = serviceHarness();
    h.audience.clear();
    await h.service.ask(publicEpisode());
    assert.equal(h.service.isPolling(KEY), false);
    await h.clock.advance(60_000);
    assert.deepEqual(h.lookups, []);
    h.audience.add('ep-201');
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
    assert.equal(h.service.isPolling(KEY), true);
    await h.clock.advance(5_000);
    assert.deepEqual(h.lookups, [65_000]);
  });

  it('asks again once a pending job is older than the poll window', async () => {
    const h = serviceHarness();
    h.audience.clear();
    await h.service.ask(publicEpisode());
    h.clock.skip(AD_POLL_WINDOW_MS);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 2);
  });

  it('waits until 00:00 UTC after the daily cap', async () => {
    const h = serviceHarness({ answers: [{ status: 'unavailable', reason: 'capped' }] });
    await h.service.ask(publicEpisode());
    assert.equal(h.service.isPolling(KEY), false);
    h.clock.skip(Date.UTC(2026, 11, 16) - START_MS - 1);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
    h.clock.skip(1);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 2);
  });

  it("holds new asks for a rate limit's wait, then asks for every episode it held, unprompted", async () => {
    const h = serviceHarness({ answers: [new NotesApiError('RATE_LIMITED', 'x', { statusCode: 429, retryAfterSec: 30 })] });
    const other = publicEpisode({ episodeId: 'ep-202', episodeGuid: 'coin-stories-ep-202' });
    h.audience.add('ep-202');
    await h.service.ask(publicEpisode());
    await h.service.ask(other);
    assert.equal(h.requests.length, 1);
    await h.clock.advance(29_999);
    assert.equal(h.requests.length, 1);
    await h.clock.advance(1);
    assert.deepEqual(h.requests.map((r) => r.guid).sort(), [GUID, GUID, 'coin-stories-ep-202']);
  });

  it('comes back after a rate limit or a busy server a few times per episode, each wait twice the last', async () => {
    assert.equal(AD_ASK_MAX_COME_BACKS, 6);
    const busy = () => new NotesApiError('SERVER_ERROR', 'busy', { statusCode: 503, retryAfterSec: 5, serverCode: 'AD_JOBS_BUSY' });
    const h = serviceHarness({ answers: Array.from({ length: 20 }, busy) });
    const askedAt: number[] = [];
    await h.service.ask(publicEpisode());
    for (let i = 0; i < 2 * 60; i++) {
      if (h.requests.length > askedAt.length) askedAt.push(h.clock.now() - START_MS);
      await h.clock.advance(5_000);
    }
    assert.deepEqual(askedAt, [0, 5_000, 15_000, 35_000, 75_000, 155_000, 315_000]);
    // No seventh come-back, however long it waits.
    await h.clock.advance(2 * 60 * 60_000);
    assert.equal(h.requests.length, AD_ASK_MAX_COME_BACKS + 1);
    // Past the cap such an answer counts as an ask: a trigger still asks, within the episode's cap.
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, AD_ASK_MAX_COME_BACKS + 2);
  });

  it("grows the wait from the server's own, up to an hour unless the server asks for more", () => {
    assert.deepEqual([1, 2, 3, 4].map((n) => comeBackWaitMs(5_000, n)), [5_000, 10_000, 20_000, 40_000]);
    assert.equal(comeBackWaitMs(30 * 60_000, 3), 60 * 60_000);
    assert.equal(comeBackWaitMs(2 * 60 * 60_000, 4), 2 * 60 * 60_000);
  });

  it('retries only while someone is about to hear the episode, and as soon as someone is', async () => {
    const h = serviceHarness({ answers: [new NotesApiError('NETWORK', 'offline')] });
    await h.service.ask(publicEpisode());
    h.audience.clear();
    await h.clock.advance(10 * 60_000);
    assert.equal(h.requests.length, 1);
    h.service.pump();
    await h.clock.flush();
    assert.equal(h.requests.length, 1);
    h.audience.add('ep-201');
    h.service.refresh();
    await h.clock.flush();
    assert.equal(h.requests.length, 2);
  });

  it('retries again after a woken retry fails too', async () => {
    const offline = () => new NotesApiError('NETWORK', 'offline');
    const h = serviceHarness({ answers: [offline(), offline()] });
    await h.service.ask(publicEpisode());
    h.audience.clear();
    await h.clock.advance(60_000);
    h.audience.add('ep-201');
    h.service.refresh();
    await h.clock.flush();
    assert.equal(h.requests.length, 2);
    await h.clock.advance(60_000);
    assert.equal(h.requests.length, 3);
  });

  it('pauses retries with the polls in the background, and drops them all with them', async () => {
    const h = serviceHarness({ answers: [new NotesApiError('NETWORK', 'offline'), new NotesApiError('NETWORK', 'offline')] });
    await h.service.ask(publicEpisode());
    h.audience.clear();
    h.service.stopUnheard();
    h.audience.add('ep-201');
    // Back in the foreground, still heard: the paused retry goes.
    await h.clock.advance(60_000);
    assert.equal(h.requests.length, 1);
    h.service.resume();
    await h.clock.flush();
    assert.equal(h.requests.length, 2);
    // Dropped with the polls: no retry follows the second failure.
    h.service.stopAll();
    await h.clock.advance(10 * 60_000);
    assert.equal(h.requests.length, 2);
  });

  it('asks again after a rate limit without using up the retries for failures in transit', async () => {
    const limited = () => new NotesApiError('RATE_LIMITED', 'x', { statusCode: 429, retryAfterSec: 30 });
    const h = serviceHarness({ answers: Array.from({ length: AD_ASK_MAX_PER_EPISODE + 1 }, limited) });
    await h.service.ask(publicEpisode());
    // Waits of 30, 60, 120, 240 and 480 s: the sixth ask goes at 15.5 minutes.
    await h.clock.advance(16 * 60_000);
    // Each rate limit only says when: none counts against the episode's asks.
    assert.equal(h.requests.length, AD_ASK_MAX_PER_EPISODE + 2);
    assert.equal(h.service.isPolling(KEY), true);
  });

  it('asks for one episode at most a few times a session, whatever the cause', async () => {
    assert.equal(AD_ASK_MAX_PER_EPISODE, 4);
    const gone: AdTimestampsLookupResult = { hit: false, adSegments: [] };
    const h = serviceHarness({ lookups: Array.from({ length: 20 }, () => gone) });
    await h.service.ask(publicEpisode());
    await h.clock.advance(60 * 60_000);
    assert.equal(h.requests.length, AD_ASK_MAX_PER_EPISODE);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, AD_ASK_MAX_PER_EPISODE);
  });

  it('waits out a busy server by its wait, without using up the retries for failures in transit', async () => {
    const busy = () => new NotesApiError('SERVER_ERROR', 'busy', { statusCode: 503, retryAfterSec: 5, serverCode: 'AD_JOBS_BUSY' });
    const h = serviceHarness({ answers: Array.from({ length: AD_ASK_MAX_PER_EPISODE + 1 }, busy) });
    await h.service.ask(publicEpisode());
    // Waits of 5, 10, 20, 40 and 80 s: the sixth ask goes at 155 s.
    await h.clock.advance(3 * 60_000);
    assert.equal(h.requests.length, AD_ASK_MAX_PER_EPISODE + 2);
    assert.equal(h.service.isPolling(KEY), true);
  });

  it('reads the episode as it is now before a retry, and drops it when it may no longer ask', async () => {
    const offline = () => new NotesApiError('NETWORK', 'offline');
    const states: [string, AdTimesEpisode | null][] = [
      ['Smart Skip off', publicEpisode({ smartSkipMode: 'off' })],
      ['private', publicEpisode({ hasPassword: true })],
      ['unsubscribed', null],
    ];
    for (const [label, now] of states) {
      const h = serviceHarness({ answers: [offline()] });
      await h.service.ask(publicEpisode());
      h.library.set('ep-201', now);
      await h.clock.advance(5 * 60_000);
      assert.equal(h.requests.length, 1, label);
    }
    const h = serviceHarness({ answers: [offline()] });
    await h.service.ask(publicEpisode());
    h.library.set('ep-201', publicEpisode({ smartSkipMode: 'manual' }));
    await h.clock.advance(60_000);
    assert.equal(h.requests.length, 2);
  });

  it('runs a due retry from a status tick when timers do not fire (Android in the background)', async () => {
    const h = serviceHarness({ answers: [new NotesApiError('NETWORK', 'offline')] });
    await h.service.ask(publicEpisode());
    h.clock.skip(59_999);
    h.service.pump();
    await h.clock.flush();
    assert.equal(h.requests.length, 1);
    h.clock.skip(1);
    h.service.pump();
    await h.clock.flush();
    assert.equal(h.requests.length, 2);
  });

  it("keeps the server's wait for a lookup elsewhere, and across a pause of polling", async () => {
    const h = serviceHarness({ lookups: [{ hit: false, adSegments: [], pending: true, retryAfterSec: 60 }] });
    h.service.watch(KEY, 'ep-201', 20);
    await h.clock.advance(19_999);
    assert.deepEqual(h.lookups, []);
    await h.clock.advance(1);
    assert.deepEqual(h.lookups, [20_000]);
    // That lookup asked for a minute: a pause and a resume do not shorten it.
    h.audience.clear();
    h.service.stopUnheard();
    h.audience.add('ep-201');
    h.service.resume();
    await h.clock.advance(59_999);
    assert.deepEqual(h.lookups, [20_000]);
    await h.clock.advance(1);
    assert.deepEqual(h.lookups, [20_000, 80_000]);
  });

  it('looks once more when playback resumes after the 10-minute window', async () => {
    const h = serviceHarness({ lookups: [{ hit: true, matchType: 'episodeKey', adSegments: [ad(30, 90)] }] });
    h.audience.clear();
    await h.service.ask(publicEpisode());
    h.clock.skip(AD_POLL_WINDOW_MS + 60_000);
    h.audience.add('ep-201');
    // Two resumes at once still look once.
    h.service.resume();
    h.service.resume();
    await h.clock.flush();
    assert.equal(h.lookups.length, 1);
    assert.equal(h.applied.filter((u) => !u.partial).length, 1);
    h.service.resume();
    await h.clock.flush();
    assert.equal(h.lookups.length, 1);
  });

  it('starts and stops polls when the audience changes', async () => {
    const h = serviceHarness();
    h.audience.clear();
    await h.service.ask(publicEpisode());
    assert.equal(h.service.isPolling(KEY), false);
    h.audience.add('ep-201');
    h.service.refresh();
    assert.equal(h.service.isPolling(KEY), true);
    h.audience.clear();
    h.service.refresh();
    assert.equal(h.service.isPolling(KEY), false);
  });

  it('keeps polling a job while new asks are held', async () => {
    const h = serviceHarness({
      answers: [{ status: 'pending', partial: false, adSegments: [], possibleAdSegments: [] }, new NotesApiError('RATE_LIMITED', 'x', { statusCode: 429, retryAfterSec: 300 })],
    });
    await h.service.ask(publicEpisode());
    await h.service.ask(publicEpisode({ episodeId: 'ep-202', episodeGuid: 'coin-stories-ep-202' }));
    await h.clock.advance(15_000);
    assert.deepEqual(h.lookups, [5_000, 15_000]);
  });

  it("retries an ask that failed in transit, up to the episode's cap", async () => {
    const offline = () => new NotesApiError('NETWORK', 'offline');
    const h = serviceHarness({ answers: Array.from({ length: AD_ASK_MAX_PER_EPISODE + 2 }, offline) });
    await h.service.ask(publicEpisode());
    await h.clock.advance(60 * 60_000);
    assert.equal(h.requests.length, AD_ASK_MAX_PER_EPISODE);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, AD_ASK_MAX_PER_EPISODE);
  });

  it('holds an unverified feed only for a while', async () => {
    const h = serviceHarness({ answers: [{ status: 'unavailable', reason: 'unverified' }] });
    await h.service.ask(publicEpisode());
    h.clock.skip(AD_ASK_RECHECK_HOLD_MS - 1);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
    h.clock.skip(1);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 2);
  });

  it("stops on an unavailable lookup that also carries a partial, keeping its ads and the server's wait", async () => {
    const h = serviceHarness({
      lookups: [{ hit: true, matchType: 'episodeKey', partial: true, adSegments: [ad(30, 90)], unavailable: true, unavailableReason: 'capped', retryAfterSec: 120 }],
    });
    await h.service.ask(publicEpisode());
    await h.clock.advance(60_000);
    assert.deepEqual(h.lookups, [5_000]);
    assert.equal(h.service.isPolling(KEY), false);
    assert.deepEqual(h.applied.filter((u) => u.adSegments.length > 0).map((u) => [u.partial, u.adSegments.length]), [[true, 1]]);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
    h.clock.skip(65_000);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 2);
  });

  it('asks again when the job is gone (a restart lost it), at most once a minute', async () => {
    const pending: AdTimestampsLookupResult = { hit: false, adSegments: [], pending: true };
    const h = serviceHarness({ lookups: [pending, pending, pending, pending, { hit: false, adSegments: [] }] });
    await h.service.ask(publicEpisode());
    await h.clock.advance(75_000);
    assert.deepEqual(h.lookups, [5_000, 15_000, 35_000, 55_000, 75_000]);
    assert.equal(h.requests.length, 2);
    assert.equal(h.service.isPolling(KEY), true);

    const soon = serviceHarness({ lookups: [{ hit: false, adSegments: [] }] });
    await soon.service.ask(publicEpisode());
    await soon.clock.advance(5_000);
    assert.equal(soon.requests.length, 1);
    assert.equal(soon.service.isPolling(KEY), false);
    await soon.clock.advance(55_000);
    assert.equal(soon.requests.length, 2);
  });

  it('takes a hold a lookup elsewhere reports', async () => {
    const h = serviceHarness();
    h.service.hold(KEY, 'capped', 120);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 0);
    h.clock.skip(120_000);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
  });

  it('polls a partial a lookup found elsewhere (the download fallback), once', async () => {
    const h = serviceHarness({ lookups: [{ hit: true, matchType: 'episodeKey', adSegments: [ad(5, 60)] }] });
    h.service.watch(KEY, 'ep-201');
    h.service.watch(KEY, 'ep-201');
    assert.equal(h.clock.pendingTimers(), 1);
    await h.clock.advance(5_000);
    assert.equal(h.applied.length, 1);
    assert.equal(h.service.isPolling(KEY), false);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 0);
  });

  it('never asks again for an ad-free episode, though nothing is kept for it', async () => {
    const h = serviceHarness({ lookups: [{ hit: true, matchType: 'episodeKey', adSegments: [] }] });
    await h.service.ask(publicEpisode());
    await h.clock.advance(5_000);
    assert.equal(h.service.isPolling(KEY), false);
    // Not even once the job would no longer count as pending.
    h.clock.skip(AD_POLL_WINDOW_MS);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
    const ready = serviceHarness({ answers: [{ status: 'ready', adSegments: [], possibleAdSegments: [] }] });
    await ready.service.ask(publicEpisode());
    await ready.service.ask(publicEpisode());
    assert.equal(ready.requests.length, 1);
  });

  it('stops polling on an unavailable lookup and holds the episode', async () => {
    const h = serviceHarness({ lookups: [{ hit: false, adSegments: [], unavailable: true, unavailableReason: 'failed' }] });
    await h.service.ask(publicEpisode());
    await h.clock.advance(60_000);
    assert.deepEqual(h.lookups, [5_000]);
    assert.equal(h.service.isPolling(KEY), false);
    // Held as the server keeps a failure: a day from that poll, not just the poll window.
    h.clock.skip(AD_POLL_WINDOW_MS);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);
    h.clock.skip(AD_ASK_FAILED_HOLD_MS - AD_POLL_WINDOW_MS - 55_000);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 2);
  });

  it('stops polling in the background and resumes in the foreground', async () => {
    const h = serviceHarness();
    await h.service.ask(publicEpisode());
    assert.equal(h.service.isPolling(KEY), true);
    h.audience.clear();
    h.service.stopUnheard();
    assert.equal(h.service.isPolling(KEY), false);
    h.audience.add('ep-201');
    h.service.resume();
    assert.equal(h.service.isPolling(KEY), true);
    await h.clock.advance(5_000);
    assert.deepEqual(h.lookups, [5_000]);
  });

  it('never resumes a job seen pending more than 10 minutes ago', async () => {
    const h = serviceHarness();
    await h.service.ask(publicEpisode());
    h.service.stopAll();
    h.clock.skip(AD_POLL_WINDOW_MS);
    h.service.resume();
    assert.equal(h.service.isPolling(KEY), false);
  });

  it('ready answer routes anchor lookup through fetchAnchorsOnce so follow-up lookup does not repeat (A3)', async () => {
    const anchors = parseDaiAnchors(wireAnchors({ frames: randomFrames(5000, rng(7)), blocks: [{ startSec: 30, endSec: 300 }] }))!;
    const final = { hit: true, matchType: 'episodeKey', adSegments: [ad(0, 30)], possibleAdSegments: [], durationSec: 320, daiAnchors: anchors } as AdTimestampsLookupResult;
    const h = serviceHarness({
      answers: [{ status: 'ready', adSegments: [ad(0, 30)], possibleAdSegments: [], durationSec: 320 }],
      lookups: [final, final],
    });
    await h.service.ask(publicEpisode());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.lookups.length, 1);
    h.service.fetchAnchorsOnce(KEY);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.lookups.length, 1, 'anchorsFetched prevents a second lookup');
  });
  it('Round 2 Astra F15 + DeepSeek F3: pending or miss anchor lookup does not block later final anchor retrieval (including overlapping in-flight race)', async () => {
    const anchors = parseDaiAnchors(wireAnchors({ frames: randomFrames(5000, rng(9)), blocks: [{ startSec: 30, endSec: 300 }] }))!;
    const pending: AdTimestampsLookupResult = { hit: false, adSegments: [], pending: true };
    const miss: AdTimestampsLookupResult = { hit: false, adSegments: [] };
    const finalWithAnchors = {
      hit: true,
      matchType: 'episodeKey',
      adSegments: [ad(0, 30)],
      possibleAdSegments: [],
      durationSec: 320,
      daiAnchors: anchors,
    } as AdTimestampsLookupResult;

    // 1. Sequential: pending lookup, then miss lookup, then ready answer brings final with anchors; 4th call is skipped.
    const h = serviceHarness({
      answers: [{ status: 'ready', adSegments: [ad(0, 30)], possibleAdSegments: [], durationSec: 320 }],
      lookups: [pending, miss, finalWithAnchors, finalWithAnchors],
    });
    h.service.fetchAnchorsOnce(KEY);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.lookups.length, 1);
    assert.equal(h.applied.some((u) => Boolean(u.daiAnchors)), false);

    h.service.fetchAnchorsOnce(KEY);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.lookups.length, 2, 'pending lookup must not mark anchorsFetched');

    await h.service.ask(publicEpisode());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.lookups.length, 3, 'ready answer triggers follow-up anchor lookup after earlier pending/miss');
    assert.equal(h.applied.some((u) => Boolean(u.daiAnchors)), true, 'final anchors applied');

    h.service.fetchAnchorsOnce(KEY);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.lookups.length, 3, 'settled final prevents subsequent duplicate lookups');

    // 2. Overlapping in-flight race: call 2 arrives while call 1 is in flight (deduped), call 1 returns pending -> triggers 1 follow-up -> gets final.
    let releaseFirst: ((res: { result: AdTimestampsLookupResult }) => void) | null = null;
    let calls = 0;
    const appliedRace: AdTimesUpdate[] = [];
    const clock = fakeClock();
    const svc = createAdTimesService({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      request: async () => ({ status: 'ready', adSegments: [ad(0, 30)], possibleAdSegments: [], durationSec: 320 }),
      lookup: async () => {
        calls += 1;
        if (calls === 1) {
          return await new Promise<{ result: AdTimestampsLookupResult }>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { result: finalWithAnchors };
      },
      resolve: () => publicEpisode(),
      holdsFinal: () => false,
      isRenewal: () => false,
      apply: (u) => {
        appliedRace.push(u);
      },
      isAudience: () => true,
    });
    svc.fetchAnchorsOnce(KEY);
    svc.fetchAnchorsOnce(KEY);
    assert.equal(calls, 1, 'overlapping calls share one in-flight anchor lookup');
    releaseFirst!({ result: pending });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2, 'overlapping trigger retries once after in-flight lookup returns pending');
    assert.equal(appliedRace.some((u) => Boolean(u.daiAnchors)), true);
  });

  it('Round 2 Astra F14: silent stream cache asks through adTimesService so active holds dedupe while expired midnight capped hold retries', async () => {
    // Start 20 seconds before UTC midnight (2026-12-21T23:59:40Z).
    const beforeMidnight = Date.UTC(2026, 11, 21, 23, 59, 40);
    const h = serviceHarness({
      startMs: beforeMidnight,
      answers: [
        { status: 'unavailable', reason: 'capped' },
        { status: 'pending', partial: false, adSegments: [], possibleAdSegments: [] },
      ],
    });
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1);

    // 10s later (23:59:50Z, hold unexpired): silent cache trigger does NOT duplicate request.
    h.clock.skip(10_000);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 1, 'unexpired capped hold suppresses duplicate ask');

    // 45s into playback (00:00:25Z, hold expired at UTC midnight): silent cache trigger asks cleanly!
    h.clock.skip(35_000);
    await h.service.ask(publicEpisode());
    assert.equal(h.requests.length, 2, 'expired midnight capped hold allows download-start ask');
  });
});

describe('store wiring: ask as the download starts, not when it ends', () => {
  const root = path.resolve(__dirname, '../../..');
  const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
  const layoutSrc = fs.readFileSync(path.join(root, 'src/app/_layout.tsx'), 'utf8');
  const between = (src: string, from: string, to: string) => {
    const start = src.indexOf(from);
    const end = src.indexOf(to, start);
    assert.ok(start !== -1 && end > start, `${from} … ${to} must exist`);
    return src.slice(start, end);
  };
  const ASK = 'askForEpisodeAdTimes(episodeId);';

  it('asks when a transfer starts, before any byte moves, and not for a download only queued', () => {
    const download = between(storeSrc, 'downloadEpisode: async (episodeId, options = {}) => {', 'drainQueuedDownloads: async () => {');
    // Queued while offline, paused or on cellular with Wi-Fi only: no ask until it starts.
    const queued = between(download, 'const queueEpisode = async', 'let transferStarted = false;');
    assert.equal(queued.includes('askForEpisodeAdTimes'), false);
    const started = download.indexOf(ASK, download.indexOf('transferStarted = true;'));
    assert.ok(started !== -1 && started < download.indexOf('downloadEpisodeMedia('));
    assert.equal(download.split('askForEpisodeAdTimes').length, 2);
    // The fallback lookup after the download stays.
    assert.ok(download.indexOf('.onEpisodeDownloaded({') > download.indexOf('downloadEpisodeMedia('));
  });

  it('drives every poll start and stop from one hook on the player store', () => {
    // Play, pause, Play Next and queue edits, a stream switching to its file, a clip: one subscription sees them all.
    const notesSrc = fs.readFileSync(path.join(root, 'src/engine/notes/notesService.ts'), 'utf8');
    const watch = between(notesSrc, 'function watchAdTimesAudience(): void {', '\n}\n');
    assert.ok(watch.includes('usePineStore.subscribe('));
    assert.ok(watch.includes('adAudienceChanged('));
    assert.ok(watch.includes('refreshAdTimesAudience()'));
    assert.equal(storeSrc.includes('resumeAdTimesPolling'), false);
  });

  it('asks with the episode as the library holds it now, through the notes service', () => {
    const helper = between(storeSrc, 'const askForEpisodeAdTimes = ', 'const playerMeasuredDurationMs');
    assert.ok(helper.includes('const episode = adTimesEpisodeFor(episodeId);'));
    assert.ok(helper.includes('if (episode) usePineNotesStore.getState().askForAdTimes(episode)'));
    // A lookup at play or download hands its wait to the poller.
    const notesSrc = fs.readFileSync(path.join(root, 'src/engine/notes/notesService.ts'), 'utf8');
    assert.ok(notesSrc.includes('adTimes.service.watch(ctx.episodeKey, ctx.episodeId, reading.retryAfterSec)'));
  });

  it('leaves only dismissed and rewound ads to the listener; ads auto-skip took are passed apart', () => {
    const passed = between(storeSrc, 'const autoSkipPassedRanges = ', '/**');
    assert.equal(passed.includes('autoSkippedSmartSkipRanges'), false);
    const tick = between(storeSrc, 'const target = findSmartSkipTarget(', ');');
    assert.ok(tick.includes('autoSkipPassedRanges(),') && tick.includes('autoSkippedSmartSkipRanges'));
  });

  it("takes the next episode from what Next would play, not from the queue's history", () => {
    const peek = between(storeSrc, 'peekNextEpisodeId = () =>', ';\n');
    assert.ok(peek.includes('resolveNextEpisodeSelection('));
    assert.ok(storeSrc.includes('export function nextEpisodeIdToPlay(): string | null'));
    const bindingSrc = fs.readFileSync(path.join(root, 'src/engine/notes/adTimesStore.ts'), 'utf8');
    assert.ok(bindingSrc.includes('nextEpisodeIdToPlay()'));
    assert.equal(bindingSrc.includes('queueEpisodeIds'), false);
  });

  it('lets a sampled-hash exact match answer only for a file neither aligned nor found to be another cut (final check, Carbon F2)', () => {
    const skip = between(storeSrc, 'const getSmartSkipSegmentsForEpisode = (', 'smartSkipCacheKey = cacheKey;');
    const exact = between(skip, 'const hasExactAudioMatch = ', ';\n');
    assert.ok(exact.includes('exactMatchApplies({'), exact);
    assert.ok(exact.includes('divergent: Boolean(alignedKey && notesState.divergentFiles[alignedKey])'), exact);
  });

  it("polls the job by its episode key alone: a free job's ad times are never an exact match", () => {
    const bindingSrc = fs.readFileSync(path.join(root, 'src/engine/notes/adTimesStore.ts'), 'utf8');
    const lookup = between(bindingSrc, 'lookup: async (episodeKey) =>', 'resolve,');
    // With the anchors and full-track descriptor its final carries for a downloaded file.
    assert.ok(lookup.includes('lookupAdTimestampsApi('));
    assert.ok(lookup.includes('includeAnchors: true'));
    assert.ok(lookup.includes('includeTrack: true'));
    assert.equal(lookup.includes('audioHash'), false);
  });

  it('asks when an episode plays with no ad times, after the free lookup', () => {
    const play = between(storeSrc, 'Non-blocking lookup/pre-warm of hashed ad timestamps', 'maybeAutoArchiveEpisode');
    assert.ok(play.indexOf('.ensureAdTimestampsForEpisode(') < play.indexOf('.then(() => askForEpisodeAdTimes(episodeId))'));
    const smartSkipOn = between(storeSrc, 'const syncSmartSkipPlaybackState = ', 'const pauseActiveStreamForWifiPolicy');
    assert.ok(smartSkipOn.includes('.then(() => askForEpisodeAdTimes(curEp.id))'));
  });

  it("reads the show's own Smart Skip mode and the feed's own GUID, never an archive stream", () => {
    const notesSrc = fs.readFileSync(path.join(root, 'src/engine/notes/notesService.ts'), 'utf8');
    const resolver = between(notesSrc, 'export function adTimesEpisodeFor(', '\n}\n');
    assert.ok(resolver.includes('isArchivePlaybackEpisode(episode)'));
    assert.ok(resolver.includes('resolveEffectivePlaybackRules(podcast, st.settings, episode.mediaType)'));
    // Never the local ID that stands in for a missing GUID elsewhere.
    assert.ok(resolver.includes("episodeGuid: episode.guid ?? '',"));
  });

  it('rides background status ticks, stops unheard polls in the background and resumes them', () => {
    assert.ok(storeSrc.includes('if (!isForeground) usePineNotesStore.getState().pumpAdTimesPolling();'));
    const background = between(layoutSrc, "if (next === 'background') {", 'pearSuspendTimer = setTimeout');
    assert.ok(background.includes('pauseAdTimesPolling()'));
    const foreground = between(layoutSrc, 'const returnedFromBackground', 'pollPendingJobs');
    assert.ok(foreground.includes('resumeAdTimesPolling()'));
  });

  it('Round 2 Astra F14: routes silentStreamCache download-start directly through askForEpisodeAdTimes without adTimesAskedOnPlayEpisodeId skip', () => {
    assert.equal(storeSrc.includes('adTimesAskedOnPlayEpisodeId'), false, 'no adTimesAskedOnPlayEpisodeId bypass in usePineStore');
    const download = between(storeSrc, 'downloadEpisode: async (episodeId, options = {}) => {', 'drainQueuedDownloads: async () => {');
    assert.ok(download.includes('askForEpisodeAdTimes(episodeId);'));
  });
});

describe('ad times audience short-circuit and lazy nextEpisodeIdToPlay (perf Item 5)', () => {
  it('computes lazy nextEpisodeId at most once and skips it when backgrounded, playing, downloading, or ineligible', () => {
    let nextCalls = 0;
    const nextThunk = () => {
      nextCalls += 1;
      return 'ep-next';
    };

    // Backgrounded: never evaluates nextEpisodeId
    assert.equal(
      anyAdPollAudience(new Set(['ep-next']), {
        currentEpisodeId: 'ep-other',
        isPlaying: true,
        nextEpisodeId: nextThunk,
        appInBackground: true,
        episode: () => ({ eligible: true, downloading: false }),
      }),
      false
    );
    assert.equal(nextCalls, 0);

    // Currently playing episode: returns true without evaluating nextEpisodeId
    assert.equal(
      anyAdPollAudience(new Set(['ep-cur']), {
        currentEpisodeId: 'ep-cur',
        isPlaying: true,
        nextEpisodeId: nextThunk,
        appInBackground: false,
        episode: () => ({ eligible: true, downloading: false }),
      }),
      true
    );
    assert.equal(nextCalls, 0);

    // Actively downloading episode: returns true without evaluating nextEpisodeId
    assert.equal(
      anyAdPollAudience(new Set(['ep-dl']), {
        currentEpisodeId: 'ep-cur',
        isPlaying: false,
        nextEpisodeId: nextThunk,
        appInBackground: false,
        episode: () => ({ eligible: true, downloading: true }),
      }),
      true
    );
    assert.equal(nextCalls, 0);

    // Ineligible episode: returns false without evaluating nextEpisodeId
    assert.equal(
      anyAdPollAudience(new Set(['ep-off']), {
        currentEpisodeId: 'ep-cur',
        isPlaying: false,
        nextEpisodeId: nextThunk,
        appInBackground: false,
        episode: () => ({ eligible: false, downloading: false }),
      }),
      false
    );
    assert.equal(nextCalls, 0);

    // Multiple foreground paused non-downloading eligible candidates: evaluates thunk ONCE and matches ep-next
    assert.equal(
      anyAdPollAudience(new Set(['ep-a', 'ep-b', 'ep-next']), {
        currentEpisodeId: 'ep-cur',
        isPlaying: false,
        nextEpisodeId: nextThunk,
        appInBackground: false,
        episode: () => ({ eligible: true, downloading: false }),
      }),
      true
    );
    assert.equal(nextCalls, 1);
  });

  it('short-circuits refresh() with zero isAudience calls when idle or settled, while starting/stopping polls identically', async () => {
    const clock = fakeClock();
    let audienceCalls = 0;
    let isHeard = false;
    let lookupAnswer: AdTimestampsLookupResult = {
      hit: false,
      adSegments: [],
      pending: true,
      retryAfterSec: 5,
    };

    const service = createAdTimesService({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      request: async () => ({
        status: 'pending',
        partial: false,
        adSegments: [],
        possibleAdSegments: [],
        retryAfterSec: 5,
      }),
      lookup: async () => ({ result: lookupAnswer }),
      resolve: (episodeId) => publicEpisode({ episodeId }),
      holdsFinal: () => false,
      isRenewal: () => false,
      apply: () => {},
      isAudience: () => {
        audienceCalls += 1;
        return isHeard;
      },
    });

    // Completely idle: refresh() never invokes isAudience
    service.refresh();
    service.refresh();
    assert.equal(audienceCalls, 0);

    // Ask produces a pending job while unheard -> not polling yet
    await service.ask(publicEpisode({ episodeId: 'ep-201' }));
    assert.equal(service.isPending(KEY), true);
    assert.equal(service.isPolling(KEY), false);

    // Audience becomes true -> refresh() starts polling identically
    isHeard = true;
    service.refresh();
    assert.equal(service.isPolling(KEY), true);

    // Audience leaves -> refresh() stops polling identically
    isHeard = false;
    service.refresh();
    assert.equal(service.isPolling(KEY), false);

    // Audience returns -> refresh() restarts polling, poll returns final -> settles & prunes askers
    isHeard = true;
    service.refresh();
    assert.equal(service.isPolling(KEY), true);
    lookupAnswer = { hit: true, matchType: 'episodeKey', adSegments: [ad(10, 40)], partial: false };
    await clock.advance(6_000);
    assert.equal(service.isPolling(KEY), false);
    assert.equal(service.isPending(KEY), false);

    // After settling to ready, refresh() short-circuits with ZERO isAudience calls
    audienceCalls = 0;
    service.refresh();
    service.refresh();
    assert.equal(audienceCalls, 0);
  });

  it('adAudienceChanged compares store slices directly without allocating intermediate snapshot objects', () => {
    const episodes = ['e1'];
    const podcasts = ['p1'];
    const settings = { smartSkip: true };
    const playlists = ['pl1'];
    const queue = ['e1', 'e2'];
    const base = {
      playback: { currentEpisodeId: 'e1', isPlaying: true, queueEpisodeIds: queue },
      episodes,
      podcasts,
      settings,
      playlists,
    };
    // Position-only playback tick (same currentEpisodeId, isPlaying, queueEpisodeIds) does not trigger
    assert.equal(
      adAudienceChanged(base, {
        ...base,
        playback: { currentEpisodeId: 'e1', isPlaying: true, queueEpisodeIds: queue },
      }),
      false
    );
    // Changing any of the 7 watched fields triggers
    assert.equal(
      adAudienceChanged(base, {
        ...base,
        playback: { currentEpisodeId: 'e2', isPlaying: true, queueEpisodeIds: queue },
      }),
      true
    );
    assert.equal(
      adAudienceChanged(base, {
        ...base,
        playback: { currentEpisodeId: 'e1', isPlaying: false, queueEpisodeIds: queue },
      }),
      true
    );
    assert.equal(adAudienceChanged(base, { ...base, episodes: [...episodes] }), true);
    assert.equal(adAudienceChanged(base, { ...base, playlists: [...playlists] }), true);
  });
});
