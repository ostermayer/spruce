# Show preview: see every episode before you add, download one without subscribing

Status: design, 2026-12-20. Platforms: iOS and Android together (1.0.6).

## Intent

Today a tap on a show in Add > Search or a chart opens a small sheet: artwork, description and
"+ Add". It shows no episodes. The listener has to subscribe to see the episode list, and has to
subscribe to download one episode. Dan (2026-12-20): "clicking on a podcast should open up a list
of all the episodes. clicking add should add to your subscription list. when within the episode
viewer you should be a way to click 'download' to download individual episodes in case you didn't
want to 'add' which is a full subscription."

## Goals

1. A tap on a directory row (search results, Top Podcasts, genre charts) opens a full-screen show
   preview: header (artwork, title, author, genre and episode count), the show description, a
   "+ Add" button, and every episode in the feed, newest first.
2. "+ Add" on the preview (and the row's own "+ Add") subscribes exactly as Add does today.
3. Each episode in the preview has **Download** and **Play** (stream now). Neither subscribes.
4. A downloaded or played episode of a show you did not add lives under a **hidden show**: the
   show is kept with its name and artwork, its episode appears in Downloads, Up Next, the player
   and the episode page, but the show is not a subscription anywhere.
5. A later "+ Add" turns the hidden show into a full subscription and keeps its downloads,
   progress and played state.

## Non-goals (v1)

- Sort, filter or search inside the preview (the subscribed show page keeps them).
- A preview for a manually typed RSS address, OPML entries or shared episode links that open a
  show you have not added (shared links keep today's "subscribe and play" prompt).
- A list of hidden shows anywhere in the app.
- Caching preview feeds between visits.

## Anti-goals (a failure even if it works)

- Browsing writes anything to the phone. Opening a preview, scrolling it and leaving must leave
  the database unchanged.
- A hidden show behaves like a subscription anywhere: it shows in the Podcasts tab or CarPlay,
  refreshes in the background, sends a notification, auto-downloads, syncs to another device
  (Pear) or to gPodder, appears in OPML export or a backup, or makes the directory row say
  "Added ✓".
- Add from the preview behaves differently from Add today.

## Approaches considered

1. **New preview page (picked by Dan).** A new screen reads the feed live with the existing
   parser and saves nothing while you browse. Play or Download first saves the hidden show and
   only that episode, then uses the existing play and download actions. Reuses `EpisodeRow`.
2. Reuse the subscribed show page: save the show hidden on tap and open `podcast/[id]` in a
   "not added" mode. Rejected: every browsed show is written to the phone and must be cleaned up,
   and the page's subscription features (settings, auto-download, mark all played) must be hidden.
3. Put downloads in "Imported Media". Rejected by Dan: the episode loses its show name and
   artwork, and a later Add does not link it.

## Decided

### Data model

- `Podcast.notSubscribed?: boolean` (models/types.ts). True only for a hidden show. Absent or
  false means a normal subscription. Imported Media keeps `isImportedMedia` and is never hidden.
- SQLite: `podcasts.not_subscribed INTEGER NOT NULL DEFAULT 0`, schema version 11 with the
  existing `tryAlter` migration pattern (`database.ts`), mapped in `PodcastRow` / `mapPodcastRow`.
  The column is written **only on insert** and by an explicit patch (like
  `patchPodcastPeerSubscribedAt`), never in `upsertPodcast`'s `ON CONFLICT DO UPDATE`, so a
  refresh that started before a promotion cannot hide the show again.
- Two pure predicates in a new `src/engine/library/hiddenShows.ts`, used everywhere below
  instead of ad hoc checks:
  - `isSubscribedShow(p)`: not hidden (Imported Media counts, as in the Podcasts tab today).
  - `syncsAsSubscription(p)`: not hidden and not Imported Media (refresh, sync, backup, OPML).
- Episode and podcast ids come from `parsePodcastFeedXml` (`stableId('pod', normalizeFeedUrl)`),
  so ids from the preview match what a later subscribe creates.

### The preview page

- New route `src/app/show/preview.tsx` (Expo Router stack screen), title = show title, back
  returns to the Add tab view it came from (search results, chart) with its scroll position.
- Params: `feedUrl` (required). The directory row's full data (title, author, artwork, genres,
  episode count, description, value block, directory identity) is handed over in memory through a
  small module (`src/engine/discovery/previewHandoff.ts`, keyed by feed URL), so the header draws
  at once before the feed loads. Without a handoff (process restart), the header fills from the
  parsed feed. Escape percent signs and tildes for the route so a second URL decode cannot
  change a signed feed address. Without the directory handoff, load only a public HTTPS feed
  automatically. An explicit Retry can load a saved HTTP feed.
- Loads with `fetchAndParseFeed` (`engine/parser/feedParser.ts`), aborted on leave. States:
  loading (header plus spinner), loaded, failed (message plus Retry), offline (message plus
  Retry). A password-protected or broken feed shows the failed state.
- Episodes in a virtualized `FlatList`, newest first, each an `EpisodeRow` with Play and the
  download action. Rows show the episode's saved state when the episode already exists in the
  store (downloaded, progress, played). Reuse the stored show id and the enclosure-to-GUID
  map from refresh. Keep fresh feed metadata, including rotating media URLs. Verify the
  owning feed before opening a menu or acting on an id.
- Header button: "+ Add" when not subscribed (hidden or absent), "Added ✓" when subscribed; a tap
  on "Added ✓" opens `podcast/<id>` like the row does today. Adding stays on the preview and the
  button changes to "Added ✓".
- A tap on an episode row (not its buttons) opens a small detail view of that episode's
  description; the builder picks the form (inline expand or the existing episode page once the
  episode is saved). It must not save anything by itself.
- `ShowPreviewSheet` is removed; its header pieces may move into the new page.

### Add tab entry points

- A row tap opens the preview for a show not subscribed (absent or hidden), and opens
  `podcast/<id>` for a subscribed show, as today.
- A result opens once until the Add tab regains focus. The row’s "+ Add" button is unchanged.
- "Added ✓" matching (`buildSubscribedShowIndex`, add.tsx) and offline directory results
  (`directorySearch.ts`) use only subscribed shows.

### Play and Download from the preview

- New store action `saveHiddenEpisode(parsed: { podcast, episode })`:
  - If the show's row exists (subscribed or hidden), make sure this episode's row exists (insert
    it if missing) and return its id. On a hidden show a live preview updates feed metadata,
    including removal or replacement of payment recipients. A saved offline copy cannot replace them.
  - A Download tap keeps its original intent through the save. Only a Cancel tap cancels a transfer.
  - Otherwise insert the podcast with `notSubscribed: true` (no tombstone, no sync delta, no
    initial downloads, no Pear push, no backup) and insert only this episode.
  - Save directory evidence without erasing a verified id when a later result lacks it. Wait
    for the same bounded public listing check as Add. An identity write failure is nonfatal.
  - Start a Play intent before saving. A later listener action wins while the save waits.
  - Then `downloadEpisode(id)` or `playEpisode(id)` run unchanged (both require the episode in
    `state.episodes` and its row in SQLite).
- A hidden show's row keeps only episodes the listener touched (downloaded, played, queued,
  starred, bookmarked, in a manual playlist).

