# Module: discovery

Files: `src/engine/discovery/directoryService.ts`, `topChart.ts`, `appleDirectory.ts`, `podcastIndexClient.ts`, `feedPrivacy.ts`, `showIdentity.ts`.
Caller: the Add tab (`src/app/(tabs)/add.tsx`), the store (artwork and value-block backfill), and every module that must decide whether a feed URL may leave the device (`feedPrivacy.ts`).

## Purpose

Find podcasts and return them as `DirectoryPodcast` rows (`src/models/types.ts`), and decide which feed URLs are private. Sources:

| Source | Used for | Auth |
|---|---|---|
| Podcast Index API v1.0 (`https://api.podcastindex.org/api/1.0`) | Search, Top Podcasts data, trending, artwork, value blocks | Build-time key (`EXPO_PUBLIC_PODCAST_INDEX_KEY` / `_SECRET`), else the notes-server proxy |
| Apple chart APIs (`rss.marketingtools.apple.com` v2, `itunes.apple.com/.../rss/toppodcasts`) | Top Podcasts rank order | None |
| iTunes Search and Lookup APIs | Search, chart gap filling, artwork | None |
| fyyd.de (`api.fyyd.de/0.2`) | Search, artwork fallback | None |
| notes-server proxy (`<notes API>/directory/*`) | Podcast Index without a key on the device | None (rate-limited) |

The proxy base URL is `getNotesApiUrl()` from `notesModel.ts` (default `https://spruceapp.fm/api/notes`).

## Public API

### `directoryService.ts`

| Export | Behavior |
|---|---|
| `TOP_CHART_DEADLINE_MS` | 12 000. One deadline for the whole Top Podcasts chain. |
| `TRENDING_PREFETCH_DELAY_MS` | 2 500. When Apple's chart has no rows after this delay (no ranking yet, or enrichment still running), Podcast Index trending is fetched in the background. It is not shown yet. |
| `CHART_ENRICHMENT_DEADLINE_MS` | 6 000 (`PODCAST_INDEX_DEADLINE_MS`). One budget for enriching Apple's ranking: Podcast Index and the iTunes Lookup both stop at it, so a hanging lookup cannot use up the chart deadline. |
| `APPLE_CHART_PATIENCE_MS` | 6 000 (`TOP_CHART_DEADLINE_MS − CHART_ENRICHMENT_DEADLINE_MS`). Trending answers for a silent Apple only after this long, so a slow but correct chart wins. A ranking that lands within it still gets the full enrichment budget. |
| `PODCAST_GENRES` | Genre list. Each entry has `id`, `name`, optional `itunesGenreId` and `podcastIndexCategory`. `all` and `video` have no Apple genre id. |
| `STARTER_PODCASTS`, `STARTER_VIDEO_PODCASTS` | Hard-coded feeds. `STARTER_PODCASTS` backs the Podcasts tab "add starter shows" action; it is no longer a chart fallback. `STARTER_VIDEO_PODCASTS` leads the video chart. |
| `getEnvPodcastIndexCredentials()` | Returns `{ apiKey, apiSecret }` from `EXPO_PUBLIC_PODCAST_INDEX_KEY` / `_SECRET`, or `undefined`. |
| `mapITunesSearchItemWithIdentity`, `mapPodcastIndexFeedWithIdentity` | Map a source row and keep its iTunes id and Podcasting 2.0 GUID (`IdentifiedDirectoryPodcast`). |
| `mergeDirectoryResults(primary, secondary, limit = 35)` | One row per show. Rows match on the feed display key (`directoryDedupKey`), the GUID or the iTunes id. The first row wins and fills empty fields from later duplicates; other feed URLs go to `alternateFeedUrls`. |
| `searchPodcastsDirectory(query, limit, signal, country, { podcastIndexCreds, mediaFilter })` | Parallel search. Merge priority: Podcast Index (direct or proxy), iTunes, fyyd. Throws only when every source fails. `mediaFilter` `video` appends "video" to the query and filters on `hasVideo`. |
| `fetchTopPodcastsChart(genreId, limit, country, signal, { genreKey, podcastIndexCategory, podcastIndexCreds })` | Top Podcasts chart. Returns `[]` when every source fails. See "Top Podcasts" below. |
| `isPrivateFeedUrl(feedUrl, settings)` | `classifyFeedPrivacy(feedUrl, settings) !== null`. Callers must not send such URLs to third parties. |
| `lookupFreshPodcastArtwork(feedUrl, options)` | Artwork lookup: Podcast Index by feed URL (direct or proxy), then iTunes and fyyd by title with an exact feed-URL match. Returns `null` for private feeds. |
| `lookupPodcastIndexValueBlock(feedUrl, options)` | Podcasting 2.0 value block from Podcast Index when the RSS omits it. Skips private feeds. |
| `upgradeArtworkResolution` | Re-export from `appleDirectory.ts`. |

