import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  doesEpisodeAdDurationMatch,
  EPISODE_AD_DURATION_TOLERANCE_SEC,
  findSmartSkipTarget,
  isPlayingDownloadDivergent,
  resolveAlignedAdSegments,
  resolveDownloadDaiState,
  resolveEpisodeAdSegments,
  resolveFallbackEpisodeAdSegments,
  SmartSkipTranscriptCue,
} from '../playback/smartSkip';
import {
  applyServerNoteToLocal,
  EpisodeNote,
  lookupAdTimestampsApi,
  normalizeAdSegments,
  normalizeServerNotePayload,
  NotesFetchLike,
} from '../notes/notesModel';

const SAMPLE_EPISODE_KEY = 'a'.repeat(64);
const SAMPLE_AUDIO_HASH = 'b'.repeat(64);

function makeLocalNote(overrides: Partial<EpisodeNote> = {}): EpisodeNote {
  return {
    id: 'note-1',
    episodeKey: SAMPLE_EPISODE_KEY,
    podcastTitle: 'Tech Show',
    episodeTitle: 'Episode 1',
    feedUrl: 'https://example.com/feed.xml',
    episodeGuid: 'ep-1',
    mediaUrl: 'https://example.com/ep-1.mp3',
    publishedAt: 1_700_000_000_000,
    listenedAt: 1_700_000_000_000,
    durationSec: 1800,
    status: 'processing',
    summary: '',
    highlights: [],
    booksAndTools: [],
    peopleAndOrgs: [],
    links: [],
    figuresAndQuotes: [],
    tags: [],
    transcript: [],
    notesMarkdown: '',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('smartSkip possible ads', () => {
  it('possible ads are never auto-skipped', () => {
    const resolved = resolveEpisodeAdSegments({
      possibleAiSegments: [
        { startSec: 120, endSec: 165, sponsor: 'AcmeVPN', confidence: 0.65 },
        { startSec: 500, endSec: 540, sponsor: 'HighConfPossible', confidence: 0.95 },
      ],
      durationSec: 1800,
    });

    assert.deepEqual(resolved.autoSkip, []);
    assert.equal(resolved.possible.length, 2);
    assert.equal(resolved.possible[0].startSec, 120);
    assert.equal(resolved.possible[0].endSec, 165);
    assert.equal(resolved.possible[0].sponsor, 'AcmeVPN');
    assert.equal(resolved.possible[1].startSec, 500);
    assert.equal(resolved.possible[1].endSec, 540);
    assert.equal(findSmartSkipTarget(130, resolved.autoSkip, new Set()), null);
    assert.equal(findSmartSkipTarget(510, resolved.autoSkip, new Set()), null);
  });

  it('the scanner does not auto-skip inside a possible ad', () => {
    const transcript: SmartSkipTranscriptCue[] = [
      { startSec: 10, endSec: 20, text: 'Welcome to the show.' },
      { startSec: 200, endSec: 212, text: 'This episode is brought to you by Acme Cloud.' },
      { startSec: 212, endSec: 235, text: 'Use promo code SPRUCE for 20% off your first month.' },
      { startSec: 235, endSec: 245, text: 'Visit acme dot com slash spruce today.' },
      { startSec: 246, endSec: 254, text: 'And now back to the show!' },
      { startSec: 600, endSec: 612, text: 'This episode is brought to you by Roaster Co.' },
      { startSec: 612, endSec: 635, text: 'Use promo code COFFEE for 15% off your first order.' },
      { startSec: 646, endSec: 654, text: 'And now back to the show!' },
    ];

    const resolved = resolveEpisodeAdSegments({
      possibleAiSegments: [{ startSec: 195, endSec: 255, sponsor: 'Acme Cloud', confidence: 0.62 }],
      transcript,
      durationSec: 1800,
    });

    // Overlapping scanner hit [200, 246] is dropped; non-overlapping hit [600, 646] stays auto-skip.
    assert.equal(resolved.autoSkip.length, 1);
    assert.equal(resolved.autoSkip[0].startSec, 600);
    assert.equal(resolved.autoSkip[0].endSec, 646);
    assert.equal(findSmartSkipTarget(215, resolved.autoSkip, new Set()), null);
    assert.equal(resolved.possible.length, 1);
    assert.equal(resolved.possible[0].startSec, 195);
    assert.equal(resolved.possible[0].endSec, 255);
  });

  it('a possible ad overlapping a confirmed ad keeps only the outside part of 10 s or more', () => {
    // 1. Middle split where both outside parts are >= 10s
    const middleBoth = resolveEpisodeAdSegments({
      aiSegments: [{ startSec: 130, endSec: 160, sponsor: 'Confirmed', confidence: 0.92 }],
      possibleAiSegments: [{ startSec: 100, endSec: 200, sponsor: 'Possible', confidence: 0.65 }],
      durationSec: 1800,
    });
    assert.equal(middleBoth.autoSkip.length, 1);
    assert.deepEqual(
      middleBoth.possible.map((s) => [s.startSec, s.endSec]),
      [
        [100, 130],
        [160, 200],
      ]
    );
    assert.notEqual(middleBoth.possible[0].key, middleBoth.possible[1].key);

    // 2. Middle split where the left piece is < 10s (dropped) and the right piece is >= 10s (kept)
    const middleOneSide = resolveEpisodeAdSegments({
      aiSegments: [{ startSec: 109, endSec: 160, confidence: 0.9 }],
      possibleAiSegments: [{ startSec: 100, endSec: 180, confidence: 0.6 }],
      durationSec: 1800,
    });
    assert.deepEqual(
      middleOneSide.possible.map((s) => [s.startSec, s.endSec]),
      [[160, 180]]
    );

    // 3. Exact 10s remaining on the left is kept; 9s remaining on the right is dropped
    const boundary = resolveEpisodeAdSegments({
      aiSegments: [{ startSec: 110, endSec: 141, confidence: 0.9 }],
      possibleAiSegments: [{ startSec: 100, endSec: 150, confidence: 0.6 }],
      durationSec: 1800,
    });
    assert.deepEqual(
      boundary.possible.map((s) => [s.startSec, s.endSec]),
      [[100, 110]]
    );

    // 4. Fully covered (or both outside parts < 10s) leaves no possible pieces
    const fullyCovered = resolveEpisodeAdSegments({
      aiSegments: [{ startSec: 105, endSec: 145, confidence: 0.9 }],
      possibleAiSegments: [{ startSec: 100, endSec: 150, confidence: 0.6 }],
      durationSec: 1800,
    });
    assert.deepEqual(fullyCovered.possible, []);
  });

  it('records without possibleAdSegments behave as before', async () => {
    const transcript: SmartSkipTranscriptCue[] = [
      { startSec: 200, endSec: 212, text: 'This episode is brought to you by Acme Cloud.' },
      { startSec: 212, endSec: 235, text: 'Use promo code SPRUCE for 20% off your first month.' },
      { startSec: 246, endSec: 254, text: 'And now back to the show!' },
    ];

    const fromTranscript = resolveEpisodeAdSegments({
      transcript,
      durationSec: 1800,
    });
    assert.equal(fromTranscript.autoSkip.length, 1);
    assert.equal(fromTranscript.autoSkip[0].startSec, 200);
    assert.equal(fromTranscript.autoSkip[0].endSec, 246);
    assert.deepEqual(fromTranscript.possible, []);

    const withEmptyPossible = resolveEpisodeAdSegments({
      aiSegments: [{ startSec: 100, endSec: 140, sponsor: 'Acme', confidence: 0.9 }],
      possibleAiSegments: [],
      durationSec: 1800,
    });
    assert.equal(withEmptyPossible.autoSkip.length, 1);
    assert.equal(withEmptyPossible.autoSkip[0].startSec, 100);
    assert.equal(withEmptyPossible.autoSkip[0].endSec, 140);
    assert.deepEqual(withEmptyPossible.possible, []);

    // Server note payload without possibleAdSegments leaves it undefined
    const legacyServerNote = normalizeServerNotePayload(
      {
        episodeKey: SAMPLE_EPISODE_KEY,
        durationSec: 1800,
        summary: 'Summary',
        adSegments: [{ startSec: 100, endSec: 140, sponsor: 'Acme', confidence: 0.92 }],
      },
      SAMPLE_EPISODE_KEY
    );
    assert.equal(legacyServerNote.adSegments?.length, 1);
    assert.equal(legacyServerNote.possibleAdSegments, undefined);

    const appliedLegacy = applyServerNoteToLocal(makeLocalNote(), legacyServerNote);
    assert.equal(appliedLegacy.possibleAdSegments, undefined);

    // Server note payload and lookup API WITH possibleAdSegments sanitize and carry them
    const serverNoteWithPossible = normalizeServerNotePayload(
      {
        episodeKey: SAMPLE_EPISODE_KEY,
        durationSec: 1800,
        summary: 'Summary',
        adSegments: [{ startSec: 100, endSec: 140, sponsor: 'Acme', confidence: 0.92 }],
        possible_ad_segments: [
          { startSec: 300, endSec: 345, sponsor: 'MaybeCo', confidence: 0.64 },
          { startSec: 400, endSec: 402, confidence: 0.7 }, // < 5s dropped by normalizeAdSegments
        ],
      },
      SAMPLE_EPISODE_KEY
    );
    assert.equal(serverNoteWithPossible.possibleAdSegments?.length, 1);
    assert.equal(serverNoteWithPossible.possibleAdSegments?.[0].startSec, 300);
    assert.equal(serverNoteWithPossible.possibleAdSegments?.[0].endSec, 345);
    assert.equal(serverNoteWithPossible.possibleAdSegments?.[0].sponsor, 'MaybeCo');

    const appliedWithPossible = applyServerNoteToLocal(makeLocalNote(), serverNoteWithPossible);
    assert.equal(appliedWithPossible.possibleAdSegments?.length, 1);
    assert.equal(appliedWithPossible.possibleAdSegments?.[0].startSec, 300);

    const mockFetch: NotesFetchLike = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          hit: true,
          matchType: 'audioHash',
          adSegments: [{ startSec: 60, endSec: 105, sponsor: 'ConfirmedCo', confidence: 0.95 }],
          possibleAdSegments: [{ startSec: 500, endSec: 540, sponsor: 'MaybeCo', confidence: 0.6 }],
        }),
    });
    const lookupRes = await lookupAdTimestampsApi({
      audioHash: SAMPLE_AUDIO_HASH,
      episodeKey: SAMPLE_EPISODE_KEY,
      fetchImpl: mockFetch,
    });
    assert.equal(lookupRes.hit, true);
    assert.equal(lookupRes.adSegments.length, 1);
    assert.equal(lookupRes.possibleAdSegments?.length, 1);
    assert.equal(lookupRes.possibleAdSegments?.[0].startSec, 500);
    assert.equal(lookupRes.possibleAdSegments?.[0].endSec, 540);
    assert.equal(lookupRes.possibleAdSegments?.[0].source, 'ai');
  });
});

