# Module: sync

Files: `src/engine/sync/pearSyncModel.ts`, `pearApply.ts`, `libraryState.ts`, `pendingEpisodeStates.ts`, `pearSyncClient.ts`, `gpodderSync.ts`, `gpodderCredentials.ts`, `backupValidation.ts`, `workers/pear-sync.js`.
UI: `src/app/settings/sync.tsx` (More > Device Sync). Deep link: `spruce://pair?key=…`.

## Purpose

Keep several devices of one user in step without a Spruce server (Pear / Holepunch), and optionally sync with a gPodder v2 or Nextcloud GPodderSync server. Also serialize the full JSON backup that Tools exports and restores.

## Hidden shows

A single episode saved from a preview belongs to this device. Pear, gPodder, OPML and backups omit hidden shows, their episode state and local playlist references. A remote remove leaves the download alone. A remote add, import or restore can subscribe through the usual fetch and promotion. Incoming playlists can replace local edits, including references to hidden episodes. Cleanup creates neither a tombstone nor a subscription delta. Backup input cannot set the local flag.

## Revisions

Every synced record carries a revision (`updatedAt`, wall-clock ms). Untouched records keep revision 0, so they never beat another device's real edits: schema v5 stores `updatedAt = 0` for episodes the listener never touched, and untouched podcast settings also stay at 0 (see [storage.md](storage.md)). A subscription's membership revision is `max(settings revision, membershipSubscribedAt)`; its settings follow their own revision (`settingsUpdatedAt`). `membershipSubscribedAt` is the later of this device's `subscribedAt` (the "Newest only" backlog line) and `peerSubscribedAt` (a peer's later re-subscribe, or the add time of a gPodder show whose backlog starts earlier; schema v7). Only membership reads `peerSubscribedAt` (ADR-040). Backup exports carry it, and a restore keeps a valid value (`restoredPeerSubscribedAt`).

Local only, never synced: an episode's `listenerTouchedAt` (queued or started playing on this device, schema v6). An episode touched only that way stays out of Pear snapshots, gPodder actions and backups.

## Pear P2P sync

### Model (`pearSyncModel.ts`, pure)

