import { visibleEpisodeIds } from '../engine/library/hiddenShows';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Share } from 'react-native';
import { router } from 'expo-router';
import { PineTheme } from '../theme/theme';
import { IMPORTED_MEDIA_PODCAST_ID, usePineStore } from '../store/usePineStore';
import {
  ActionSheetItem,
  ActionSheetModal,
  findEpisodeById,
  findPodcastById,
} from './DowncastUI';
import { formatDurationCompact, formatRelativeDate } from '../engine/utils/formatters';
import { appendShareUrl, shareableEpisodeUrl } from '../engine/utils/shareUrls';
import { isArchivePlaybackEpisode } from '../engine/notes/archivePlayback';
import { openMyNotesForEpisode } from './notes/myNotesNavigation';
import { useInlineCover, alertOverPlayer } from './useInlineCover';
import { whileCoveringPlayer } from '../engine/playback/inlineCovers';
import {
  getBacklogIndex,
  isBacklogEpisode,
  nextPlayedForToggle,
} from '../engine/library/backlog';

interface EpisodeActionSheetProps {
  episodeId: string | null;
  visible: boolean;
  onClose: () => void;
  theme: PineTheme;
}

function EpisodeActionSheetBody({
  episodeId,
  onClose,
  onSchedulePlaylistPicker,
  theme,
}: {
  episodeId: string;
  onClose: () => void;
  onSchedulePlaylistPicker: (targetEpisodeId: string) => void;
  theme: PineTheme;
}) {
  const episode = usePineStore((s) => findEpisodeById(s.episodes, episodeId) ?? null);
  const isSilentStreamCache = usePineStore((s) =>
    Boolean(s.silentStreamCacheById[episodeId])
  );
  const podcast = usePineStore((s) => {
    const ep = findEpisodeById(s.episodes, episodeId);
    return ep ? findPodcastById(s.podcasts, ep.podcastId) : undefined;
  });
  const isBacklog = usePineStore((s) => {
    const ep = findEpisodeById(s.episodes, episodeId);
    return ep ? isBacklogEpisode(ep, getBacklogIndex(s.podcasts, s.episodes)) : false;
  });
  // The episode playing now has no place to move to: Play Next and Add to End would only
  // reorder the queue around it.
  const isCurrent = usePineStore((s) => s.playback.currentEpisodeId === episodeId);

  if (!episode) return null;

  const isImported = episode.podcastId === IMPORTED_MEDIA_PODCAST_ID;
  // An archived episode streamed for this session only never joins a saved playlist.
  const isSessionOnly = isArchivePlaybackEpisode(episode);
  // A backlog episode (older than the subscription) is added to Unplayed by the toggle.
  const marksPlayed = nextPlayedForToggle(episode, isBacklog);

  const items: ActionSheetItem[] = [
    {
      label: 'Play Now',
      icon: 'play-circle-outline',
      onPress: () => {
        usePineStore
          .getState()
          .playEpisode(episode.id, { warmVideoLookup: true })
          .catch((err) =>
            alertOverPlayer(
              'Playback Error',
              err instanceof Error ? err.message : String(err)
            )
          );
      },
    },
    ...(isCurrent
      ? []
      : [
          {
            label: 'Play Next',
            icon: 'play-skip-forward-outline' as const,
            onPress: () => usePineStore.getState().playNextInQueue(episode.id),
          },
          {
            label: 'Add to End of Queue',
            icon: 'list-outline' as const,
            onPress: () => usePineStore.getState().addToQueueEnd(episode.id),
          },
        ]),
    isImported
      ? {
          label: 'Delete Imported Media File',
          subtitle: 'Permanently deletes this local file from Spruce',
          icon: 'trash-outline',
          destructive: true,
          onPress: () => {
            alertOverPlayer(
              'Delete Imported Media',
              `Permanently remove "${episode.title}" from Spruce? Imported local files cannot be re-downloaded.`,
              [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete Permanently',
                  style: 'destructive',
                  onPress: () =>
                    usePineStore
                      .getState()
                      .deleteImportedEpisode(episode.id)
                      .catch(() => {}),
                },
              ]
            );
          },
        }
      : (episode.downloadStatus === 'downloading' && !isSilentStreamCache) ||
          episode.downloadStatus === 'queued'
        ? {
            label:
              episode.downloadStatus === 'queued'
                ? 'Remove from Download Queue'
                : 'Cancel Download',
            icon: 'close-circle-outline',
            destructive: true,
            onPress: () => usePineStore.getState().cancelDownload(episode.id),
          }
        : episode.downloadStatus === 'downloaded'
          ? {
              label: 'Delete Download',
              subtitle: 'Removes local media file to free storage',
              icon: 'trash-outline',
              destructive: true,
              onPress: () => {
                alertOverPlayer(
                  'Delete Download',
                  `Remove local media for "${episode.title}"?`,
                  [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Delete',
                      style: 'destructive',
                      onPress: () =>
                        usePineStore
                          .getState()
                          .deleteDownload(episode.id)
                          .catch((err) =>
                            alertOverPlayer(
                              'Cannot Delete',
                              err instanceof Error ? err.message : String(err)
                            )
                          ),
                    },
                  ]
                );
              },
            }
          : {
              label: 'Download Episode',
              icon: 'cloud-download-outline',
              onPress: () => {
                usePineStore
                  .getState()
                  .downloadEpisode(episode.id, { automatic: false })
                  .catch((err) => {
                    const msg = err instanceof Error ? err.message : String(err);
                    if (msg.toLowerCase().includes('wi-fi')) {
                      alertOverPlayer('Wi-Fi Only Downloads', msg, [
                        { text: 'Cancel', style: 'cancel' },
                        {
                          text: 'Download Anyway',
                          onPress: () =>
                            usePineStore
                              .getState()
                              .downloadEpisode(episode.id, {
                                bypassWifiCheck: true,
                                automatic: false,
                              })
                              .catch(() => {}),
                        },
                      ]);
                    } else {
                      alertOverPlayer('Download Error', msg);
                    }
                  });
              },
            },
    {
      label: marksPlayed ? 'Mark as Played' : 'Mark as Unplayed',
      icon: marksPlayed ? 'checkmark-circle-outline' : 'radio-button-off-outline',
      onPress: () => {
        usePineStore
          .getState()
          .toggleEpisodePlayed(episode.id)
          .catch(() => {});
      },
    },
    {
      label: episode.isStarred ? 'Remove Star' : 'Star / Keep Episode',
      subtitle: episode.isStarred
        ? undefined
        : 'Starred episodes are protected from auto-delete',
      icon: episode.isStarred ? 'star' : 'star-outline',
      onPress: () => {
        usePineStore
          .getState()
          .toggleEpisodeStarred(episode.id)
          .catch(() => {});
      },
    },
    ...(isSessionOnly
      ? []
      : [
          {
            label: 'Add to Manual Playlist',
            icon: 'add-circle-outline' as const,
            onPress: () => {
              const hasManual = usePineStore
                .getState()
                .playlists.some((p) => !p.isSmart);
              if (!hasManual) {
                alertOverPlayer(
                  'No Manual Playlists',
                  'Create a Manual Playlist in the Playlists tab first, or use Smart Playlists for automatic rules.'
                );
                return;
              }
              onSchedulePlaylistPicker(episode.id);
            },
          },
        ]),
    {
      label: 'My Notes',
      icon: 'create-outline',
      onPress: () => openMyNotesForEpisode(episode, podcast),
    },
    {
      label: 'Episode Details & Show Notes',
      icon: 'document-text-outline',
      onPress: () => router.push(`/episode/${encodeURIComponent(episode.id)}`),
    },
    {
      label: 'Share Episode',
      icon: 'share-outline',
      onPress: () => {
        // The share sheet covers the player: an inline video pauses until it closes.
        whileCoveringPlayer(() =>
          Share.share({
            title: episode.title,
            message: appendShareUrl(
              `${podcast?.title ? `${podcast.title}: ` : ''}${episode.title}`,
              shareableEpisodeUrl(episode, podcast)
            ),
          })
        ).catch(() => {});
      },
    },
  ];

  const subtitle = [
    podcast?.title,
    formatRelativeDate(episode.pubDate || episode.addedAt),
    episode.durationMs > 0 ? formatDurationCompact(episode.durationMs) : '',
  ]
    .filter(Boolean)
    .join(' • ');

  return (
    <ActionSheetModal
      visible
      title={episode.title}
      subtitle={subtitle}
      items={items}
      onClose={onClose}
      theme={theme}
    />
  );
}

