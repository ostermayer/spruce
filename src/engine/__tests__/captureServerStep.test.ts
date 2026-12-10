import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { captureEpisodeKey } from '../notes/archiveIdentity';
import { queueNoteKeys, withPrivateSource } from '../notes/captureKeys';
import { CaptureServerDeps, runCaptureServerStep } from '../notes/captureServerStep';
import {
  createLocalEpisodeNoteStub,
  EpisodeNote,
  LookupNoteResponse,
  NotesApiError,
  QueueNoteRequestPayload,
  QueueNoteResponse,
  ServerNoteContent,
} from '../notes/notesModel';
import { captureInputForStoredNote, fallbackNoteMediaUrl, recapturedNote } from '../notes/storedNoteCapture';

const TOKEN_FEED = 'https://members.example.com/feed.xml?token=t';
const PUBLIC_FEED = 'https://members.example.com/feed.xml';
const OLD_LINK = 'https://cdn.example.com/t/old-token/ep1.mp3';
/** The member feed's next signed link: its token is in the path, so the private key changes. */
const PATH_TOKEN_LINK = 'https://cdn.example.com/t/new-token/ep1.mp3';
const MOVED_HOST_LINK = 'https://cdn2.example.com/t/new-token/ep1.mp3';
const QUERY_TOKEN_LINK = 'https://cdn.example.com/t/old-token/ep1.mp3?sig=new';

/** A private member-feed note, as a capture keeps it: with the source it records. */
function privateNote(overrides: Partial<EpisodeNote> = {}): EpisodeNote {
  const stub = createLocalEpisodeNoteStub({
    podcastTitle: 'Members Show',
    episodeTitle: 'Episode 1',
    feedUrl: TOKEN_FEED,
    episodeGuid: 'guid-1',
    mediaUrl: OLD_LINK,
    episodeId: 'ep-1',
    podcastId: 'pod-1',
    status: 'failed',
  });
  return withPrivateSource({ ...stub, isPrivateFeed: true, ...overrides }, {});
}

const keyOf = (note: EpisodeNote) => queueNoteKeys(note, {}).serverEpisodeKey;

function serverNote(episodeKey: string): ServerNoteContent {
  return {
    episodeKey,
    summary: 'Summary.',
    highlights: [],
    booksAndTools: [],
    peopleAndOrgs: [],
    links: [],
    figuresAndQuotes: [],
    tags: [],
    transcript: [],
    notesMarkdown: '# Notes',
    balanceMicros: 4_000_000,
  };
}

const ready = (episodeKey: string): LookupNoteResponse => ({ status: 'ready', note: serverNote(episodeKey) });
const inFlight = (episodeKey: string): LookupNoteResponse => ({ status: 'processing', jobId: 'job-old', episodeKey });

interface FakeServer {
  lookups: string[];
  queued: QueueNoteRequestPayload[];
  switched: EpisodeNote[];
  deps: CaptureServerDeps<EpisodeNote>;
}

