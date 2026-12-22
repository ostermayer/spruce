# Module: carplay

Files: `src/engine/carplay/carplayModel.ts` (pure), `src/engine/carplay/carplayLifecycle.ts` (pure), `src/engine/carplay/carplayBridge.ts` (runtime), `modules/spruce-carplay/` (iOS native module), `plugins/withCarPlay.js` (config plugin).
Started from `src/app/_layout.tsx` with `startCarPlayBridge()`, which returns a release function.

## Purpose

Show the Spruce library and Now Playing screen on Apple CarPlay (CarPlay Audio app category) and run playback commands from the car. iOS only.

## Native side (`modules/spruce-carplay/`)

Expo module `SpruceCarPlay` (`expo-module.config.json`: Apple only).

| File | Role |
|---|---|
| `ios/SpruceCarPlayModule.swift` | JS functions `isCarPlaySupported`, `isCarPlayConnected`, `hasEverConnectedCarPlay`, `updateLibrarySnapshot(json)`, `updateNowPlayingState(json)`, `showNowPlaying()`; connection and command events |
| `ios/SpruceCarPlaySceneDelegate.swift` | `CPTemplateApplicationScene` delegate |
| `ios/SpruceCarPlayManager.swift` | Builds templates: a `CPTabBarTemplate` with Unplayed, Playlists, Podcasts and Downloads lists, plus Now Playing |
| `ios/CarPlayPayloads.swift` | Codable payloads matched 1:1 with `carplayModel.ts`. A missing key or JSON `null` (JS writes `NaN` as `null`) falls back to a safe default instead of rejecting the whole snapshot. |
| `ios/CarPlaySnapshotCache.swift` | Cold-launch copy of the last library snapshot |
| `ios/CarPlayArtworkCache.swift` | Artwork download and thumbnail cache |
| `index.ts` | TS wrapper: `hasNativeCarPlayModule`, `isCarPlayConnected`, `hasEverConnectedCarPlay`, `updateCarPlayLibrarySnapshot`, `updateCarPlayNowPlayingState`, `showCarPlayNowPlaying`, `subscribeCarPlayConnection`, `subscribeCarPlayCommands`; types `CarPlayConnectionEvent`, `CarPlayCommandType`, `CarPlayCommandEvent` |

Command types (`CarPlayCommandType`): `play_episode`, `play_playlist`, `toggle_play_pause`, `skip_forward`, `skip_backward`, `cycle_speed`, `add_bookmark`, `toggle_star`, `select_chapter`.

`play_episode` rows of the Up Next list (the Now Playing queue) carry `source: 'up_next'`; no other row sets a source. When such a row's episode is in the queue after the current one (`isCarPlayUpNextTap` in `carplayModel.ts`), the bridge treats it as an Up Next tap, like the player's Up Next row: it keeps the session's playlist id and queue and passes `keepQueueEdits`. Any other tap, including a show list, Unplayed or Downloads row of an episode that is also upcoming in the queue, starts that list's own queue, as on base (round 9).

Native rules:

- **Main thread.** Connect, disconnect, snapshot and command handling run on the main queue, so template state has one owner.
- **List size.** Each list shows at most `min(CPListTemplate.maximumItemCount, 120)` rows. The head unit's own limit wins, even when it is small.
- **Snapshot cache & never-connected gate.** The last snapshot is written to `Library/Caches/SpruceCarPlay/library.json`, capped at 256 KiB. A large library is trimmed (20, 10, 5, then 2 ids per list) until it fits. Caches is never backed up, so the in-app Cloud Backup toggles stay the only thing that decides what a backup holds. Older builds kept this cache in `UserDefaults`; it is removed. `SpruceCarPlayManager` records first connection in `UserDefaults` (`spruce_carplay_ever_connected_v1`, exposed as `hasEverConnectedCarPlay`): on devices without the flag yet, `init()` clears any stale pre-flag `library.json` and `connect()` skips loading disk cache on first connect (so removed subscriptions never leak onto CarPlay after upgrading), while disconnected JS background snapshot builds/serializations are skipped until the first connection pushes a fresh live snapshot.
- **Artwork.** Downloads are capped at 15 MiB and decoded with ImageIO as a 160 px thumbnail (rows draw at 80 pt, at most 2x), so a 3000 px PNG never decodes at full size.
- **Queued commands.** Taps that arrive during a cold launch, before JS listens, are queued: at most 8, and only taps younger than 30 s run. Disconnect clears the queue, so a tap never starts playback on the phone after the car is gone.

## `withCarPlay` config plugin

