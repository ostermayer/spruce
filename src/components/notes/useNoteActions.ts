import { useCallback, useRef, useState } from 'react';
import { Alert, Share } from 'react-native';
import { router } from 'expo-router';
import {
  EpisodeNote,
  exportAllNotesMarkdown,
  exportAudioClipMp3,
  findOwnLibraryEpisodeForNote,
  NoteAudioClip,
  NotesApiError,
  PersonalNote,
  playClipFromNote,
  playOrRedownloadFromNote,
  PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE,
  shareNoteMarkdownFile,
  sharePersonalNoteMarkdownFile,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { buildShareClipMessage } from '../../engine/notes/shareClipLink';
import { LibraryDocument } from '../../engine/notes/notesLibrary';
import { hapticImpact, hapticNotification } from '../../engine/utils/haptics';
import { confirmNotesCaptureCost } from '../confirmNotesCapture';

function describeNoteDeletion(note: EpisodeNote): string {
  if (note.status === 'ready') {
    return `Permanently remove the saved note, transcript, and .md file for "${note.episodeTitle}"?`;
  }
  if (note.status === 'queued' || note.status === 'processing') {
    return `Remove "${note.episodeTitle}" from your notes? Notes already being made are still charged.`;
  }
  return `Remove "${note.episodeTitle}" from your notes?`;
}

/** Shared note actions across Folders, Tree, Show detail, Processing, and Search views. */
export function useNoteActions(onNeedCredits: (suggestedUsd?: number) => void) {
  const retryNote = usePineNotesStore((s) => s.retryNote);
  const deleteNote = usePineNotesStore((s) => s.deleteNote);
  const savePersonalNote = usePineNotesStore((s) => s.savePersonalNote);

  const [exportingAll, setExportingAll] = useState(false);
  const [exportingClipKey, setExportingClipKey] = useState<string | null>(null);
  const retryingKeysRef = useRef<Set<string>>(new Set());

  const openNote = useCallback((note: EpisodeNote) => {
    router.push(`/note/${encodeURIComponent(note.id)}`);
  }, []);

  const openDocument = useCallback((doc: LibraryDocument) => {
    router.push(`/note/${encodeURIComponent(doc.note?.id ?? doc.episodeKey)}`);
  }, []);

  const shareNoteMarkdown = useCallback((note: EpisodeNote) => {
    shareNoteMarkdownFile(note).catch((err) =>
      Alert.alert('Export Error', err instanceof Error ? err.message : String(err))
    );
  }, []);

  const shareDocumentMarkdown = useCallback((doc: LibraryDocument) => {
    if (doc.note) {
      shareNoteMarkdownFile(doc.note).catch((err) =>
        Alert.alert('Export Error', err instanceof Error ? err.message : String(err))
      );
      return;
    }
    if (doc.personal) {
      sharePersonalNoteMarkdownFile(doc.personal).catch((err) =>
        Alert.alert('Export Error', err instanceof Error ? err.message : String(err))
      );
    }
  }, []);

  const confirmDeletePersonal = useCallback(
    (personal: PersonalNote, onDeleted?: () => void) => {
      Alert.alert(
        'Delete My Notes',
        `Remove your personal notes for "${personal.episodeTitle}"?`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Delete',
            style: 'destructive',
            onPress: () => {
              savePersonalNote({
                episodeKey: personal.episodeKey,
                markdown: '',
                podcastTitle: personal.podcastTitle,
                episodeTitle: personal.episodeTitle,
                feedUrl: personal.feedUrl,
                artworkUrl: personal.artworkUrl,
                publishedAt: personal.publishedAt,
                episodeId: personal.episodeId,
                podcastId: personal.podcastId,
              })
                .then(() => {
                  hapticNotification();
                  onDeleted?.();
                })
                .catch((err) =>
                  Alert.alert('Delete Failed', err instanceof Error ? err.message : String(err))
                );
            },
          },
        ]
      );
    },
    [savePersonalNote]
  );

  const confirmDeleteNote = useCallback(
    (note: EpisodeNote, onDeleted?: () => void, hasPersonalNotes = false) => {
      const detail = hasPersonalNotes
        ? `${describeNoteDeletion(note)} Your My Notes for this episode will be kept.`
        : describeNoteDeletion(note);
      Alert.alert('Delete Note', detail, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            deleteNote(note.episodeKey)
              .then(() => {
                hapticNotification();
                onDeleted?.();
              })
              .catch((err) =>
                Alert.alert('Delete Failed', err instanceof Error ? err.message : String(err))
              );
          },
        },
      ]);
    },
    [deleteNote]
  );

  const confirmDeleteDocument = useCallback(
    (doc: LibraryDocument, onDeleted?: () => void) => {
      if (doc.note) {
        confirmDeleteNote(doc.note, onDeleted, Boolean(doc.personal?.markdown.trim()));
      } else if (doc.personal) {
        confirmDeletePersonal(doc.personal, onDeleted);
      }
    },
    [confirmDeleteNote, confirmDeletePersonal]
  );

  const retryFailedNote = useCallback(
    (note: EpisodeNote) => {
      if (retryingKeysRef.current.has(note.episodeKey)) return;
      retryingKeysRef.current.add(note.episodeKey);
      const run = async () => {
        try {
          if (!(await confirmNotesCaptureCost(note))) return;
          await retryNote(note.episodeKey);
        } finally {
          retryingKeysRef.current.delete(note.episodeKey);
        }
      };
      run().catch((err) => {
        if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
          onNeedCredits(undefined);
        } else {
          Alert.alert('Retry Failed', err instanceof Error ? err.message : String(err));
        }
      });
    },
    [retryNote, onNeedCredits]
  );

  const exportAllMarkdown = useCallback(async (notes: EpisodeNote[], exportableCount?: number) => {
    const hasReady = notes.some((n) => n.status === 'ready');
    const hasPersonal = Object.values(usePineNotesStore.getState().personalNotes).some(
      (p) => p.markdown.trim().length > 0
    );
    const canExport =
      (typeof exportableCount === 'number' && exportableCount > 0) || hasReady || hasPersonal;
    if (!canExport) {
      Alert.alert(
        'Nothing to Export',
        'Write a personal note or capture at least one ready note first.'
      );
      return;
    }
    setExportingAll(true);
    try {
      const res = await exportAllNotesMarkdown(notes);
      hapticNotification();
      const summary =
        res.syncedFileCount > 0 && res.syncedFileCount === res.exportedCount
          ? `Saved ${res.syncedFileCount} individual .md file${
              res.syncedFileCount === 1 ? '' : 's'
            } and opened the share sheet.`
          : res.syncedFileCount > 0
            ? `Exported ${res.exportedCount} note${
                res.exportedCount === 1 ? '' : 's'
              } (${res.syncedFileCount} individual .md file${
                res.syncedFileCount === 1 ? '' : 's'
              } synced) and opened the share sheet.`
            : `Exported ${res.exportedCount} note${
                res.exportedCount === 1 ? '' : 's'
              } as Markdown and opened the share sheet.`;
      Alert.alert('Notes Ready to Share', summary);
    } catch (err) {
      Alert.alert(
        'Export Error',
        err instanceof Error ? err.message : 'Could not export Markdown files.'
      );
    } finally {
      setExportingAll(false);
    }
  }, []);

  const playOrRedownload = useCallback(
    async (note: EpisodeNote, mode: 'play' | 'download', startPositionSec?: number) => {
      try {
        const res = await playOrRedownloadFromNote(note, { mode, startPositionSec });
        if (res.action === 'played') {
          router.push('/player');
          return;
        }
        if (res.action === 'downloaded') {
          hapticNotification();
          Alert.alert('Download Started', `Redownloading "${note.episodeTitle}"…`);
          return;
        }
        if (res.action === 'already_downloaded') {
          Alert.alert('Already Downloaded', `"${note.episodeTitle}" is already on this device.`);
          return;
        }
        if (res.action === 'private_link_refused') {
          Alert.alert('Episode Unavailable', res.message || PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE);
          return;
        }
        if (res.action === 'needs_resubscribe') {
          Alert.alert(
            'Redownload Episode',
            res.message ||
              `Re-subscribe to "${note.podcastTitle}" to ${
                mode === 'download' ? 'redownload' : 'play'
              } this episode in Spruce?`,
            [
              { text: 'Cancel', style: 'cancel' },
              {
                text: mode === 'download' ? 'Re-Subscribe & Download' : 'Re-Subscribe & Play',
                onPress: async () => {
                  try {
                    const retry = await playOrRedownloadFromNote(note, {
                      mode,
                      startPositionSec,
                      allowResubscribe: true,
                    });
                    if (retry.action === 'played') router.push('/player');
                    else if (retry.action === 'downloaded') {
                      Alert.alert('Download Started', `Redownloading "${note.episodeTitle}"…`);
                    } else if (retry.action === 'already_downloaded') {
                      Alert.alert(
                        'Already Downloaded',
                        `"${note.episodeTitle}" is already on this device.`
                      );
                    } else if (retry.action === 'private_link_refused') {
                      Alert.alert(
                        'Episode Unavailable',
                        retry.message || PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE
                      );
                    }
                  } catch (innerErr) {
                    Alert.alert(
                      'Episode Unavailable',
                      innerErr instanceof Error ? innerErr.message : String(innerErr)
                    );
                  }
                },
              },
            ]
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (mode === 'download' && msg.toLowerCase().includes('wi-fi')) {
          Alert.alert('Wi-Fi Only Downloads', msg, [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Download Anyway',
              onPress: () => {
                playOrRedownloadFromNote(note, {
                  mode: 'download',
                  bypassWifiCheck: true,
                })
                  .then((retry) => {
                    if (retry.action === 'private_link_refused') {
                      Alert.alert(
                        'Episode Unavailable',
                        retry.message || PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE
                      );
                    }
                  })
                  .catch(() => {});
              },
            },
          ]);
          return;
        }
        Alert.alert('Action Failed', msg);
      }
    },
    []
  );

  const playClip = useCallback(async (note: EpisodeNote, clip: NoteAudioClip) => {
    try {
      const res = await playClipFromNote(note, clip.startSec, clip.endSec);
      if (res.action === 'played') {
        hapticImpact();
        router.push('/player');
        return;
      }
      if (res.action === 'private_link_refused') {
        Alert.alert('Clip Unavailable', res.message || PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE);
        return;
      }
      if (res.action === 'needs_resubscribe') {
        Alert.alert(
          'Play Audio Clip',
          res.message || `Re-subscribe to "${note.podcastTitle}" to play this audio clip in Spruce?`,
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Re-Subscribe & Play Clip',
              onPress: async () => {
                try {
                  const retry = await playClipFromNote(note, clip.startSec, clip.endSec, {
                    allowResubscribe: true,
                  });
                  if (retry.action === 'played') router.push('/player');
                  else if (retry.action === 'private_link_refused') {
                    Alert.alert(
                      'Clip Unavailable',
                      retry.message || PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE
                    );
                  }
                } catch (innerErr) {
                  Alert.alert(
                    'Clip Unavailable',
                    innerErr instanceof Error ? innerErr.message : String(innerErr)
                  );
                }
              },
            },
          ]
        );
      }
    } catch (err) {
      Alert.alert('Clip Playback Error', err instanceof Error ? err.message : String(err));
    }
  }, []);

  const shareClipMp3 = useCallback(
    async (note: EpisodeNote, clip: NoteAudioClip) => {
      const clipId = `${note.episodeKey}:${clip.startSec}-${clip.endSec}`;
      setExportingClipKey(clipId);
      try {
        await exportAudioClipMp3(note, clip);
        hapticNotification();
      } catch (err) {
        if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
          onNeedCredits(undefined);
        } else {
          Alert.alert(
            'Clip Export Error',
            err instanceof Error ? err.message : 'Could not export audio clip.'
          );
        }
      } finally {
        setExportingClipKey(null);
      }
    },
    [onNeedCredits]
  );

  const shareClipLink = useCallback(async (note: EpisodeNote, clip: NoteAudioClip) => {
    const state = usePineNotesStore.getState();
    const live = state.notesByKey[note.episodeKey] ?? note;
    const message = buildShareClipMessage({
      note: live,
      clip,
      ...findOwnLibraryEpisodeForNote(live),
      personal: state.personalNotes[live.episodeKey],
      personalNotesLoadFailed: state.personalNotesLoadFailed,
      isArchivedCopy: state.archivedEpisodes.some((item) => item.episodeKey === live.episodeKey),
    });
    if (!message) {
      Alert.alert('Share Link Unavailable', 'This clip cannot be shared as a public web link.');
      return;
    }
    try {
      await Share.share({ title: clip.title || note.episodeTitle, message });
      hapticNotification();
    } catch (err) {
      Alert.alert(
        'Share Error',
        err instanceof Error ? err.message : 'Could not open the share sheet.'
      );
    }
  }, []);

  return {
    openNote,
    openDocument,
    shareNoteMarkdown,
    shareDocumentMarkdown,
    confirmDeleteNote,
    confirmDeleteDocument,
    retryFailedNote,
    exportAllMarkdown,
    playOrRedownload,
    playClip,
    shareClipMp3,
    shareClipLink,
    exportingAll,
    exportingClipKey,
  };
}