describe('smartSkip fallback episode-level duration gate (dynamic ads)', () => {
  it('matches only when both durations are positive and within 2 seconds', () => {
    assert.equal(EPISODE_AD_DURATION_TOLERANCE_SEC, 2);
    assert.equal(doesEpisodeAdDurationMatch(3600, 3600), true);
    assert.equal(doesEpisodeAdDurationMatch(3602, 3600), true);
    assert.equal(doesEpisodeAdDurationMatch(3598, 3600), true);
    assert.equal(doesEpisodeAdDurationMatch(3601.9, 3600), true);
    assert.equal(doesEpisodeAdDurationMatch(3602.1, 3600), false);
    assert.equal(doesEpisodeAdDurationMatch(3555, 3600), false);
    assert.equal(doesEpisodeAdDurationMatch(0, 3600), false);
    assert.equal(doesEpisodeAdDurationMatch(undefined, 3600), false);
    assert.equal(doesEpisodeAdDurationMatch(null, 3600), false);
    assert.equal(doesEpisodeAdDurationMatch(Number.NaN, 3600), false);
    assert.equal(doesEpisodeAdDurationMatch(3600, 0), false);
    assert.equal(doesEpisodeAdDurationMatch(3600, undefined), false);
  });

  it('auto-skips episode-level fallback ads when playing length matches within 2 s', () => {
    const resolved = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 3601.5,
      clampDurationSec: 3601.5,
      cachedAdSegments: [{ startSec: 120, endSec: 165, sponsor: 'AcmeVPN', confidence: 0.92 }],
      cachedDurationSec: 3600,
    });

    assert.equal(resolved.autoSkip.length, 1);
    assert.equal(resolved.autoSkip[0].startSec, 120);
    assert.equal(resolved.autoSkip[0].endSec, 165);
    assert.deepEqual(resolved.possible, []);
    assert.ok(findSmartSkipTarget(130, resolved.autoSkip, new Set()));
  });

  it('demotes episode-level fallback ads to manual-only when playing length differs by > 2 s', () => {
    const resolved = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 3645,
      clampDurationSec: 3645,
      cachedAdSegments: [
        { startSec: 120, endSec: 165, sponsor: 'AcmeVPN', confidence: 0.92 },
        { startSec: 400, endSec: 430, sponsor: 'LowConfIgnored', confidence: 0.4 },
      ],
      cachedDurationSec: 3600,
    });

    assert.deepEqual(resolved.autoSkip, []);
    assert.equal(resolved.possible.length, 1);
    assert.equal(resolved.possible[0].startSec, 120);
    assert.equal(resolved.possible[0].endSec, 165);
    assert.equal(findSmartSkipTarget(130, resolved.autoSkip, new Set()), null);
  });

  it('treats a stream with no known file length as not matching even when feed metadata exists', () => {
    const resolved = resolveFallbackEpisodeAdSegments({
      playingDurationSec: undefined,
      clampDurationSec: 3600, // RSS metadata fallback does not authorize auto-skip
      cachedAdSegments: [{ startSec: 120, endSec: 165, sponsor: 'AcmeVPN', confidence: 0.92 }],
      cachedDurationSec: 3600,
    });

    assert.deepEqual(resolved.autoSkip, []);
    assert.equal(resolved.possible.length, 1);
    assert.equal(resolved.possible[0].startSec, 120);
    assert.equal(resolved.possible[0].endSec, 165);

    const unknownClamp = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 0,
      clampDurationSec: 0,
      cachedAdSegments: [{ startSec: 120, endSec: 165, sponsor: 'AcmeVPN', confidence: 0.92 }],
      cachedDurationSec: 3600,
    });
    assert.deepEqual(unknownClamp.autoSkip, []);
    assert.equal(unknownClamp.possible.length, 1);
  });

  it('demotes cached fallback ads when cachedDurationSec is missing, while preserving episode chapters', () => {
    const resolved = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 3600,
      clampDurationSec: 3600,
      cachedAdSegments: [{ startSec: 600, endSec: 650, sponsor: 'CachedAd', confidence: 0.9 }],
      cachedDurationSec: undefined,
      chapters: [
        { id: 'c1', startMs: 0, title: 'Intro' },
        { id: 'c2', startMs: 120_000, title: 'Sponsor: ChapterCo' },
        { id: 'c3', startMs: 180_000, title: 'Main Topic' },
      ],
    });

    assert.equal(resolved.autoSkip.length, 1);
    assert.equal(resolved.autoSkip[0].source, 'chapter');
    assert.equal(resolved.autoSkip[0].startSec, 120);
    assert.equal(resolved.possible.length, 1);
    assert.equal(resolved.possible[0].startSec, 600);
    assert.equal(resolved.possible[0].endSec, 650);
  });

  it("ends an open last sponsor chapter at the feed's length, which never bounds the ad times (1.0.3 review round 2: Neon F2, Carbon F1)", () => {
    const resolved = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 0,
      clampDurationSec: 0,
      chapterEndSec: 3500,
      cachedAdSegments: [{ startSec: 3495, endSec: 3540, confidence: 0.95 }],
      cachedDurationSec: 3600,
      chapters: [
        { id: 'c1', startMs: 0, title: 'Intro' },
        { id: 'c2', startMs: 3_300_000, title: 'Sponsor: ChapterCo' },
      ],
    });
    assert.deepEqual(resolved.autoSkip.map((seg) => [seg.source, seg.startSec, seg.endSec]), [['chapter', 3300, 3500]]);
    assert.deepEqual(resolved.possible.map((seg) => [seg.startSec, seg.endSec]), [[3500, 3540]]);
  });

  it('gates transcript auto-scan on noteDurationSec matching playing length, and keeps the read for the manual button (1.0.3 review: Astra F9)', () => {
    const transcript: SmartSkipTranscriptCue[] = [
      { startSec: 200, endSec: 212, text: 'This episode is brought to you by Acme Cloud.' },
      { startSec: 212, endSec: 235, text: 'Use promo code SPRUCE for 20% off your first month.' },
      { startSec: 246, endSec: 254, text: 'And now back to the show!' },
    ];

    const mismatched = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 1845,
      clampDurationSec: 1845,
      noteDurationSec: 1800,
      transcript,
    });
    assert.deepEqual(mismatched.autoSkip, []);
    assert.deepEqual(
      mismatched.possible.map((seg) => [seg.startSec, seg.endSec, seg.source]),
      [[200, 246, 'transcript']]
    );

    const unmeasured = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 1845,
      clampDurationSec: 1845,
      transcript,
    });
    assert.deepEqual(unmeasured.autoSkip, []);
    assert.equal(unmeasured.possible.length, 1);

    // As before 1.0.3, an AI ad the note found takes the place of the transcript scan.
    const withAiAd = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 1845,
      clampDurationSec: 1845,
      noteDurationSec: 1800,
      noteAdSegments: [{ startSec: 900, endSec: 960, confidence: 0.95 }],
      transcript,
    });
    assert.deepEqual(withAiAd.possible.map((seg) => seg.startSec), [900]);

    const matched = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 1801,
      clampDurationSec: 1801,
      noteDurationSec: 1800,
      transcript,
    });
    assert.equal(matched.autoSkip.length, 1);
    assert.equal(matched.autoSkip[0].startSec, 200);
  });

  it('parses durationSec returned by /api/notes/ad-timestamps/lookup', async () => {
    const fetchWithDuration: NotesFetchLike = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          hit: true,
          matchType: 'episodeKey',
          durationSec: 3612,
          adSegments: [{ startSec: 120, endSec: 165, sponsor: 'AcmeVPN', confidence: 0.92 }],
        }),
    });
    const res = await lookupAdTimestampsApi({
      episodeKey: SAMPLE_EPISODE_KEY,
      fetchImpl: fetchWithDuration,
    });
    assert.equal(res.hit, true);
    assert.equal(res.matchType, 'episodeKey');
    assert.equal(res.durationSec, 3612);

    const fetchWithoutDuration: NotesFetchLike = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          hit: true,
          matchType: 'episodeKey',
          durationSec: 0,
          adSegments: [{ startSec: 120, endSec: 165, sponsor: 'AcmeVPN', confidence: 0.92 }],
        }),
    });
    const noDur = await lookupAdTimestampsApi({
      episodeKey: SAMPLE_EPISODE_KEY,
      fetchImpl: fetchWithoutDuration,
    });
    assert.equal(noDur.durationSec, undefined);
  });

  it("bounds lookup ads by the server's own cut, never by feed metadata (1.0.3 review: Astra F8, Carbon F2)", async () => {
    const answer = (durationSec?: number): NotesFetchLike => async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          hit: true,
          matchType: 'episodeKey',
          ...(durationSec ? { durationSec } : {}),
          adSegments: [
            { startSec: 3520, endSec: 3550, confidence: 0.95 },
            { startSec: 3590, endSec: 3700, confidence: 0.95 },
          ],
        }),
    });
    const bounded = await lookupAdTimestampsApi({ episodeKey: SAMPLE_EPISODE_KEY, fetchImpl: answer(3600) });
    assert.deepEqual(bounded.adSegments.map((seg) => [seg.startSec, seg.endSec]), [[3520, 3550], [3590, 3600]]);
    const unbounded = await lookupAdTimestampsApi({ episodeKey: SAMPLE_EPISODE_KEY, fetchImpl: answer() });
    assert.deepEqual(unbounded.adSegments.map((seg) => [seg.startSec, seg.endSec]), [[3520, 3550], [3590, 3700]]);
  });

  it('vetoes same-length auto-skip fallback and sponsor chapters when audio alignment marks a file divergent (F14)', () => {
    const transcript: SmartSkipTranscriptCue[] = [
      { startSec: 200, endSec: 212, text: 'This episode is brought to you by Acme Cloud.' },
      { startSec: 212, endSec: 235, text: 'Use promo code SPRUCE for 20% off your first month.' },
      { startSec: 246, endSec: 254, text: 'And now back to the show!' },
    ];
    const resolved = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 3600,
      clampDurationSec: 3600,
      cachedAdSegments: [{ startSec: 600, endSec: 660, sponsor: 'CachedCo', confidence: 0.95 }],
      cachedDurationSec: 3600,
      noteAdSegments: [{ startSec: 1200, endSec: 1260, sponsor: 'NoteCo', confidence: 0.94 }],
      noteDurationSec: 3600,
      chapters: [
        { id: 'c1', startMs: 0, title: 'Intro' },
        { id: 'c2', startMs: 2_000_000, title: 'Sponsor: ChapterCo' },
        { id: 'c3', startMs: 2_060_000, title: 'Back' },
      ],
      divergent: true,
    });
    assert.deepEqual(resolved.autoSkip, [], 'divergent file never auto-skips on same-length match');
    assert.deepEqual(
      resolved.possible.map((seg) => [seg.startSec, seg.endSec, seg.source]),
      [
        [600, 660, 'ai'],
        [1200, 1260, 'ai'],
        [2000, 2060, 'chapter'],
      ]
    );

    const transcriptOnly = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 1800,
      clampDurationSec: 1800,
      noteDurationSec: 1800,
      transcript,
      divergent: true,
    });
    assert.deepEqual(transcriptOnly.autoSkip, [], 'divergent file never auto-skips transcript scan either');
    assert.deepEqual(
      transcriptOnly.possible.map((seg) => [seg.startSec, seg.endSec, seg.source]),
      [[200, 246, 'transcript']]
    );
  });

  it('suppresses feed chapters over verified v2 show runs, keeps >12 aligned breaks, and never merges across verified show (F14)', () => {
    const adSegments = Array.from({ length: 15 }, (_, i) => ({
      startSec: 100 + i * 200,
      endSec: 130 + i * 200,
      confidence: 0.95,
      source: 'ai' as const,
    }));
    const verifiedShowRuns = [
      { startSec: 0, endSec: 100 },
      { startSec: 130, endSec: 300 },
      { startSec: 330, endSec: 3600 },
    ];
    const resolved = resolveAlignedAdSegments({
      adSegments,
      verifiedShowRuns,
      chapters: [
        { id: 'c1', startMs: 0, title: 'Intro' },
        // Falls inside verified show run [130..300] -> must be suppressed.
        { id: 'c2', startMs: 180_000, title: 'Sponsor: StaleChapter' },
        { id: 'c3', startMs: 240_000, title: 'Main' },
        // Outside verified show runs (past 3600) -> still offered as button.
        { id: 'c4', startMs: 3_620_000, title: 'Sponsor: PostRoll' },
        { id: 'c5', startMs: 3_680_000, title: 'Outro' },
      ],
      durationSec: 3700,
    });
    assert.equal(resolved.autoSkip.length, 15, 'aligned breaks are not truncated at 12');
    assert.deepEqual(
      resolved.possible.map((seg) => [seg.startSec, seg.endSec, seg.source]),
      [[3620, 3680, 'chapter']]
    );

    // Adjacent aligned segments separated by a 0.3 s verified show span are NOT merged across show.
    const unmerged = resolveAlignedAdSegments({
      adSegments: [
        { startSec: 100, endSec: 130, confidence: 0.95, source: 'ai' },
        { startSec: 130.3, endSec: 160, confidence: 0.95, source: 'ai' },
      ],
      verifiedShowRuns: [{ startSec: 130, endSec: 130.3 }],
      durationSec: 500,
    });
    assert.deepEqual(
      unmerged.autoSkip.map((s) => [s.startSec, s.endSec]),
      [
        [100, 130],
        [130.3, 160],
      ]
    );
  });

  it('Round 1 Astra F4: cold-startup download with unresolved contentHash stays protected when a persisted divergent verdict exists for its episode', () => {
    const divergentFiles: Record<string, true> = {
      [`${SAMPLE_EPISODE_KEY}|${'1'.repeat(64)}`]: true,
    };
    // Cold startup: playing local download before async contentHash resolves -> fail closed as divergent!
    assert.equal(
      isPlayingDownloadDivergent({
        episodeKey: SAMPLE_EPISODE_KEY,
        contentHash: undefined,
        playingLocalFile: true,
        divergentFiles,
      }),
      true
    );
    // Streaming does not inherit a downloaded file's divergent verdict.
    assert.equal(
      isPlayingDownloadDivergent({
        episodeKey: SAMPLE_EPISODE_KEY,
        contentHash: undefined,
        playingLocalFile: false,
        divergentFiles,
      }),
      false
    );
    // Once contentHash resolves to the divergent file -> true; to a newly downloaded different file -> false.
    assert.equal(
      isPlayingDownloadDivergent({
        episodeKey: SAMPLE_EPISODE_KEY,
        contentHash: '1'.repeat(64),
        playingLocalFile: true,
        divergentFiles,
      }),
      true
    );
    assert.equal(
      isPlayingDownloadDivergent({
        episodeKey: SAMPLE_EPISODE_KEY,
        contentHash: '2'.repeat(64),
        playingLocalFile: true,
        divergentFiles,
      }),
      false
    );
  });

  it('Round 2 Astra F4 / F6 / F7 / Carbon F1: aligned mergeGapSec=0, pending-hash aligned protection, and cold-start hydration fail-closed', () => {
    // Astra F4: resolveAlignedAdSegments never merges adjacent segments separated by a 0.8 s gap even without verifiedShowRuns.
    const unmerged = resolveAlignedAdSegments({
      adSegments: [
        { startSec: 100, endSec: 130, confidence: 0.95, source: 'ai' },
        { startSec: 130.8, endSec: 160, confidence: 0.95, source: 'ai' },
      ],
      durationSec: 500,
    });
    assert.deepEqual(
      unmerged.autoSkip.map((s) => [s.startSec, s.endSec]),
      [
        [100, 130],
        [130.8, 160],
      ]
    );

    // Astra F6 / Carbon F1: pending contentHash with an ALIGNED row for this episode fails closed (blocks fallback & sampled-hash auto-skip).
    const alignedKey = `${SAMPLE_EPISODE_KEY}|${'3'.repeat(64)}`;
    assert.equal(
      isPlayingDownloadDivergent({
        episodeKey: SAMPLE_EPISODE_KEY,
        contentHash: undefined,
        playingLocalFile: true,
        divergentFiles: {},
        alignedAdSegmentsByFile: { [alignedKey]: [] },
        alignmentsLoaded: true,
      }),
      true
    );
    // Once contentHash resolves to another file (no divergent row), it is no longer blocked.
    assert.equal(
      isPlayingDownloadDivergent({
        episodeKey: SAMPLE_EPISODE_KEY,
        contentHash: '4'.repeat(64),
        playingLocalFile: true,
        divergentFiles: {},
        alignedAdSegmentsByFile: { [alignedKey]: [] },
        alignmentsLoaded: true,
      }),
      false
    );

    // Astra F7: before v2 alignments hydrate (`alignmentsLoaded: false`), local downloads fail closed while streams stay unaffected.
    assert.equal(
      isPlayingDownloadDivergent({
        episodeKey: SAMPLE_EPISODE_KEY,
        contentHash: '4'.repeat(64),
        playingLocalFile: true,
        divergentFiles: {},
        alignmentsLoaded: false,
      }),
      true
    );
    assert.equal(
      isPlayingDownloadDivergent({
        episodeKey: SAMPLE_EPISODE_KEY,
        contentHash: undefined,
        playingLocalFile: false,
        divergentFiles: {},
        alignmentsLoaded: false,
      }),
      false
    );

    // Separate pending/unknown DAI state from proven divergent: file-exact embedded chapters keep
    // auto-skipping while server fallback times, transcript scans, and feed sponsor chapters stay blocked.
    assert.equal(
      resolveDownloadDaiState({
        episodeKey: SAMPLE_EPISODE_KEY,
        contentHash: undefined,
        playingLocalFile: true,
        divergentFiles: {},
        alignmentsLoaded: false,
      }),
      'pending'
    );
    assert.equal(
      resolveDownloadDaiState({
        episodeKey: SAMPLE_EPISODE_KEY,
        contentHash: '5'.repeat(64),
        playingLocalFile: true,
        divergentFiles: { [`${SAMPLE_EPISODE_KEY}|${'5'.repeat(64)}`]: true },
        alignmentsLoaded: true,
      }),
      'divergent'
    );
    const pendingWithEmbedded = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 3600,
      clampDurationSec: 3600,
      cachedAdSegments: [{ startSec: 600, endSec: 660, sponsor: 'ServerCo', confidence: 0.95 }],
      cachedDurationSec: 3600,
      chapters: [
        { id: 'id3:ad', startMs: 120_000, title: 'Sponsor: EmbeddedCo' },
        { id: 'id3:show', startMs: 165_000, title: 'Main Topic' },
      ],
      chaptersExactToFile: true,
      daiStatePending: true,
    });
    assert.deepEqual(
      pendingWithEmbedded.autoSkip.map((s) => [s.source, s.startSec, s.endSec]),
      [['chapter', 120, 165]],
      'embedded chapter on its own file still auto-skips when DAI state is pending'
    );
    assert.deepEqual(
      pendingWithEmbedded.possible.map((s) => [s.source, s.startSec, s.endSec]),
      [['ai', 600, 660]],
      'server fallback times stay button-only while DAI state is pending'
    );

    const pendingWithFeedChapter = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 3600,
      clampDurationSec: 3600,
      chapters: [
        { id: 'feed:ad', startMs: 120_000, title: 'Sponsor: FeedCo' },
        { id: 'feed:show', startMs: 165_000, title: 'Main Topic' },
      ],
      chaptersExactToFile: false,
      daiStatePending: true,
    });
    assert.deepEqual(pendingWithFeedChapter.autoSkip, [], 'feed chapter must not auto-skip while DAI state is pending (Astra F7)');
    assert.deepEqual(
      pendingWithFeedChapter.possible.map((s) => [s.source, s.startSec, s.endSec]),
      [['chapter', 120, 165]]
    );
  });
});

