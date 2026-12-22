import type { Chapter } from '../../models/types';
import { parseDurationToMs } from '../utils/formatters';

export function extractChaptersFromShowNotes(
  plainText: string,
  maxDurationMs?: number
): Chapter[] {
  if (!plainText) return [];
  const lines = plainText.split('\n');
  const chapters: Chapter[] = [];
  const linePattern =
    /^\s*[\[(]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]?\s*(?:[-–—:|•]\s*|\s+)(.{2,140})$/;

  for (const line of lines) {
    const match = line.match(linePattern);
    if (!match) continue;
    const startMs = parseDurationToMs(match[1]);
    if (maxDurationMs && maxDurationMs > 0 && startMs > maxDurationMs) continue;
    const title = match[2].trim();
    if (!title || /^https?:\/\//i.test(title)) continue;
    chapters.push({
      id: `note_${chapters.length}_${startMs}`,
      startMs,
      title,
    });
  }

  if (chapters.length < 2) return [];
  return sortAndFinalizeChapters(chapters);
}

export function sortAndFinalizeChapters(chapters: Chapter[]): Chapter[] {
  const sorted = [...chapters].sort((a, b) => a.startMs - b.startMs);
  const deduped: Chapter[] = [];
  for (const ch of sorted) {
    if (deduped.length === 0 || deduped[deduped.length - 1].startMs !== ch.startMs) {
      deduped.push(ch);
    }
  }
  for (let i = 0; i < deduped.length - 1; i++) {
    if (!deduped[i].endMs) {
      deduped[i].endMs = deduped[i + 1].startMs;
    }
  }
  return deduped;
}
