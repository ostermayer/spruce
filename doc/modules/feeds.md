# Module: feeds (parser and refresh)

Files: `src/engine/parser/feedParser.ts`, `src/engine/parser/opml.ts`, `src/engine/refresh/adaptiveScheduler.ts`, `src/engine/refresh/backgroundTask.ts`.
Orchestration lives in the store: `subscribeToFeed`, `refreshPodcast`, `refreshDuePodcasts`, `refreshAllPodcasts`, `importOpmlXml`, `exportOpmlXml` (`src/store/usePineStore.ts`).

## Purpose

Fetch and parse podcast feeds into `Podcast` and `Episode` rows, decide when each feed is due, and run refreshes in the background through the OS scheduler.

## Public API

### `feedParser.ts`

| Export | Behavior |
|---|---|
| `fetchAndParseFeed(feedUrl, options)` | HTTP GET with `If-None-Match` / `If-Modified-Since`. Returns `{ notModified: true }` on 304, else `{ parsed, etag, lastModified }`. Default timeout 20 s (`DEFAULT_TIMEOUT_MS`), for headers and body together. Relative URLs resolve against the URL that served the feed after redirects. |
| `parsePodcastFeedXml(xml, feedUrl, existingPodcastId?, options?)` | Pure parse of RSS 2.0 or Atom into `ParsedFeedResult` (`{ podcast, episodes, newFeedUrl? }`). `ParseFeedOptions`: `baseUrl` for relative URLs, `guidByMediaUrl` (stored GUIDs). Titles, author and categories are entity-decoded. |
| `deriveFallbackGuid(params)` | GUID for an item without one (`episodeGuid.ts`, re-exported here). A GUID already stored for the same media URL wins. Then a link that is unique in the feed. Then `stableId('guid', title + pubDate)` for a dated item. The media URL comes last and without its query (tokens rotate), unless other items share that path. |
| `isFeedEpisodeGuid(episode)` (`episodeGuid.ts`) | False for a GUID the parser made up (the episode id, a `guid_` hash, or the media URL of an undated item): the server reads only the feed's own `<guid>`, so Watch Video asks nothing and Share Link sets no `z` for these. A unique-link fallback looks like a feed GUID and is still sent. |
| `fetchTextWithDeadline(url, init, { timeoutMs, maxBytes, signal })`, `readBodyTextWithLimit(response, maxBytes)` | One deadline for headers and body, and a byte cap checked on the declared length and while the body streams. Used for feeds, chapters and transcripts. |
| `extractChaptersFromShowNotes(plainText, maxDurationMs?)` | Builds chapters from timestamps in show-notes text. |
| `parsePodcasting20JsonChapters(json)` | Parses Podcasting 2.0 JSON chapters. |
| `parseTranscript(content, mimeType)` | Parses SRT, WebVTT, or Podcasting 2.0 JSON transcripts into `TranscriptCue[]`. |
| `fetchExternalChapters(url, signal)` | Fetches a `podcast:chapters` JSON file (12 s timeout, 2 MB cap). |
| `fetchTranscriptCues(url, mimeType, signal)` | Fetches and parses a transcript (15 s timeout, 5 MB cap). |
| Types | `ParsedFeedResult`, `ParseFeedOptions`, `FetchFeedOptions`, `FetchFeedResult` |

