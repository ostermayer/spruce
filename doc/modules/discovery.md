# Module: discovery

Files: `src/engine/discovery/directoryService.ts`, `topChart.ts`, `appleDirectory.ts`, `podcastIndexClient.ts`, `feedPrivacy.ts`, `showIdentity.ts`, `savedShowIdentities.ts`.
Caller: the Add tab (`src/app/(tabs)/add.tsx`), the store (artwork and value-block backfill), and every module that must decide whether a feed URL may leave the device (`feedPrivacy.ts`).

## Purpose

Find podcasts and return them as `DirectoryPodcast` rows (`src/models/types.ts`), and decide which feed URLs are private. Sources:

| Source | Used for | Auth |
|---|---|---|
| Podcast Index API v1.0 (`https://api.podcastindex.org/api/1.0`) | Search, Top Podcasts data, trending, artwork, value blocks | Build-time key (`EXPO_PUBLIC_PODCAST_INDEX_KEY` / `_SECRET`), else the notes server proxy |
| Apple chart APIs (`rss.marketingtools.apple.com` v2, `itunes.apple.com/.../rss/toppodcasts`) | Top Podcasts rank order | None |
| iTunes Search and Lookup APIs | Search, chart gap filling, artwork | None |
| fyyd.de (`api.fyyd.de/0.2`) | Search, artwork fallback | None |
| Notes server proxy (`<notes API>/directory/*`) | Podcast Index without a key on the device | None (rate-limited) |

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
| `mergeDirectoryResults(primary, secondary, limit = 35)` | One row per show. Rows at one feed address (`subscriptionFeedKey` of the row's feed and of each of its `alternateFeedUrls`, so a list merged again joins a third directory's row at an alternate feed) always merge, whatever their ids: one address is one row. Rows at other feeds merge on the GUID or the iTunes id unless their Apple ids differ (`appleIdsConflict`). The first row wins and fills empty fields from later duplicates; other feeds go to `alternateFeedUrls`. `ownIds` keeps the ids the kept row carried itself, plus those of a duplicate at the same feed (`sameSubscriptionFeed`): they name that feed too, and beat an id borrowed earlier from a duplicate at another feed. A value block (who a Zap pays) fills a gap only from a duplicate at the same feed. |
| `searchPodcastsDirectory(query, limit, signal, country, { podcastIndexCreds, mediaFilter })` | Parallel search. Merge priority: Podcast Index (direct or proxy), iTunes, fyyd. Throws only when every source fails. `mediaFilter` `video` appends "video" to the query and filters on `hasVideo`. |
| `fetchTopPodcastsChart(genreId, limit, country, signal, { genreKey, podcastIndexCategory, podcastIndexCreds })` | Top Podcasts chart. Returns `[]` when every source fails. See "Top Podcasts" below. |
| `isPrivateFeedUrl(feedUrl, settings)` | `classifyFeedPrivacy(feedUrl, settings) !== null`. Callers must not send such URLs to third parties. |
| `lookupFreshPodcastArtwork(feedUrl, options)` | Artwork lookup: Podcast Index by feed URL (direct or proxy), then iTunes and fyyd by title with an exact feed-URL match. Returns `null` for private feeds. |
| `lookupPodcastIndexValueBlock(feedUrl, options)` | Podcasting 2.0 value block from Podcast Index when the RSS omits it. Skips private feeds. Taken only when the answer is for the feed asked about by the loose subscription key (`sameSubscriptionFeed`: another scheme, trailing slash or fragment alike); another feed's recipients may pay another show. Such an answer is not a definitive miss (`authoritative: false`): it is not cached for 30 days, so the next lookup asks again. The store's backfill also commits it only while the show's live feed is still that feed. |
| `upgradeArtworkResolution` | Re-export from `appleDirectory.ts`. |

### `topChart.ts`

