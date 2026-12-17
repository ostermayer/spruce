# Plan: Watch the Video Version (Spruce 1.0.4)

## Goal

Give listeners a free **"Watch Video"** action at the current playhead whenever an episode has a video version:
1. **RSS video (`podcast:alternateEnclosure`):** Prefer `video/mp4`, then HLS (`.m3u8` / `application/x-mpegurl` / `application/vnd.apple.mpegurl`), and switch inside Spruce's built-in video player at the current playhead without losing audio progress.
2. **External video (YouTube or Spotify):** Extract strictly validated YouTube (`youtube.com/watch?v=`, `youtu.be/`, `youtube.com/live/`, `m.youtube.com`, `music.youtube.com`) and Spotify episode (`open.spotify.com/episode/<id>`) links from `podcast:contentLink` and show notes, and open `https://youtu.be/<id>?t=<sec>` or `https://open.spotify.com/episode/<id>?t=<sec>` via `Linking.openURL`.
3. **Timeline alignment (free, cache-first, zero credits):**
   - For an eligible public episode, request chapter offsets from `POST /api/notes/video/align`. Use the returned chapters for local matching when available.
   - Never send private, authenticated, imported, or Archive-only episode data to the server or any model.
   - Without chapter alignment, open `3s` early using the show's remembered on-device offset, with a compact **"Video ahead / behind"** (`+/- 10s`) nudge remembered per show on device.

## Files & Architecture

### Notes API

Send `episodeKey`, `feedUrl` and the feed’s own `guid`. Include `videoId` when proposing a specific YouTube video. A response can identify a video, supply offsets or chapters, report no match or indicate work is pending. A timeout must leave audio playback usable.

Exercise these cases with mocked replies. See [the notes API](../modules/backend.md) and `src/engine/playback/videoAlignClient.ts`.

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

1. Send only public episode identifiers and an optional YouTube ID. Keep RSS chapters on the device and match them against any returned `youtubeChapters`.
2. **YouTube Shorts links in show notes:** Ignored (`youtube.com/shorts/...`) because Shorts in podcast descriptions are promotional clips rather than the full episode video; only `/watch?v=`, `youtu.be/`, `/live/`, and `/embed/` on official YouTube hosts are matched.
3. Keep pending or failed responses eligible for a fresh request. Expire confirmed matches and misses according to the app’s cache rules.
4. On a rate limit or temporary failure, fall back to available local timing information.
5. **External video pause & nudge UX:** Opening YouTube/Spotify pauses Spruce playback cleanly so both players never talk over each other, and displays a lightweight inline `"Video ahead (-10s)"` / `"Video behind (+10s)"` nudge bar when returning to the player.