Video alternates (`podcast:alternateEnclosure`, `media:content`) rank by the real format: the URL's extension first, then the MIME type without parameters: MP4/M4V, then HLS, then other video (WebM, MKV, MOV). A YouTube or Spotify page given as a media source (`isVideoWatchPageUrl`) is never an alternate stream: it becomes a content link, so Watch Video opens it in that app at the current time. Pages from `podcast:alternateEnclosure` come first and carry `alternate: true`, so Watch Video ranks them above the item's `<link>`, as the server does; `podcast:contentLink`s follow, then a page only `media:content` named. An Atom entry's `link` is its first `<link>` with no rel or rel="alternate" (any case), resolved against the feed, as the server's `readItemLink` reads it; Watch Video ranks it as an RSS item's `<link>` (round 5, Astra F5). A `podcast:contentLink` equal to an alternate page stays in the list as well: it declares that video on its own when Watch Video reads no episode video in the alternate (a playlist page, `isYoutubePlaylistUrl`; round 7, Astra F2). Every URL the parse keeps (enclosures, alternates, `media:content`, content links, item and show links, images, chapters, transcripts, funding, `itunes:new-feed-url`) is read through `feedUrlText`, which decodes character references once: WordPress writes `&#038;` (or `&#38;`, `&#x26;`, `&amp;amp;`) for the `&` in a URL, and the XML parser decodes only the named XML entities. A percent escape such as `%26` stays as written. A made-up GUID still reads the item link as written, so stored episodes keep their identity (round 8, Astra F1).

Supported tags: RSS 2.0, Atom 1.0, `itunes:*`, Podcasting 2.0 (`podcast:chapters`, `podcast:transcript`, `podcast:funding`, `podcast:alternateEnclosure`, `podcast:value` through `parseValueBlockFromNode`), Podlove `psc:chapters`, and `media:content` / `media:group` / `media:thumbnail` for video feeds.

### Chapters in the audio file

`embeddedChapters.ts` loads chapters for one episode at a time and checks the live episode again after every await. Inline chapters and show-notes timestamps always win. The feed's `podcast:chapters` JSON comes next; a policy refusal or failure there never blocks the file on this device. Then the loader reads the audio the listener hears now (ADR-050):

- Embedded chapters are saved with their `ChapterSource`: `{ kind: 'file', uri, sizeBytes, downloadedAt }` for a download or an imported file, `{ kind: 'stream', mediaUrl }` for the enclosure (column `chapters_source_json`, schema 10). Other audio (a new download, a deleted one, another size, a changed enclosure) is read again, once per source per session. Until then the saved list still shows.
- A file is read whenever the episode is not loaded in the player or its download plays. An enclosure is read only while the player streams that very enclosure in the foreground: never for an episode merely opened, a paused or background stream, alternate video or an Archive copy. A download that finishes while its episode streams is read when the player moves to the file.
- `id3Readers.ts` answers `complete`, `unreadable` or `interrupted`. Only a complete answer is saved, also an empty one, which clears a list read from other audio. An unreadable host is not asked again this session. An interrupted read (network, deadline, a policy change, the app leaving the foreground, a tail that does not prove one file) saves nothing and stays retryable. A streaming-policy refusal is never an attempt.