| Export | Behavior |
|---|---|
| `AppleChartEntry` | `{ itunesId, title?, author?, artworkUrl?, genre?, summary? }` |
| `PODCAST_INDEX_DEADLINE_MS` | 6 000. One budget for Podcast Index enrichment, proxy or direct. Apple data fills whatever has not answered by then. |
| `fetchAppleChartRanking(genreId, limit, country, signal)` | Apple's chart in rank order, de-duplicated. Overall chart: v2 JSON API, then the legacy RSS chart. Genre chart: legacy RSS only. Caps `limit` at 100 (`APPLE_CHART_MAX`). 10 s per Apple call. |
| `resolvePodcastIndexByItunesIds(ids, { creds, signal })` | `Map<itunesId, DirectoryPodcast>`. With credentials: direct `/podcasts/byitunesid` calls, at most 6 in flight, all under one `PODCAST_INDEX_DEADLINE_MS` deadline that also aborts lookups in flight. Without: batches of 50 ids to `GET <notes API>/directory/byitunesid?ids=…`, each with the same 6 s deadline. Never throws. |
| `lookupITunesFeedsById(ids, country, signal)` | iTunes Lookup rows keyed by id, in batches of 50. Never throws. |
| `buildRankedChart(ranking, piById, itunesById, limit)` | Pure. Walks Apple's order and merges each row field by field: Podcast Index first, then the iTunes row, then Apple's chart entry. The "Untitled Podcast" placeholder counts as missing. Skips ids with neither row, drops a repeated feed URL (the higher rank stays), and keeps the Apple id (`itunesIdOf`), the Podcast Index GUID (`podcastGuidOf`) and Apple's feed (`alternateFeedUrls`) on the row. A Podcast Index row that carries another Apple id is another show and is left out. When it carries none, `ownIds` records only its GUID, as the Apple id came from Apple. |

### `appleDirectory.ts`

`ITunesSearchItem`, `UNTITLED_PODCAST_TITLE`, `normalizeCountryCode(country)` (two-letter code or `us`), `upgradeArtworkResolution(url)` (raises Apple `mzstatic` thumbnails below 600 px to `600x600bb`), `mapITunesSearchItem(item)`. It lives apart from `directoryService.ts` so `topChart.ts` has no import cycle.

### `podcastIndexClient.ts`

