# Architecture

Spruce is an Expo SDK 58 / React Native 0.88 app (`package.json`). All app code is TypeScript under `src/`. Local Expo native modules live under `modules/` (see [modules/native-modules.md](modules/native-modules.md)). Three config plugins live under `plugins/`. One Bare worklet lives under `workers/`. The notes server backs the optional Notes & Transcripts feature and the Podcast Index proxy.

The design has four layers:

1. **Screens** (`src/app/`, Expo Router) read state with zustand selectors and call store actions.
2. **Stores** (`src/store/usePineStore.ts`, `src/engine/notes/notesService.ts`) own all mutable state and orchestrate side effects.
3. **Engine** (`src/engine/*`) holds the domain logic. Most engine files are pure TypeScript with no Expo imports, so `node --test` can run them.
4. **Native and remote edges**: `expo-sqlite`, `expo-file-system`, `expo-audio`, `expo-video`, `expo-secure-store`, local native modules, the Pear worklet, and HTTP services.

Rule of thumb since the 2026-12-04 audit: a store action fetches state, asks a pure engine module what to do, and applies the answer. Rules (what counts as unplayed, which episode plays next, which transfer stops, which merge winner applies) live in the pure modules and have tests; the store and the screens only call them. See "Pure rule modules" below.

## Module map