### `topChart.ts`

| Export | Behavior |
|---|---|
| `AppleChartEntry` | `{ itunesId, title?, author?, artworkUrl?, genre?, summary? }` |
| `PODCAST_INDEX_DEADLINE_MS` | 6 000. One budget for Podcast Index enrichment, proxy or direct. Apple data fills whatever has not answered by then. |
| `fetchAppleChartRanking(genreId, limit, country, signal)` | Apple's chart in rank order, de-duplicated. Overall chart: v2 JSON API, then the legacy RSS chart. Genre chart: legacy RSS only. Caps `limit` at 100 (`APPLE_CHART_MAX`). 10 s per Apple call. |
| `resolvePodcastIndexByItunesIds(ids, { creds, signal })` | `Map<itunesId, DirectoryPodcast>`. With credentials: direct `/podcasts/byitunesid` calls, at most 6 in flight, all under one `PODCAST_INDEX_DEADLINE_MS` deadline that also aborts lookups in flight. Without: batches of 50 ids to `GET <notes API>/directory/byitunesid?ids=…`, each with the same 6 s deadline. Never throws. |
| `lookupITunesFeedsById(ids, country, signal)` | iTunes Lookup rows keyed by id, in batches of 50. Never throws. |
| `buildRankedChart(ranking, piById, itunesById, limit)` | Pure. Walks Apple's order and merges each row field by field: Podcast Index first, then the iTunes row, then Apple's chart entry. The "Untitled Podcast" placeholder counts as missing. Skips ids with neither row, drops a repeated feed URL (the higher rank stays), and keeps the Apple id and Apple's feed (`alternateFeedUrls`) on the row. |

### `appleDirectory.ts`

`ITunesSearchItem`, `UNTITLED_PODCAST_TITLE`, `normalizeCountryCode(country)` (two-letter code or `us`), `upgradeArtworkResolution(url)` (raises Apple `mzstatic` thumbnails below 600 px to `600x600bb`), `mapITunesSearchItem(item)`. It lives apart from `directoryService.ts` so `topChart.ts` has no import cycle.

### `podcastIndexClient.ts`

`PodcastIndexCredentials`, `DISCOVERY_TIMEOUT_MS` (10 s), `createDeadlineSignal(timeoutMs, parent)` (`DeadlineSignal` with `abort` and `dispose`), `fetchWithTimeout` (the deadline ends with the headers), `fetchJsonWithTimeout` (the deadline also covers the body read; returns `JsonResponse<T>`), `utf8ToBytes`, `sha1Hex`, `sha1HexOfBytes`, `buildPodcastIndexHeaders`, `PodcastIndexFeedRaw`, `mapPodcastIndexFeed`, `mapPodcastIndexFeeds`, `searchPodcastIndex` (`/search/byterm`), `fetchPodcastIndexTrending` (`/podcasts/trending`), `lookupPodcastIndexByFeedUrl` (`/podcasts/byfeedurl`), `lookupPodcastIndexByItunesId` (`/podcasts/byitunesid`), `testPodcastIndexCredentials`.

