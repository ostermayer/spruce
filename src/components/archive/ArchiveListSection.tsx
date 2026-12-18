import React, { useMemo, useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text, TextInput } from '../ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { Podcast } from '../../models/types';
import { PineTheme } from '../../theme/theme';
import { confirmAction, GroupedSection, SettingsRow } from '../DowncastUI';
import { PodcastArtwork } from '../PodcastArtwork';
import { hapticSelection } from '../../engine/utils/haptics';
import { resolvePodcastArtwork } from '../../engine/utils/artwork';
import { enableAllArchiveConfirmation } from '../../engine/utils/confirmationCopy';
import { isPodcastExcludedFromNotes, usePineNotesStore } from '../../engine/notes/notesService';

const ARCHIVE_LIST_FOOTER =
  'New subscriptions are included. Turned-off podcasts are not archived from now on. Episodes already archived stay until you delete them.';

/** Voice Control finds a button by its visible words, so they are its label; the hint explains. */
function SelectButton({ label, hint, onPress, theme }: {
  label: string;
  hint: string;
  onPress: () => void;
  theme: PineTheme;
}) {
  return (
    <TouchableOpacity
      onPress={onPress}
      style={[styles.selectBtn, { backgroundColor: theme.colors.accentSubtle, borderColor: theme.colors.border }]}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
    >
      <Text style={[styles.selectText, { color: theme.colors.accent }]}>{label}</Text>
    </TouchableOpacity>
  );
}

function summary(total: number, excluded: number): string {
  if (total === 0) return 'No subscribed podcasts yet';
  if (excluded === 0) return `All ${total} podcast${total === 1 ? '' : 's'} included`;
  if (excluded === total) return 'No podcasts included';
  return `${total - excluded} of ${total} included`;
}

/** Which subscribed podcasts are archived: every one unless turned off here. */
export function ArchiveListSection({ podcasts, theme }: { podcasts: readonly Podcast[]; theme: PineTheme }) {
  const excludedFeedUrls = usePineNotesStore((s) => s.archivePreferences.excludedFeedUrls);
  const setExcluded = usePineNotesStore((s) => s.setArchivePodcastExcluded);
  const [filter, setFilter] = useState('');
  const excludedCount = podcasts.filter((p) => isPodcastExcludedFromNotes(p.feedUrl, excludedFeedUrls)).length;
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return podcasts;
    return podcasts.filter((p) => p.title.toLowerCase().includes(q) || (p.author?.toLowerCase().includes(q) ?? false));
  }, [podcasts, filter]);

  const selectAll = () =>
    confirmAction(enableAllArchiveConfirmation(excludedCount), () => {
      hapticSelection();
      usePineNotesStore.getState().setAllArchivePodcastsEnabled().catch(() => {});
    });
  const includedCount = podcasts.length - excludedCount;
  const selectNone = () =>
    confirmAction(
      {
        title: `Turn off archiving for ${includedCount} podcast${includedCount === 1 ? '' : 's'}?`,
        message: 'New downloads are not archived. Episodes already archived stay until you delete them.',
        confirmLabel: 'Turn Off All',
        destructive: false,
      },
      () => {
        hapticSelection();
        usePineNotesStore.getState().setAllArchivePodcastsDisabled(podcasts.map((p) => p.feedUrl)).catch(() => {});
      }
    );

  const divider = { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.separator };
  return (
    <GroupedSection title="Archive List" footer={podcasts.length > 0 ? ARCHIVE_LIST_FOOTER : undefined} theme={theme}>
      <View style={[styles.introRow, divider]}>
        <Text style={[styles.introText, { color: theme.colors.textSecondary }]}>
          {summary(podcasts.length, excludedCount)}
        </Text>
        {excludedCount > 0 ? (
          <SelectButton label="Select All" hint="Turns archiving on for every podcast" onPress={selectAll} theme={theme} />
        ) : null}
        {podcasts.length > excludedCount ? (
          <SelectButton label="Select None" hint="Turns archiving off for every podcast" onPress={selectNone} theme={theme} />
        ) : null}
      </View>

      {podcasts.length > 0 ? (
        <View style={[styles.filterWrap, divider]}>
          <Ionicons name="search" size={16} color={theme.colors.textTertiary} />
          <TextInput
            value={filter}
            onChangeText={setFilter}
            placeholder="Search podcasts"
            placeholderTextColor={theme.colors.textTertiary}
            style={[styles.filterInput, { color: theme.colors.text }]}
            autoCorrect={false}
            autoCapitalize="none"
            clearButtonMode="while-editing"
            accessibilityLabel="Search the Archive List"
          />
        </View>
      ) : null}

      {podcasts.length > 0 && visible.length === 0 ? (
        <View style={styles.emptyRow}>
          <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
            No podcasts match “{filter.trim()}”.
          </Text>
        </View>
      ) : (
        visible.map((pod, idx) => {
          const isExcluded = isPodcastExcludedFromNotes(pod.feedUrl, excludedFeedUrls);
          return (
            <SettingsRow
              key={pod.id}
              leftElement={
                <PodcastArtwork uri={resolvePodcastArtwork(pod)} title={pod.title} size={34} radius={7} theme={theme} />
              }
              title={pod.title}
              subtitle={isExcluded ? 'Off' : undefined}
              switchValue={!isExcluded}
              onSwitchChange={(enabled) => {
                hapticSelection();
                setExcluded(pod.feedUrl, !enabled).catch(() => {});
              }}
              isLast={idx === visible.length - 1}
              theme={theme}
            />
          );
        })
      )}
    </GroupedSection>
  );
}

const styles = StyleSheet.create({
  introRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 11,
  },
  introText: { flex: 1, minWidth: 120, fontSize: 15, lineHeight: 20 },
  selectBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  selectText: { fontSize: 15, fontWeight: '600' },
  filterWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 9,
  },
  filterInput: { flex: 1, fontSize: 17, paddingVertical: 2 },
  emptyRow: { paddingHorizontal: 16, paddingVertical: 14 },
  emptyText: { fontSize: 15, lineHeight: 20 },
});
