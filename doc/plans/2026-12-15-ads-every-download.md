# Plan: free ad finding for every downloaded episode

Owner decisions (Dan, 2026-12-15):
- Ad skipping is a priority. A listener who refreshes a show and starts listening as soon as the episode downloads must have its ads skipped.
- Smart Skip is free. Use early ad times while waiting for the rest of the episode.
- Respect temporary unavailability and the suggested retry time.
- Ships in the release after 1.0.4.
- Phase C addresses different ad cuts of the same recording.

Previously, a new download could lack ad times if nobody had made Notes for the episode. Requesting timings at download start lets the player use early results independently of paid Notes.

## Phase A — request and response

For a public episode, send `{ episodeKey, feedUrl, guid }` to `POST /api/notes/ad-timestamps/request`. Use the feed’s own GUID. Omit the credit key, media URL and duration. See `AdTimesRequestPayload` in `src/engine/notes/notesModel.ts`.

- `ready` provides final ad times and may include the measured duration.
- `pending` can carry partial results and `retryAfterSec`. Poll `/ad-timestamps/lookup` with the episode key and `acceptsPartial: true`.
- `unavailable` can indicate `capped`, `failed`, `too_long` or `unverified`. Handle unknown reasons gracefully. Follow the retry rules in [ADR-046](../decisions.md#adr-046-free-ad-times-for-every-download-asked-for-as-the-download-starts).
- For `429`, defer new requests until the wait expires.

## Phase B — ask early and apply results immediately

1. With Smart Skip on, request ad times when the download transfer starts. A queued item alone does not trigger a request. Also check on playback if the free lookup has no final results.
2. **Poll while it matters**: while the episode is playing, downloading or next in the queue and the answer is `pending`, poll `/ad-timestamps/lookup` with backoff (5 s, 10 s, then every 20 s, stop after 10 min or on `ready`/`unavailable`). Never poll for an episode nobody is about to hear. Stop on app background except while it plays.
3. **Apply at once**: partial and final results go into the notes store maps the player already reads (`adSegmentsByKey`, `exactAdSegmentsByAudioHash`, with `adDurationSecByKey`). The player's tick already skips when the playhead is inside an auto-skip segment, so an ad found mid-ad is cut short. Keep the 1.0.3 length rule (auto-skip only when the playing file's measured length is within 2 s of the server's cut; otherwise the Skip Ad button) until phase C.
4. Respect existing switches: Smart Skip off, private feeds, imported media: no request.
5. No new UI text required. If a status line is shown, it says "Finding ads…" with no vendor or model names.

Tests (app): request at download start (not end); no request for private/imported/Smart Skip off; polling starts and stops by the rules (fake clock); partial then final reach the store and `resolveEpisodeAdSegments`; a segment arriving while the playhead is inside it is skipped on the next tick.

## Phase C — DAI cuts (take over feat/dai-alignment)

Align confirmed ad times to the listener’s recording using matching content. Test shifted and substantially different cuts separately. Keep automatic skipping conservative when a match is uncertain.

Phase C needs real-device checks on iOS and Android (native module) and the real-DAI-cuts evaluation in that plan's section 8C before merge.

## Order

1. Confirm the public response fields and failure cases in phase A.
2. Test the app in phase B with mocked responses.
3. Reviews (all five reviewers), fix, merge.
4. Phase C on top.