`PodcastIndexCredentials`, `DISCOVERY_TIMEOUT_MS` (10 s), `createDeadlineSignal(timeoutMs, parent)` (`DeadlineSignal` with `abort` and `dispose`), `fetchWithTimeout` (the deadline ends with the headers), `fetchJsonWithTimeout` (the deadline also covers the body read; returns `JsonResponse<T>`), `utf8ToBytes`, `sha1Hex`, `sha1HexOfBytes`, `buildPodcastIndexHeaders`, `PodcastIndexFeedRaw`, `mapPodcastIndexFeed`, `mapPodcastIndexFeedWithIdentity` (also re-exported by `directoryService.ts`), `mapPodcastIndexFeeds` (with identity, so direct search and trending rows keep their iTunes id and GUID), `podcastGuidOf` (a GUID only when it is a non-nil UUID, lowercased; placeholders such as `unknown` are dropped), `itunesIdOf` (an iTunes id only when it is a positive integer of at most 12 digits, as a string; `0`, `01` and `42.5` are dropped), `searchPodcastIndex` (`/search/byterm`), `fetchPodcastIndexTrending` (`/podcasts/trending`), `lookupPodcastIndexByFeedUrl` (`/podcasts/byfeedurl`), `lookupPodcastIndexByItunesId` (`/podcasts/byitunesid`; both lookups keep the row's ids, so chart rows keep the GUID), `testPodcastIndexCredentials`.

Requests are signed with `Authorization: sha1(apiKey + apiSecret + unixTime)` plus `X-Auth-Key` and `X-Auth-Date`. `sha1Hex` is a pure TypeScript SHA-1, so it runs on Hermes and Node. `mapPodcastIndexFeed` drops rows with `dead === 1` or a non-HTTP URL, sets `hasVideo` from `medium` (`video`, `film`) or a video category, and parses `value` into a `ValueBlock`.

### `feedPrivacy.ts` (pure, shared rule)

`classifyFeedPrivacy(feedUrl, settings?)` returns a `FeedPrivacyReason` or `null` (safe to send). The rules fail closed: a URL they cannot read is private.

| Reason | Rule |
|---|---|
| `credentials` | The show has a saved username or password, or the URL has user info. |
| `not-web-url` | Not an `http(s)` URL the pattern can read. |
| `private-host` | A membership host: `patreon.com`, `memberful.com`, `supercast.com`, `supportingcast.fm` (and subdomains). |
| `private-path` | A path segment equal to `private`. |
| `path-token` | A path segment that looks like a secret: a UUID, 16+ hex characters, or a 20+ character letters-and-digits run. Waived for public path-id hosts: `omnycontent.com`, `feeds.redcircle.com`, and `feeds.acast.com` under `/public/`, and at an address Podcast Index lists (ADR-047, below). |
| `query` | Any query key outside the harmless list (`format`, `type`, `feed`, `lang`, `language`, `limit`, `page`, `sort`, `order`, `output`), or a harmless key whose value looks like a token. |

The URL is read with a regular expression, not `URL`, so the answer is the same on Hermes and in Node. Users: `isPrivateFeedUrl` (directory, artwork and value-block lookups), `isPrivateEpisodeForNotes` (Notes capture and exports), `shareUrls.ts` (share sheets). See [../architecture.md](../architecture.md), "Cross-cutting rule: feed privacy".

`classifyFeedShape` is the same rule without listings. `classifyFeedPrivacy` drops `path-token` (only that reason) when the feed's canonical address is in the listed set (`listedFeeds.ts`).

### Listed feeds (`listedFeeds.ts`, `feedListing.ts`, `feedListingService.ts`; ADR-047)

A feed whose only private sign is a token-shaped path is public where a directory lists it at that exact address (`listedFeedAddress`: the address as `new URL` spells it, trailing slashes dropped; login, path and query as given; '' for a dot segment, a non-ASCII host, a character `new URL` rewrites or a bad port). Public needs two answers: the app's own directory evidence and the server's answer by hash.

- `listedFeeds.ts`: the set `classifyFeedPrivacy` reads (`setListedFeedAddresses`, `isListedFeedAddress`), and the one change listener (`onListedFeedsChange`) the store uses to bump `listedFeedsEpoch` and restart Smart Skip for the episode playing.
- `feedListing.ts` (pure): `listingCandidates(shows)` lists every library feed whose only private sign is its token path (`classifyFeedShape === 'path-token'`, a saved login counted). Evidence: `identityLists` (a saved directory row with an Apple id or Podcasting 2.0 GUID listing the exact address) or `searchLists` (a title search's feed addresses). `listingHash` is sha256 of the address, the only thing sent. `listedAddressesOf` needs evidence and a listed answer. A listing is re-asked after a week, a miss after a day; a failed search after a week; an error keeps the last definite answer; `keepOnly` forgets addresses no longer in the library.
- `feedListingService.ts`: loads saved answers into the set at launch (damaged text reads as none; a failed read is retried before the next question and never saved over), looks for evidence (at most 5 title searches a refresh, through `searchDirectoryFeedUrls`), asks due addresses with evidence in batches of 100 through `askFeedListings` (`POST /directory/listed`), retries errors after 5 minutes, saves to `kv_store` `feed_listings_v1` (again after a failed save). The store calls `refreshFeedListings` (the whole library) at launch, on a foreground return, when the network comes back, with every refresh and on a feed move; `subscribeToFeed` waits up to 4 s for a new show's answer, and bulk restores and imports ask once for the batch.

### `showIdentity.ts` (pure)

One show can be listed under several feed URLs, so directory rows also carry an iTunes id and a Podcasting 2.0 GUID.

| Export | Behavior |
|---|---|
| `IdentifiedDirectoryPodcast`, `DirectoryShowIdentity`, `OwnShowIds`, `SubscribedShow` | Types. `ownIds` on a row is set by a merge: the ids the kept row carried itself. |
| `podcastGuidForFeedUrl(feedUrl)` | The Podcasting 2.0 GUID (UUIDv5 of the scheme-less feed URL). |
| `directoryDedupKey(feedUrl)` | `normalizeFeedUrl` without the fragment or a trailing path slash. Display only; subscriptions keep `normalizeFeedUrl`. |
| `subscriptionFeedKey(feedUrl)`, `sameSubscriptionFeed(a, b)` | The loose key of one feed and whether two feed URLs share it: `directoryDedupKey` without the scheme, so http and https, a trailing slash and a fragment are alike. An address under its loose key serves one feed. |
| `appleIdsConflict(a, b)` | True when both have Apple ids (`itunesIdOf`) that differ: two shows. Only an Apple id can say so. Directories fill GUIDs in inconsistent ways (derived from one spelling of the feed, generated, or reused), so a GUID names a show and joins rows, but never keeps them apart. Row merging and library matching both decide by this. |
| `ownIdsOf(row)` | The ids a row carried itself: `ownIds` after a merge, else its own. |
| `buildSubscribedShowIndex(shows, directoryIdentities)` | `SubscribedShowIndex`: each show's own feed (by `subscriptionFeedKey`), its strong ids (the GUIDs derived from its feed and from each saved alias, and the saved GUID and iTunes id), and the other feeds its saved identity lists (aliases). A strong id or alias two shows share keeps both, and then names neither: library order never decides. |
| `findSubscribedPodcastId(row, index)` | The library show a directory row names. The row's own feed matching a show's own feed by the loose key (`subscriptionFeedKey`: another scheme, trailing slash or fragment alike) wins whatever ids the row lists: that is the subscription itself, and Add would subscribe that very feed again. Every other match needs consistent evidence: the row's Apple id may not conflict with the one saved for the show (`appleIdsConflict`), and an id two shows share is ignored. First the row's GUID and iTunes id; when they name two different shows (counted before the agreement check), the row names neither. Last the row's other feeds (a show's own feed, or one of its saved aliases). An alias also needs positive evidence: the row has no ids, or shares one with the show's saved identity, so a row with only an Apple id never matches a GUID-only identity by alias. |

### `savedShowIdentities.ts` (pure)

What this device saves of a show's directory identity, read back as untrusted.

| Export | Behavior |
|---|---|
| `directoryIdentityOf(row)` | The identity to remember after adding a show from a row, cleaned as a saved one is. When the row's merged feeds span more than one host, only the subscribed feed and the ids the subscribed row carried itself (`ownIdsOf`) are kept, so a bad directory merge is never saved. |
| `parseStoredDirectoryIdentities(raw, podcastIds?)` | The saved identities: drops malformed fields, and with `podcastIds` the identities of shows not in that set. An iTunes id must be a string `itunesIdOf` accepts; a GUID must be a UUID (`podcastGuidOf`). A feed must parse as an `http(s)` URL with a host; its login (`user:password@`) is stripped, and a URL that still carries one is dropped. Only the first 64 entries of a saved list are read; junk is filtered before the cap of `MAX_STORED_FEED_URLS` feeds per show. |
| `mergeDirectoryIdentities(saved, session, { podcastIds?, forgotten? })` | The saved identities with this session's over them. Saved entries of `forgotten` shows are dropped first. |
| `identitiesAfterFeedMove(identities, podcastId, oldFeedUrl)` | The identities after a show's feed moved: the old address is no longer one of its aliases, and a saved GUID equal to `podcastGuidForFeedUrl(oldFeedUrl)` (derived from that address, not a real show GUID) goes too. A real GUID stays. The same object when nothing changed. |
| `readSavedIdentitiesJson(text)` | The saved map's JSON: undefined when nothing is saved, and a throw when it is damaged, so `loadDirectoryIdentities` fails and the damaged map is read again later, never overwritten. |
| `MAX_STORED_IDENTITIES`, `exceedsStoredIdentityLimit(raw)` | A saved map is read up to 5,000 entries (the newest, last ones); the store logs once when a map holds more. |

The Add tab uses these to show "Added" and to avoid a second subscription to the same show under another feed URL. The store remembers the identities across launches:

- `rememberDirectoryIdentity(podcastId, identity)` runs after a subscribe from a directory row. It saves the map to `kv_store` under `directory_show_identities_v1` (`PineDatabase.saveDirectoryIdentities`).
- `initialize` loads the map (`loadDirectoryIdentities`) and installs it after the library, so only identities of shows not in the library are dropped. Before the library is installed, nothing is pruned. Unsubscribing a show drops its entry.
- A failed read never erases the saved map. Until a read succeeds, nothing is saved: new identities wait in memory. `ensureDirectoryIdentitiesLoaded` reads again; the Add tab calls it when rows arrive and before it matches a tapped row, and `rememberDirectoryIdentity` calls it before it saves. A show unsubscribed before that read is remembered, and its saved entry is dropped when the read succeeds; so is the old address of a show whose feed moved. The merged map is saved right after a recovered read. If the read fails again, all of this keeps waiting.
- When `adoptMovedFeedUrl` follows a feed move, the old address leaves the show's saved aliases, with a GUID derived from it (`identitiesAfterFeedMove`), so a new show there reads "+ Add".
- A failed read, a damaged saved map included, is logged once a session.
- Tapping an added show opens its podcast page. Other rows open `show/preview`. `previewTarget` matches subscriptions first, then checks a separate index of hidden shows for the feed that already holds the listener’s episodes. The row and the preview share `addDirectoryShow`.
- `previewHandoff` passes the directory row once and holds at most 20 recent rows. `previewContent` overlays saved progress and files on a live feed. When offline or when the feed fails, the preview shows any saved episodes below Retry. Saving an episode remembers the directory identity too.
- The map stays on this device. It is not synced and not in any backup; the podcasts database is excluded from OS device backups on both platforms. It never holds a feed login. A lost map only costs the "Added" match for a row under another feed URL.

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
- For partial proxy results, fill missing fields from Apple within the client deadline. See [backend.md](backend.md).

## Edge cases

- Apple's v2 chart API returns HTTP 500 above 100 results; `APPLE_CHART_MAX` caps the count.
- The legacy RSS chart returns a single object instead of an array for one-entry charts; `fetchITunesRssChart` handles both.
- Podcast Index returns `feed: []` for an unknown iTunes id. The server and client treat it as a miss.
- Two Apple ids can map to one feed URL. `buildRankedChart` keeps the higher rank.
- Podcast Index and Apple can list one show under two feed URLs with the same iTunes id. The chart row keeps both feeds, so the Add tab shows "Added" for either.
- Private feeds (`classifyFeedPrivacy`) never reach directory, artwork or value-block lookups.
- Search throws only when all sources fail; the Add tab then shows a "Search Failed" alert. Chart failures never throw; they return `[]`.

## Tests

- `src/engine/__tests__/discovery.test.ts`: field-by-field chart merge, the direct enrichment deadline, feed privacy (E66/E67), Apple-first chart with the patience rule and the language-filtered trending fallback under one deadline (E76, D2), the JSON body deadline (E77), display dedupe of feed URL variants (E78), "Added" matching by show (X12 follow-up), ids that keep two shows apart (merge, match, saved identity, chart GUID), stepper labels.
- `src/engine/__tests__/engine.test.ts` ("Podcast Index API Client, Multi-Source Directory, ..."): `sha1Hex`, `buildPodcastIndexHeaders`, `mapPodcastIndexFeed`, `mergeDirectoryResults`, `upgradeArtworkResolution`, `isPrivateFeedUrl`, `lookupFreshPodcastArtwork`, `buildRankedChart`, and `fetchTopPodcastsChart` with a fake `fetch`.
- `src/engine/__tests__/fixes-ui.test.ts`: "X12 search lists a show once when directories give different feeds".
- Exercise the app with partial and unavailable directory responses.
- `topChart.ts`, `appleDirectory.ts` and `feedPrivacy.ts` are not listed in `tsconfig.test.json`; `tsc` compiles them because the tests and `directoryService.ts` import them.
