/**
 * Notes tab list rules: status counts, filter chips, and the AI search pill state.
 * Every note lands in exactly one chip, so chip counts always match their rows.
 */

import type { NoteStatus } from './notesModel';

export type NotesFilter = 'all' | 'ready' | 'processing' | 'failed';

export interface NotesStatusCounts {
  all: number;
  ready: number;
  /** Queued, processing, and waiting-for-credits notes (the "Processing" chip). */
  processing: number;
  failed: number;
  /** Subset of `processing` waiting for credits (the backfill queue). */
  pendingBackfill: number;
}

const FILTER_STATUSES: Record<Exclude<NotesFilter, 'all'>, readonly NoteStatus[]> = {
  ready: ['ready'],
  processing: ['queued', 'processing', 'pending_backfill'],
  failed: ['failed'],
};

export function countNotesByStatus(notes: readonly { status: NoteStatus }[]): NotesStatusCounts {
  const counts: NotesStatusCounts = {
    all: notes.length,
    ready: 0,
    processing: 0,
    failed: 0,
    pendingBackfill: 0,
  };
  for (const note of notes) {
    if (FILTER_STATUSES.ready.includes(note.status)) counts.ready++;
    else if (FILTER_STATUSES.failed.includes(note.status)) counts.failed++;
    else counts.processing++;
    if (note.status === 'pending_backfill') counts.pendingBackfill++;
  }
  return counts;
}

export function filterNotesByStatus<T extends { status: NoteStatus }>(
  notes: readonly T[],
  filter: NotesFilter
): T[] {
  if (filter === 'all') return [...notes];
  const allowed = FILTER_STATUSES[filter];
  return notes.filter((note) => allowed.includes(note.status));
}

export type AiSearchPillState = 'on' | 'needs_credits' | 'off';

export interface AiSearchPill {
  state: AiSearchPillState;
  label: string;
  accessibilityLabel: string;
}

export function describeAiSearchPill(aiEnabled: boolean, hasCredits: boolean): AiSearchPill {
  if (!aiEnabled) {
    return {
      state: 'off',
      label: 'Local',
      accessibilityLabel: 'AI search off. Turn on AI search',
    };
  }
  if (!hasCredits) {
    return {
      state: 'needs_credits',
      label: 'AI · needs credits',
      accessibilityLabel: 'AI search on but needs credits. Turn off AI search',
    };
  }
  return { state: 'on', label: 'AI', accessibilityLabel: 'AI search on. Turn off AI search' };
}
