import React, { useEffect } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text } from './ScaledText';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { DirectoryPodcast } from '../models/types';
import { PineTheme } from '../theme/theme';
import {
  showPreviewDescription,
  showPreviewMeta,
  subscribeButtonLabel,
} from '../engine/utils/uiLabels';
import { PodcastArtwork } from './PodcastArtwork';
import { horizontalSafePadding, READABLE_COLUMN } from './layoutMath';

const ARTWORK_SIZE = 88;
// Keeps some backdrop visible above the sheet (tap to close) and below the status bar.
const SHEET_MAX_HEIGHT_RATIO = 0.85;

/**
 * Directory show preview: what the show is before you add it. The Add button runs the
 * same subscribe path as the row's button, so dedupe and "Added" stay in one place.
 * Built like ActionSheetModal: the sheet is modal for VoiceOver and escape closes it.
 */
export function ShowPreviewSheet({
  show,
  subscribed,
  busy,
  onAdd,
  onClose,
  theme,
}: {
  show: DirectoryPodcast | null;
  subscribed: boolean;
  busy: boolean;
  onAdd: () => void;
  onClose: () => void;
  theme: PineTheme;
}) {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  useEffect(() => {
    if (show !== null) Keyboard.dismiss();
  }, [show]);
  return (
    <Modal visible={show !== null} transparent animationType="fade" onRequestClose={onClose}>
      {/* The tap-to-close backdrop sits behind the sheet, not around it, so the preview
          scroll view works on iOS and Android at large text. */}
      <View style={styles.backdrop}>
        <Pressable
          accessible={false}
          importantForAccessibility="no"
          style={StyleSheet.absoluteFill}
          onPress={onClose}
        />
        <View
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          style={[
            styles.sheet,
            {
              backgroundColor: theme.colors.surfaceElevated,
              borderColor: theme.colors.border,
              paddingBottom: Math.max(18, insets.bottom + 6),
              maxHeight: windowHeight * SHEET_MAX_HEIGHT_RATIO,
              ...horizontalSafePadding(insets),
            },
          ]}
        >
          {show ? (
            <>
              {/* Header and description scroll together, so large text never pushes the
                  title off screen; the buttons below always stay visible. The sheet spans the
                  window like the other bottom sheets; on a wide window (iPad, iPhone Duo's
                  inner display) only this text narrows to a readable column. */}
              <ScrollView style={[styles.scrollArea, READABLE_COLUMN]} bounces={false}>
                <ShowPreviewHeader show={show} theme={theme} />
                <Text style={[styles.description, { color: theme.colors.text }]}>
                  {showPreviewDescription(show.description)}
                </Text>
              </ScrollView>
              <AddShowButton
                title={show.title}
                subscribed={subscribed}
                busy={busy}
                onPress={onAdd}
                theme={theme}
              />
            </>
          ) : null}
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="Close preview"
            activeOpacity={0.7}
            onPress={onClose}
            style={[styles.closeBtn, { borderTopColor: theme.colors.separator }]}
          >
            <Text chrome style={[styles.closeText, { color: theme.colors.accent }]}>Close</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

function ShowPreviewHeader({ show, theme }: { show: DirectoryPodcast; theme: PineTheme }) {
  const meta = showPreviewMeta(show.genres, show.episodeCount);
  return (
    <View style={[styles.header, { borderBottomColor: theme.colors.separator }]}>
      <PodcastArtwork
        uri={show.artworkUrl}
        title={show.title}
        size={ARTWORK_SIZE}
        radius={10}
        theme={theme}
        isVideo={show.hasVideo}
      />
      <View style={styles.headerText}>
        <Text
          accessibilityRole="header"
          numberOfLines={3}
          style={[styles.title, { color: theme.colors.text }]}
        >
          {show.title}
        </Text>
        {show.author ? (
          <Text numberOfLines={2} style={[styles.author, { color: theme.colors.textSecondary }]}>
            {show.author}
          </Text>
        ) : null}
        {meta ? (
          <Text numberOfLines={2} style={[styles.meta, { color: theme.colors.textTertiary }]}>
            {meta}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function AddShowButton({
  title,
  subscribed,
  busy,
  onPress,
  theme,
}: {
  title: string;
  subscribed: boolean;
  busy: boolean;
  onPress: () => void;
  theme: PineTheme;
}) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={busy}
      accessibilityRole="button"
      accessibilityLabel={subscribeButtonLabel(title, subscribed)}
      accessibilityHint={subscribed ? 'Opens the show' : undefined}
      accessibilityState={{ disabled: busy, busy }}
      style={[
        styles.addBtn,
        { backgroundColor: subscribed ? theme.colors.accentSubtle : theme.colors.accent },
      ]}
    >
      {busy ? (
        <ActivityIndicator
          size="small"
          color={subscribed ? theme.colors.accent : theme.colors.accentText}
        />
      ) : (
        <Text
          chrome
          style={[
            styles.addText,
            { color: subscribed ? theme.colors.accent : theme.colors.accentText },
          ]}
        >
          {subscribed ? 'Added ✓' : '+ Add'}
        </Text>
      )}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.48)',
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 16,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: 18,
    paddingBottom: 14,
    gap: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerText: { flex: 1 },
  title: { fontSize: 17, fontWeight: '600' },
  author: { fontSize: 14, marginTop: 3 },
  meta: { fontSize: 12.5, marginTop: 4 },
  scrollArea: { flexGrow: 0, flexShrink: 1 },
  description: {
    fontSize: 15,
    lineHeight: 21,
    paddingHorizontal: 18,
    paddingVertical: 14,
  },
  addBtn: {
    marginHorizontal: 18,
    marginBottom: 10,
    minHeight: 44,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addText: { fontSize: 15, fontWeight: '700' },
  closeBtn: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 14,
    alignItems: 'center',
  },
  closeText: { fontSize: 17, fontWeight: '600' },
});
