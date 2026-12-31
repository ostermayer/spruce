import React, { useEffect } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text } from './ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SmartSpeedLevel } from '../models/types';
import { PineTheme } from '../theme/theme';
import { useTextScale } from '../theme/textSizeContext';
import { bottomSheetMaxHeight, horizontalSafePadding } from './layoutMath';
import {
  buildSmartSpeedPreviewTimeline,
  formatPreviewSeconds,
  SMART_SPEED_DESCRIPTIONS,
  SMART_SPEED_LEVEL_ORDER,
  SmartSpeedPreviewMode,
  SmartSpeedPreviewTimeline,
} from '../engine/playback/smartSpeedPreview';
import { useSmartSpeedPreview } from './useSmartSpeedPreview';

const TIMELINES: Record<SmartSpeedPreviewMode, SmartSpeedPreviewTimeline> = {
  off: buildSmartSpeedPreviewTimeline('off'),
  gentle: buildSmartSpeedPreviewTimeline('gentle'),
  balanced: buildSmartSpeedPreviewTimeline('balanced'),
  strong: buildSmartSpeedPreviewTimeline('strong'),
};

const HEAR_HIT_SLOP = { top: 6, bottom: 6, left: 6, right: 6 };

interface SmartSpeedSheetProps {
  visible: boolean;
  selectedLevel: SmartSpeedLevel;
  onSelect: (level: SmartSpeedLevel) => void;
  onClose: () => void;
  theme: PineTheme;
}

