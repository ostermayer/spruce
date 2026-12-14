# Plan: Watch the Video Version (Spruce 1.0.4)

## Goal

Give listeners a free **"Watch Video"** action at the current playhead whenever an episode has a video version:
1. **RSS video (`podcast:alternateEnclosure`):** Prefer `video/mp4`, then HLS (`.m3u8` / `application/x-mpegurl` / `application/vnd.apple.mpegurl`), and switch inside Spruce's built-in video player at the current playhead without losing audio progress.
2. **External video (YouTube or Spotify):** Extract strictly validated YouTube (`youtube.com/watch?v=`, `youtu.be/`, `youtube.com/live/`, `m.youtube.com`, `music.youtube.com`) and Spotify episode (`open.spotify.com/episode/<id>`) links from `podcast:contentLink` and show notes, and open `https://youtu.be/<id>?t=<sec>` or `https://open.spotify.com/episode/<id>?t=<sec>` via `Linking.openURL`.
3. **Timeline alignment (free, cache-first, zero credits):**
   - For public feeds with a YouTube video ID, consult `POST /api/notes/video/align` (cached permanently on disk per `(episodeKey, videoId)` and per `videoId` for YouTube chapters) and match chapters deterministically first (RSS chapters -> cached transcript BM25 window matching -> Flash model last resort, strictly validated in code).
   - Never send private, authenticated, imported, or Archive-only episode data to the server or any model.
   - Without chapter alignment, open `3s` early using the show's remembered on-device offset, with a compact **"Video ahead / behind"** (`+/- 10s`) nudge remembered per show on device.

## Files & Architecture

### Server (`/Volumes/WT/worktrees/spruce-server/feat-video-align`)
- `notes-server/youtubeChapters.mjs`: Validates 11-char YouTube video IDs, parses ISO-8601 durations, fetches YouTube Data API `videos.list` (`part=snippet,contentDetails`, 1 quota unit) using optional `YOUTUBE_API_KEY`, and strictly parses YouTube description chapters (first at `0:00`, >= 3 chapters, strictly ascending).
- `notes-server/videoAlignMatch.mjs`: Pure deterministic alignment and validation:
  1. Normalized/fuzzy RSS-to-YouTube chapter title matching (0 model calls).
  2. Cached transcript BM25 / IDF-weighted sliding-window scoring where the best window clearly beats the runner-up (0 model calls).
  3. Strict validation (`validateChapterOffsets`): strictly ascending audio & video timestamps, bounded neighbor offset jumps (`<= 180s`), and at least half of YouTube chapters mapped.
  4. Compact prompt builder & JSON parser for the Flash model last resort.
- `notes-server/videoAlign.mjs`: Disk caching under `cacheDir` (`youtube-chapters/` per `videoId` and `video-align/` per `(episodeKey, videoId)`, including failure cache), single-flight deduplication, per-minute call cap & server-wide daily model spend cap (reusing `searchBudget.mjs`), non-blocking background Stage 3 routed through the notes chain (`config.llmProviders`: Fireworks Flex first, then DeepInfra `deepseek-ai/DeepSeek-V4.1-Flash-1017` — never `createProviderCompleter` / Super Search chain), and the `POST /api/notes/video/align` HTTP route handler (no auth, per-network rate limit; returns `{ available: false }` immediately when Stages 1 & 2 fail so the listener never waits).
- `notes-server/server.mjs`: Loads optional `YOUTUBE_API_KEY`, `NOTES_VIDEO_ALIGN_MODEL_CALLS_PER_MINUTE`, and `NOTES_VIDEO_ALIGN_DAILY_BUDGET_USD`, and registers `POST /api/notes/video/align`.
- `notes-server/.env.example`, `website/bootstrap-server.sh`, `doc/backend.md`: Documents optional env vars, registers the three new `.mjs` modules in `NOTES_MODULES`, and documents the route internals.
- `notes-server/videoAlign.test.mjs`: Full unit and HTTP route tests with mocked `fetch` and mocked provider covering missing key, input validation, chapter parsing, RSS matching, BM25 transcript matching, Flash model fallback, validation rejection, disk caching (positive & negative), rate limiting, and daily budget cap.