describe('smartSkip chapter gaps (roadmap: chapters inside the audio file, F16)', () => {
  // Two sponsor chapters around a 450 ms show chapter, the Astra round 2 F16 example.
  const GAPPED = [
    { id: 'ad-1', startMs: 0, endMs: 12_000, title: 'Sponsor: Acme' },
    { id: 'show', startMs: 12_000, endMs: 12_450, title: 'Show content' },
    { id: 'ad-2', startMs: 12_450, endMs: 24_950, title: 'Ad Break' },
  ];

  for (const label of ['After the ad break', '']) {
    it('chapter review keeps a positive gap with ' + (label || 'no marker'), () => {
      const chapters = label ? [GAPPED[0], { ...GAPPED[1], title: label }, GAPPED[2]] : [GAPPED[0], GAPPED[2]];
      const skips = resolveEpisodeAdSegments({ chapters, durationSec: 60 }).autoSkip;
      assert.deepEqual(skips.map(s => [s.startSec, s.endSec]), [[0, 12], [12.45, 24.95]]);
      const buttons = resolveFallbackEpisodeAdSegments({
        chapters, playingDurationSec: 60, clampDurationSec: 60, chaptersButtonsOnly: true,
      }).possible;
      assert.deepEqual(buttons.map(s => [s.startSec, s.endSec]), [[0, 12], [12.45, 24.95]]);
    });
  }

  it('chapter review restores a show gap inside an already normalized ad break', () => {
    const cachedAdSegments = normalizeAdSegments([
      { startSec: 0, endSec: 12 }, { startSec: 12.45, endSec: 24.95 },
    ], 1800, 'ai');
    const result = resolveFallbackEpisodeAdSegments({
      chapters: GAPPED, cachedAdSegments, cachedDurationSec: 1800,
      playingDurationSec: 1800, clampDurationSec: 1800,
    });
    assert.deepEqual(result.autoSkip.map(s => [s.startSec, s.endSec]), [[0, 12], [12.45, 24.95]]);
  });

  it('chapter review keeps the exact chapter end in a mixed-source manual button', () => {
    const result = resolveEpisodeAdSegments({
      durationSec: 60, possibleAiSegments: [
        { startSec: 0, endSec: 10 }, { startSec: 10, endSec: 22.056, source: 'chapter' },
      ],
    });
    assert.equal(result.possible[0].endSec, 22.056);
  });

  it('chapter review charges a split sponsor break only once against the limit', () => {
    const chapters = [...GAPPED, ...Array.from({ length: 11 }, (_, i) => ({
      id: 'ad' + i, title: 'Sponsor', startMs: 60000 * (i + 1), endMs: 60000 * (i + 1) + 12000,
    }))];
    const result = resolveEpisodeAdSegments({ chapters, durationSec: 1800 });
    assert.equal(result.autoSkip.at(-1)?.endSec, 672);
    assert.equal(result.autoSkip.length, 13);
  });

  it('chapter review indexes protected intervals instead of rescanning them for every gap', () => {
    let visits = 0;
    const protectedShowRuns = Array.from({ length: 500 }, (_, i) => ({
      get startSec() { visits++; return i * 10.25 + 10; }, endSec: i * 10.25 + 10.25,
    })).reverse();
    const aiSegments = protectedShowRuns.map((_, i) => ({ startSec: i * 10.25, endSec: i * 10.25 + 10 }));
    resolveEpisodeAdSegments({ aiSegments, protectedShowRuns, durationSec: 0 });
    assert.ok(visits < 500 * 30, 'protected run reads: ' + visits);
  });

  it('two sponsor chapters around a 450 ms show chapter give two skips, not one', () => {
    const resolved = resolveEpisodeAdSegments({ chapters: GAPPED, durationSec: 1800 });
    assert.deepEqual(
      resolved.autoSkip.map((s) => [s.startSec, s.endSec]),
      [
        [0, 12],
        [12.45, 24.95],
      ],
      'the merge must never bridge a gap that holds a show chapter'
    );
  });

  it('a sponsor chapter keeps its exact millisecond start, so the skip never begins early', () => {
    const resolved = resolveEpisodeAdSegments({
      chapters: [{ id: 'ad-1', startMs: 12_345, endMs: 23_450, title: 'Sponsor: Acme' }],
      durationSec: 1800,
    });
    assert.deepEqual(
      resolved.autoSkip.map((s) => [s.startSec, s.endSec]),
      [[12.345, 23.45]],
      'chapter bounds stay at millisecond precision'
    );
  });

  it('buttons-only sponsor chapters around a show chapter stay separate buttons', () => {
    const resolved = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 1800,
      clampDurationSec: 1800,
      chapters: GAPPED,
      chaptersExactToFile: false,
      daiStatePending: true,
    });
    assert.deepEqual(
      resolved.possible.map((s) => [s.startSec, s.endSec]),
      [
        [0, 12],
        [12.45, 24.95],
      ],
      'one button must not span the show chapter between two sponsor chapters'
    );
  });
});
