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

Pictures go over https (`secureImageUrl` in `utils/artwork.ts`): the show's and the episode's artwork and the chapter pictures of a Podlove list or a chapters file come out of the parse with `http://` changed to `https://`, since iOS App Transport Security refuses plain http (Relay FM gives `http://files.relay.fm/...`). Enclosures, alternates, links, chapters files and transcripts keep the feed's address. Artwork saved before this rule is upgraded where it is used: `resolveEpisodeArtwork` and `resolvePodcastArtwork` (the lock screen, CarPlay, Notes) `chapterPictureUrl` (a stored chapter picture, so the player still tells it from the episode's artwork and keeps the show's cover as the fallback) and `PodcastArtwork` (every picture on screen, chapter pictures and search results too), so a show needs no refresh.

Supported tags: RSS 2.0, Atom 1.0, `itunes:*`, Podcasting 2.0 (`podcast:chapters`, `podcast:transcript`, `podcast:funding`, `podcast:alternateEnclosure`, `podcast:value` through `parseValueBlockFromNode`), Podlove `psc:chapters`, and `media:content` / `media:group` / `media:thumbnail` for video feeds.

### Chapters in the audio file

`embeddedChapters.ts` loads chapters for one episode at a time and checks the live episode again after every await. A trigger that arrives during a pass gets one more pass after it. Inline chapters and show-notes timestamps always win. The feed's `podcast:chapters` JSON comes next, as before 1.0.6: a failure or an empty answer is asked for again on the next trigger and never blocks the file. Then the loader reads ID3 chapters from the episode's download or imported file only (ADR-050). A stream shows feed chapters and no ID3 chapters: Spruce makes no range requests to an enclosure.

- Embedded chapters are saved with their `ChapterSource`: `{ kind: 'file', uri, sizeBytes, downloadedAt, partial? }` (column `chapters_source_json`, schema 10). Files are compared by their place inside the media folder, so an iOS container move keeps them matching. Another file (a new download, another size or download time) is read again, once per source per session. A deleted download's list stays on display, without auto-skip.
- A file is read whenever the episode is not loaded in the player or its download plays. While the player streams the episode, plays alternate video or an Archive copy, nothing is read: the list must match the audio that plays. Every committed load, the hand-off from a stream to a finished download and the return from alternate video trigger the loader.
- An answer the episode moved past while its pictures were cached is not applied and stays to be read on the next trigger.

`id3Readers.ts` reads the ten-byte header, then the rest of the tag, capped at 16 MiB. A tag cut by that cap or by the end of the file parses as incomplete.

`id3Chapters.ts` reads complete ID3v2.3 and v2.4 CHAP frames. A top-level CTOC selects the members and breaks ties when sorting by start time. Spruce keeps up to 500 entries with `id3:` IDs, titles, times and HTTP(S) links; the last kept chapter ends at the next indexed chapter's start, never at the file's end. Budgets bound a hostile tag before anything is allocated: 16,384 frames scanned at every level together (nested chapter frames included), 1,000 CHAP and CTOC frames, 1,000 table entries, element IDs of 64 bytes, titles of 300 characters (the first string, to its terminator) and links of 2,048 bytes (`id3Fields.ts`). A tag a limit cut short, or with any CHAP or CTOC frame, frame length or trailing bytes the parser cannot read, returns `complete: false` and is saved with `partial: true`: a lost chapter could have ended the sponsor chapter before it, so the list is for display only and gives Smart Skip nothing. Screens ask the loader on showing the episode, on a new source, on opening Chapters and on finding a picture missing, never after the loader's own save (`shouldLoadChapters`). Each frame's v2.4 unsynchronisation flag is undone for that frame alone, outer CHAP first.

A refresh leaves episodes absent from the response alone. For a listed episode, a new inline list replaces the old one. An empty list clears Podlove and show-notes chapters but keeps separately fetched JSON and embedded ID3 chapters, identified by `chapters_source_json`. For older rows without a source tag, `id3:` identifies embedded chapters. Spruce recognizes older `p20_` lists as fetched JSON and tags them on refresh. A moved chapters URL keeps the previous list until the new one loads. A late JSON answer for the old URL stays marked for refresh, including across a restart. A longer duration learned during playback can restore show-notes timestamps, even when a tracking token changes. A shorter stored duration never trims a valid incoming list. When inline chapters disappear, an active or visible episode can load its JSON or embedded chapters again.

An APIC frame inside a chapter can supply one JPEG or PNG up to 2 MiB. Spruce checks the image signature and ignores cover art outside chapters. `chapterImages.ts` shares identical pictures by SHA-256 in `Paths.cache/chapter-images/` and saves the marker `chapter-image:<sha256>.<ext>`, never a path; the marker stays even when the write fails. `chapterPictureUrl` accepts a marker only for an `id3:` chapter with a file source, and a feed picture only as an HTTP(S) URL; the Podlove and JSON parsers drop any other picture value. A missing picture shows the episode artwork, and one more read of the same file per session writes it again. After startup settles, maintenance removes unreferenced cache pictures and abandoned `.part` files, protecting both paths of each active write and every picture held by an unfinished read.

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
5. On 200: merges each incoming episode with the latest in-memory episode. It keeps `positionMs`, play state, stars, bookmarks and download state. The feed-owned fields merge through `refreshedFeedFields` (`parser/refreshedEpisode.ts`, pure): a missing date or artwork keeps the stored one, chapters follow the source rules above, and a known duration stays unless the enclosure changed. The parse is authoritative for the alternate media: a refresh without one clears it, in the store and in SQLite (`upsertRefreshedEpisodesBatch`, `hasRefreshedEpisodeMetadataChanged`), so a native video the publisher replaced (for example with a YouTube page, which the parse makes a content link) never outranks the feed's current video (1.0.4 final check F6). A changed enclosure URL follows `planRefreshedDownload` (see [downloads.md](downloads.md)): a rotated token or tracking prefix keeps the file; a real change re-queues or resets it. Pending episode states for new episodes are applied (see [sync.md](sync.md)).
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