Requests are signed with `Authorization: sha1(apiKey + apiSecret + unixTime)` plus `X-Auth-Key` and `X-Auth-Date`. `sha1Hex` is a pure TypeScript SHA-1, so it runs on Hermes and Node. `mapPodcastIndexFeed` drops rows with `dead === 1` or a non-HTTP URL, sets `hasVideo` from `medium` (`video`, `film`) or a video category, and parses `value` into a `ValueBlock`.

### `feedPrivacy.ts` (pure, shared rule)

`classifyFeedPrivacy(feedUrl, settings?)` returns a `FeedPrivacyReason` or `null` (safe to send). The rules fail closed: a URL they cannot read is private.

| Reason | Rule |
|---|---|
| `credentials` | The show has a saved username or password, or the URL has user info. |
| `not-web-url` | Not an `http(s)` URL the pattern can read. |
| `private-host` | A membership host: `patreon.com`, `memberful.com`, `supercast.com`, `supportingcast.fm` (and subdomains). |
| `private-path` | A path segment equal to `private`. |
| `path-token` | A path segment that looks like a secret: a UUID, 16+ hex characters, or a 20+ character letters-and-digits run. Waived for public path-id hosts: `omnycontent.com`, `feeds.redcircle.com`, and `feeds.acast.com` under `/public/`. |
| `query` | Any query key outside the harmless list (`format`, `type`, `feed`, `lang`, `language`, `limit`, `page`, `sort`, `order`, `output`), or a harmless key whose value looks like a token. |

The URL is read with a regular expression, not `URL`, so the answer is the same on Hermes and in Node. Users: `isPrivateFeedUrl` (directory, artwork and value-block lookups), `isPrivateEpisodeForNotes` (Notes capture and exports), `shareUrls.ts` (share sheets). See [../architecture.md](../architecture.md), "Cross-cutting rule: feed privacy".

### `showIdentity.ts` (pure)

One show can be listed under several feed URLs, so directory rows also carry an iTunes id and a Podcasting 2.0 GUID.

| Export | Behavior |
|---|---|
| `IdentifiedDirectoryPodcast`, `DirectoryShowIdentity`, `SubscribedShow` | Types. |
| `podcastGuidForFeedUrl(feedUrl)` | The Podcasting 2.0 GUID (UUIDv5 of the scheme-less feed URL). |
| `directoryDedupKey(feedUrl)` | `normalizeFeedUrl` without the fragment or a trailing path slash. Display only; subscriptions keep `normalizeFeedUrl`. |
| `directoryRowShowKeys(row)` | Feed, GUID and iTunes keys of a row. |
| `buildSubscribedShowIndex(shows, directoryIdentities)` | Maps every known key of a library show to its podcast id. |
| `findSubscribedPodcastId(row, index)` | The library show a directory row names, by feed URL (http or https), GUID or iTunes id. |
| `directoryIdentityOf(row)` | The identity to remember after adding a show from a row. |

The Add tab uses these to show "Added" and to avoid a second subscription to the same show under another feed URL. The remembered identities live in component state only (see [../roadmap.md](../roadmap.md)).

## Top Podcasts

`fetchTopPodcastsChart` flow (ADR-007 and ADR-017 in [../decisions.md](../decisions.md)):

