# Plan: free ad finding for every downloaded episode

Owner decisions (Dan, 2026-12-15):
- Ad skipping is a priority. A listener who refreshes a show and starts listening as soon as the episode downloads must have its ads skipped.
- Free for listeners. Spruce pays, once per episode, shared by everyone (cache forever).
- Daily spending cap: **$5 a day** of provider spend on this feature. Past it, no new ad jobs start until 00:00 UTC.
- **First 10 minutes first**: early ads are found quickly, then the rest of the episode.
- Ships in the release after 1.0.4.
- The DAI alignment branch (feat/dai-alignment, WIP commits 3c0d78c app / 344ffdd server) is folded into this work (phase C).

Why it did not work for Coin Stories: ad times existed only as a side product of a paid Notes job. No one had made Notes for any recent Coin Stories episode, so the server had no ad times and the app had nothing to skip.

## Model calls per episode (minimize-llm-calls rule)

- STT once per episode (already the main cost: about $0.012 per audio hour).
- The ad pair (two-model rule: DeepSeek and GLM 5.3 find ads independently, DeepSeek settles disputes) runs twice: once on minutes 0–10, once on minute 9 to the end. No transcript is read twice except the 1-minute overlap. At most 6 calls per episode (2 drafts, 2 checks, 2 settles); a settle runs only when the two disagree.
- Never per listener, never per DAI cut (phase C aligns cuts with fingerprints, zero model calls).
- Cached forever under the episode key and the server cut's audio hash (keep-generated-forever rule). A failure is cached too (negative cache, 24 h) so a failing episode does not cost again on every request.

## Phase A — server: the ad job (spruce-server)

### Route `POST /api/notes/ad-timestamps/request` (no auth, free)

Body: `{ episodeKey, feedUrl, guid, mediaUrl, durationSec? }`. Public feeds only: a v1 episode key that matches `feedUrl` + `guid` (same rule as `/queue`); private/v2 keys get `400`.

Answers (never a transcript, never notes):
- `200 { status: 'ready', adSegments, possibleAdSegments, durationSec, partial: false }` when final ad times exist (same shape as `/ad-timestamps/lookup`).
- `202 { status: 'pending', partial: true|false, adSegments?, retryAfterSec }` while a job runs; once minutes 0–10 are done, `partial: true` carries their segments.
- `200 { status: 'unavailable', reason: 'capped' | 'failed' | 'too_long' | 'unverified' }`: no job will run now. `capped` lasts until 00:00 UTC; `failed` is the 24 h negative cache.
- `429` per-network rate limit (reuse the existing limiter: 30 requests/10 min per IP, at most 4 new jobs/hour per IP).

The existing `/ad-timestamps/lookup` also returns `partial` results while a job runs, so the app can poll it.

### The job