### App (`/Volumes/WT/worktrees/spruce/feat-watch-video`)
- `src/models/types.ts`, `src/engine/parser/feedParser.ts`, `src/engine/storage/database.ts`:
  - Rank `podcast:alternateEnclosure` video formats preferring `video/mp4`, then HLS (`application/x-mpegurl` / `application/vnd.apple.mpegurl` / `.m3u8`), then other video formats, tie-breaking by bitrate.
  - Parse `<podcast:contentLink href="...">` on RSS items and Atom entries into `Episode.contentLinks`, persisted via SQLite schema v8 (`content_links_json`).
  - Add lightweight `kv_store` read/write helpers for per-show video sync offsets (`video_show_offsets_v1`) and on-device alignment cache (`video_align_cache_v1`).
- `src/engine/playback/videoSources.ts`: Pure video source discovery & strict URL validation (`extractYoutubeVideoId`, `extractSpotifyEpisodeId`, memoized show-notes extraction, `findEpisodeVideoSources`, `pickPrimaryVideoSource`, `buildExternalVideoUrl`).
- `src/engine/playback/videoTimeMap.ts`: Pure audio-to-video timestamp mapping (`mapAudioToVideoSec` with chapter offsets or per-show offset minus `3s` lead), `applyVideoNudgeOffset` (`+/- 10s`), and on-device deterministic RSS-to-YouTube chapter matching (`matchLocalChaptersToYoutube`).
- `src/engine/playback/videoAlignClient.ts`: Pure privacy gate (`canRequestVideoAlignment`, blocking private/authenticated/imported/archive episodes) + `POST /api/notes/video/align` client with short timeout and silent fallback.
- `src/components/WatchVideoControl.tsx` & minimal glue in `src/app/player.tsx`:
  - Adds **"Watch Video"** to the player's More/Actions menu only when a video source exists.
  - Switches RSS video in-app via existing `switchCurrentEpisodeMediaVariant()` without losing audio progress.
  - Opens YouTube/Spotify at the mapped timestamp via `Linking.openURL` after pausing audio cleanly, and shows a compact dismissible **"Video ahead / behind"** (`-10s` / `+10s`) nudge bar upon returning to Spruce (remembered per show on device).
- `doc/modules/backend.md`: Documents the public `POST /api/notes/video/align` request/response contract only (no server internals).
- `src/engine/__tests__/watchVideo.test.ts` (+ `tsconfig.test.json`, `package.json`): Comprehensive unit tests for feed parsing, source extraction/validation, time mapping, nudge math, local chapter matching, and alignment client privacy/fallback behavior.

## Open Decisions & Chosen Defaults

1. **Preventing cache poisoning on unauthenticated `/api/notes/video/align`:** The server accepts ONLY `{ episodeKey, videoId }` (never trusts client-supplied RSS chapters for its global disk cache). Instead, the server also returns sanitized `youtubeChapters` when fetched, allowing the app to run deterministic RSS-to-YouTube chapter matching locally on device (0 model calls) even when the episode has not been transcribed on the server yet.
2. **YouTube Shorts links in show notes:** Ignored (`youtube.com/shorts/...`) because Shorts in podcast descriptions are promotional clips rather than the full episode video; only `/watch?v=`, `youtu.be/`, `/live/`, and `/embed/` on official YouTube hosts are matched.
3. **Negative cache when an episode has no transcript yet:** Stored on disk with `checkedTranscript: false` so repeat hits do not re-call YouTube or any model; if a transcript is later created for that `episodeKey`, the next request may align once against the newly available transcript (and permanently caches the outcome).
4. **Daily budget & rate limits for `/api/notes/video/align`:** Default `30/min` per network, `30` model calls/min server-wide, and `$1.00/day` UTC server-wide model spend cap (configurable via `NOTES_VIDEO_ALIGN_MODEL_CALLS_PER_MINUTE` and `NOTES_VIDEO_ALIGN_DAILY_BUDGET_USD`), using the same `searchBudget.mjs` accounting as Super Search.
5. **External video pause & nudge UX:** Opening YouTube/Spotify pauses Spruce playback cleanly so both players never talk over each other, and displays a lightweight inline `"Video ahead (-10s)"` / `"Video behind (+10s)"` nudge bar when returning to the player.