1. `genreKey === 'video'`: return `fetchVideoPodcastsChart` (Podcast Index or proxy "video podcast" search plus iTunes, merged under `STARTER_VIDEO_PODCASTS`). Apple has no video chart.
2. Otherwise start a `TOP_CHART_DEADLINE_MS` (12 s) deadline and run `fetchRankedChartOrTrending`:
   - Request Apple's ranking (`fetchAppleChartRanking`).
   - Prefetch trending (`fetchTrendingChart`: direct with credentials, else `/directory/trending`, filtered by `podcastIndexCategory` and by the region's language from `storefrontLanguageFilter`, e.g. `us` → `en,en-us`). It starts after `TRENDING_PREFETCH_DELAY_MS` (2.5 s) if Apple's chart has no rows yet, or at once when Apple's chart is empty.
   - Trending answers the chart only when Apple is still silent after `APPLE_CHART_PATIENCE_MS` (6 s) and trending has rows. Empty trending never wins.
   - Otherwise cancel the patience timer and enrich Apple's ranking: `resolvePodcastIndexByItunesIds` and `lookupITunesFeedsById` in parallel under `CHART_ENRICHMENT_DEADLINE_MS` (6 s), then `buildRankedChart`. The trending prefetch keeps running meanwhile.
   - If that yields rows, they answer the chart and the prefetch timer is cancelled. Otherwise trending answers: the prefetched result, or a request started now.
3. When the deadline ends, the losing source is aborted.
4. When every source fails, the result is `[]`. The Add tab then shows "Couldn't load charts. Check your connection." with a retry, instead of passing off starter shows as the live chart.

The Add tab calls it with `limit = 30` and `settings.discoveryRegion` (default `us`). The "Top Podcasts" row passes no genre. Each "Browse by Category" row passes the genre's `itunesGenreId`, `id` and `podcastIndexCategory`. `BROWSE_GENRES` in `add.tsx` omits `all`.

## Internals

- `searchProxyDirectory`, `fetchProxyTrending`, `lookupProxyByFeedUrl` call `/directory/search`, `/directory/trending` and `/directory/byfeedurl` with a 6 s timeout. They return empty results on any error or when the server answers `{ available: false }`.
- The proxy is used only when no credentials exist (`creds ?? getEnvPodcastIndexCredentials()`). The Add tab never passes `podcastIndexCreds`, so the build-time key or the proxy decides.
- Timeouts: Apple and iTunes calls 10 s, proxy calls 6 s, direct Podcast Index calls 10 s (`DISCOVERY_TIMEOUT_MS`), chart enrichment (Podcast Index and iTunes Lookup) 6 s, whole chart 12 s. `fetchJsonWithTimeout` keeps the deadline running through the body read, so a server that stalls mid-body cannot hold a request.
- The notes-server batch route answers within its own 4.5 s budget (`DIRECTORY_BATCH_DEADLINE_MS`), below the client's 6 s deadline, so partial results arrive. See [backend.md](backend.md).

## Edge cases

- Apple's v2 chart API returns HTTP 500 above 100 results; `APPLE_CHART_MAX` caps the count.
- The legacy RSS chart returns a single object instead of an array for one-entry charts; `fetchITunesRssChart` handles both.
- Podcast Index returns `feed: []` for an unknown iTunes id. The server and client treat it as a miss.
- Two Apple ids can map to one feed URL. `buildRankedChart` keeps the higher rank.
- Podcast Index and Apple can list one show under two feed URLs with the same iTunes id. The chart row keeps both feeds, so the Add tab shows "Added" for either.
- Private feeds (`classifyFeedPrivacy`) never reach directory, artwork or value-block lookups.
- Search throws only when all sources fail; the Add tab then shows a "Search Failed" alert. Chart failures never throw; they return `[]`.

## Tests

- `src/engine/__tests__/discovery.test.ts`: field-by-field chart merge, the direct enrichment deadline, feed privacy (E66/E67), Apple-first chart with the patience rule and the language-filtered trending fallback under one deadline (E76, D2), the JSON body deadline (E77), display dedupe of feed URL variants (E78), "Added" matching by show (X12 follow-up), stepper labels.
- `src/engine/__tests__/engine.test.ts` ("Podcast Index API Client, Multi-Source Directory, ..."): `sha1Hex`, `buildPodcastIndexHeaders`, `mapPodcastIndexFeed`, `mergeDirectoryResults`, `upgradeArtworkResolution`, `isPrivateFeedUrl`, `lookupFreshPodcastArtwork`, `buildRankedChart`, and `fetchTopPodcastsChart` with a fake `fetch`.
- `src/engine/__tests__/fixes-ui.test.ts`: "X12 search lists a show once when directories give different feeds".
- `notes-server/server.test.mjs`: the `/api/notes/directory/*` proxy, including `byitunesid` batching, caps, validation and failure handling.
- `topChart.ts`, `appleDirectory.ts` and `feedPrivacy.ts` are not listed in `tsconfig.test.json`; `tsc` compiles them because the tests and `directoryService.ts` import them.
