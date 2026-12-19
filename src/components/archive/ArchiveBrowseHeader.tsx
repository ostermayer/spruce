import React from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text, TextInput } from '../ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { PINE_TYPOGRAPHY, PineTheme } from '../../theme/theme';
import { GroupedSection, SettingsRow } from '../DowncastUI';
import {
  ArchivedEpisodeItem,
  daysUntil,
  selectArchiveGraceDays,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { useArchiveBulkDelete } from './archiveRowActions';

function Banner({ icon, title, text, theme }: {
  icon: React.ComponentProps<typeof Ionicons>['name'];
  title?: string;
  text: string;
  theme: PineTheme;
}) {
  return (
    <View
      style={[styles.banner, { backgroundColor: theme.colors.warning + '22', borderColor: theme.colors.warning }]}
      accessibilityRole="alert"
    >
      <Ionicons name={icon} size={18} color={theme.colors.warning} />
      <View style={styles.bannerTextCol}>
        {title ? <Text style={[styles.bannerTitle, { color: theme.colors.text }]}>{title}</Text> : null}
        <Text style={[styles.bannerText, { color: title ? theme.colors.textSecondary : theme.colors.text }]}>{text}</Text>
      </View>
    </View>
  );
}

/** Episodes in grace wait for credits: their copies can't be streamed or downloaded, and are deleted after the grace period. */
function graceBannerText(inGrace: number, graceDays: number): string {
  const one = inGrace === 1;
  return (
    `${inGrace} episode${one ? ' is' : 's are'} waiting for credits. ` +
    `Until you add credits, ${one ? 'its archived copy' : 'their archived copies'} can't be streamed or downloaded. ` +
    `After the ${graceDays}-day grace period ${one ? 'it is' : 'they are'} deleted.`
  );
}

/** Warnings that put archived episodes at risk, and a running bulk delete. */
function ArchiveBanners({ theme }: { theme: PineTheme }) {
  const walletInvalid = usePineNotesStore((s) => s.walletInvalid);
  const inGrace = usePineNotesStore((s) => s.archiveInGraceCount);
  const earliestGraceMs = usePineNotesStore((s) => s.archiveEarliestGraceUntilMs);
  const graceDays = usePineNotesStore(selectArchiveGraceDays);
  const bulkDelete = useArchiveBulkDelete((s) => s.progress);
  const daysLeft = earliestGraceMs !== null ? daysUntil(earliestGraceMs) : graceDays;
  return (
    <>
      {walletInvalid ? (
        <Banner icon="warning-outline" text="Your recovery key wasn't recognized. Restore a valid key or remove it." theme={theme} />
      ) : null}
      {inGrace > 0 ? (
        <Banner
          icon="time-outline"
          title={`Add credits within ${daysLeft} day${daysLeft === 1 ? '' : 's'} to keep your archived episodes`}
          text={graceBannerText(inGrace, graceDays)}
          theme={theme}
        />
      ) : null}
      {bulkDelete ? (
        <Banner icon="trash-outline" text={`Deleting ${bulkDelete.done} of ${bulkDelete.total} archived episodes…`} theme={theme} />
      ) : null}
    </>
  );
}

function SearchField({ query, onChange, theme }: { query: string; onChange: (q: string) => void; theme: PineTheme }) {
  return (
    <View style={[styles.search, { backgroundColor: theme.colors.surface, borderColor: theme.colors.separator }]}>
      <Ionicons name="search" size={16} color={theme.colors.textTertiary} />
      <TextInput
        value={query}
        onChangeText={onChange}
        placeholder="Search shows and episodes"
        placeholderTextColor={theme.colors.textTertiary}
        style={[styles.searchInput, { color: theme.colors.text }]}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        clearButtonMode="while-editing"
        accessibilityRole="search"
        accessibilityLabel="Search your Archive"
      />
    </View>
  );
}

function HeadingButton({ label, a11yLabel, onPress, theme }: {
  label: string;
  a11yLabel: string;
  onPress: () => void;
  theme: PineTheme;
}) {
  return (
    <TouchableOpacity onPress={onPress} style={styles.headingBtn} accessibilityRole="button" accessibilityLabel={a11yLabel}>
      <Text chrome style={[styles.headingBtnText, { color: theme.colors.accent }]}>{label}</Text>
    </TouchableOpacity>
  );
}

export interface ArchiveBrowseHeaderProps {
  theme: PineTheme;
  totalEpisodes: number;
  showCount: number;
  resultCount: number;
  query: string;
  isSearching: boolean;
  onQueryChange: (q: string) => void;
  isRefreshing: boolean;
  anyExpanded: boolean;
  onSetAllExpanded: (expanded: boolean) => void;
  onOpenJump: () => void;
  /** Recently Archived rows, rendered by the screen so they share its play and download state. */
  recent: React.ReactNode;
  recentItems: readonly ArchivedEpisodeItem[];
}

/** Everything above the show list: warnings, search, Recently Archived and the list controls. */
export function ArchiveBrowseHeader(props: ArchiveBrowseHeaderProps) {
  const { theme, query } = props;
  if (props.totalEpisodes === 0) {
    return (
      <>
        <ArchiveBanners theme={theme} />
        <GroupedSection title="Archived Shows" footer="While Archive Podcasts is on, each episode you download is archived here." theme={theme}>
          <SettingsRow title="No archived episodes yet" isLast theme={theme} />
        </GroupedSection>
      </>
    );
  }
  const searching = props.isSearching;
  return (
    <>
      <ArchiveBanners theme={theme} />
      <SearchField query={query} onChange={props.onQueryChange} theme={theme} />
      {!searching && props.recentItems.length > 0 ? (
        <GroupedSection title="Recently Archived" theme={theme}>
          {props.recent}
        </GroupedSection>
      ) : null}
      <View style={styles.headingRow}>
        <Text accessibilityRole="header" style={[styles.heading, { color: theme.colors.textSecondary }]}>
          {`ARCHIVED SHOWS (${searching ? `${props.resultCount} of ${props.showCount}` : props.showCount})${props.isRefreshing ? ' • UPDATING…' : ''}`}
        </Text>
        <HeadingButton
          label={props.anyExpanded ? 'Collapse All' : 'Expand All'}
          a11yLabel={props.anyExpanded ? 'Collapse all shows' : 'Expand all shows'}
          onPress={() => props.onSetAllExpanded(!props.anyExpanded)}
          theme={theme}
        />
        <HeadingButton label="Jump" a11yLabel="Jump to a show" onPress={props.onOpenJump} theme={theme} />
      </View>
      {searching && props.resultCount === 0 ? (
        <Text style={[styles.noMatch, { color: theme.colors.textSecondary }]}>
          No shows or episodes match “{query.trim()}”.
        </Text>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginHorizontal: 16,
    marginTop: 16,
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  bannerTextCol: { flex: 1 },
  bannerTitle: { fontSize: 15, fontWeight: '600', lineHeight: 20 },
  bannerText: { fontSize: 13, lineHeight: 18, marginTop: 2 },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginTop: 16,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: { flex: 1, fontSize: 17, paddingVertical: 2 },
  headingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 16,
    paddingRight: 4,
    marginTop: 18,
  },
  heading: { ...PINE_TYPOGRAPHY.sectionHeading, flex: 1 },
  headingBtn: { minHeight: 44, paddingHorizontal: 12, justifyContent: 'center' },
  headingBtnText: { fontSize: 15, fontWeight: '600' },
  noMatch: { fontSize: 15, lineHeight: 20, paddingHorizontal: 16, paddingVertical: 14 },
});
