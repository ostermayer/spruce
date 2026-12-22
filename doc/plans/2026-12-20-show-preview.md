# Show Preview and Hidden Shows Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A tap on a directory result opens a full episode list; Play and Download work without
subscribing by saving a hidden show; "+ Add" promotes it to a normal subscription.

**Architecture:** A `notSubscribed` flag on the podcast row (insert-only SQLite column, schema
11) marks a hidden show. Pure predicates in `src/engine/library/hiddenShows.ts` decide every
exclusion; engine modules and the store only call them. A new route `src/app/show/preview.tsx`
parses the feed in memory and saves nothing until Play or Download calls the store's
`saveHiddenEpisode`.

**Tech Stack:** Expo SDK 58, React Native 0.88, Expo Router, Zustand, expo-sqlite, TypeScript,
`node:test` over `.test-dist` (compiled by `tsconfig.test.json`).

**Spec:** `doc/specs/2026-12-20-show-preview-design.md` (read it first; this plan argues from it).

## Global Constraints

- Import `Text` / `TextInput` from `src/components/ScaledText`, never `react-native`. Buttons,
  pills and badges are chrome (`<Text chrome>`). With every Text Size at 100% existing screens
  render exactly as before.
- No AI vendor or model names in any copy. System font only (no `fontFamily`).
- Never edit `ios/` or `android/`. No new dependencies.
- Functions under 30 lines; named constants; comments say why. New logic lives in pure engine
  modules with tests; the store wires it.
- Browsing a preview writes nothing to the database (spec anti-goal).
- A hidden show never records a sync delta or tombstone, never reaches Pear, gPodder, OPML
  export or a backup, never refreshes in the background, never notifies, never auto-downloads
  new episodes, and never makes a directory row say "Added ✓".