function EpisodePlaylistPickerSheet({
  episodeId,
  onClose,
  theme,
}: {
  episodeId: string;
  onClose: () => void;
  theme: PineTheme;
}) {
  const playlists = usePineStore((s) => s.playlists);
  const podcasts = usePineStore(s => s.podcasts);
  const episodes = usePineStore(s => s.episodes);
  const visible = useMemo(() => visibleEpisodeIds(podcasts, episodes), [podcasts, episodes]);
  const manualPlaylists = playlists.filter((p) => !p.isSmart);

  return (
    <ActionSheetModal
      visible
      title="Add to Manual Playlist"
      items={manualPlaylists.map((pl) => {
        const isMember = pl.manualEpisodeIds.includes(episodeId);
        const count = pl.manualEpisodeIds.filter(id => visible.has(id)).length;
        return {
          label: pl.name,
          subtitle: isMember
            ? `In playlist (${count}) · Tap to remove`
            : `${count} episodes`,
          icon: 'list-outline' as const,
          selected: isMember,
          onPress: () => {
            const store = usePineStore.getState();
            if (isMember) {
              store.removeEpisodeFromManualPlaylist(pl.id, episodeId).catch(() => {});
            } else {
              store.addEpisodeToManualPlaylist(pl.id, episodeId).catch(() => {});
            }
          },
        };
      })}
      onClose={onClose}
      theme={theme}
    />
  );
}

