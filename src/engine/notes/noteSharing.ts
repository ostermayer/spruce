/**
 * What a note may carry when it leaves the device (Obsidian export, Markdown share,
 * clip quote share). Private feed and enclosure URLs hold subscriber tokens, so they
 * are never written into shared text.
 */

import {
  BookmarkLike,
  EpisodeNote,
  formatTimestampSec,
  generateObsidianMarkdown,
  isPrivateNoteSource,
  NoteAudioClip,
  PersonalNote,
} from './notesModel';
import { withPersonalSection } from './personalNotes';

/**
 * Markdown for export. Reuses the stored copy only when it is safe; notes with private
 * URLs are regenerated because copies saved by older versions still contain the URLs.
 * Prepends `## My Notes` when a personal note exists for the episode.
 */
export function resolveExportMarkdown(
  note: EpisodeNote,
  bookmarks?: BookmarkLike[],
  personal?: PersonalNote | null
): string {
  const stored = note.notesMarkdown?.trim() ? note.notesMarkdown : '';
  const needsFresh = (bookmarks && bookmarks.length > 0) || !stored || isPrivateNoteSource(note);
  const base = needsFresh ? generateObsidianMarkdown(note, bookmarks) : stored;
  return withPersonalSection(base, personal);
}

/** Text for sharing a clip as a quote. The audio link is added only for public episodes. */
export function buildClipQuoteShareMessage(
  note: Pick<EpisodeNote, 'podcastTitle' | 'episodeTitle' | 'mediaUrl'>,
  clip: NoteAudioClip,
  options: { includeAudioUrl: boolean }
): string {
  const range = `${formatTimestampSec(clip.startSec)}–${formatTimestampSec(clip.endSec)}`;
  const lines = [
    `${note.podcastTitle} — ${note.episodeTitle}`,
    `Clip [${range}]${clip.title ? `: ${clip.title}` : ''}`,
    clip.quote ? `\n“${clip.quote}”` : '',
    options.includeAudioUrl && note.mediaUrl ? `\nAudio: ${note.mediaUrl}` : '',
  ];
  return lines.filter(Boolean).join('\n');
}