### Promotion (Add on a hidden show)

`subscribeToFeed` today returns early when any row has the feed URL (usePineStore.ts ~5675).
Add a promotion branch for a hidden row. First fetch the feed, as Add does today; only when it
succeeds: patch `not_subscribed = 0`, set `subscribedAt = now`, record the `add` delta (unless
`suppressSyncDelta`), clear the tombstone, store the full episode list, run
`startInitialSubscribeDownloads`, push to Pear and cloud backup.
First Add and promotion commit the podcast, episodes, membership, delta, removal history and
affected manual and smart playlist revisions together before updating the store. Keep the listener's settings, revision and
download state. Use payment recipients from a directory result only for its exact feed URL.
An offline cloud or JSON restore keeps the original subscription and settings pending until another
Restore or Add succeeds. Count them separately. Carry the original subscription once per feed in cloud and JSON backups, along with
restored waiting states and playlist references from that backup. Keep local preview activity
private. Add restores the subscription dates and takes the settings with the newer revision.
Every Add path goes through `subscribeToFeed`, so all of these promote: Add tab, preview, Pear
remote subscribe (`applyMergedSubscriptions`), gPodder remote add (`applyGPodderRemoteAdds` must
not skip a hidden row), OPML import (`existingUrls` must not count hidden rows), cloud and JSON
restore (a hidden row counts as newly subscribed), archive resubscribe and shared links.

### Exclusions (hidden shows are not subscriptions)

The full list of places is in the recon below. In short:

- **Lists and counts:** Podcasts tab, More tab counts, stats show count, settings pickers
  (global, notes, archive, shortcuts), playlist show picker, Top Shows, Storage by Podcast
  and every CarPlay payload including Now Playing and Up Next. Listening totals follow the
  visible stats rows, including formerly subscribed shows. Preview playback never writes stats. Storage still counts files on disk.
  Hidden content alone leaves the first-launch destination at Podcasts.