`id3Readers.ts` reads the ten-byte header first on disk. For a stream, it requests the first 64 KiB with `credentials: 'omit'` (Expo's fetch sends its shared cookie jar by default) and the player's scoped Basic authorization, if any. A second range for the rest of the tag carries `If-Range` with the first response's strong ETag or Last-Modified, and must answer 206 with the expected start, the same total length and the same ETag. A host that ignores Range gives at most 64 KiB: a longer tag is unreadable. Cancelling a reader leaves Expo's native transfer running, so every request is aborted as soon as its bytes are in, and an empty chunk (Expo's queued bytes when streaming starts) is not the end. Both requests share ten seconds. Both readers cap the tag at 16 MiB and keep only complete frames.

`id3Chapters.ts` reads complete ID3v2.3 and v2.4 CHAP frames. A top-level CTOC selects the members and breaks ties when sorting by start time. Spruce keeps up to 500 entries with `id3:` IDs, titles, times and HTTP(S) links. Budgets bound a hostile tag before anything is allocated: 4,096 scanned frames per level, 1,000 CHAP and CTOC frames, 1,000 table entries, element IDs of 64 bytes, titles of 300 characters (the first string, to its terminator) and links of 2,048 bytes. Each frame's v2.4 unsynchronisation flag is undone for that frame alone, outer CHAP first. Empty feed refreshes preserve the chapter list and its source.

An APIC frame inside a chapter can supply one JPEG or PNG up to 2 MiB. Spruce checks the image signature and ignores cover art outside chapters. `chapterImages.ts` shares identical pictures by SHA-256 in `Paths.cache/chapter-images/` and saves the marker `chapter-image:<sha256>.<ext>`, never a path (iOS can move the app's container). `resolveChapterImageUri` finds the file where it is shown. After eviction, one extra read per episode and source per session can restore the pictures without changing the saved timeline. The streaming policy still applies.

### `opml.ts`

`parseOpml(xml)` returns `OpmlFeedEntry[]`. It walks the tree iteratively, with `MAX_OPML_DEPTH = 32` and `MAX_OPML_ENTRIES = 2000`. `exportOpml(podcasts)` writes OPML and strips embedded credentials from URLs.

### `adaptiveScheduler.ts`

| Export | Behavior |
|---|---|
| `MIN_REFRESH_INTERVAL_MS` | 15 minutes. |
| `DORMANT_AGE_MS`, `DORMANT_INTERVAL_MS` | 90 days without a release means dormant; dormant shows refresh every 24 h. |
| `estimatePodcastCadenceMs(episodes)` | Median gap between the 6 newest dated episodes. |
| `computeNextRefreshAtSuccess({ podcastEpisodes, baseIntervalMinutes, adaptiveEnabled, nowMs })` | Next refresh time. With adaptive mode: dormant shows wait 24 h, daily shows (cadence up to 36 h) use the base interval (at most 30 min when the base is 2 h or less), weekly shows use the base interval near the expected release and up to 2x (max 4 h) otherwise. |
| `computeNextRefreshAtError(previousErrors, nowMs)` | Backoff steps 5 min, 15 min, 1 h, 4 h, 12 h (`ERROR_BACKOFF_STEPS_MS`). |
| `selectDuePodcasts(podcasts, baseIntervalMinutes, nowMs)` | Due podcasts, sorted by priority level (`priorityRank`) then oldest `lastRefreshedAt`. Returns `[]` when the interval is 0 (manual). |

### `backgroundTask.ts`

| Export | Behavior |
|---|---|
| `PINE_BACKGROUND_REFRESH_TASK` | Task name `'PINE_BACKGROUND_FEED_REFRESH'`. |
| `setBackgroundRefreshExecutor(fn)` | The store registers `initialize -> refreshDuePodcasts -> drainQueuedDownloads`. |
| `syncBackgroundRefreshRegistration(intervalMinutes)` | Registers the task with `expo-background-task` (minimum 15 min) or unregisters it when the interval is 0. |
| `requestNotificationPermissionIfNeeded()`, `notifyNewEpisodes(title, episodeTitles)`, `setAppBadgeCount(count)` | Local notifications and the app badge. No remote push. |

The task is defined at module scope, as `expo-task-manager` requires. On a cold headless wake with no registered executor, it `require`s the store and runs the same three steps.

## Internals: refresh in the store

`refreshPodcast(podcastId, force)`:

1. Reuses an in-flight job for the same podcast.
2. Reads the feed password from `SecureSecrets` when `settings.hasPassword` is set.
3. Skips the ETag/Last-Modified cache when `force` is true, or once per session for a show with no `valueBlock` (so old 304 caches do not hide new `podcast:value` tags).
4. On 304: updates `lastRefreshedAt` and the next schedule, then backfills missing artwork and value blocks.
5. On 200: merges each incoming episode with the latest in-memory episode. It keeps `positionMs`, play state, stars, bookmarks and download state. The feed-owned fields merge through `refreshedFeedFields` (`parser/refreshedEpisode.ts`, pure): a missing date, artwork or chapter list keeps the stored one, and a known duration stays unless the enclosure changed. The parse is authoritative for the alternate media: a refresh without one clears it, in the store and in SQLite (`upsertRefreshedEpisodesBatch`, `hasRefreshedEpisodeMetadataChanged`), so a native video the publisher replaced (for example with a YouTube page, which the parse makes a content link) never outranks the feed's current video (1.0.4 final check F6). A changed enclosure URL follows `planRefreshedDownload` (see [downloads.md](downloads.md)): a rotated token or tracking prefix keeps the file; a real change re-queues or resets it. Pending episode states for new episodes are applied (see [sync.md](sync.md)).
6. When the feed has `<itunes:new-feed-url>`, `adoptMovedFeedUrl` moves the show to the new URL, drops the old URL from the show's saved directory aliases (`identitiesAfterFeedMove`), moves its pending states and records gPodder deltas. The show keeps its id; a later subscribe to the old URL is refused (`isReusedFeedAddress`), as it would overwrite the show. It does not follow a move when Pear sync is on (peers key shows by feed URL), when another show already has that URL, or when the feed has credentials and the new URL is on another host.
7. Writes `PineDatabase.upsertPodcast` and `upsertRefreshedEpisodesBatch`, then `set()`.
8. Sends `notifyNewEpisodes`, queues auto-downloads (`selectEpisodesForAutoDownload`, `selectSmartPlaylistAutoDownloadIds`; backlog episodes are skipped), and runs `runRetentionCleanupForPodcast`.
9. On error: `computeNextRefreshAtError` and a log entry.

A per-podcast generation counter (`refreshGenByPodcast`) and `isStaleOrRemoved()` checks stop a refresh from writing a podcast that was unsubscribed while the request was in flight.

`importOpmlXml` subscribes one feed at a time with `skipAutoDownload: true` and reports `{ imported, skipped, failed }`. It skips feeds that match an existing `normalizeFeedUrl`.

## Edge cases

- Feed size cap: 12 MB (`MAX_FEED_BYTES`), checked on `Content-Length` and while the body streams.
- Episode `description` is `stripHtmlToText(descriptionHtml)` (`formatters.ts`): one line per paragraph or list item, whitespace beside a block tag or `<br>` dropped, other newlines kept (also beside inline tags like `<b>`) so newline-separated chapter lines still reach `extractChaptersFromShowNotes`. The raw HTML is kept as `descriptionHtml` for the Notes views (see [playback.md](playback.md#show-notes), ADR-023).
- Dates with named zones or two-digit years: Node parses them; whether Hermes does is not verified on a device (E73).
- Feeds with a password require HTTPS. `buildBasicAuthHeader` sends credentials only to the feed's origin.
- Episode ids are `stableId('ep', podcastId + '::' + guid)`, so ids survive feed URL changes when `existingPodcastId` is passed.
- `selectDuePodcasts` never returns imported media (`isImportedMedia`).
- The OS decides when background tasks run. iOS BGTaskScheduler can delay or skip runs; refresh on foreground covers this.
- `wifiOnlyRefresh` blocks automatic refresh on cellular. Manual refresh is not blocked.

## Tests

`src/engine/__tests__/engine.test.ts`:

- "AntennaPod-inspired Feed Parser": `parsePodcastFeedXml`, `extractChaptersFromShowNotes`, `parsePodcasting20JsonChapters`, `parseTranscript`.
- "OPML Importer & Exporter": `parseOpml`, `exportOpml`.
- "Adaptive Battery-Friendly Background Refresh Scheduler": `estimatePodcastCadenceMs`, `computeNextRefreshAtSuccess`, `computeNextRefreshAtError`, `selectDuePodcasts`, `DORMANT_INTERVAL_MS`.

`src/engine/__tests__/sync.test.ts`:

- "Feed parsing": entity decoding (E72), relative chapters and enclosures against the served URL (E68, E69), fallback GUIDs (E74), `itunes:new-feed-url` (E75).
- "Bounded fetch": a stalled body rejects at the deadline (E77), the byte cap while streaming and on the declared length (E79).

`fetchAndParseFeed`, `backgroundTask.ts` and the store refresh flow have no automated tests.