| Area | Files | Role | Module doc |
|---|---|---|---|
| Routes | `src/app/_layout.tsx`, `src/app/(tabs)/*`, `src/app/settings/*`, `src/app/player.tsx`, detail routes | Screens, deep links, app lifecycle hooks | this file |
| Components | `src/components/*` | Shared UI (`EpisodeRow`, `MiniPlayerBar`, `DetailMiniPlayer`, `SwipeToDeleteRow`, `DismissUndoHud`, `BoostZapModal`, `NotesPaywallModal`, `ArchivedEpisodesSection`, ...) and UI helpers (`downloadNow.ts`, `confirmNotesCapture.ts`, `backupRestoreFlow.ts`, `useArchivePlayback.ts`, `decorativeIcons.ts`) | this file |
| Store | `src/store/usePineStore.ts` | Central zustand store: library, playback, downloads, sync, backup | [modules/store.md](modules/store.md) |
| Models | `src/models/types.ts` | Domain types and defaults (`Podcast`, `Episode`, `Playlist`, `GlobalSettings`, `DirectoryPodcast`) | [modules/store.md](modules/store.md) |
| Library | `src/engine/library/*` | "Newest only" backlog rule, bulk played marks, swipe-Delete Undo, show priority levels | [modules/library.md](modules/library.md) |
| Discovery | `src/engine/discovery/*` | Search, Top Podcasts chart, show identity, feed privacy, artwork and value-block lookup | [modules/discovery.md](modules/discovery.md) |
| Feeds | `src/engine/parser/*`, `src/engine/refresh/*` | RSS/Atom parsing, OPML, refresh scheduling, background task | [modules/feeds.md](modules/feeds.md) |
| Playback | `src/engine/playback/*` | `audioController`, next-episode rules, start position, transitions, player guards, Smart Speed, Smart Skip, DAI alignment, Voice Boost, chapters, gestures | [modules/playback.md](modules/playback.md) |
| Downloads | `src/engine/downloads/*` | Download queue, slots, transfer policy, network policy, retention rules, URL import | [modules/downloads.md](modules/downloads.md) |
| Playlists | `src/engine/playlists/smartPlaylistEngine.ts` | Built-in and smart playlist evaluation | [modules/store.md](modules/store.md) |
| Storage | `src/engine/storage/*` | SQLite (`PineDatabase`), Keychain (`SecureSecrets`), cloud backup snapshot | [modules/storage.md](modules/storage.md) |
| Sync | `src/engine/sync/*`, `workers/pear-sync.js` | Pear P2P sync and merge apply rules, gPodder/Nextcloud sync, pending episode states, JSON backup | [modules/sync.md](modules/sync.md) |
| Notes | `src/engine/notes/*` | Notes & Transcripts client, credits wallet, on-device and hybrid search, Archive Mode and archive playback | [modules/notes.md](modules/notes.md) |
| V4V | `src/engine/v4v/*` | Podcasting 2.0 value blocks, Lightning zaps, boostagrams, zap payment progress, Lightning invoice display helpers (`lightningPayment.ts`) | [modules/v4v.md](modules/v4v.md) |
| Utils | `src/engine/utils/*` | Formatters, `shareUrls.ts` (no private URLs in shares), `confirmationCopy.ts`, `playbackDisplay.ts`, `uiLabels.ts`, show notes (`showNotesDocument.ts`, `showNotesBuilder.ts`, `htmlTokenizer.ts`, `blockPieces.ts`, `gluedTimestampList.ts`, `notesClocks.ts`, `notesTokens.ts`), artwork, haptics | this file; show notes: [modules/playback.md](modules/playback.md#show-notes) |
| CarPlay | `src/engine/carplay/*`, `modules/spruce-carplay/` | Apple CarPlay Audio bridge | [modules/carplay.md](modules/carplay.md) |
| Native | `modules/`, `plugins/`, `scripts/patch-*`, `scripts/lib/anchoredPatch.js` | Native modules, config plugins, anchored postinstall patches | [modules/native-modules.md](modules/native-modules.md) |
| Theme | `src/theme/theme.ts`, `src/theme/themeModel.ts` | Colors, style combos, `PINE_TYPOGRAPHY` | [decisions.md](decisions.md) |
| Text Size | `src/theme/textScale.ts`, `src/theme/textSizeContext.tsx`, `src/components/ScaledText.tsx`, `src/components/TextSizeSettings.tsx` | Text Size per area (All x area), the app's `Text` and `TextInput` | [modules/text-size.md](modules/text-size.md) |
| App Icons | `src/engine/appIcons/*`, `src/components/AppIconPreview.tsx`, `src/components/useAppIcon.ts`, `src/app/settings/app-icon.tsx`, `plugins/withAppIconAliases.js`, `scripts/app-icons/*` | 30-icon SVG catalog and generator, live preview picker, OS icon switcher, Android alias filter plugin | [modules/app-icons.md](modules/app-icons.md) |
| Backend | Notes API | App requests, responses and offline behavior | [modules/backend.md](modules/backend.md) |

## App startup

`src/app/_layout.tsx` runs this sequence:

1. At module load: `import '../components/decorativeIcons'` (every Ionicons glyph hidden from screen readers, ADR-018) and `SplashScreen.preventAutoHideAsync()`.
2. On mount: `startCarPlayBridge()` (ref-counted, see [modules/carplay.md](modules/carplay.md)), then `usePineStore.getState().initialize()`. When `initialize()` settles, the splash hides, `usePineNotesStore.getState().initializeNotes()` starts, and `removeLegacyUnlockReceipt()` deletes the receipt of the retired unlock (best effort, ADR-021).
3. `initialize()` (store) calls `PineDatabase.loadAll()` and `loadPendingEpisodeStates()`, configures `audioController` and the download concurrency, rebases stored media paths when iOS moved the app container (`rebaseMediaUri`), re-queues downloads that were `downloading` when the app died, restores queue edits (`sanitizeQueueEdits`), and hydrates state in one `set()`.
4. `initialize()` registers the background refresh executor (`setBackgroundRefreshExecutor`) and subscribes to network changes (`subscribeToNetworkState`).
5. After 250 ms it runs deferred maintenance: missing-file reconciliation, stale partial-file sweep (`sweepStalePartFiles`), cloud backup auto-restore check, retention cleanup, queued download drain, due feed refresh, and Pear sync start.
6. When `initialized` is true, the layout handles `spruce://` deep links (`Linking.getInitialURL` and the `url` event) and an `AppState` listener. On `active` it refreshes due podcasts, drains downloads, runs retention cleanup, polls notes jobs, and runs gPodder sync if configured.

Deep-link hosts handled in `_layout.tsx`: `now-playing`, `player`, `play`, `pause`, `next`, `previous`, `skip-forward`, `skip-back`, `set-speed`, `speed-up`, `slow-down`, `play-playlist`, `play-podcast`, `subscribe`, `pair`. `app.json` registers the schemes `spruce` and `pine`.

## Data flow: feed refresh

```
trigger ──> refreshDuePodcasts / refreshAllPodcasts / refreshPodcast   (usePineStore)
              │  selectDuePodcasts()  (adaptiveScheduler)
              ▼
         fetchAndParseFeed()  ── ETag / Last-Modified ──> HTTP 304 = no change
              │  parsePodcastFeedXml()  (feedParser)
              ▼
         merge with the latest in-memory episodes (keeps position, stars, bookmarks)
              │  planRefreshedDownload()  (transferPolicy: keep, re-queue or reset a changed enclosure)
              │  resolvePendingStates()   (pendingEpisodeStates: states waiting for new episodes)
              │  adoptMovedFeedUrl()      (itunes:new-feed-url, not while Pear is on)
              ▼
         PineDatabase.upsertPodcast + upsertRefreshedEpisodesBatch   (SQLite, serialized writes)
              ▼
         set({ podcasts, episodes })  ──>  screens re-render through selectors
              ▼
         side effects: notifyNewEpisodes, auto-download (skips "Newest only" backlog),
                       retention cleanup, computeNextRefreshAtSuccess / computeNextRefreshAtError
```

Triggers:

| Trigger | Entry point |
|---|---|
| Cold start (deferred 250 ms) | `initialize()` calls `refreshDuePodcasts()` when `autoRefreshIntervalMinutes > 0` |
| App returns to foreground | `AppState` listener in `_layout.tsx` |
| OS background task | `PINE_BACKGROUND_REFRESH_TASK` in `backgroundTask.ts` |
| Pull-to-refresh | `refreshAllPodcasts()` |
| One show | `refreshPodcast(podcastId, force)` |

`refreshDuePodcasts` and `refreshAllPodcasts` refresh in batches of 6 podcasts. `refreshPodcast` de-duplicates concurrent calls per podcast (`inFlightRefreshByPodcast`) and drops results when the podcast was removed mid-refresh (`refreshGenByPodcast`).

## Data flow: playback

```
screen ──> playEpisode(episodeId, options)            (usePineStore)
             │ consumePinnedEpisode()                  (queueEdits)
             │ resolveStartPositionMs()                (startPosition: resume, Skip Intro)
             │ resolveEffectivePlaybackRules()         (retentionRules)
             │ canStreamOnCurrentNetwork()             (downloadManager)
             ▼
          audioController.loadAndPlay()                (expo-audio or singleton expo-video)
             │ isStaleAudioStatus / acceptVideoEvent   (playbackGuards: drop the old item's events)
             │ status events ──> setStatusListener callback in the store
             │     position (DB write every 3.5 s), listening stats, sleep timer,
             │     chapter tracking, Smart Skip, clip end, outside pauses,
             │     notes capture after 120 s listened (only if Automatic Notes is on)
             │ Smart Speed level ──> SilenceTrimmer (rate changes)
             │     iOS: tap RMS via PineSmartSpeedMeter (onSmartSpeedRms, 50 ms)
             │     Android: audioSampleUpdate
             │ audioSampleUpdate ──> VoiceBoostLeveler (fallback only, when native boost is absent)
             ▼
          native DSP: patched expo-audio tap on iOS, DynamicsProcessing on the
                      player's own audio session on Android
             │ didJustFinish ──> resolveNextEpisode() (queueSelection: Play Next and queue order win)
```

A monotonic generation token (`audioController.getGeneration()`, `activePlaybackGen` in the store) drops events from superseded loads. When a stream fails, `archiveRecoveryKey()` (`archivePlayback.ts`) decides whether to retry once with a presigned Archive Mode URL from `usePineNotesStore.getState().getArchivedMediaUrl()`.

Archive playback: a tap in the Archive view plays the library episode when it is still there. Otherwise `playArchivedEpisode()` adds a session-only episode under the pseudo show `archive-playback`. It has no database row, so it writes no stats or Notes, and it is never synced or listed. Its position and played state go to a small map on this device (kv `archive_playback_progress_v1`, the newest 200), so a relaunch resumes it. See [modules/notes.md](modules/notes.md).

## Data flow: downloads

`downloadEpisode(episodeId, options)` claims the episode, checks the network policy, marks the episode `queued` or `downloading`, and calls `downloadEpisodeMedia()`. That function waits for one of `maxConcurrentDownloads` slots (`DownloadSlotGate`, 1 to 3), writes to one stable `<id>.part` file in `Documents/pine_media/`, and moves it to the final name after `validateDownloadedPayload` accepts it. A 3-minute no-progress watchdog cancels stalled transfers. A network change into a blocking state pauses visible downloads back to the queue, keeping the partial file, and cancels silent stream caches (`selectTransfersToStop`). Progress goes to `downloadProgressById` and `downloadMetricsById`, not to the `episodes` array. Completion is committed only while the episode still points at the same media (`shouldCommitDownload`), then writes `PineDatabase.updateEpisodeDownloadState()` and runs retention cleanup. See [modules/downloads.md](modules/downloads.md).

## Data flow: discovery

The Add tab (`src/app/(tabs)/add.tsx`) calls `searchPodcastsDirectory()` for search and `fetchTopPodcastsChart()` for "Top Podcasts" and the "Browse by Category" genre charts. Results are `DirectoryPodcast` rows, one per show (`mergeDirectoryResults` always joins rows at one feed address, and joins rows at other feeds by Podcasting 2.0 GUID or iTunes id unless their Apple ids differ). The Add tab marks a row "Added" with `findSubscribedPodcastId` (`showIdentity.ts`), using the identities saved for shows added from a directory (`savedShowIdentities.ts`). Tapping Subscribe calls `subscribeToFeed(feedUrl)`. Without a build-time Podcast Index key, Podcast Index calls go through the notes server proxy (`/api/notes/directory/*`). See [modules/discovery.md](modules/discovery.md).

Directory rows open a subscription or `show/preview` through `previewTarget`. The preview keeps its parsed feed in memory. Play and Download save individual episodes under a hidden podcast in the store, then use the normal playback and download paths. Add subscribes through `subscribeToFeed`. See [ADR-054](decisions.md#adr-054-keep-a-hidden-show-for-individual-episodes-saved-from-a-preview).

### Top Podcasts

```
fetchTopPodcastsChart(genre)                         one 12 s deadline (TOP_CHART_DEADLINE_MS)
   ├─ fetchAppleChartRanking()  ── Apple v2 JSON or legacy RSS: rank order only
   ├─ trending (region language) shown only after 6 s of Apple silence (APPLE_CHART_PATIENCE_MS), or at once on an empty chart
   ▼  Apple answered first
resolvePodcastIndexByItunesIds()   ‖   lookupITunesFeedsById()
   │  PI direct (6 in flight) or proxy batches of 50,      iTunes Lookup batches of 50
   │  one 6 s budget (PODCAST_INDEX_DEADLINE_MS)
   │  Apple data fills gaps in partial results
   ▼
buildRankedChart()  ── Apple order; each field from Podcast Index, else iTunes, else Apple's entry
   ▼
[] when every source failed ──> Add tab shows "Couldn't load charts" with Retry
```

The video genre has its own path (`fetchVideoPodcastsChart`), because Apple has no video chart. See ADR-007 and ADR-017 in [decisions.md](decisions.md).

## Cross-cutting rule: feed privacy

A private feed URL (a subscriber feed with a token, a membership host, credentials) must never leave the device. One function decides: `classifyFeedPrivacy(feedUrl, settings)` in `src/engine/discovery/feedPrivacy.ts` (ADR-016). It fails closed, so a URL it cannot read is private. A token-shaped path alone is no secret at an address Podcast Index lists (ADR-047): the set of listed addresses (`listedFeeds.ts`) is read by this one function, so every caller below agrees.

| Caller | What it protects |
|---|---|
| `isPrivateFeedUrl` (`directoryService.ts`) | Podcast Index, iTunes and fyyd lookups for artwork and value blocks; the store's backfills |
| `isPrivateEpisodeForNotes` (`notesModel.ts`) | Notes capture (`noteCapture.ts`), the `/queue` payload (`captureKeys.ts`) and the free ad-times request (`planAdTimesAsk` in `adTimesAsk.ts`); stricter: any feed query string is private |
| `noteSharing.ts` | Obsidian export, Markdown share and clip quotes never include private feed or media URLs |
| `shareUrls.ts` | Share sheets in the player, episode, podcast and playlist screens and the episode action sheet |

A new feature that sends a feed or media URL anywhere must call one of these.

## Cross-cutting rule: layout follows the window

The window can change size while the app runs (iPhone Duo, iPad windows, iPhone Mirroring), and on iPhone Duo's outer display the camera and status bar sit on the side. Every screen pads its outermost background container with the side safe-area insets (`useHorizontalSafeArea`), text-heavy screens use a 700 pt centered column (`READABLE_COLUMN`), and sizes come from `useWindowDimensions()` or `onLayout`, never from the device, its orientation or a one-time read. See [modules/layout.md](modules/layout.md) and ADR-022.

## Cross-cutting rule: text goes through ScaledText

Every text in `src/` uses `Text` and `TextInput` from `src/components/ScaledText.tsx`, never React Native's (a test enforces it). They apply the listener's Text Size: All x the nearest `TextArea` (menus outside any), with the phone's text size on top. Reading text marks its area with `<TextArea area="chapters" | "notes" | "transcripts">`. Containers that hold text use `minHeight`, not `height`. See [modules/text-size.md](modules/text-size.md) and ADR-053.

## Data flow: Notes & Transcripts

```
usePineStore (120 s listened, or finished) ──> usePineNotesStore.onEpisodeListened()
   │ shouldAutoQueueEpisodeForNotes: Automatic Notes on, credits, not excluded, not private while Skip Private Feeds is on
   ▼
lookupEpisodeNoteApi / queueEpisodeNoteApi ──HTTPS──> notes server /api/notes/lookup, /queue
   ▼
pollNoteJobApi (/jobs/:jobId) ──> applyServerNoteToLocal ──> NotesStorage (pine_notes.db)
                                                   └──> writeNoteMarkdownFile (Documents/pine_notes/<Show>/*.md)
```

The client authenticates only with an anonymous bearer credit key (`pine_...`). Automatic Notes is opt-in (ADR-012). Nothing is queued without credits, and a manual Mark Played or swipe Delete never starts paid capture (ADR-015). A manual capture without credits is kept locally as pending backfill with no server request. Smart Skip reads ad segments from notes and from `/api/notes/ad-timestamps/lookup`. For a public episode with Smart Skip on, the store also asks `/api/notes/ad-timestamps/request` (free, no credit key) when its download transfer starts and when it plays with none, then polls the lookup while the episode is about to be heard (ADR-046). See [modules/notes.md](modules/notes.md) and [modules/backend.md](modules/backend.md).

## Data flow: Pear P2P sync

```
store change ──> schedulePearSnapshotPush (900 ms debounce) ──> buildLocalPearSnapshot()
   ──> pearSyncClient.pushSnapshot() ──IPC (NDJSON)──> workers/pear-sync.js (Bare worklet)
   ──> Hyperswarm topic derived from the sync key, BLAKE2b mutual auth, Corestore log
remote snapshot ──> pearSyncClient onRemoteSnapshot ──> applyRemotePearSnapshot()
   ──> mergePearSnapshots() (LWW CRDT, revision 0 = untouched)
   ──> isMergeWinnerApplicable / applyPearEpisodeStates (pearApply: re-check the live record)
   ──> SQLite + set()
```

The 64-hex sync key lives only in `SecureSecrets`. There is no sync server. See [modules/sync.md](modules/sync.md).

## Data flow: cloud backup

Store mutations call `scheduleCloudBackupSnapshot()` (1.5 s debounce). `writeCloudBackupSnapshot()` writes `Documents/pine_cloud_backup.json` through a temp file and keeps the previous copy until the new one is in place. The OS backs it up (iCloud Device Backup or Android Auto Backup) under the rules from `plugins/withCloudBackup.js`. On a fresh install, `initialize()` reads the restored snapshot and calls `restoreFromCloudBackupSnapshot()` when `shouldAutoRestoreCloudBackup()` returns true. See [modules/storage.md](modules/storage.md) and the cloud backup ADR in [decisions.md](decisions.md).

## On-device data locations

| Path or key | Owner | OS backup |
|---|---|---|
| `SQLite/pine_podcasts.db*` | `PineDatabase` | Excluded (iOS AppDelegate helper and native `excludePodcastDatabaseFromICloudBackup`, Android rules) |
| `SQLite/pine_notes.db*` | `NotesStorage` | Included |
| `Documents/pine_notes/<Show>/*.md` | `writeNoteMarkdownFile` / `moveLegacyNoteFiles` | Included |
| `Documents/pine_cloud_backup.json` | `writeCloudBackupSnapshot` | Included |
| `Documents/pine_media/` | `downloadManager` | Excluded |
| `Documents/pine_pear_store/` | Pear worklet (Corestore) | Excluded |
| Cache `pine_exports/` | `shareTextAsFile` | Not applicable |
| SecureStore keys `pine_sec_*` | `SecureSecrets` | Not restored to a new device (`AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`; Android excludes `SecureStore.xml`) |
| SecureStore `pine_notes_credit_key_v1` + `Documents/pine_notes_credit_key_v1.json` | `notesStorage` | Fallback file included |
| SecureStore `pine_zapstore_unlock_receipt_v1` + Documents JSON (retired unlock) | `removeLegacyUnlockReceipt` deletes both at launch | Not in the Android rules. On iOS, Documents is backed up, so a copy that the best-effort delete missed stays in backups |
| `Library/Caches/SpruceCarPlay/library.json` (iOS) | CarPlay snapshot cache | Excluded (Caches is never backed up) |

## Key abstractions

| Name | File | Purpose |
|---|---|---|
| `usePineStore` | `src/store/usePineStore.ts` | Single source of truth for library, playback and sync state |
| `usePineNotesStore` | `src/engine/notes/notesService.ts` | Separate store for notes, wallet and archive state |
| `PineDatabase` | `src/engine/storage/database.ts` | Serialized SQLite access with narrow update methods |
| `SecureSecrets` | `src/engine/storage/secureSecrets.ts` | Keychain/Keystore for passwords and keys |
| `audioController` | `src/engine/playback/audioController.ts` | One controller for audio and video playback |
| `pearSyncClient` | `src/engine/sync/pearSyncClient.ts` | IPC bridge to the Pear worklet |
| `DirectoryPodcast` | `src/models/types.ts` | Normalized directory result from any source |
| `GlobalSettings` / `PodcastOverrideSettings` | `src/models/types.ts` | Global defaults and per-podcast overrides (`'global'` means inherit) |
| `BacklogIndex` | `src/engine/library/backlog.ts` | Per-show newest-at-subscribe episode for the "Newest only" rule |
| `QueueEdits` | `src/engine/playback/queueEdits.ts` | Play Next and Add to Queue placements and queue removals, saved with the session |

## Pure rule modules

Added or extended in the 2026-12-04 audit. Each is free of Expo and React Native imports and has tests.

| Area | Modules | Main callers |
|---|---|---|
| Library | `backlog.ts`, `libraryEdits.ts`, `podcastPriority.ts` | Store mark and dismiss actions, `syncAppIconBadge`, `evaluatePlaylist`, auto-download, CarPlay snapshot, Podcasts tab, `EpisodeRow` |
| Discovery | `topChart.ts`, `appleDirectory.ts`, `feedPrivacy.ts`, `showIdentity.ts`, `savedShowIdentities.ts` | `fetchTopPodcastsChart`, `isPrivateFeedUrl`, Notes privacy, share sheets, Add tab "Added" |
| Downloads | `transferPolicy.ts`, `downloadSlots.ts` | `downloadManager`, `downloadEpisode`, network listener in `initialize`, `refreshPodcast` |
| Playback | `queueSelection.ts`, `queueEdits.ts`, `playlistQueue.ts`, `showContinuation.ts`, `showQueue.ts`, `pendingPlays.ts`, `startPosition.ts`, `gpodderMarkHold.ts`, `advanceTarget.ts`, `playbackTransitions.ts`, `clipWindow.ts`, `playbackGuards.ts`, `volumeAdjustment.ts` | `playEpisode`, `resolveNextEpisodeSelection`, `togglePlayPause`, the status listener, `audioController`, Settings Volume Adjustment |
| Notes | `noteCapture.ts`, `captureKeys.ts`, `captureArchiveMatch.ts`, `storedNoteCapture.ts`, `captureServerStep.ts`, `notesSchema.ts`, `noteRows.ts`, `reportedFinishes.ts`, `archivePlayback.ts`, `notesLibrary.ts`, `noteFilePaths.ts`, `hybridSearchScheduler.ts`, `pendingTopups.ts`, `topupAmount.ts`, `notesListModel.ts`, `noteSharing.ts`, `adTimesAsk.ts`, `adTimesPolling.ts`, `adTimesMaps.ts`, `adTimesService.ts` | `notesService`, Notes tab Stack (`src/app/(tabs)/notes/*`, `src/components/notes/*`), Archive view, stream error recovery, credits modal |
| Sync | `pearApply.ts`, `libraryState.ts`, `pendingEpisodeStates.ts`, `gpodderCredentials.ts`, `backupValidation.ts` | `applyRemotePearSnapshot`, `unsubscribeFromPodcast`, refresh and subscribe, `syncWithGPodder`, backup restore |
| Utils | `shareUrls.ts`, `confirmationCopy.ts`, `playbackDisplay.ts`, `uiLabels.ts`, `showNotesDocument.ts`, `showNotesBuilder.ts`, `htmlTokenizer.ts` | Share sheets, confirm dialogs, player scrubber, transcript view, settings steppers, `ShowNotesView` (player and episode Notes) |
| V4V | `zapProgress.ts` | `BoostZapModal` |
| CarPlay | `carplayModel.ts`, `carplayLifecycle.ts` | `carplayBridge` |
| Layout | `layoutMath.ts`, `swipeMath.ts` (`swipeDragLimits`), `tapSlop.ts`, `miniPlayerPlacement.ts` | Every screen through `safeLayout.ts`, the player, `SwipeToDeleteRow` and its `TapSlopGuard` (ADR-044), the root Stack's `screenLayout` (`DetailMiniPlayer.tsx`) |
| App Icons | `palettes.ts`, `templates.ts`, `catalog.ts`, `pickerModel.ts` | `AppIconPreview`, `useAppIcon`, `src/app/settings/app-icon.tsx`, `src/app/settings/appearance.tsx`, `scripts/app-icons/generate.ts` |

## Testing boundary

`npm test` compiles the files in `tsconfig.test.json` to `.test-dist/` and runs the TypeScript suites listed in `package.json` plus plain JavaScript suites (the postinstall patches, the `withCarPlay`, `withCloudBackup`, and `withAppIconAliases` plugins, and the P2P sync worker in `workers/__tests__/pear-sync.test.mjs`) with `node --test`: 817 tests on 2026-12-10. Only pure modules are compiled. Files that import Expo or React Native (`usePineStore`, `audioController`, `downloadManager`, `database`, `notesService`, `notesStorage`, `carplayBridge`) and the Swift and Kotlin code have no automated tests. The server's tests live in the private server repo. See [setup.md](setup.md).
