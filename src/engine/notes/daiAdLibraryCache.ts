/**
 * Expo `Paths.cache/dai-ads/` LRU cache for `dai-ads-v1` buckets (Tier B, Revision 2 / ADR-051).
 *
 * Lives strictly under the OS cache directory (excluded from iCloud / Android backups) and is
 * bounded by file count and age so disk usage stays small (<= ~2 MiB).
 */

import { Directory, File, Paths } from 'expo-file-system';
import { DaiAdLibraryCacheStore } from './daiAdLibraryClient';

const DAI_ADS_CACHE_DIR = 'dai-ads';
const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_CACHE_FILES = 16;
const MAX_CACHE_AGE_MS = 30 * 24 * 60 * 60_000;

let tmpCounter = 0;

function getAdsDir(): Directory {
  const dir = new Directory(Paths.cache, DAI_ADS_CACHE_DIR);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

function fileNameFor(bucketId: string, sha256: string): string | null {
  if (!HEX64_RE.test(bucketId) || !HEX64_RE.test(sha256)) return null;
  return `${bucketId.slice(0, 16)}-${sha256}.spra`;
}

function sweepStaleBuckets(dir: Directory): void {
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

export function createExpoDaiAdLibraryCache(): DaiAdLibraryCacheStore {
  return {
    async read(bucketId, sha256) {
      const name = fileNameFor(bucketId, sha256);
      if (!name) return null;
      try {
        const dir = getAdsDir();
        const file = new File(dir, name);
        if (!file.exists) return null;
        return await file.bytes();
      } catch {
        return null;
      }
    },

    async write(bucketId, sha256, bytes) {
      const name = fileNameFor(bucketId, sha256);
      if (!name) return;
      const dir = getAdsDir();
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
      sweepStaleBuckets(dir);
    },

    async remove(bucketId, sha256) {
      const name = fileNameFor(bucketId, sha256);
      if (!name) return;
      try {
        const dir = new Directory(Paths.cache, DAI_ADS_CACHE_DIR);
        if (!dir.exists) return;
        const file = new File(dir, name);
        if (file.exists) file.delete();
      } catch {
        // ignore
      }
    },
  };
}