1. `Info.plist`: sets `UIApplicationSupportsMultipleScenes` and registers `CPTemplateApplicationSceneSessionRoleApplication` with `SpruceCarPlaySceneDelegate`.
2. `AppDelegate.swift`: `registerCarPlayRuntimeBootstrap()` observes `SpruceCarPlayEnsureRuntimeNotification`, so a cold launch from the car while the phone is locked starts a headless React Native surface. When the phone window scene connects (`UIScene.willConnectNotification`), the helper releases the headless surface, so the app tree is never mounted twice on one React host.
3. The injection checks the `// [withCarPlay]` marker (idempotent) and fails the prebuild when the AppDelegate template no longer has the expected shape.
4. Entitlements: adds `com.apple.developer.carplay-audio` only when the plugin option `enableEntitlement` is `true` or `SPRUCE_ENABLE_CARPLAY_ENTITLEMENT=1`. `app.json` sets `enableEntitlement: false`, because Apple must approve the entitlement before a build that includes it can be signed (NAT-26, open decision).

## `carplayModel.ts` (pure)

| Export | Behavior |
|---|---|
| `CARPLAY_SPEED_STEPS` | `[1.0, 1.25, 1.5, 1.75, 2.0]` |
| `MAX_CARPLAY_LIST_ITEMS` (60), `MAX_CARPLAY_PODCASTS` (80), `MAX_CARPLAY_PODCAST_EPISODES` (25), `MAX_CARPLAY_PLAYLISTS` (30), `MAX_CARPLAY_UP_NEXT` (30), `MAX_CARPLAY_CHAPTERS` (60) | List caps that keep snapshots small |
| `getNextCarPlaySpeed(current)` | Next step, wrapping to 1.0 |
| `formatCarPlayEpisodeSubtitle(episode, podcast, speed)` | Row subtitle |
| `buildCarPlayNowPlayingPayload(params)` | `CarPlayNowPlayingPayload` |
| `buildCarPlayLibrarySnapshot(params)` | `CarPlayLibrarySnapshot` with playlists, podcasts, up-next and chapters. The Unplayed tab uses the "Newest only" rule (`getBacklogIndex`, `countsAsUnplayed`, see [library.md](library.md)). Non-finite numbers are written as 0. |
| `shouldApplyChapterCommand(cmd, currentEpisodeId)` | A chapter row carries the episode it was built for. After an auto-advance the list can still show the old chapters, so a tap applies only to that same episode. |
| Types | `CarPlayPlaybackInput`, `CarPlayChapterPayload`, `CarPlayEpisodePayload`, `CarPlayPlaylistPayload`, `CarPlayPodcastPayload`, `CarPlayNowPlayingPayload`, `CarPlayLibrarySnapshot`, `ChapterCommandFields` |

## `carplayLifecycle.ts` (pure)

`createRefCountedLifecycle(attach, detach)` returns an acquire function; each acquire returns an idempotent release. `attach` runs for the first user, `detach` after the last release. A CarPlay cold launch mounts a headless app tree, and the phone UI mounts its own; they overlap in either order, so the bridge stays up until both release it.

## `carplayBridge.ts` (runtime)

`startCarPlayBridge()` acquires the shared bridge and returns its release function. It is a no-op off iOS or without the native module. While attached, the bridge:

- pushes a full library snapshot when CarPlay connects (marking `everConnectedInSession`) and when the store becomes initialized while connected or previously connected (`hasEverConnectedCarPlay()`); devices that never connected skip disconnected background snapshots;
- subscribes to `usePineStore`; changes to `podcasts`, `episodes`, `playlists`, the current episode or the queue schedule a library push (180 ms debounce); play/pause and speed changes push Now Playing only;
- skips a push when the JSON equals the last one native accepted (`lastLibraryJson`, `lastNowPlayingJson`); a rejected snapshot is sent again next time;
- runs incoming commands through `handleCarPlayCommand`, which calls store actions (`playEpisode`, `playPlaylist`, `togglePlayPause`, `skipForward`, `skipBackward`, `setPlaybackSpeed`, `addBookmark`, `toggleEpisodeStarred`, `seekToMs`).

The last release removes all subscriptions and the debounce timer.

## Edge cases

- Commands that arrive before `initialized` wait for `initialize()`.
- Library pushes serialize the whole capped snapshot to JSON. Large libraries are cut by the `MAX_CARPLAY_*` caps and the head unit's list limit.
- Without the entitlement, CarPlay does not show the app.
- Deferred (need a head unit): every play, pause or speed change rebuilds all lists (NAT-24); the Now Playing template can be pushed twice (NAT-25). See [../roadmap.md](../roadmap.md).

## Tests

- `src/engine/__tests__/native.test.ts`: bridge lifecycle (NAT-05), chapter taps (NAT-15), the "Newest only" Unplayed rule, snapshot JSON with non-finite numbers (NAT-09).
- `src/engine/__tests__/engine.test.ts` ("builds bounded Apple CarPlay Audio library snapshots, speed cycles, chapters, and up-next queues"): `getNextCarPlaySpeed`, `buildCarPlayLibrarySnapshot`, `formatCarPlayEpisodeSubtitle`.
- `plugins/__tests__/withCarPlay.test.js`: AppDelegate injection, idempotence, loud failure on a changed template.
- The Swift code has no automated tests.
