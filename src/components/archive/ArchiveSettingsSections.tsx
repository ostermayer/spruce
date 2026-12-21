import React, { useCallback } from 'react';
import { ActivityIndicator, Platform, StyleSheet, View } from 'react-native';
import { Text } from '../ScaledText';
import { Podcast } from '../../models/types';
import { PineTheme } from '../../theme/theme';
import { GroupedSection, SettingsRow } from '../DowncastUI';
import { hapticSelection } from '../../engine/utils/haptics';
import {
  formatArchiveMonthlyCost,
  formatArchiveSize,
  formatUsd,
  formatUsdFromMicros,
  hasUsableCredits,
  selectArchiveGraceDays,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { ArchiveListSection } from './ArchiveListSection';
import { useArchiveLatestUnplayed } from './useArchiveLatestUnplayed';
import { deleteArchivedEpisodes, useArchiveBulkDelete } from './archiveRowActions';

const EXAMPLE_ARCHIVE_GB = 4.5; // ~100 hours of audio
const CLOUD_BACKUP_NAME = Platform.OS === 'ios' ? 'iCloud' : 'Google Backup';

function formatRatePerGb(usd: number): string {
  const safe = Number.isFinite(usd) && usd > 0 ? usd : 0;
  const roundedCents = Math.round(safe * 100) / 100;
  return Math.abs(safe - roundedCents) < 1e-6 ? `$${safe.toFixed(2)}` : `$${safe.toFixed(3)}`;
}

function archiveFooter(configured: boolean, standardUsd: number): string {
  const intro = `Your Archive List keeps episodes you download, including episodes from shows you haven’t added. This differs from ${CLOUD_BACKUP_NAME}, which only keeps the podcasts currently in your player.`;
  if (!configured) return `${intro} Archiving is almost ready.`;
  return `${intro} Even after you delete downloads or a show goes offline, your archived episodes stay playable.\n\n$${standardUsd.toFixed(
    2
  )} per GB per month — half off (${formatRatePerGb(standardUsd / 2)}/GB/month) when other listeners also archive the same episode.`;
}

interface ArchiveSettingsSectionsProps {
  theme: PineTheme;
  subscribedPodcasts: readonly Podcast[];
  showCount: number;
  onOpenCredits: () => void;
}

/** Credits, the master switch, totals, the Archive List, bulk archiving and Delete Entire Archive. */
export function ArchiveSettingsSections({ theme, subscribedPodcasts, showCount, onOpenCredits }: ArchiveSettingsSectionsProps) {
  const wallet = usePineNotesStore((s) => s.wallet);
  const enabled = usePineNotesStore((s) => s.archivePreferences.enabled);
  const archivedEpisodes = usePineNotesStore((s) => s.archivedEpisodes);
  const totalBytes = usePineNotesStore((s) => s.archiveTotalBytes);
  const monthlyCostMicros = usePineNotesStore((s) => s.archiveMonthlyCostMicros);
  const configured = usePineNotesStore((s) => s.archiveConfigured);
  const bulkDelete = useArchiveBulkDelete((s) => s.progress);
  const latest = useArchiveLatestUnplayed(subscribedPodcasts, onOpenCredits);
  const hasCredits = hasUsableCredits(wallet);
  const graceDays = usePineNotesStore(selectArchiveGraceDays);
  const standardUsd = wallet.pricing.archiveUsdPerGbMonth;

  const toggleArchive = useCallback(
    (on: boolean) => {
      hapticSelection();
      usePineNotesStore.getState().setArchiveEnabled(on).catch(() => {});
      if (on && !hasCredits) onOpenCredits();
    },
    [hasCredits, onOpenCredits]
  );
  const deleteEverything = () =>
    deleteArchivedEpisodes(archivedEpisodes, { kind: 'all', episodeCount: archivedEpisodes.length, showCount });

  return (
    <>
      <GroupedSection title="Credits" theme={theme}>
        <SettingsRow
          icon="flash-outline"
          title={formatUsdFromMicros(wallet.balanceMicros)}
          subtitle={hasCredits ? 'Pay only for what you use • Credits never expire' : 'Add credits to archive'}
          onPress={onOpenCredits}
          rightElement={
            <View style={[styles.addCreditsBtn, { backgroundColor: theme.colors.accent }]}>
              <Text chrome style={[styles.addCreditsBtnText, { color: theme.colors.accentText }]}>Add Credits</Text>
            </View>
          }
          isLast
          theme={theme}
        />
      </GroupedSection>

      <GroupedSection title="Archive" footer={archiveFooter(configured, standardUsd)} theme={theme}>
        <SettingsRow
          icon="archive-outline"
          title="Archive Podcasts"
          subtitle="Keep episodes you download, even from shows you haven’t added"
          switchValue={enabled}
          onSwitchChange={toggleArchive}
          isLast
          theme={theme}
        />
      </GroupedSection>

      <GroupedSection
        title="Your Archive"
        footer={`100 hours (~4.5 GB) is roughly $${(EXAMPLE_ARCHIVE_GB * standardUsd / 2).toFixed(2)}–$${(
          EXAMPLE_ARCHIVE_GB * standardUsd
        ).toFixed(2)}/month • ${graceDays}-day grace period if credits reach ${formatUsd(0)}`}
        theme={theme}
      >
        <SettingsRow title="Episodes Archived" value={String(archivedEpisodes.length)} theme={theme} />
        <SettingsRow title="Storage Used" value={formatArchiveSize(totalBytes)} theme={theme} />
        <SettingsRow title="Estimated Cost" value={formatArchiveMonthlyCost(monthlyCostMicros)} isLast theme={theme} />
      </GroupedSection>

      <ArchiveListSection podcasts={subscribedPodcasts} theme={theme} />

      <GroupedSection
        title="Actions"
        footer={latest.progress ?? 'Archives the newest unplayed episode from each podcast that is turned on.'}
        theme={theme}
      >
        <SettingsRow
          icon="cloud-upload-outline"
          title="Archive Latest Unplayed Episodes"
          onPress={latest.start}
          rightElement={latest.busy ? <ActivityIndicator size="small" /> : undefined}
          showChevron={false}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {archivedEpisodes.length > 0 ? (
        <GroupedSection
          footer={
            bulkDelete
              ? `Deleting ${bulkDelete.done} of ${bulkDelete.total}…`
              : 'Deletes every archived copy from the server. Your library does not change.'
          }
          theme={theme}
        >
          <SettingsRow
            icon="trash-outline"
            title="Delete Entire Archive"
            destructive
            onPress={bulkDelete ? undefined : deleteEverything}
            rightElement={bulkDelete ? <ActivityIndicator size="small" /> : undefined}
            showChevron={false}
            isLast
            theme={theme}
          />
        </GroupedSection>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  addCreditsBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8 },
  addCreditsBtnText: { fontSize: 13, fontWeight: '600' },
});
