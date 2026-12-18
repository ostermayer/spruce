/**
 * Expo `Paths.cache/dai-tracks/` temporary storage for `dai-track-v1` blobs (Revision 2 / ADR-051).
 *
 * Lives strictly under the OS cache directory (excluded from iCloud / Android backups). Files are
 * deleted immediately after durable v2 SQLite persistence, and a bounded sweep removes stale or
 * excess files left behind by interrupted runs.
 */

import { Directory, File, Paths } from 'expo-file-system';
import { DaiTrackCacheStore } from './daiTrackClient';

const DAI_TRACKS_CACHE_DIR = 'dai-tracks';
const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_CACHE_FILES = 20;
const MAX_CACHE_AGE_MS = 7 * 24 * 60 * 60_000;

let tmpCounter = 0;

function getTracksDir(): Directory {
  const dir = new Directory(Paths.cache, DAI_TRACKS_CACHE_DIR);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

function fileNameFor(episodeKey: string, sha256: string): string | null {
  if (!HEX64_RE.test(episodeKey) || !HEX64_RE.test(sha256)) return null;
  return `${episodeKey.slice(0, 16)}-${sha256}.sprt`;
}

function sweepStaleTracks(dir: Directory): void {
  try {
    const entries = dir.list().filter((entry): entry is File => entry instanceof File);
    const now = Date.now();
    const kept: { file: File; modified: number }[] = [];
    for (const file of entries) {
      if (file.name.startsWith('.')) {
        const mod = file.lastModified ?? 0;
        if (now - mod > 10 * 60_000) {
          try {
            file.delete();
          } catch {
            // ignore
          }
        }
        continue;
      }
      const mod = file.lastModified ?? 0;
      if (mod > 0 && now - mod > MAX_CACHE_AGE_MS) {
        try {
          file.delete();
        } catch {
          // ignore
        }
        continue;
      }
      kept.push({ file, modified: mod });
    }
    if (kept.length > MAX_CACHE_FILES) {
      kept.sort((a, b) => a.modified - b.modified);
      const excess = kept.length - MAX_CACHE_FILES;
      for (let i = 0; i < excess; i += 1) {
        try {
          kept[i].file.delete();
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Non-fatal cache sweep failure
  }
}

export function createExpoDaiTrackCache(): DaiTrackCacheStore {
  return {
    async read(episodeKey, sha256) {
      const name = fileNameFor(episodeKey, sha256);
      if (!name) return null;
      try {
        const dir = getTracksDir();
        const file = new File(dir, name);
        if (!file.exists) return null;
        return await file.bytes();
      } catch {
        return null;
      }
    },

    async write(episodeKey, sha256, bytes) {
      const name = fileNameFor(episodeKey, sha256);
      if (!name) return;
      const dir = getTracksDir();
      const target = new File(dir, name);
      const tmp = new File(dir, `.${sha256.slice(0, 12)}-${Date.now()}-${++tmpCounter}.tmp`);
      const tmpUri = tmp.uri;
      try {
        tmp.create({ overwrite: true });
        await tmp.write(bytes);
        await tmp.move(target, { overwrite: true });
      } finally {
        if (tmp.uri === tmpUri && tmp.uri !== target.uri) {
          try {
            if (tmp.exists) tmp.delete();
          } catch {
            // ignore
          }
        }
      }
      sweepStaleTracks(dir);
    },

    async remove(episodeKey, sha256) {
      const name = fileNameFor(episodeKey, sha256);
      if (!name) return;
      try {
        const dir = new Directory(Paths.cache, DAI_TRACKS_CACHE_DIR);
        if (!dir.exists) return;
        const file = new File(dir, name);
        if (file.exists) file.delete();
      } catch {
        // ignore
      }
    },
  };
}