1. Deduplicate: one job per episode key in flight; a second request gets the same `pending`.
2. Check the cache first (existing ad times by episode key: `ready` at once, no job).
3. Daily cap: a durable UTC-day spend counter in the cache store (survives restarts). A job starts only when today's spend is below $5. It records its actual provider spend (live rates) as it goes. A job that started may finish past the cap; the cap is checked at start.
4. Provenance: verify `mediaUrl` belongs to the feed item (`mediaFeedVerified`, the Notes check). Unverified: `unavailable/unverified`, no download.
5. Length: refuse over 4 h (`too_long`). The measured length decides (the server's own measurement), never the claim.
6. Download and transcode as Notes does, with a first segment of exactly 600 s, then the usual chunk length (`-segment_times`), audio only (`-map_metadata -1 -map_chapters -1`).
7. STT of segment 0 first (alone, at once); start the rest in parallel right after.
8. Ad pair on minutes 0–10 → store partial (`partial: true`, cover end 600 s).
9. Ad pair on minute 9 to the end → merge with the first pass (segments crossing minute 10 are joined; the overlap minute deduplicates) → store final.
10. Store with the existing `putAdTimestamps` (episode key, plus audio hash when verified) and the measured length. A partial record must be replaceable by its final; a final record is never replaced by a partial. A later paid Notes job keeps the existing final record (first final wins, as today).
11. Store the transcript in the episode's server record for later reuse (chapters in 1.0.5, Notes). It is never returned by this route.

### Routing and speed (Dan: not Flex when a listener waits)

The ad pair uses the instant route, not Fireworks Flex: DeepInfra first (DeepSeek V4.1 Flash 1017 and GLM 5.3 Flash), then Fireworks standard. Flex can queue. The cost difference for the ad step is a fraction of a cent per episode hour; STT dominates. STT uses the current STT chain.

Targets (measure and report, do not promise): first partial ad times within 45 s of the request for a 1 h MP3; final within 3 min.

### Prompts

Reuse the Notes pipeline's ad prompts and ad parsing (GLM's independent-ads step and DeepSeek's ad part) through a new ads-only entry, `runAdPair({ transcript, windowSec })`, in a new module (`adPair.mjs`). It returns confirmed and possible segments with the existing normalization. No new prompt wording unless the draft prompt cannot run ads-only; then a minimal ads-only variant of it.

### Tests (server)

- Route: every status above, public-only, dedupe, cache hit with no job, rate limits.
- Daily cap: start refused at the cap; the counter survives a restart (new store instance); resets at 00:00 UTC (injected clock).
- Order: segment 0 is transcribed and its pair runs before the rest finishes (fake providers with delays); partial is visible through both routes; final replaces partial; partial never replaces final.
- Overlap merge: an ad 9:30–10:40 found in both passes becomes one segment.
- Failure: negative cache 24 h; provider spend still counted.
- No transcript or notes text in any response.

## Phase B — app: ask early, apply at once (spruce app)

1. **Ask when the download starts**, not when it finishes: for a public episode with Smart Skip on, call the request route when its download is queued or starts (manual, auto-download after refresh, or Continuous Play prefetch). Also when a public stream starts playing with no ad times.
2. **Poll while it matters**: while the episode is playing, downloading or next in the queue and the answer is `pending`, poll `/ad-timestamps/lookup` with backoff (5 s, 10 s, then every 20 s, stop after 10 min or on `ready`/`unavailable`). Never poll for an episode nobody is about to hear. Stop on app background except while it plays.
3. **Apply at once**: partial and final results go into the notes store maps the player already reads (`adSegmentsByKey`, `exactAdSegmentsByAudioHash`, with `adDurationSecByKey`). The player's tick already skips when the playhead is inside an auto-skip segment, so an ad found mid-ad is cut short. Keep the 1.0.3 length rule (auto-skip only when the playing file's measured length is within 2 s of the server's cut; otherwise the Skip Ad button) until phase C.
4. Respect existing switches: Smart Skip off, private feeds, imported media: no request.
5. No new UI text required. If a status line is shown, it says "Finding ads…" with no vendor or model names.

Tests (app): request at download start (not end); no request for private/imported/Smart Skip off; polling starts and stops by the rules (fake clock); partial then final reach the store and `resolveEpisodeAdSegments`; a segment arriving while the playhead is inside it is skipped on the next tick.

## Phase C — DAI cuts (take over feat/dai-alignment)

Finish the existing plan (`doc/plans/2026-12-14-dai-alignment.md` on that branch) with three changes:
1. Content blocks come from the ad pair's confirmed segments (phase A), not only from paid `two-model-v1` Notes runs.
2. Anchors are computed in the same ffmpeg pass as phase A's chunks.
3. The divergent-cut Notes pricing parts stay as planned but are not needed for ad skipping; ship alignment for Smart Skip first.

Phase C needs real-device checks on iOS and Android (native module) and the real-DAI-cuts evaluation in that plan's section 8C before merge.

## Order

1. Merge the GLM branch and 1.0.4 (in final checks), then branch `feat/ads-every-download` from both mains.
2. Phase A and phase B in parallel (the route contract above is the interface).
3. Reviews (all five reviewers), fix, merge.
4. Phase C on top.