- Automatic Notes and Archive run for a hidden show's episodes exactly as for an added show
  (Dan's decision); they are not exclusions.
- Promotion fetches the feed first and changes nothing if the fetch fails.
- Commit as Dan's identity, no AI trailers:
  `git -c user.name="$(git config user.name)" -c user.email="$(git config user.email)" commit -m ...`
- Validation for every task: `npx tsc --noEmit`, `npx expo lint --no-cache`, `npm test < /dev/null`.
  Every new test file must be added to `tsconfig.test.json` (if it lists files) and to the
  `test` script's file list in `package.json`.

## Review Focus

1. **A refresh racing a promotion.** A `refreshPodcast` that read the hidden row before Add
   finishes must not write `notSubscribed: true` back, in SQLite (insert-only column) or in the
   store (`set` must keep the newer flag). Test in Task 5.
2. **Add on a hidden show while offline.** The fetch fails; the show stays hidden with its
   download, no delta, today's alert. Test in Task 5.
3. **Two quick taps on Download and Play of the same episode in a new show.** One podcast row,
   one episode row, no duplicate insert error. Test in Task 5 (`saveHiddenEpisode` is serialized
   per feed URL).
4. **gPodder remote remove of a feed whose row is hidden.** Must not delete the show or its
   download. Test in Task 4.
5. **Deleting the last download of a hidden show that is still in Up Next or in progress.** The
   show stays; it is removed only when nothing keeps it. Test in Task 2.

---

### Task 1: The flag and its column

**Files:**
- Modify: `src/models/types.ts` (Podcast, ~188-223)
- Modify: `src/engine/storage/database.ts` (`SCHEMA_VERSION` :60, create table :131, migrations
  ~270-357, `PodcastRow` :423, `mapPodcastRow` :629, `upsertPodcast` :1155, new patch next to
  `patchPodcastPeerSubscribedAt` :2017)
- Test: `src/engine/__tests__/hiddenShows.test.ts` (new)

**Interfaces:**
- Produces: `Podcast.notSubscribed?: boolean`;
  `PineDatabase.patchPodcastSubscribed(podcastId: string, subscribedAt: number): Promise<void>`
  (sets `not_subscribed = 0`, `subscribed_at = ?`); `mapPodcastRow` exported.

- [ ] **Step 1: Write the failing test** `mapPodcastRow reads not_subscribed`: a row with
  `not_subscribed: 1` maps to `notSubscribed === true`; `0` and a missing column map to
  `notSubscribed === undefined`.
- [ ] **Step 2: Run it; expect FAIL** (`mapPodcastRow` not exported / field missing).
  Run: `npm test < /dev/null`
- [ ] **Step 3: Implement.** Field on `Podcast` with a doc comment (hidden show, see ADR-054).
  `SCHEMA_VERSION = 11`; create-table column `not_subscribed INTEGER NOT NULL DEFAULT 0`;
  migration `if (version < 11)` with `tryAlter('ALTER TABLE podcasts ADD COLUMN not_subscribed
  INTEGER NOT NULL DEFAULT 0')` and `PRAGMA user_version = 11`. `upsertPodcast` writes the column
  in the INSERT values only, **not** in `ON CONFLICT DO UPDATE` (extend the comment at :1151 that
  lists the insert-only columns). `patchPodcastSubscribed` is update-only, serialized like its
  neighbor. Export `mapPodcastRow`.
- [ ] **Step 4: Run tests; expect PASS.** Also confirm the cold worker's `ready` check still
  compares against `SCHEMA_VERSION`.
- [ ] **Step 5: Commit** `Add the hidden show flag and its insert-only column (schema 11)`.

### Task 2: Pure rules for hidden shows

**Files:**
- Create: `src/engine/library/hiddenShows.ts`
- Modify: `src/engine/library/backlog.ts` (`subscribedAtByPodcastId` :30, `buildBacklogIndex` :57)
- Test: `src/engine/__tests__/hiddenShows.test.ts`

**Interfaces:**
- Produces:
  - `isSubscribedShow(p: Pick<Podcast, 'notSubscribed'>): boolean`
  - `syncsAsSubscription(p: Pick<Podcast, 'notSubscribed' | 'isImportedMedia'>): boolean`
  - `subscribedShows<T extends Pick<Podcast, 'notSubscribed'>>(list: readonly T[]): T[]`
  - `interface HiddenShowKeepers { upNextIds: ReadonlySet<string>; playingId: string | null;
    playlistEpisodeIds: ReadonlySet<string>; queuedDownloadIds: ReadonlySet<string> }`
  - `hiddenShowIdsToRemove(podcasts: readonly Podcast[], episodes: readonly Episode[],
    keepers: HiddenShowKeepers): string[]`
  - `hiddenShowRows(parsed: { podcast: Podcast; episodes: Episode[] }, episodeId: string,
    nowMs: number): { podcast: Podcast; episode: Episode } | null` (the hidden podcast row with
    `notSubscribed: true`, `subscribedAt: nowMs`, no `awaitingFirstEpisodes`, and the one
    episode; null when the id is not in the feed)

- [ ] **Step 1: Write the failing tests**
  - `isSubscribedShow`: `{}` true, `{ notSubscribed: true }` false.
  - `syncsAsSubscription`: false for hidden, false for `isImportedMedia`, true otherwise.
  - `hiddenShowIdsToRemove` keeps a hidden show when any episode is downloaded, downloading,
    in `queuedDownloadIds`, in `upNextIds`, `playingId`, `positionMs > 0` and not played,
    starred, bookmarked, or in `playlistEpisodeIds`; removes it when none holds; never returns
    a subscribed show or Imported Media. Include the Review Focus 5 case: last download deleted
    but episode in Up Next → kept.
  - `hiddenShowRows` returns `notSubscribed: true` and exactly the requested episode; null for
    an unknown id.
  - Backlog: a hidden show with an untouched episode and a downloaded unplayed episode →
    untouched `isBacklogEpisode === true` and `countsAsUnplayed === false`; downloaded
    `countsAsUnplayed === true`. A subscribed show's behavior is unchanged (existing tests pass).
- [ ] **Step 2: Run; expect FAIL** (module missing).
- [ ] **Step 3: Implement** the module. In `backlog.ts`, a hidden show has no "newest at
  subscribe" exception: every untouched episode is backlog.
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** `Add the pure rules for hidden shows`.

### Task 3: Engine exclusions: refresh, backup, OPML, downloads, directory, CarPlay

**Files (each change calls Task 2's predicates):**
- Modify: `src/engine/refresh/adaptiveScheduler.ts` (`selectDuePodcasts` :132) and
  `src/engine/refresh/coldRefresh.ts` (`eligible` :82, :204): skip `!syncsAsSubscription`.
- Modify: `src/engine/storage/cloudBackupModel.ts` (`buildCloudBackupSnapshot` :91, episode feed
  map :108, podcasts :146): skip hidden shows and their episode states.
- Modify: `src/engine/sync/backupValidation.ts` (:179): ignore a `notSubscribed` key in a file.
- Modify: `src/engine/parser/opml.ts` (`exportOpml` :102): skip hidden.
- Modify: `src/engine/downloads/retentionRules.ts` (`selectEpisodesForAutoDownload` :103,
  `selectSmartPlaylistAutoDownloadIds` :177): skip hidden shows' episodes. Retention cleanup
  unchanged.
- Modify: `src/engine/search/directorySearch.ts` (`offlineDirectoryResults` :82) and
  `src/engine/carplay/carplayModel.ts` (`buildCarPlayLibrarySnapshot` :264, Podcasts list
  ~:353): subscribed shows only. CarPlay Up Next and episode rows still show hidden episodes.
- Test: add cases to the existing suites that cover each function (`sync.test.ts`,
  `engine.test.ts`, `search.test.ts`, `carplayBridge.test.ts`; find the owning suite with
  `grep -l <function> src/engine/__tests__`).

**Interfaces:**
- Consumes: `isSubscribedShow`, `syncsAsSubscription`, `subscribedShows` (Task 2).

- [ ] **Step 1: Write the failing tests**, one per function: given one subscribed and one hidden
  show (with a downloaded episode each), the function's output contains only the subscribed one
  (scheduler, cold eligibility, backup podcasts and episode states, OPML outlines, auto-download
  ids, offline directory rows, CarPlay Podcasts list); backup validation accepts a file whose
  podcast carries `notSubscribed` and drops the key.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** each exclusion.
- [ ] **Step 4: Run; expect PASS** (all existing tests too).
- [ ] **Step 5: Commit** `Leave hidden shows out of refresh, backup, OPML, auto-download, directory and CarPlay`.

### Task 4: Sync exclusions: Pear and gPodder

**Files:**
- Modify: `src/engine/sync/pearSyncModel.ts` (`buildLocalPearSnapshot` :178, subscriptions
  :200-201, `feedUrlByPodcastId` :228): hidden shows and their episode states are not in the
  snapshot.
- Modify: `src/engine/sync/gpodderSync.ts` (:518 played actions, :725, :742, :871 JSON export):
  skip hidden like Imported Media.
- Modify: `src/engine/sync/libraryState.ts` (`planUnsubscribe` :113, :121): add
  `planHiddenShowRemoval(state, podcastId)` with the same removals and **no** tombstone or delta.
- Modify: `src/store/usePineStore.ts`: `enqueueGPodderAction` (~1775) skips hidden;
  `applyGPodderRemoteRemoves` (~2084) skips a hidden row; `applyGPodderRemoteAdds` (~2058) does
  not skip a hidden row (it calls `subscribeToFeed`, which promotes in Task 5);
  `applyMergedSubscriptions` (~2968-2985) treats a hidden row as absent and subscribes it.
- Test: `src/engine/__tests__/sync.test.ts`.

**Interfaces:**
- Consumes: Task 2 predicates.
- Produces: `planHiddenShowRemoval` (same return shape as `planUnsubscribe`, empty
  tombstones/deltas).

- [ ] **Step 1: Write the failing tests:** Pear snapshot omits a hidden show and its episode
  states; gPodder played actions and JSON export omit it; `planHiddenShowRemoval` returns no
  tombstone and no delta; a gPodder remote remove for a hidden feed keeps the row and its
  download (Review Focus 4, through the store harness used in `sync.test.ts`).
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** `Keep hidden shows out of Pear and gPodder sync`.

### Task 5: Store: save, promote, refresh, clean up

**Files:**
- Modify: `src/store/usePineStore.ts`:
  - new action `saveHiddenEpisode(parsed: { podcast: Podcast; episodes: Episode[] },
    episodeId: string): Promise<string | null>` (declared in the state type near
    `subscribeToFeed` :500): serialized per normalized feed URL; if a row with the feed exists
    (subscribed or hidden), insert the episode if missing and return its id; else insert
    `hiddenShowRows(...)` (no tombstone, delta, Pear push, backup, initial downloads); call
    `rememberDirectoryIdentity` when the caller passes one (optional third param
    `directoryIdentity?: DirectoryShowIdentity`).
  - `subscribeToFeed` (~5669): when the existing row is hidden, go down the promotion path:
    fetch and parse first; on failure throw (row untouched); on success
    `patchPodcastSubscribed(id, Date.now())`, set `notSubscribed: undefined` and `subscribedAt`
    in the store, store the full episode list, record the `add` delta unless
    `suppressSyncDelta`, clear the tombstone, `startInitialSubscribeDownloads`, Pear push,
    cloud backup.
  - `refreshPodcast` (~5924): for a hidden show, background calls return early; forced calls
    update the podcast row and existing episodes only (no new episode rows, no notification
    ~6270, no auto-download ~6286-6310). The final `set` must not overwrite a newer
    `notSubscribed` (Review Focus 1).
  - `refreshAllPodcasts` (~6422), `refreshAllArtwork` (~6532), reschedule in
    `updateGlobalSettings` (~10124): skip hidden.
  - `startInitialSubscribeDownloads` (~2022): never for hidden.
  - OPML import `existingUrls` (~10263) and cloud/JSON restore (~9767-9786, ~10382): a hidden row
    counts as not yet subscribed (so it promotes); auto-restore gate (~5316) counts subscribed
    shows only.
  - cleanup: `sweepHiddenShows(): Promise<void>` runs `hiddenShowIdsToRemove` and removes each id
    with `planHiddenShowRemoval` + `PineDatabase.deletePodcast`; called at launch after load,
    after `deleteDownload` / batch and bulk deletes, and when an episode finishes playing.
- Test: `src/engine/__tests__/sync.test.ts` or a new `hiddenShowStore.test.ts` using the store
  harness from `storeStartup.test.ts` / `sync.test.ts` (stubbed `PineDatabase`).

**Interfaces:**
- Consumes: Tasks 1, 2, 4.
- Produces: `saveHiddenEpisode`, `sweepHiddenShows` on the store.

- [ ] **Step 1: Write the failing tests:**
  - `saveHiddenEpisode` on a new feed creates one hidden row and one episode; no delta, no
    tombstone, no Pear push. Two concurrent calls for two episodes of the same new feed → one
    podcast row, two episodes (Review Focus 3).
  - `subscribeToFeed` on a hidden row: success → `notSubscribed` cleared, `add` delta recorded,
    the downloaded episode keeps its `downloadStatus`; fetch failure → still hidden, no delta
    (Review Focus 2).
  - A forced refresh that started before promotion and finishes after it leaves the show
    subscribed (Review Focus 1).
  - `sweepHiddenShows` removes a hidden show with nothing keeping it, keeps one in Up Next.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** `Save, promote, refresh and clean up hidden shows in the store`.

### Task 6: Lists and counts show subscriptions only

**Files:**
- Modify: `src/app/(tabs)/podcasts.tsx` (:112, :142, :221), `src/app/(tabs)/more.tsx` (:69,
  :101), `src/app/settings/stats.tsx` (:25), `src/app/settings/global.tsx` (:236, :278),
  `src/app/settings/notes.tsx` (:74), `src/app/settings/archive.tsx` (:166),
  `src/app/playlist/editor.tsx` (:530-566), `src/app/settings/shortcuts.tsx` (:116-136),
  `src/app/(tabs)/add.tsx` (`buildSubscribedShowIndex` input :211).
- Modify: `src/engine/notes/archiveShows.ts` (`indexLibraryShows` :50): a hidden show may match
  for artwork but `ArchiveShow.podcastId` is set only for subscribed shows.
- Check: the Archive and automatic Notes settings copy. If it promises coverage of "your shows"
  only, reword it so it stays true now that episodes you download or play from a show you have
  not added are covered too (spec, builder-check answers). No new opt-out.

**Interfaces:**
- Consumes: `subscribedShows` (Task 2), memoized with `useMemo` on the store's `podcasts`.

- [ ] **Step 1: Write the failing test** for `indexLibraryShows` / archive grouping: a hidden show
  gives artwork but no `podcastId`. (Screens are covered by Task 8's simulator check.)
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** each screen change with `subscribedShows(podcasts)`.
- [ ] **Step 4: Run; expect PASS;** `npx tsc --noEmit` and lint clean.
- [ ] **Step 5: Commit** `Show only subscribed shows in lists, counts and pickers`.

### Task 7: The preview page and the Add tab

**Files:**
- Create: `src/engine/discovery/previewHandoff.ts`:
  `setPreviewHandoff(row: IdentifiedDirectoryPodcast): void`,
  `takePreviewHandoff(feedUrl: string): IdentifiedDirectoryPodcast | undefined` (keyed by
  `normalizeFeedUrl`, keeps the last 20).
- Create: `src/engine/discovery/previewModel.ts` (pure):
  - `previewTarget(row: IdentifiedDirectoryPodcast, index: SubscribedShowIndex,
    hiddenFeedByIdentity: (row) => string | undefined): { kind: 'podcast'; id: string } |
    { kind: 'preview'; feedUrl: string }` (a hidden match previews that hidden row's feed URL)
  - `previewEpisodes(parsed: Episode[], saved: ReadonlyMap<string, Episode>): Episode[]`
    (newest first by `episodeListDate`; a saved episode replaces the parsed one by id)
- Create: `src/app/show/preview.tsx` (route; `useLocalSearchParams<{ feedUrl: string }>()`).
- Modify: `src/app/(tabs)/add.tsx`: row tap → `previewTarget` → `router.push('/podcast/<id>')`
  or `setPreviewHandoff(row)` + `router.push({ pathname: '/show/preview', params: { feedUrl } })`.
  Remove `previewShow` state and the `ShowPreviewSheet` render.
- Delete: `src/components/ShowPreviewSheet.tsx` (move `ShowPreviewHeader` into the page or a new
  `src/components/ShowPreviewHeader.tsx`).
- Modify: the show links for a hidden show (episode page `src/app/episode/[id].tsx`, player,
  Downloads row) open `/show/preview?feedUrl=...` instead of `/podcast/<id>`; `podcast/[id]`
  for a hidden id redirects to the preview.
- Modify: `doc/decisions.md` (ADR-054 Hidden shows), `doc/modules/store.md`,
  `doc/modules/sync.md`, `doc/roadmap.md`, `CHANGELOG.md` [Unreleased].
- Test: `src/engine/__tests__/discovery.test.ts`.

**Interfaces:**
- Consumes: `fetchAndParseFeed(feedUrl, { signal })` (`engine/parser/feedParser.ts:1230`),
  `saveHiddenEpisode`, `subscribeToFeed`, `downloadEpisode`, `playEpisode`, `EpisodeRow`
  (`src/components/EpisodeRow.tsx:86`: `onPressPlay`, `onPressDownloadAction`,
  `onPressDetails`), `subscribeButtonLabel` (`engine/utils/uiLabels.ts`).

Page behavior (from the spec): header (artwork, title, author, genres and episode count) from
the handoff at once, else from the parsed feed; description; header button "+ Add" /
"Added ✓" (a tap on "Added ✓" opens `/podcast/<id>`; after Add the page stays and announces
`subscribeButtonLabel(title, true)`); states loading, failed + Retry, offline + Retry; the fetch
aborts on leave; `FlatList` of `EpisodeRow` from `previewEpisodes(parsed, savedById)`. Play:
`saveHiddenEpisode` then `playEpisode(id)`. Download: `saveHiddenEpisode` then
`downloadEpisode(id)`. A row tap shows the episode's description (builder's choice of form; it
saves nothing). For a subscribed show, Play and Download call the store directly.

- [ ] **Step 1: Write the failing tests:** `previewTarget` (subscribed → podcast; absent →
  preview with the row's feed; identity matching a hidden row → preview with the hidden row's
  feed); `previewEpisodes` (newest first; saved episode state wins by id); handoff round trip
  and the 20-entry cap.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** the modules, the page, the Add tab wiring, the links and the docs.
- [ ] **Step 4: Run** `npx tsc --noEmit`, `npx expo lint --no-cache`, `npm test < /dev/null`;
  expect all PASS.
- [ ] **Step 5: Commit** `Open a full episode list for directory results; Play and Download without subscribing`.

### Task 8: Simulator check (Claude, after Codex)

- [ ] iOS simulator, Add > Search "hard fork": tap the show → preview with episodes; leave →
  database unchanged (no new podcast row).
- [ ] Download one episode → appears in Downloads with show name and artwork; Podcasts tab
  unchanged; search row still "+ Add".
- [ ] Play another episode → plays; "+ Add" on the preview → Podcasts tab lists the show, the
  download is kept.
- [ ] Text Size at 100%: Add tab and Downloads look as before.