/**
 * Unified Downcast context menu for any episode across Podcasts, Playlists, and Downloads.
 * - Subscribes to live episode state by ID ONLY while visible (zero store hooks while hidden).
 * - Keeps `playlistPickerEpisodeId` independent so "Add to Manual Playlist" opens reliably
 *   after the main action sheet closes!
 * - Protects imported local media with an explicit destructive confirmation dialog.
 */
export function EpisodeActionSheet({
  episodeId,
  visible,
  onClose,
  theme,
}: EpisodeActionSheetProps) {
  const [playlistPickerEpisodeId, setPlaylistPickerEpisodeId] = useState<string | null>(
    null
  );
  const pendingPickerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (pendingPickerTimerRef.current) {
        clearTimeout(pendingPickerTimerRef.current);
      }
    };
  }, []);

  const schedulePlaylistPicker = useCallback((targetId: string) => {
    if (pendingPickerTimerRef.current) {
      clearTimeout(pendingPickerTimerRef.current);
    }
    // Open after the action sheet finishes closing cleanly
    pendingPickerTimerRef.current = setTimeout(() => {
      pendingPickerTimerRef.current = null;
      setPlaylistPickerEpisodeId(targetId);
    }, 50);
  }, []);

  const closePlaylistPicker = useCallback(() => {
    setPlaylistPickerEpisodeId(null);
  }, []);
  // The picker opens as this sheet closes: it covers the player too, so an inline video stays
  // paused between them.
  useInlineCover(playlistPickerEpisodeId !== null);

  if (!visible && !playlistPickerEpisodeId) return null;

  return (
    <>
      {visible && episodeId ? (
        <EpisodeActionSheetBody
          episodeId={episodeId}
          onClose={onClose}
          onSchedulePlaylistPicker={schedulePlaylistPicker}
          theme={theme}
        />
      ) : null}

      {playlistPickerEpisodeId ? (
        <EpisodePlaylistPickerSheet
          episodeId={playlistPickerEpisodeId}
          onClose={closePlaylistPicker}
          theme={theme}
        />
      ) : null}
    </>
  );
}
