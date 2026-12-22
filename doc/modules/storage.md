# Module: storage

Files: `src/engine/storage/database.ts`, `secureSecrets.ts`, `cloudBackup.ts`, `cloudBackupModel.ts`, `legacyUnlockCleanup.ts`.
Native config: `plugins/withCloudBackup.js` (see [native-modules.md](native-modules.md)).
UI: `src/app/settings/backup.tsx` (More > iCloud Backup / Google Backup).

## Purpose

Persist the podcast library in SQLite, keep secrets in the OS keychain, and write a small JSON snapshot that the OS backs up for lost-phone recovery. Notes have their own database; see [notes.md](notes.md).

## `PineDatabase` (`database.ts`)

`expo-sqlite` database `pine_podcasts.db`, `SCHEMA_VERSION = 12`, WAL mode, foreign keys on.

Tables: `podcasts`, `episodes` (FK to `podcasts` with `ON DELETE CASCADE`), `playlists`, `kv_store`, `sync_actions`, `subscription_deltas`, `listening_stats`, `diagnostic_logs`, `pending_episode_states` (v5).
`kv_store` keys: `global_settings`, `playback_session` (`lastEpisodeId`, `lastQueueIds`, `lastPlaylistId`, `queueEdits`), `sync_tombstones`, `gpodder_pending_adds` (`{ identity, urls, anchors }`; older builds wrote only `identity` and `urls`).

| Method | Purpose |
|---|---|
| `loadAll()` | Reads everything for `initialize()`: podcasts, episodes, playlists, settings, stats, sync actions, subscription deltas, tombstones, logs, last session. Seeds built-in playlists. |
| `upsertPodcast(podcast)` | `INSERT ... ON CONFLICT(id) DO UPDATE`. It never uses `INSERT OR REPLACE`, because a replace deletes the row and cascades to its episodes. `not_subscribed`, `subscribed_at`, `peer_subscribed_at` and `awaiting_first_episodes` are written only with a new row. |
| `patchPodcastSubscribed(id, subscribedAt)` | After Add fetches a hidden show, clear `not_subscribed` and set the subscription time. Existing shows default to subscribed in schema 11. |
| `deletePodcast(id)`, `deleteEpisode(id)` | Deletes. Deleting a podcast cascades to its episodes. |
| `upsertEpisode`, `upsertEpisodesBatch`, `upsertRefreshedEpisodesBatch` | Episode writes. The refresh batch is used by `refreshPodcast`. With `{ firstStoreOf: podcastId }` both batches clear that show's `awaiting_first_episodes` in the same transaction, also with no episodes: the fetch succeeded. |
| `updateEpisodePlaybackPosition`, `updateEpisodeStarred`, `updateEpisodeBookmarks`, `updateEpisodeChapters`, `updateEpisodeDownloadState`, `clearDownloadsBatch` | Narrow updates, so frequent writes do not rewrite whole rows. |
| `markEpisodeListenerTouched(episodeId, touchedAt)` | Sets `listener_touched_at` (queuing or starting playback, v6). Leaves `updated_at`, the sync revision, alone. |
| `upsertPlaylist`, `deletePlaylist` | Playlists. |
| `saveSettings`, `savePlaybackSession`, `saveSyncTombstones` | `kv_store` writes. |
| `upsertStat`, `recordSubscriptionDelta`, `clearSubscriptionDeltas`, `enqueueSyncAction`, `markSyncActionsSynced`, `addLog`, `clearLogs` | Stats, sync outbox, diagnostics. |
| `patchPodcastArtwork`, `patchPodcastValueBlock`, `patchPodcastFeedUrl`, `updateEpisodeUserStatesBatch` | Narrow podcast patches and batched user-state writes. Bulk played and lock changes and Pear apply update only listener fields, preserving newer chapters and feed metadata even before the live store finishes merging a refresh. |
| `patchPodcastPeerSubscribedAt(podcastId, at)` | Raises `peer_subscribed_at` (`MAX` of stored and new, v7) when a Pear peer re-subscribed later. `subscribed_at`, the backlog line, stays. |
| `loadPodcastFeedUrl(podcastId)` | The feed URL saved for a podcast id, or null. `subscribeToFeed` reads it before it writes a new show (`isReusedFeedAddress`). |
| `loadPendingEpisodeStates`, `upsertPendingEpisodeStates`, `deletePendingEpisodeStates` | States waiting for their episode (see [sync.md](sync.md)). |
| `loadGPodderPendingAdds`, `saveGPodderPendingAdds` | gPodder subscriptions that failed to add, per server identity, each with its backlog anchor (`GPodderPendingAdd`, see [sync.md](sync.md)). |