| Export | Behavior |
|---|---|
| `generatePearSyncKey()` | 32 random bytes as 64 hex chars from `crypto.getRandomValues`. Throws if no CSPRNG exists. |
| `parsePearPairingInput(input)` | Accepts a raw key (spaces and dashes ignored) or a `spruce://`, `spruce-sync://`, `pine://` or `pine-sync://` link. Throws on anything else. |
| `formatPearPairingLink(key)` | `spruce://pair?key=<key>` |
| `formatPearKeyDisplay(key)` | Shortened display form |
| `buildLocalPearSnapshot({ deviceId, podcasts, episodes, playlists, tombstones })` | `PearSyncSnapshot` (`version: 1`) with subscriptions keyed by normalized feed URL, episode states (touched episodes only), playlists and tombstones. Each subscription sends `membershipSubscribedAt` as its `subscribedAt`, the same value older builds sent. Caps episode records at 2500, newest revision first (`MAX_SYNCED_EPISODE_RECORDS`). |
| `membershipSubscribedAt(podcast)` | `max(subscribedAt, peerSubscribedAt)`: the subscribe time membership uses (snapshot and the store's unsubscribe guard). Never the backlog line. |
| `mergePearSnapshots(local, remote)` | Deterministic last-write-wins merge. Equal revisions are broken by comparing canonical JSON, so both peers pick the same winner. Returns `PearMergeResult`: `feedsToSubscribe` (with `subscribedAt`), `feedsToUnsubscribe`, `podcastSettingsToUpdate`, `subscribedAtToRaise`, `episodeStatesToApply`, `playlistsToUpsert`, `playlistIdsToDelete`, `mergedTombstones`, `changed`. |
| `mergeBookmarks(a, b, deletedBookmarks)` | Union by id minus deleted bookmarks. |
| Types | `PearSubscriptionRecord`, `PearEpisodeStateRecord`, `PearPlaylistRecord`, `PearSyncTombstones`, `PearSyncSnapshot`, `PearMergeResult` |

Synced: subscriptions and per-podcast overrides, episode position, played state, stars, bookmarks, smart and manual playlists, deletions (tombstones). Not synced: passwords, keys, downloads, notes, global settings, imported media.

### Applying a merge (`pearApply.ts`, `libraryState.ts`, pure)

The merge runs before slow awaits (feed subscribes), so each write re-checks the live record:

| Export | Rule |
|---|---|
| `isMergeWinnerApplicable(live, atMerge, incoming)` | An unchanged record takes the merge decision; a record edited during the merge is replaced only by a strictly newer revision. |
| `applyPearEpisodeStates(episodes, ctx)` | Writes merged states into the live list. The episode playing now keeps its live position and played flag. Bookmarks are unioned with the live list. |
| `shouldReseekLoadedPlayer(prev, next, playback)` | A synced position moves a loaded but paused player, so the next Play does not overwrite the synced position everywhere. |
| `withLivePlaybackPosition(episodes, playback, nowMs)` | Position ticks write only to SQLite, so snapshot builders overlay the playing episode's live position and a fresh revision. |
| `planUnsubscribe(slice, podcast, { deletedAt, recordDelta })` | Removes a show and everything that points at it (episodes, manual playlist entries, queue entries, download maps), adds a tombstone and a gPodder delta. Imported media gets neither. |
| `withUnsubscribeTombstone`, `mergeSyncTombstones`, `pruneDownloadMaps`, `reorderPlaylistsByIds` | Functional updates the store runs inside `set`, so it never writes arrays captured before an await. |

### Client (`pearSyncClient.ts`)

`export const pearSyncClient = new PearSyncClient()`. Methods: `setListeners({ onStatus, onRemoteSnapshot })`, `getState()`, `start({ syncKey, deviceId, snapshot })`, `pushSnapshot(snapshot)`, `requestSync()`, `stop()`. Status values (`PearSwarmStatus`): `disconnected`, `connecting`, `searching`, `connected`, `unavailable`.

The client starts the worklet with `require('expo-bare-kit/workers/workers/pear-sync')`, so Expo Go and tests do not crash when the native module is absent. IPC is newline-delimited JSON, buffered as bytes so a split UTF-8 sequence is never corrupted. Frames over 16 MB are dropped.

### Worklet (`workers/pear-sync.js`)

Bundled by the `expo-bare-kit` config plugin (`app.json`): JavaScriptCore on iOS, QuickJS on Android. `metro.config.js` wraps the config with `expo-bare-kit/metro`.

1. `deriveTopic(syncKey)` hashes `pine-p2p-sync-topic-v1:<key>` into a Hyperswarm topic. Devices with the same key find each other through the Hyperswarm DHT.
2. Each connection runs a `hello` / `auth` exchange. `computeDirectionalAuthProof` is a keyed BLAKE2b MAC over both device ids, both nonces and both Noise public keys. Peers without the key fail auth and are dropped.
3. Before auth a peer may send only frames up to 4 KB (`PRE_AUTH_MAX_FRAME_BYTES`) and must finish within 10 s (`AUTH_TIMEOUT_MS`). At most 16 incoming connections (`MAX_SERVER_CONNECTIONS`).
4. Authenticated peers exchange `snapshot` messages. The worklet forwards them to the app as `remote_snapshot`.
5. The latest local snapshots are appended to a Corestore core named `pine-sync-snapshots` in `Documents/pine_pear_store/`, capped at 25 (`MAX_STORED_SNAPSHOTS`).

UI-to-worklet commands: `start`, `push_snapshot`, `request_sync`, `stop`. Worklet-to-UI messages: `ready`, `status`, `remote_snapshot`, `error`.

### Store flow

- `createPearSyncGroup` generates a key, stores it with `SecureSecrets.setPearSyncKey`, sets `settings.pearSync.enabled` and `hasSyncKey`, and starts the client.
- `joinPearSyncGroup(keyOrLink)` parses the input and does the same with the given key.
- Mutations call `schedulePearSnapshotPush()` (900 ms debounce).
- `applyRemotePearSnapshot` runs `mergePearSnapshots`, subscribes or unsubscribes feeds, raises `peerSubscribedAt` where a peer re-subscribed later (`raisePeerSubscribedAt`: `raiseMembershipRowFirst` writes the bounded time (`boundedLearnedTime`) to `PineDatabase.patchPodcastPeerSubscribedAt` first and to the live record with `withPeerSubscribedAt` only after the write lands, so a failed write leaves both as they were and the next merge raises again; then `schedulePearSnapshotPush`, also for the raises saved before a failed one, so a third peer holding an older tombstone learns the newer time; `subscribedAt` stays), applies settings, episode states and playlists with the rules above, and saves merged tombstones. A tombstone unsubscribes a show only when it is newer than `membershipSubscribedAt`, read live in `unsubscribeFromPodcast` with no await before the removal. Merges are serialized on `pearMergeChain`.
- `leavePearSyncGroup` stops the client, deletes the local Pear store and deletes the key.

## gPodder / Nextcloud (`gpodderSync.ts`, `gpodderCredentials.ts`)

| Export | Behavior |
|---|---|
| `canonicalizeGPodderServerUrl(raw)` | Normalizes the server URL and adds `https://` when no scheme is given. Sync and connection tests refuse non-HTTPS URLs, so credentials never travel over HTTP. |
| `testGPodderConnection(config, password)` | Auth check. |
| `performGPodderSync(config, password, added, removed, pendingActions, options)` | Uploads subscription changes and episode actions, then downloads remote ones. Separate cursors and per-step success flags, so a failed upload is never marked synced. |
| `toGPodderPayload`, `buildGPodderStateAction`, `buildPlayedStateActions` | Restored Archive copies and local file URLs stay out of the queue. Spruce drops any such rows left by older versions before upload. Play actions coalesce per episode. Position fields go only with `play`, because gpodder.net drops other actions that carry them. Bulk marks use the same rules. |
| `parseGPodderTimestamp`, `formatGPodderTimestamp` | gPodder sends UTC times without a zone; they are read as UTC. |
| `selectLatestStateActions`, `applyRemoteActions` | Spruce ignores restored copies and local file URLs before matching or saving pending states. The newest remote `play` / `new` action per episode wins. Actions for episodes not fetched yet come back as `unmatched` and wait as pending states. |
| `pruneAcknowledgedActions` | Removes the exact rows accepted, permanently rejected or dropped locally. A newer row with the same id stays queued. |
| `planRemoteAdds` | Remote subscriptions to add, minus local unsubscribes still waiting to upload. |
| `gpodderAddSubscribedAt(account, nowMs)` | Where a remote add starts its "Newest only" backlog: `lastSyncedAt` for an incremental pull (`lastSubscriptionsTimestamp` and `lastSyncedAt` finite times above 0, `lastSyncedAt <= nowMs`), else undefined ("now"; the first pull is a library import). `applyGPodderRemoteAdds` reads it before the sync saves its cursors. `subscribeToFeed` takes it as `backlogAnchor` and applies `anchoredSubscribeTimes` (see [library.md](library.md)): membership stays at the subscribe time. The first automatic downloads still pick as a fresh subscribe (`selectInitialSubscribeDownloads`), so the anchor never widens them. |
| `GPodderPendingAdd`, `planAnchoredRemoteAdds(pendingAdds, pulledAdds, removed, localRemoved, currentAnchor)`, `withBacklogAnchors(planned, pendingAdds, currentAnchor)` | `planRemoteAdds` with each planned add's backlog anchor: a retry keeps the anchor stored with it; a new add, a retry that a local unsubscribe cancelled and then pulled again, or an entry in the URL-only format, takes the current one. An add tried with no anchor (an import) stores its try time, so a retry starts there. |
| `serializeGPodderPendingAdds`, `parseGPodderPendingAdds` | The `gpodder_pending_adds` value: `{ identity, urls, anchors }`. `urls` stays a plain list, so older builds still read it; the URL-only format they wrote parses with no anchors. |
| `createSingleFlight` | `syncWithGPodder` joins a run already in flight instead of starting a second one. |
| `bindGPodderSecret`, `unlockGPodderSecret`, `resolveGPodderCredential`, `isSameGPodderIdentity` | A stored password is bound to the server and user it was saved for. Changing either never sends the old password to another server; the stale secret is deleted. |
| Types | `GPodderSubscriptionDelta`, `GPodderRemoteEpisodeAction`, `GPodderSyncResult` |

Endpoints: gPodder `/api/2/auth/<user>/login.json`, `/api/2/subscriptions/<user>/<device>.json`, `/api/2/episodes/<user>.json`. Nextcloud uses `<root>/index.php/apps/gpoddersync` with `/subscription_change/create` and `/episode_action/create`. `serverType` is `'gpodder' | 'nextcloud'`.

The store keeps an outbox in SQLite (`sync_actions`, `subscription_deltas`) and calls `syncWithGPodder` from Settings and on app foreground when `settings.gpodder.enabled` and `hasPassword` are set.

## Pending episode states (`pendingEpisodeStates.ts`, pure)

States that arrive before their episode exists locally: restored backup states for feeds that failed or no longer list the episode, and gPodder actions for episodes not fetched yet. They are stored in the `pending_episode_states` table (schema v5) and applied when a refresh or subscribe inserts the episode. Cloud backup snapshots keep them, so a rewrite never drops them.

`episodeStateKey`, `partitionEpisodeStates`, `normalizeRestoredStates`, `applyRestoredState`, `pendingFromRestoreStates`, `pendingFromGPodderActions`, `movePendingStatesToFeed` (a feed URL change keeps them), `statesOfSkippedShows` (a restore's states of shows skipped for a reused address go to the moved show, or are dropped), `feedUrlsOfRestoredShows` and `skippedShowStatesTarget` (where those states go; a malformed backup show is left out, never thrown on), `prunePendingStates`, `pendingRestoreStates`, `resolvePendingStates`. Limits: restore states 180 days (`PENDING_RESTORE_MAX_AGE_MS`), gPodder states 30 days and 2000 rows (`PENDING_GPODDER_MAX_AGE_MS`, `MAX_PENDING_GPODDER_ROWS`).

## Full JSON backup

`serializePineBackup(settings, podcasts, episodes, playlists)` and `parsePineBackup(json)` produce and validate `PineBackupPayload` (`schemaVersion: 1`); `summarizePineBackup` feeds the restore confirmation. `parsePineBackup` validates the whole payload before the store changes anything. `backupValidation.ts` (`normalizeBackupSettings`, `normalizeBackupPodcast`, `normalizeBackupPlaylist`, `normalizeBackupEpisodeState`) normalizes every record against the app defaults, so a partial or hand-edited backup cannot stop a restore half way or store a wrong-typed setting. Store actions: `exportFullBackupJson`, `importFullBackupJson`. Secrets are never included. Text Size (`GlobalSettings.textSizes`) travels with the other settings in both backups and is snapped to valid steps on restore (`normalizeTextSizes`); Pear snapshots carry no global settings, so it never reaches another device (ADR-053). As in the cloud backup, episode states carry their revision (`updatedAt`). `parsePineBackup` keeps it only when it is a finite time above 0 and at most one day past now; otherwise, and for an older export without it, the restore uses the restore time. Restored states still waiting for their episode are exported by `pendingRestoreStates` with that given revision when their own is missing (JSON and cloud). Both exports write shows through `backupPodcastRecord` (`backupValidation.ts`): a normalized feed URL, no password flag, and no local-only `awaitingFirstEpisodes`. Imported media never go into a backup or come out of one: both exports leave out live and pending states at `IMPORTED_MEDIA_FEED_URL` (`isImportedMediaFeedUrl` in `formatters.ts`), and `normalizeRestoredStates` drops them, so a restore neither applies them nor keeps them pending.

## Edge cases

- Pear needs both devices online at the same time. There is no relay or mailbox.
- Pear uses wall-clock revisions. A device with a wrong clock can win or lose merges it should not.
- Episodes are matched across devices by normalized feed URL plus GUID, not by local ids.
- More than 2500 touched episode records: only the newest revisions sync.
- A Pear peer's later re-subscribe raises `peerSubscribedAt` only, so it never moves this device's "Newest only" line (see [library.md](library.md)). Lines that peers moved before schema v7 are not repaired.
- A show added by an incremental gPodder pull starts its backlog at the previous gPodder sync when every episode is dated and one is from before then; otherwise, and for the first pull, at the subscribe time. Its membership time is the subscribe time, so a Pear tombstone dated after the previous gPodder sync cannot remove it. A retried add keeps its first anchor.
- gPodder and Pear subscription changes share no clock. A stale gPodder add can subscribe again to a show unsubscribed through Pear, and a stale gPodder remove can remove a newer subscription. This is unchanged by ADR-040 (see [../roadmap.md](../roadmap.md)).
- JSON and cloud backups share one episode filter (`hasUserEpisodeState` in `pearSyncModel.ts`), so both keep an explicit Mark Unplayed.
- Backup exports (JSON and cloud) carry `peerSubscribedAt`. A restore keeps it when it is finite, above 0, at least `subscribedAt`, and at most one day past the restore (`restoredPeerSubscribedAt` in `backupValidation.ts`, used by `normalizeBackupPodcast`, `restoredShowAnchors` and the cloud restore's fallback record for a feed that cannot be fetched); otherwise it drops it.
- Restore is an authoritative replace and stamps restored states as newest, so they spread to Pear peers (E17, open decision).
- A restore skips a show whose feed address a moved show in the library still holds the id of (`isReusedFeedAddressError`): it writes neither the fetched show nor the backup record, and the summary counts it (`podcastsSkipped`). Its episode states go to the moved show (the refusal's `movedShowFeedUrl`) only when the backup record is that show from before its move (the id the record lists is the refusal's `movedShowId`; a JSON record without an id lists none, `listedPodcastIds`, as the parser's filled-in id names the show at that address now), and the backup lists no show at the moved show's address (`feedUrlsOfRestoredShows`, `skippedShowStatesTarget`). Otherwise the skipped show is another show (one that moved to the old address on its own device, or reused it), and its states are dropped; a state the backup also lists for that episode at the moved show's address wins, and with no known address they are dropped, so none waits under the old address (`statesOfSkippedShows`). Restored playlists keep the id (see the roadmap). A gPodder remote add refused the same way is dropped, not retried.
- `leavePearSyncGroup` deletes the local Corestore data; peers keep theirs.

## Tests

- `src/engine/__tests__/sync.test.ts`: sync revisions (E01, E14; a queue-only touch stays out of the snapshot), Pear apply (E03 to E05, E11, E13; the membership and backlog-line split), live playback position (E06), gPodder apply and payload (E07 to E10, E12, E15, E21, E23; the remote-add backlog anchor, its membership time and its pending format), gPodder credentials (UI-01), backup and restore (E02, E16, E19, E25, UI-06), unsubscribe (E43, E88), feed parsing, bounded fetch, schema v6 and v7 on `node:sqlite`.
- `src/engine/__tests__/engine.test.ts`: "Pear / Holepunch Zero-Server P2P Sync CRDT Model" and the backup and gPodder URL cases.
- `pearSyncClient.ts` and `workers/pear-sync.js` have no automated tests.