- **Playlists, badge and Unplayed.** Exclude hidden episodes even when downloaded or touched.
  Filter before sorting and limiting playlists. Mark Played still works. Count and move only
  visible entries. An import can fill a smart playlist slot before download eligibility is checked.
- **Refresh:** background, due, cold, refresh-all and artwork refresh skip hidden shows. A forced
  `refreshPodcast` on a hidden show (notes, the episode page) updates the podcast row and the
  already-saved episodes only: it inserts no new episodes, sends no notification and starts no
  auto-download.
- **Sync:** Pear snapshot, gPodder subscription deltas, gPodder episode actions and gPodder JSON
  export skip hidden shows. A gPodder remote remove skips a hidden row (it must not delete the
  show and its downloads). Ignore removals for memberships created or replaced during the
  exchange. Deleting a local bookmark produces no Pear tombstone.
- **Backup and OPML:** cloud backup and OPML export skip hidden shows; backup validation ignores
  the flag in a file; the auto-restore gate does not count hidden shows.
- **Auto-download:** new-episode and smart-playlist auto-download skip hidden shows;
  `startInitialSubscribeDownloads` never runs for them. Delete-played retention applies as usual.
  Automatic Notes and Archive are not exclusions: see the builder-check answers.

### Cleanup

A hidden show is removed, with no tombstone and no sync delta, when none of its episodes is
downloaded or downloading, queued for download, waiting for Retry or Undo, in Up Next, playing,
in progress, starred, bookmarked or in a manual playlist. The sweep runs at launch and when any of those uses ends, including a canceled
download or declined cellular prompt. Queue history cannot keep a completed stream alive.
Keep a paused unfinished episode, inline video, explicit placements and taps in progress.
After removal save the session and publish any playlists that can now travel. Removal deletes the row (episodes cascade). Notes and Archive items are keyed
by episode and audio fingerprint and do not keep a show.

### Elsewhere in the app

- Downloads tab, episode page, player, Up Next: unchanged; a hidden show's episode shows with its
  show name and artwork.
- A link from an episode to its show (episode page, player, Downloads) opens the **preview** for
  a hidden show, not `podcast/<id>`.
- Notes and Archive keep resolving a hidden show's episodes by id; `archiveShows.ts` may match a
  hidden show for artwork but must not call it subscribed. For an unsaved episode, Notes offers
  to add the show again before recovering the episode.

### Builder-check answers (2026-12-20)

