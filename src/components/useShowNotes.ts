import { useMemo } from 'react';
import {
  activeShowNoteTimestampIndex,
  parseShowNotes,
  ShowNotesDocument,
  showNoteTimestamps,
} from '../engine/utils/showNotesDocument';

interface ShowNotesSource {
  descriptionHtml?: string;
  description?: string;
}

/**
 * An episode's parsed show notes and the timestamp to highlight. Parsing reruns only when the
 * notes change; the highlight follows `positionMs`. Pass null to highlight nothing.
 */
export function useShowNotes(
  episode: ShowNotesSource | undefined,
  maxDurationMs: number | undefined,
  positionMs: number | null
): { notes: ShowNotesDocument; activeTimestampIndex: number } {
  const html = episode?.descriptionHtml;
  const plain = episode?.description ?? '';
  const notes = useMemo(
    () => parseShowNotes(html, plain, maxDurationMs),
    [html, plain, maxDurationMs]
  );
  const timestamps = useMemo(() => showNoteTimestamps(notes), [notes]);
  const activeTimestampIndex = useMemo(
    () => (positionMs === null ? -1 : activeShowNoteTimestampIndex(timestamps, positionMs)),
    [timestamps, positionMs]
  );
  return { notes, activeTimestampIndex };
}