/** `/lookup` answers by key (a miss by default; an Error is thrown); `/queue` starts a job. */
function fakeServer(
  answers: Record<string, LookupNoteResponse | Error> = {},
  isAborted: () => boolean = () => false
): FakeServer {
  const server: FakeServer = { lookups: [], queued: [], switched: [], deps: undefined as never };
  server.deps = {
    lookup: async (episodeKey) => {
      server.lookups.push(episodeKey);
      const answer = answers[episodeKey] ?? { status: 'miss', episodeKey };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    queue: async (payload): Promise<QueueNoteResponse> => {
      server.queued.push(payload);
      return { status: 'queued', jobId: 'job-new', episodeKey: payload.episodeKey };
    },
    keys: (note) => queueNoteKeys(note, {}),
    isAborted,
    onSwitch: (note) => server.switched.push(note),
  };
  return server;
}

describe('Capture server step: as before the switch', () => {
  const note = privateNote();
  const oldKey = keyOf(note);

  it('returns a ready note from /lookup and queues nothing', async () => {
    const server = fakeServer({ [oldKey]: ready(oldKey) });
    const result = await runCaptureServerStep({ note }, server.deps);
    assert.equal(result.via, 'lookup');
    assert.equal(result.via === 'lookup' && result.answer.status, 'ready');
    assert.deepEqual(server.lookups, [oldKey]);
    assert.deepEqual(server.queued, []);
  });

  it('lets a 402 from /lookup through, so the capture keeps the note for backfill', async () => {
    const broke = new NotesApiError('INSUFFICIENT_CREDITS', 'Add credits to continue.', { statusCode: 402 });
    const server = fakeServer({ [oldKey]: broke });
    await assert.rejects(runCaptureServerStep({ note }, server.deps), broke);
    assert.deepEqual(server.queued, []);
  });

  it('adopts a job already in flight under the key', async () => {
    const server = fakeServer({ [oldKey]: inFlight(oldKey) });
    const result = await runCaptureServerStep({ note }, server.deps);
    assert.equal(result.via === 'lookup' && result.answer.status, 'processing');
    assert.equal(result.via === 'lookup' && result.note, note);
    assert.deepEqual(server.queued, []);
  });

  it('queues the note under its key on a miss', async () => {
    const server = fakeServer();
    const result = await runCaptureServerStep({ note }, server.deps);
    assert.equal(result.via, 'queue');
    assert.equal(server.queued.length, 1);
    assert.equal(server.queued[0].episodeKey, oldKey);
    assert.equal(server.queued[0].mediaUrl, OLD_LINK);
  });

  it('queues nothing when an automatic capture was turned off during the lookup', async () => {
    const server = fakeServer({}, () => true);
    const result = await runCaptureServerStep({ note }, server.deps);
    assert.equal(result.via, 'aborted');
    assert.deepEqual(server.queued, []);
  });
});

describe('Capture server step: a fallback link after a definite miss', () => {
  const note = privateNote();
  const oldKey = keyOf(note);
  const switchedNote = { ...note, mediaUrl: PATH_TOKEN_LINK };
  const newKey = keyOf(switchedNote);

  it('switches on a miss and returns the hit under the new key', async () => {
    assert.notEqual(newKey, oldKey);
    const server = fakeServer({ [newKey]: ready(newKey) });
    const result = await runCaptureServerStep({ note, fallbackMediaUrl: PATH_TOKEN_LINK }, server.deps);
    assert.deepEqual(server.lookups, [oldKey, newKey]);
    assert.equal(result.via, 'lookup');
    assert.equal(result.via === 'lookup' && result.note.mediaUrl, PATH_TOKEN_LINK);
    assert.deepEqual(server.switched, [switchedNote]);
    assert.deepEqual(server.queued, []);
  });

  it('queues under the new key on a second miss, with the same source', async () => {
    const server = fakeServer();
    const result = await runCaptureServerStep({ note, fallbackMediaUrl: PATH_TOKEN_LINK }, server.deps);
    assert.equal(result.via, 'queue');
    assert.equal(server.queued.length, 1);
    assert.equal(server.queued[0].episodeKey, newKey);
    assert.equal(server.queued[0].mediaUrl, PATH_TOKEN_LINK);
    assert.equal(server.queued[0].sourceHash, note.privateSourceHash);
    assert.equal(result.via === 'queue' && result.note.privateSourceHash, note.privateSourceHash);
    assert.equal(result.via === 'queue' && result.note.episodeKey, note.episodeKey, 'its own key stays');
  });

  for (const [name, answer] of [
    ['a job in flight', inFlight(oldKey)],
    ['a cached note', ready(oldKey)],
  ] as const) {
    it(`never switches when the old key answers with ${name}`, async () => {
      const server = fakeServer({ [oldKey]: answer });
      const result = await runCaptureServerStep({ note, fallbackMediaUrl: PATH_TOKEN_LINK }, server.deps);
      assert.equal(result.via === 'lookup' && result.note, note);
      assert.deepEqual(server.lookups, [oldKey]);
      assert.deepEqual(server.switched, []);
      assert.deepEqual(server.queued, []);
    });
  }

  for (const [name, error] of [
    ['a network error', new NotesApiError('NETWORK', 'Offline.')],
    ['a 402', new NotesApiError('INSUFFICIENT_CREDITS', 'Add credits.', { statusCode: 402 })],
    ['a server error', new NotesApiError('SERVER_ERROR', 'Try again.', { statusCode: 500 })],
  ] as const) {
    it(`never switches on ${name} under the old key`, async () => {
      const server = fakeServer({ [oldKey]: error });
      await assert.rejects(runCaptureServerStep({ note, fallbackMediaUrl: PATH_TOKEN_LINK }, server.deps), error);
      assert.deepEqual(server.lookups, [oldKey]);
      assert.deepEqual(server.switched, []);
      assert.deepEqual(server.queued, []);
    });
  }

  it('reports the switch before a failure under the new key, so the note keeps the new link', async () => {
    const offline = new NotesApiError('NETWORK', 'Offline.');
    const server = fakeServer({ [newKey]: offline });
    await assert.rejects(runCaptureServerStep({ note, fallbackMediaUrl: PATH_TOKEN_LINK }, server.deps), offline);
    assert.deepEqual(server.switched, [switchedNote]);
  });

  it('neither switches nor looks up again once an automatic capture was turned off', async () => {
    const server = fakeServer({}, () => true);
    const result = await runCaptureServerStep({ note, fallbackMediaUrl: PATH_TOKEN_LINK }, server.deps);
    assert.equal(result.via, 'aborted');
    assert.deepEqual(server.lookups, [oldKey]);
    assert.deepEqual(server.switched, []);
  });
});

describe('Fallback link: refused only for the key /queue sends', () => {
  const note = privateNote();
  const own = { feedUrl: TOKEN_FEED };

  it('gives a new path or host on the note’s own subscription, keeping the note’s own key', () => {
    for (const link of [PATH_TOKEN_LINK, MOVED_HOST_LINK]) {
      assert.equal(recapturedNote(note, { ...own, mediaUrl: link }).mediaUrl, OLD_LINK, 'not taken at once');
      assert.equal(fallbackNoteMediaUrl(note, { ...own, mediaUrl: ` ${link} ` }), link);
      assert.equal(captureEpisodeKey({ ...note, mediaUrl: link }), note.episodeKey);
    }
    // The same subscription however its address is spelled.
    assert.equal(fallbackNoteMediaUrl(note, { feedUrl: TOKEN_FEED.replace('https:', 'http:'), mediaUrl: PATH_TOKEN_LINK }), PATH_TOKEN_LINK);
  });

  it('never gives a link from the same show’s other subscription', () => {
    const otherSubscriptions = [PUBLIC_FEED, TOKEN_FEED.replace('token=t', 'token=u'), 'https://other.example.com/feed.xml'];
    for (const feedUrl of otherSubscriptions) {
      assert.equal(fallbackNoteMediaUrl(note, { feedUrl, mediaUrl: PATH_TOKEN_LINK }), undefined, feedUrl);
    }
  });

  it('gives none for a link the note takes at once, its own, or one that is not on the web', () => {
    const kept = recapturedNote(note, { ...own, mediaUrl: QUERY_TOKEN_LINK });
    assert.equal(kept.mediaUrl, QUERY_TOKEN_LINK);
    assert.equal(fallbackNoteMediaUrl(kept, { ...own, mediaUrl: QUERY_TOKEN_LINK }), undefined);
    for (const link of [undefined, '', OLD_LINK, 'file:///downloads/ep1.mp3']) {
      assert.equal(fallbackNoteMediaUrl(note, { ...own, mediaUrl: link }), undefined, String(link));
    }
  });

  it('gives none when the new link would change the note’s own key', () => {
    // Without a guid the note's own key is its audio path.
    const guidless = privateNote({ episodeGuid: '' });
    assert.equal(fallbackNoteMediaUrl(guidless, { ...own, mediaUrl: PATH_TOKEN_LINK }), undefined);
  });

  it('gives none to a public note keyed by feed and guid: it takes a new path at once', () => {
    const publicNote = createLocalEpisodeNoteStub({
      podcastTitle: 'Show',
      episodeTitle: 'Episode',
      feedUrl: PUBLIC_FEED,
      episodeGuid: 'guid-1',
      mediaUrl: OLD_LINK,
    });
    const kept = recapturedNote(publicNote, { feedUrl: PUBLIC_FEED, mediaUrl: PATH_TOKEN_LINK });
    assert.equal(kept.mediaUrl, PATH_TOKEN_LINK);
    assert.equal(fallbackNoteMediaUrl(kept, { feedUrl: PUBLIC_FEED, mediaUrl: PATH_TOKEN_LINK }), undefined);
  });
});

describe('Fallback link: Retry and backfill carry it from the library', () => {
  const note = privateNote();
  const ownShow = { id: 'pod-1', feedUrl: TOKEN_FEED, isImportedMedia: false, settings: {} };
  const episode = { id: 'ep-1', podcastId: 'pod-1', guid: 'guid-1', mediaUrl: PATH_TOKEN_LINK };

  it("sends the note's link and carries the library's new path as the fallback", () => {
    const input = captureInputForStoredNote(note, ownShow, episode);
    assert.equal(input.mediaUrl, OLD_LINK);
    assert.equal(input.fallbackMediaUrl, PATH_TOKEN_LINK);
    assert.equal(input.privateSourceHash, note.privateSourceHash);
  });

  it("carries none from another subscription's show or episode", () => {
    const publicShow = { ...ownShow, id: 'pod-public', feedUrl: PUBLIC_FEED };
    const publicEpisode = { ...episode, podcastId: 'pod-public' };
    assert.equal(captureInputForStoredNote(note, publicShow, publicEpisode).fallbackMediaUrl, undefined);
    assert.equal(captureInputForStoredNote(note, ownShow, { ...episode, podcastId: 'pod-public' }).fallbackMediaUrl, undefined);
    assert.equal(captureInputForStoredNote(note, undefined, episode).fallbackMediaUrl, undefined);
  });

  it('carries none when the library link keeps both keys or is the note’s own', () => {
    assert.equal(captureInputForStoredNote(note, ownShow, { ...episode, mediaUrl: QUERY_TOKEN_LINK }).fallbackMediaUrl, undefined);
    assert.equal(captureInputForStoredNote(note, ownShow, { ...episode, mediaUrl: OLD_LINK }).fallbackMediaUrl, undefined);
    assert.equal('fallbackMediaUrl' in captureInputForStoredNote(note, ownShow), false);
  });
});