- **Paid automatic features (Dan's decision):** a hidden show's downloaded or played episode gets
  automatic Notes and Archive exactly like an added show's, when the listener has them on, and
  spends credits the same way. Free per-download work (chapters, ad finding) runs as for any
  download. The Archive settings copy that says "your shows" must not become false: the builder
  checks it and adjusts it if needed (no new opt-out).
- **Add failure (my call):** promotion keeps today's order: fetch the feed first, promote only
  after it succeeds. On failure the show stays hidden, no delta or tombstone change, and the
  listener sees today's "Subscription Failed" alert.
- **Play and the Wi-Fi stream cache (my call):** Play behaves exactly as for an added show,
  including the existing automatic full-file save of a stream on Wi-Fi. That file counts as a
  download for cleanup; delete-played retention and manual delete clear it as usual. "No
  auto-downloads" above means no new-episode or smart-playlist downloads.
- **Same show under another feed URL (my call):** saving a hidden episode also calls
  `rememberDirectoryIdentity` with the row's directory identity. "Added ✓" ignores hidden shows,
  but a row tap or "+ Add" whose identity matches a hidden show uses that hidden row's feed URL,
  so the preview shows its saved episodes and Add promotes it (no second show). If that
  address fails, retry the directory address with the saved show id. Only Add commits a move.
- **Preview network access.** System links cannot open the internal preview. Preview requests
  and directory Adds require public hostnames and omit cookies. Check every redirect before
  following it. A public HTTP feed requires a directory handoff or a listener retry of a saved
  address. Never downgrade HTTPS.
- **Played state after cleanup (my call):** not kept. Once cleanup removes a hidden show, a later
  Add starts with that episode unplayed. No separate history.
- **Hidden references in synced playlists (round 3).** Pear replaces entire playlists. Withhold a
  manual list or smart scope containing hidden references until those references become shareable
  or are removed. A filtered replacement could delete a peer’s valid entries. Keep local references
  when applying a newer peer edit unless the peer also supplies that subscription. Honor newer
  deletions even for withheld lists. Add advances the affected revisions. Backups omit local
  preview ids apart from references already present in the restored backup.

- **Offline or failed preview (Claude's call, 2026-12-21).** For a hidden show, use the stored
  Podcast for the header and show its saved episodes below the message and Retry. This also
  applies when opening from Downloads, the player or an episode. A successful fetch replaces
  that list with the full feed, keeping saved episode state. A directory result without a
  saved row keeps the four states above.

### Product rules that apply

- `Text` and `TextInput` only from `src/components/ScaledText`; buttons and badges are chrome;
  with every Text Size at 100% existing screens render exactly as before.
- No AI vendor or model names in copy. SF Pro system font only.
- Accessibility: the header title is a header; Play, Download and "+ Add" have labels (reuse
  `subscribeButtonLabel` and EpisodeRow's labels); VoiceOver hears "Added" after Add.
- Never edit `ios/` or `android/`.
- Functions under 30 lines; new logic in pure engine modules with tests; the store only wires it.

## Left to the builder

- The episode detail form inside the preview (inline expand or episode page after save).
- Exact copy for loading, failed and offline states (short, plain, like the Add tab's notices).
- Whether the preview list reuses the subscribed page's list row wrapper or `EpisodeRow` directly.
- Where in the store the cleanup sweep is triggered, as long as it covers the moments above.
- Test layout, following `tsconfig.test.json` and the existing `src/engine/__tests__` pattern.

## Docs to update

ADR-054 in `doc/decisions.md` (hidden shows: why a flag on the podcast row, insert-only column,
promotion through `subscribeToFeed`), `doc/modules/store.md`, `doc/modules/sync.md`,
`doc/roadmap.md`, `CHANGELOG.md` [Unreleased].

## Recon: places that treat a podcast row as a subscription

From a read-only sweep on 2026-12-20 (line numbers at main 6d8a50d; recheck before editing):

- UI: `app/(tabs)/podcasts.tsx:112,142,221`, `app/(tabs)/more.tsx:69,101`,
  `app/settings/stats.tsx:25`, `app/settings/global.tsx:236,278`, `app/settings/notes.tsx:74`,
  `app/settings/archive.tsx:166`, `app/playlist/editor.tsx:530-566`,
  `app/settings/shortcuts.tsx:116-136`, `engine/carplay/carplayModel.ts:282,353`.
- Backlog: `engine/library/backlog.ts:37,120`; badge `usePineStore.ts:2289`; smart playlists
  `engine/playlists/smartPlaylistEngine.ts:377`.
- Refresh: `engine/refresh/adaptiveScheduler.ts:142`, `engine/refresh/coldRefresh.ts:82,204`,
  store `refreshAllPodcasts` ~6422, `refreshAllArtwork` ~6532, reschedule ~10124,
  `refreshPodcast` ~5924 (notifications ~6270, auto-downloads ~6286-6310).
- Sync: `engine/sync/pearSyncModel.ts:200,228`, store `applyMergedSubscriptions` ~2968-2985,
  gPodder `subscriptionDeltas` ~2143, `applyGPodderRemoteAdds` ~2058,
  `applyGPodderRemoteRemoves` ~2084, `enqueueGPodderAction` ~1775,
  `engine/sync/gpodderSync.ts:518,725,742,871`, `engine/sync/libraryState.ts:113,121`.
- Backup and OPML: `engine/storage/cloudBackupModel.ts:108,146`,
  `engine/sync/backupValidation.ts:179`, cloud restore ~9767-9786, JSON restore ~10382,
  auto-restore gate ~5316, `engine/parser/opml.ts:107`, OPML import ~10263.
- Auto-download: `engine/downloads/retentionRules.ts:110,189`, store ~6300, ~6664, ~7080,
  ~8111, ~8150, `startInitialSubscribeDownloads` ~2022.
- Directory: `app/(tabs)/add.tsx:211,400-405,634,651`, `engine/discovery/showIdentity.ts:179`,
  `engine/search/directorySearch.ts:89`.
- Database: `engine/storage/database.ts` `SCHEMA_VERSION` :60, migrations :270-357, table :131,
  `PodcastRow` :423, `mapPodcastRow` :629, cold worker `ready` :768, `upsertPodcast` :1155,
  `deletePodcast` :1221, `patchPodcastPeerSubscribedAt` :2017.
- Play and download prerequisites: `downloadEpisode` ~7146 (needs the episode in
  `state.episodes`, row in SQLite), `playEpisode` ~8230 (same).
