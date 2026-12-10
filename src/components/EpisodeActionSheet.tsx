import React, { useState } from 'react';
import { Alert, Share } from 'react-native';
import { router } from 'expo-router';
import { PineTheme } from '../theme/theme';
import { IMPORTED_MEDIA_PODCAST_ID, usePineStore } from '../store/usePineStore';
import { ActionSheetItem, ActionSheetModal } from './DowncastUI';
import { formatDurationCompact, formatRelativeDate } from '../engine/utils/formatters';
import { appendShareUrl, shareableEpisodeUrl } from '../engine/utils/shareUrls';
import { isArchivePlaybackEpisode } from '../engine/notes/archivePlayback';
import { openMyNotesForEpisode } from './notes/myNotesNavigation';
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

/**
 * Unified Downcast context menu for any episode across Podcasts, Playlists, and Downloads.
 * - Subscribes to live episode state by ID so status never goes stale while sheet is open.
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

  const episode = usePineStore((s) =>
    episodeId ? s.episodes.find((e) => e.id === episodeId) ?? null : null
  );
  const isSilentStreamCache = usePineStore((s) =>
    episodeId ? Boolean(s.silentStreamCacheById[episodeId]) : false
  );
  const podcast = usePineStore((s) =>
    episode ? s.podcasts.find((p) => p.id === episode.podcastId) : undefined
  );
  const playlists = usePineStore((s) => s.playlists);
  const isBacklog = usePineStore((s) =>
    episode ? isBacklogEpisode(episode, getBacklogIndex(s.podcasts, s.episodes)) : false
  );

  const playEpisode = usePineStore((s) => s.playEpisode);
  const playNextInQueue = usePineStore((s) => s.playNextInQueue);
  const addToQueueEnd = usePineStore((s) => s.addToQueueEnd);
  const downloadEpisode = usePineStore((s) => s.downloadEpisode);
  const cancelDownload = usePineStore((s) => s.cancelDownload);
  const deleteDownload = usePineStore((s) => s.deleteDownload);
  const deleteImportedEpisode = usePineStore((s) => s.deleteImportedEpisode);
  const toggleEpisodePlayed = usePineStore((s) => s.toggleEpisodePlayed);
  const toggleEpisodeStarred = usePineStore((s) => s.toggleEpisodeStarred);
  const addEpisodeToManualPlaylist = usePineStore((s) => s.addEpisodeToManualPlaylist);
  const removeEpisodeFromManualPlaylist = usePineStore(
    (s) => s.removeEpisodeFromManualPlaylist
  );

  const manualPlaylists = playlists.filter((p) => !p.isSmart);
  const isImported = episode?.podcastId === IMPORTED_MEDIA_PODCAST_ID;
  // An archived episode streamed for this session only never joins a saved playlist.
  const isSessionOnly = episode ? isArchivePlaybackEpisode(episode) : false;
  // A backlog episode (older than the subscription) is added to Unplayed by the toggle.
  const marksPlayed = episode ? nextPlayedForToggle(episode, isBacklog) : false;

  const items: ActionSheetItem[] = episode
    ? [
        {
          label: 'Play Now',
          icon: 'play-circle-outline',
          onPress: () => {
            playEpisode(episode.id).catch((err) =>
              Alert.alert(
                'Playback Error',
                err instanceof Error ? err.message : String(err)
              )
            );
          },
        },
        {
          label: 'Play Next',
          icon: 'play-skip-forward-outline',
          onPress: () => playNextInQueue(episode.id),
        },
        {
          label: 'Add to End of Queue',
          icon: 'list-outline',
          onPress: () => addToQueueEnd(episode.id),
        },
        isImported
          ? {
              label: 'Delete Imported Media File',
              subtitle: 'Permanently deletes this local file from Spruce',
              icon: 'trash-outline',
              destructive: true,
              onPress: () => {
                Alert.alert(
                  'Delete Imported Media',
                  `Permanently remove "${episode.title}" from Spruce? Imported local files cannot be re-downloaded.`,
                  [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Delete Permanently',
                      style: 'destructive',
                      onPress: () => deleteImportedEpisode(episode.id).catch(() => {}),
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
                onPress: () => cancelDownload(episode.id),
              }
            : episode.downloadStatus === 'downloaded'
              ? {
                  label: 'Delete Download',
                  subtitle: 'Removes local media file to free storage',
                  icon: 'trash-outline',
                  destructive: true,
                  onPress: () => {
                    Alert.alert(
                      'Delete Download',
                      `Remove local media for "${episode.title}"?`,
                      [
                        { text: 'Cancel', style: 'cancel' },
                        {
                          text: 'Delete',
                          style: 'destructive',
                          onPress: () =>
                            deleteDownload(episode.id).catch((err) =>
                              Alert.alert(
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
                    downloadEpisode(episode.id, { automatic: false }).catch((err) => {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (msg.toLowerCase().includes('wi-fi')) {
                        Alert.alert('Wi-Fi Only Downloads', msg, [
                          { text: 'Cancel', style: 'cancel' },
                          {
                            text: 'Download Anyway',
                            onPress: () =>
                              downloadEpisode(episode.id, {
                                bypassWifiCheck: true,
                                automatic: false,
                              }).catch(() => {}),
                          },
                        ]);
                      } else {
                        Alert.alert('Download Error', msg);
                      }
                    });
                  },
                },
        {
          label: marksPlayed ? 'Mark as Played' : 'Mark as Unplayed',
          icon: marksPlayed ? 'checkmark-circle-outline' : 'radio-button-off-outline',
          onPress: () => {
            toggleEpisodePlayed(episode.id).catch(() => {});
          },
        },
        {
          label: episode.isStarred ? 'Remove Star' : 'Star / Keep Episode',
          subtitle: episode.isStarred
            ? undefined
            : 'Starred episodes are protected from auto-delete',
          icon: episode.isStarred ? 'star' : 'star-outline',
          onPress: () => {
            toggleEpisodeStarred(episode.id).catch(() => {});
          },
        },
        ...(isSessionOnly
          ? []
          : [
              {
                label: 'Add to Manual Playlist',
                icon: 'add-circle-outline' as const,
                onPress: () => {
                  if (manualPlaylists.length === 0) {
                    Alert.alert(
                      'No Manual Playlists',
                      'Create a Manual Playlist in the Playlists tab first, or use Smart Playlists for automatic rules.'
                    );
                    return;
                  }
                  const targetId = episode.id;
                  // Open after the action sheet finishes closing cleanly
                  setTimeout(() => setPlaylistPickerEpisodeId(targetId), 50);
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
            Share.share({
              title: episode.title,
              message: appendShareUrl(
                `${podcast?.title ? `${podcast.title}: ` : ''}${episode.title}`,
                shareableEpisodeUrl(episode, podcast)
              ),
            }).catch(() => {});
          },
        },
      ]
    : [];

  const subtitle = episode
    ? [
        podcast?.title,
        formatRelativeDate(episode.pubDate || episode.addedAt),
        episode.durationMs > 0 ? formatDurationCompact(episode.durationMs) : '',
      ]
        .filter(Boolean)
        .join(' • ')
    : undefined;

  return (
    <>
      <ActionSheetModal
        visible={visible && Boolean(episode)}
        title={episode?.title}
        subtitle={subtitle}
        items={items}
        onClose={onClose}
        theme={theme}
      />

      <ActionSheetModal
        visible={Boolean(playlistPickerEpisodeId)}
        title="Add to Manual Playlist"
        items={manualPlaylists.map((pl) => {
          const isMember = Boolean(
            playlistPickerEpisodeId &&
              pl.manualEpisodeIds.includes(playlistPickerEpisodeId)
          );
          return {
            label: pl.name,
            subtitle: isMember
              ? `In playlist (${pl.manualEpisodeIds.length}) · Tap to remove`
              : `${pl.manualEpisodeIds.length} episodes`,
            icon: 'list-outline' as const,
            selected: isMember,
            onPress: () => {
              if (!playlistPickerEpisodeId) return;
              if (isMember) {
                removeEpisodeFromManualPlaylist(pl.id, playlistPickerEpisodeId).catch(
                  () => {}
                );
              } else {
                addEpisodeToManualPlaylist(pl.id, playlistPickerEpisodeId).catch(() => {});
              }
            },
          };
        })}
        onClose={() => setPlaylistPickerEpisodeId(null)}
        theme={theme}
      />
    </>
  );
}