function SmartSpeedSheetContent({
  selectedLevel,
  onSelect,
  onClose,
  theme,
}: Omit<SmartSpeedSheetProps, 'visible'>) {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const { playingMode, previewError, togglePreview, stopPreview } = useSmartSpeedPreview();

  useEffect(() => {
    return () => {
      stopPreview();
    };
  }, [stopPreview]);

  const handleClose = () => {
    stopPreview();
    onClose();
  };

  const maxScrollHeight = Math.max(220, Math.min(440, windowHeight - insets.top - 220));
  // The app's own setting, not the capped content part: at the phone's largest sizes the cap
  // leaves no content raise, yet a raised setting still needs the bounded heading.
  const headingRaised = useTextScale() > 1;

  const renderPreviewButton = (mode: SmartSpeedPreviewMode, label: string) => {
    const isPlaying = playingMode === mode;
    return (
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={isPlaying ? `Stop ${label} example` : `Hear ${label} example`}
        hitSlop={HEAR_HIT_SLOP}
        onPress={() => togglePreview(mode)}
        activeOpacity={0.7}
        style={[
          styles.previewBtn,
          {
            backgroundColor: isPlaying ? theme.colors.accent : theme.colors.surfaceHighlight,
            borderColor: isPlaying ? theme.colors.accent : theme.colors.border,
          },
        ]}
      >
        <Ionicons
          name={isPlaying ? 'stop' : 'volume-high-outline'}
          size={14}
          color={isPlaying ? theme.colors.accentText : theme.colors.text}
        />
        <Text
          chrome
          style={[
            styles.previewBtnText,
            { color: isPlaying ? theme.colors.accentText : theme.colors.text },
          ]}
        >
          {isPlaying ? 'Stop' : 'Hear'}
        </Text>
      </TouchableOpacity>
    );
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={handleClose}>
      {/* The tap-to-close backdrop sits behind the sheet, not around it, so the sheet's
          heading and options scroll on iOS and Android. */}
      <View style={styles.backdrop}>
        <Pressable
          accessible={false}
          importantForAccessibility="no"
          style={StyleSheet.absoluteFill}
          onPress={handleClose}
        />
        <View
          accessibilityViewIsModal
          onAccessibilityEscape={handleClose}
          style={[
            styles.sheet,
            {
              backgroundColor: theme.colors.surfaceElevated,
              borderColor: theme.colors.border,
              maxHeight: bottomSheetMaxHeight(windowHeight, insets.top),
              paddingBottom: Math.max(18, insets.bottom + 6),
              ...horizontalSafePadding(insets),
            },
          ]}
        >
          <View style={styles.handleWrap}>
            <View style={[styles.handle, { backgroundColor: theme.colors.border }]} />
          </View>

          {/* While Text Size raises text the heading is bounded and scrolls, so the options
              keep their room and Done stays on screen. At 100% it is main's heading. */}
          <ScrollView
            style={[styles.headerScroll, headingRaised && { maxHeight: windowHeight * HEADER_MAX_FRACTION }]}
            bounces={false}
          >
            <View style={[styles.header, { borderBottomColor: theme.colors.separator }]}>
              <Text accessibilityRole="header" style={[styles.title, { color: theme.colors.text }]}>
                Smart Speed Strength
              </Text>
              <Text style={[styles.subtitle, { color: theme.colors.textSecondary }]}>
                Shortens silent pauses while keeping natural speech pacing. Tap Hear for a short pacing example.
              </Text>
              {previewError ? (
                <Text style={[styles.errorText, { color: theme.colors.destructive }]}>
                  {previewError}
                </Text>
              ) : null}
            </View>
          </ScrollView>

          {/* Shrinks (as a ScrollView does by default) so Done below it stays on screen. */}
          <ScrollView style={[styles.optionsScroll, { maxHeight: maxScrollHeight }]} bounces={false}>
            {/* Baseline comparison strip */}
            <View
              style={[
                styles.baselineRow,
                {
                  backgroundColor: theme.colors.surface,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              <View style={{ flex: 1, marginRight: 10 }}>
                <Text style={[styles.baselineLabel, { color: theme.colors.textSecondary }]}>
                  Original pacing (Off) · {formatPreviewSeconds(TIMELINES.off.totalDurationMs)}
                </Text>
              </View>
              {renderPreviewButton('off', 'Original pacing')}
            </View>

            {SMART_SPEED_LEVEL_ORDER.map((levelId, idx) => {
              const info = SMART_SPEED_DESCRIPTIONS[levelId];
              const timeline = TIMELINES[levelId];
              const selected = selectedLevel === levelId;
              const isLast = idx === SMART_SPEED_LEVEL_ORDER.length - 1;
              const durationText = formatPreviewSeconds(timeline.totalDurationMs);
              const savedText = formatPreviewSeconds(timeline.savedVsOffMs);
              return (
                <View
                  key={levelId}
                  style={[
                    styles.optionRow,
                    selected && { backgroundColor: theme.colors.surfaceHighlight },
                    !isLast && {
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: theme.colors.separator,
                    },
                  ]}
                >
                  {/* Sibling controls so VoiceOver reaches both selection and Hear cleanly. */}
                  <View style={styles.optionTopRow}>
                    <Pressable
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      accessibilityLabel={`${info.label}. ${info.detail} Example ${durationText}, saves ${savedText}.`}
                      onPress={() => {
                        stopPreview();
                        onSelect(levelId);
                        onClose();
                      }}
                      style={({ pressed }) => [
                        styles.optionTitleCol,
                        pressed && { opacity: 0.7 },
                      ]}
                    >
                      <View style={styles.optionTitleLine}>
                        <Text
                          style={[
                            styles.optionTitle,
                            { color: theme.colors.text, fontWeight: selected ? '700' : '600' },
                          ]}
                        >
                          {info.label}
                        </Text>
                        {selected ? (
                          <Ionicons
                            name="checkmark-circle"
                            size={18}
                            color={theme.colors.accent}
                            style={{ marginLeft: 6 }}
                          />
                        ) : null}
                      </View>
                      <Text style={[styles.optionDetail, { color: theme.colors.textSecondary }]}>
                        {info.detail}
                      </Text>

                      {/* Decorative cadence bar: solid blocks are sound, gaps are trimmed pauses */}
                      <View
                        accessibilityElementsHidden
                        importantForAccessibility="no-hide-descendants"
                        style={styles.cadenceWrap}
                      >
                        <View
                          style={[
                            styles.cadenceBar,
                            { backgroundColor: theme.colors.surface },
                          ]}
                        >
                          {timeline.segments.map((seg, segIdx) => {
                            const pct =
                              (seg.durationMs / TIMELINES.off.totalDurationMs) * 100;
                            return (
                              <View
                                key={segIdx}
                                style={{
                                  width: `${pct}%`,
                                  height: '100%',
                                  borderRadius: seg.kind === 'phrase' ? 3 : 0,
                                  backgroundColor:
                                    seg.kind === 'phrase'
                                      ? selected
                                        ? theme.colors.accent
                                        : theme.colors.textSecondary
                                      : 'transparent',
                                }}
                              />
                            );
                          })}
                        </View>
                        <Text style={[styles.cadenceTime, { color: theme.colors.textTertiary }]}>
                          {durationText}
                        </Text>
                      </View>
                    </Pressable>

                    {renderPreviewButton(levelId, info.label)}
                  </View>
                </View>
              );
            })}
          </ScrollView>

          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="Done"
            onPress={handleClose}
            style={[styles.cancelBtn, { borderTopColor: theme.colors.separator }]}
          >
            <Text chrome style={[styles.cancelText, { color: theme.colors.accent }]}>Done</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

/**
 * Interactive Smart Speed Strength picker: explains each strength in plain English,
 * visualizes how much pause time is trimmed, and plays an offline pacing example.
 * Heavy hooks (`useSmartSpeedPreview`, `useWindowDimensions`, safe-area insets) only mount while visible.
 */
export function SmartSpeedSheet(props: SmartSpeedSheetProps) {
  if (!props.visible) return null;
  return (
    <SmartSpeedSheetContent
      selectedLevel={props.selectedLevel}
      onSelect={props.onSelect}
      onClose={props.onClose}
      theme={props.theme}
    />
  );
}

/** While Text Size raises text, the heading takes at most this share of the window, then scrolls. */
const HEADER_MAX_FRACTION = 0.3;

const styles = StyleSheet.create({
  headerScroll: {
    flexGrow: 0,
    flexShrink: 0,
  },
  optionsScroll: {
    flexShrink: 1,
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  handleWrap: { alignItems: 'center', paddingTop: 10, paddingBottom: 4 },
  handle: { width: 38, height: 4, borderRadius: 2 },
  header: {
    paddingHorizontal: 18,
    paddingTop: 6,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 17, fontWeight: '700' },
  subtitle: { fontSize: 13, marginTop: 3, lineHeight: 18 },
  errorText: { fontSize: 12, marginTop: 6, fontWeight: '600' },
  baselineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  baselineLabel: {
    fontSize: 13,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  optionRow: {
    paddingHorizontal: 18,
    paddingVertical: 13,
  },
  optionTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  optionTitleCol: { flex: 1 },
  optionTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  optionTitle: { fontSize: 16 },
  optionDetail: { fontSize: 13, lineHeight: 18, marginTop: 3 },
  previewBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 36,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  previewBtnText: { fontSize: 13, fontWeight: '600' },
  cadenceWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 9,
  },
  cadenceBar: {
    flex: 1,
    height: 6,
    borderRadius: 3,
    flexDirection: 'row',
    overflow: 'hidden',
  },
  cadenceTime: {
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    minWidth: 34,
    textAlign: 'right',
  },
  cancelBtn: {
    alignItems: 'center',
    minHeight: 48,
    justifyContent: 'center',
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  cancelText: { fontSize: 16, fontWeight: '600' },
});