Internals:

- `runSerialized(fn)` chains every write on one promise (`writeChain`), so concurrent refreshes and position ticks never interleave transactions.
- `getDb()` opens the database once, runs `runMigrations`, and calls `excludePodcastDatabaseFromICloudBackup()` from `modules/pine-system-volume`. A failed open is not cached, so the next call retries.
- `runMigrations` reads `PRAGMA user_version`. Version 0 creates schema v4 directly, then runs v5 through v12. Older versions add columns with `ALTER TABLE` (v2: refresh scheduling and sync columns, v3: artwork time and alternate enclosure, v4: `value_json`). Duplicate-column errors are ignored.
- v5 (`migrateToSyncRevisions`): revision 0 now means "never edited by the user". Older builds stamped the insert time as the sync revision, so a fresh device's untouched rows beat real edits from peers. The migration sets `updated_at = 0` on untouched episodes (no play, position, star or bookmark, revision within the insert window), on podcasts whose revision equals `subscribed_at`, and on unedited built-in playlists. It also creates `pending_episode_states`. The "Newest only" rule reads `updatedAt > 0` as a listener touch (see [library.md](library.md)).
- v6: `episodes.listener_touched_at INTEGER NOT NULL DEFAULT 0`, a local-only touch (queuing or starting playback) kept apart from the sync revision. v7: `podcasts.peer_subscribed_at INTEGER NOT NULL DEFAULT 0`, a membership time later than `subscribed_at` (the backlog line): a Pear peer's re-subscribe, or the subscribe time of a gPodder add whose backlog starts earlier; and `podcasts.awaiting_first_episodes INTEGER NOT NULL DEFAULT 0`, set on a row saved without its episodes (local only). v8: `episodes.content_links_json`. v10: `episodes.chapters_source_json` (embedded audio chapter provenance). All are added with `tryAlter`, so a step cut short before its `user_version` write runs again cleanly; existing rows read 0/null. No episode upsert lists `listener_touched_at`, so a new episode row starts at 0. `upsertPodcast` sets `peer_subscribed_at` only in its insert, so `ON CONFLICT DO UPDATE` never moves it. See ADR-040.
- v11 (ADR-054): `podcasts.not_subscribed INTEGER NOT NULL DEFAULT 0` for local-only shows saved from a preview before Add.
- v12 (ADR-057): drops and widens `idx_episodes_podcast_pub` to `(podcast_id, pub_date DESC, added_at DESC)` and adds `idx_episodes_pub_added ON episodes(pub_date DESC, added_at DESC)`, `idx_pending_episode_states_feed_url ON pending_episode_states(feed_url)`, `idx_sync_actions_synced_ts ON sync_actions(synced, timestamp ASC)`, and `idx_diagnostic_logs_ts ON diagnostic_logs(timestamp DESC)`. `mapEpisodeRow` fast-paths `'[]'` for `chapters_json` and `bookmarks_json` using shared frozen empty arrays to skip ~80,000 `JSON.parse('[]')` calls on cold start.

## `SecureSecrets` (`secureSecrets.ts`)

