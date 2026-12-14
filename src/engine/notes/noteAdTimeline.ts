/**
 * The parts of a note's ad timeline beyond its confirmed ads: the length the server measured on
 * the note's cut, and the note's possible ads. They live in the note's own `episode_notes` row,
 * so the one write that saves the note saves them too: a lost ad-cache write after it cannot
 * leave a transcript sponsor read without the possible ad that keeps it on the manual button.
 *
 * They count only while their stamp (`ad_timeline_updated_at`) equals the row's `updated_at`:
 * 1.0.2, after a downgrade, rewrites the row and its `updated_at` without seeing them.
 */

import { EpisodeNote, normalizeAdSegments } from './notesModel';

/** The `episode_notes` columns the ad timeline is read from. */
export interface AdTimelineColumns {
  updated_at: number;
  measured_duration_sec?: number | null;
  ad_timeline_updated_at?: number | null;
  possible_ad_segments_json?: string | null;
}

type AdTimeline = Pick<EpisodeNote, 'measuredDurationSec' | 'possibleAdSegments'>;

function isPositiveLength(length: number | null | undefined): length is number {
  return typeof length === 'number' && Number.isFinite(length) && length > 0;
}

function parsedJsonOrNull(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** The row's measured length and possible ads, while they still belong to its ad times. */
export function adTimelineFromRow(row: AdTimelineColumns): AdTimeline {
  if (row.ad_timeline_updated_at !== row.updated_at) return {};
  // Bounded by the server's cut when saved; the feed's length may be shorter.
  const possible = normalizeAdSegments(parsedJsonOrNull(row.possible_ad_segments_json));
  return {
    ...(isPositiveLength(row.measured_duration_sec) ? { measuredDurationSec: row.measured_duration_sec } : {}),
    ...(possible.length > 0 ? { possibleAdSegments: possible } : {}),
  };
}

/**
 * `measured_duration_sec`, `ad_timeline_updated_at` and `possible_ad_segments_json` for the
 * note's row. Always stamped: an empty or unknown value is as much this write's as a known one.
 */
export function adTimelineParams(note: EpisodeNote): [number | null, number, string] {
  const length = note.measuredDurationSec;
  return [isPositiveLength(length) ? length : null, note.updatedAt, JSON.stringify(note.possibleAdSegments ?? [])];
}