`expo-secure-store` wrapper. Keys get the prefix `pine_sec_`. Every item uses `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, so secrets never move to another device.

| Method | Key |
|---|---|
| `setPodcastPassword(id, pw)`, `getPodcastPassword(id)`, `deletePodcastPassword(id)` | `pine_sec_pod_pwd_<podcastId>` |
| `setPearSyncKey`, `getPearSyncKey` | Pear 64-hex sync key |
| `setGPodderPassword`, `getGPodderPassword` | gPodder / Nextcloud password |
| `setPodcastIndexCredentials`, `getPodcastIndexCredentials` | `pine_sec_podcast_index_key`, `pine_sec_podcast_index_secret`. Settings no longer has a field for a user key; the store still reads stored credentials. |
| `deleteKey(sanitizedKey)` | Removes one item |

Secrets never enter SQLite, OPML, JSON backups, cloud backup snapshots or Pear snapshots. `GlobalSettings` stores only flags such as `hasPassword` and `hasSyncKey`.

## Cloud backup (`cloudBackupModel.ts`, `cloudBackup.ts`)

Purpose: automatic lost-phone recovery through the OS backup (iCloud Device Backup on iOS, Android Auto Backup). It is not live sync; Pear does live sync.

`cloudBackupModel.ts` (pure):

| Export | Behavior |
|---|---|
| `CLOUD_BACKUP_FILENAME` | `'pine_cloud_backup.json'` |
| `CLOUD_BACKUP_READ_ORDER`, `pickFirstValidSnapshot(candidates)` | Read order after an interrupted write: the main file, then `.bak` (the previous snapshot), then `.tmp` (a fully written new one never moved in). The first one that parses wins. |
| `CloudBackupSnapshot`, `CloudBackupEpisodeState` | Snapshot shape: `schemaVersion: 1`, `deviceId`, `categories`, optional `settings`, `podcasts`, `playlists`, `episodeStates` (each with an optional `updatedAt`), `notesCreditKey`. Snapshots written before ADR-021 may also hold `unlockReceipt`; it is ignored. |
| `isAnyCloudBackupEnabled(config)` | True when any of the four toggles is on. |
| `buildCloudBackupSnapshot(params)` | Includes only the enabled categories (`settings`, `episodes`, `podcasts`, `playlists`). Clears `pearSync.enabled`, `hasSyncKey` and `gpodder.hasPassword`. Drops imported media. Keeps only episodes with progress, played state, a star or bookmarks, plus pending episode states whose episode is not in the library yet. Validates the credit key against `/^pine_[A-Za-z0-9_-]{16,128}$/`. |
| `shouldAdoptRestoredCreditKey({ restoredKey, localKey, localLiveBalanceMicros })` | A restored credit key replaces the local one only when the local key is missing or its live balance was checked and is zero. A cached zero never counts. |
| `serializeCloudBackupSnapshot`, `parseCloudBackupSnapshot` | JSON round trip with validation. |
| `shouldAutoRestoreCloudBackup({ snapshot, localDeviceId, localPodcastCount, localCustomPlaylistCount })` | True only on a different device with no local podcasts and no custom playlists, when the snapshot has something to restore. |
| `shouldScheduleCloudBackupForSettingsChange(prev, next, patch)` | True only when a `GlobalSettings` patch changes user settings carried in Cloud Backup, skipping pure sync timestamps/cursors (`gpodder`/`pearSync` `lastSyncedAt` & cursors), stripped secret flags, and no-op writes. |

`cloudBackup.ts` (runtime): `writeCloudBackupSnapshot(params)` writes `Documents/pine_cloud_backup.json` through a `.tmp` file and keeps the old file as `.bak` until the new one is in place, so a kill at any step leaves a readable copy. When every toggle is off it deletes the file and both fallback copies (E20, open decision: delete for privacy or keep for recovery). `readCloudBackupSnapshot()` stops after the first valid snapshot in `CLOUD_BACKUP_READ_ORDER` (avoiding eager `.bak`/`.tmp` reads when primary parses cleanly while still validating the primary snapshot so truncated/corrupt files fall through to `.bak`/`.tmp` and self-repair on startup); `getCloudBackupSnapshotInfo()`, `getCloudBackupProviderLabel()` ("iCloud Backup" / "Google Backup"), `getCloudDriveLabel()`.

Store integration: `scheduleCloudBackupSnapshot()` debounces writes by 1.5 s. `setCloudBackupCategoryEnabled`, `runCloudBackupNow`, `restoreFromCloudBackupSnapshot` and `restoreFromOsCloudBackup` are store actions. The snapshot also carries the Notes credit key. When every toggle is off, `writeCloudBackupSnapshot` deletes the file; the credit key then survives only through its fallback file `pine_notes_credit_key_v1.json`.

Backup scope (from `plugins/withCloudBackup.js`):

| Data | Backed up |
|---|---|
| `pine_cloud_backup.json` | Yes |
| `SQLite/pine_notes.db*`, `pine_notes/` | Yes |
| `pine_notes_credit_key_v1.json` | Yes |
| `SQLite/pine_podcasts.db*` | No (the snapshot toggles decide what library data is saved) |
| `pine_media/`, `pine_pear_store/` | No |
| SecureStore | No |

## Edge cases

- The podcasts database is excluded twice on iOS. At launch, before SQLite opens, the `withCloudBackup` AppDelegate helper (`configureICloudBackupExclusions`) creates zero-length placeholders for `pine_podcasts.db`, `-wal` and `-shm` (never truncating an existing file) and sets the exclusion on them. SQLite treats a zero-length file as empty and writes into it in place, so the flag carries over to the real database from the first launch. SQLite recreates `-wal` and `-shm` when it reopens the database, so `excludePodcastDatabaseFromICloudBackup()` flags them again after every open. Only the podcasts database is excluded: `SQLite/pine_notes.db*` and `pine_cloud_backup.json` stay in the backup.
- A snapshot made by the same install (`deviceId` match) never auto-restores.
- A show that a cloud backup restore adds keeps the snapshot's `subscribedAt` when the snapshot has it, so the "Newest only" backlog line survives a restore. Older snapshots without it start the backlog at the restore time when the feed loads. When the feed cannot be fetched, the show is saved from the snapshot record as it is. A snapshot record keeps a missing `subscribedAt` missing, and `subscribed_at` is `NOT NULL`, so that offline fallback cannot save such a show: it is not restored. A full JSON restore differs: its parser fills a missing `subscribedAt` with 0 (`normalizeBackupPodcast`), so the fallback saves the show with no backlog line, and every unplayed episode counts. A show already subscribed keeps its own `subscribedAt`.
- `restoreFromCloudBackupSnapshot` sets `cloudBackupRestoreInFlight` so the restore does not trigger a new snapshot write mid-restore.
- Android Auto Backup has a 25 MB quota. Media and the Pear store are excluded to stay under it.
- Snapshots written before ADR-021 may carry `unlockReceipt`. Parse keeps every other field and ignores it; a snapshot whose only content was the receipt does not auto-restore. At each launch `removeLegacyUnlockReceipt()` (`legacyUnlockCleanup.ts`) deletes the old SecureStore key `pine_zapstore_unlock_receipt_v1` and `Documents/pine_zapstore_unlock_receipt_v1.json`, ignoring every error.

## Tests

`src/engine/__tests__/engine.test.ts` ("Podcast Index API Client, Multi-Source Directory, Dual Audio/Video RSS & Cloud Backup"): `buildCloudBackupSnapshot`, `serializeCloudBackupSnapshot`, `parseCloudBackupSnapshot`, `shouldAutoRestoreCloudBackup`, and an old snapshot that still holds `unlockReceipt`. `src/engine/__tests__/sync.test.ts` ("Backup and restore"): pending states in snapshots and JSON exports (E02), restore normalization (E16), the restore summary (UI-06), the torn-file read order (E19), credit key adoption (E25). `secureSecrets.ts`, `cloudBackup.ts` and `legacyUnlockCleanup.ts` import Expo modules and have no automated tests. `sync.test.ts` runs `database.ts` on `node:sqlite` with a stubbed `expo-sqlite`: the battery audit (WAL, refresh diff-skip, log prune, kv metadata) and schema v6 and v7 (a v5 database upgraded in place, a step cut short run again, both columns kept by every upsert and user-state write, the peer time stored only with a new row, pending gPodder adds with anchors and in the URL-only format).
