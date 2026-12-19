import { useState } from 'react';
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text } from './ScaledText';
import Slider from '@react-native-community/slider';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ANDROID_THUMB_TRAVEL_INSET,
  ANDROID_TRACK_HEIGHT,
} from '../engine/playback/chapterMarkers';
import {
  clampSpeed,
  formatSpeedLabel,
  formatSpeedRange,
  SPEED_LIMITS,
  SPEED_STEP,
  SpeedMediaKind,
  speedPresetsFor,
  stepSpeed,
} from '../engine/playback/speedSteps';
import { hapticSelection } from '../engine/utils/haptics';
import { PINE_TYPOGRAPHY, PineTheme } from '../theme/theme';
import { AdjustableControl } from './AdjustableControl';
import { bottomSheetMaxHeight } from './layoutMath';

export interface SpeedPickerProps {
  speed: number;
  media: SpeedMediaKind;
  theme: PineTheme;
  onChangeSpeed: (nextSpeed: number) => void;
  /** Optional "Use Global" row shown in per-podcast Settings. */
  useGlobalLabel?: string;
  usingGlobal?: boolean;
  onUseGlobal?: () => void;
  /** Tighter spacing for the player sheet so everything fits on a 6.3-inch screen. */
  compact?: boolean;
}

/**
 * Shared 0.05x playback speed picker used in the Player, global Settings, and per-podcast Settings.
 * Includes − / + buttons, slider, one-tap presets, and an optional Use Global row.
 */
export function SpeedPicker({
  speed,
  media,
  theme,
  onChangeSpeed,
  useGlobalLabel,
  usingGlobal = false,
  onUseGlobal,
  compact = false,
}: SpeedPickerProps) {
  const [draft, setDraft] = useState<number | null>(null);
  const limits = SPEED_LIMITS[media];
  const presets = speedPresetsFor(media);
  const displayed = clampSpeed(draft ?? speed, media);
  const atMin = displayed <= limits.min;
  const atMax = displayed >= limits.max;

  const commit = (next: number) => {
    setDraft(null);
    onChangeSpeed(clampSpeed(next, media));
  };

  const handleStep = (direction: 1 | -1) => {
    hapticSelection();
    commit(stepSpeed(displayed, direction, media));
  };

  return (
    <View style={compact ? styles.wrapCompact : styles.wrap}>
      {onUseGlobal && useGlobalLabel ? (
        <TouchableOpacity
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityState={{ selected: usingGlobal }}
          onPress={() => {
            hapticSelection();
            setDraft(null);
            onUseGlobal();
          }}
          style={[
            styles.useGlobalRow,
            {
              backgroundColor: usingGlobal
                ? theme.colors.accentSubtle
                : theme.colors.surface,
              borderColor: usingGlobal ? theme.colors.accent : theme.colors.border,
            },
          ]}
        >
          <Text
            style={[
              styles.useGlobalText,
              {
                color: usingGlobal ? theme.colors.accent : theme.colors.text,
                fontWeight: usingGlobal ? '700' : '600',
              },
            ]}
          >
            {useGlobalLabel}
          </Text>
          {usingGlobal ? (
            <Ionicons name="checkmark" size={18} color={theme.colors.accent} />
          ) : null}
        </TouchableOpacity>
      ) : null}

      {/* Stepper row: − | 1.35x | + */}
      <View style={styles.stepperRow}>
        <TouchableOpacity
          activeOpacity={0.75}
          disabled={atMin}
          onPress={() => handleStep(-1)}
          accessibilityRole="button"
          accessibilityLabel="Decrease playback speed by 0.05x"
          accessibilityState={{ disabled: atMin }}
          style={[
            styles.stepBtn,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              opacity: atMin ? 0.45 : 1,
            },
          ]}
        >
          <Ionicons name="remove" size={20} color={theme.colors.text} />
        </TouchableOpacity>

        <View style={styles.valueCenter}>
          <Text
            style={[
              compact ? styles.valueTextCompact : styles.valueText,
              PINE_TYPOGRAPHY.tabular,
              { color: theme.colors.text },
            ]}
          >
            {formatSpeedLabel(displayed)}
          </Text>
          <Text
            style={[
              styles.rangeCaption,
              PINE_TYPOGRAPHY.tabular,
              { color: theme.colors.textSecondary },
            ]}
          >
            {formatSpeedRange(media)} in 0.05x steps
          </Text>
        </View>

        <TouchableOpacity
          activeOpacity={0.75}
          disabled={atMax}
          onPress={() => handleStep(1)}
          accessibilityRole="button"
          accessibilityLabel="Increase playback speed by 0.05x"
          accessibilityState={{ disabled: atMax }}
          style={[
            styles.stepBtn,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              opacity: atMax ? 0.45 : 1,
            },
          ]}
        >
          <Ionicons name="add" size={20} color={theme.colors.text} />
        </TouchableOpacity>
      </View>

      {/* Slider */}
      <AdjustableControl
        label="Playback speed"
        valueText={formatSpeedLabel(displayed)}
        onIncrement={() => handleStep(1)}
        onDecrement={() => handleStep(-1)}
      >
        <View style={styles.sliderTrackBox}>
          {Platform.OS === 'android' ? (
            <View
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={[
                styles.androidUnplayedTrack,
                { backgroundColor: theme.colors.scrubberTrack },
              ]}
            />
          ) : null}
          <Slider
            style={compact ? styles.sliderCompact : styles.slider}
            minimumValue={limits.min}
            maximumValue={limits.max}
            step={SPEED_STEP}
            value={displayed}
            minimumTrackTintColor={theme.colors.accent}
            maximumTrackTintColor={theme.colors.scrubberTrack}
            thumbTintColor={theme.colors.accent}
            onValueChange={(val) => setDraft(clampSpeed(val, media))}
            onSlidingComplete={commit}
          />
        </View>
      </AdjustableControl>

      {/* One-tap presets */}
      <View style={styles.presetGrid}>
        {presets.map((rate) => {
          const active = !usingGlobal && Math.abs(displayed - rate) < 0.001;
          return (
            <TouchableOpacity
              key={rate}
              activeOpacity={0.75}
              hitSlop={compact ? 4 : undefined}
              accessibilityRole="button"
              accessibilityLabel={`Set speed to ${formatSpeedLabel(rate)}`}
              accessibilityState={{ selected: active }}
              onPress={() => {
                hapticSelection();
                commit(rate);
              }}
              style={[
                compact ? styles.presetChipCompact : styles.presetChip,
                {
                  backgroundColor: active
                    ? theme.colors.accent
                    : theme.colors.surface,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Text
                chrome
                style={[
                  styles.presetChipText,
                  PINE_TYPOGRAPHY.tabular,
                  { color: active ? theme.colors.accentText : theme.colors.text },
                ]}
              >
                {formatSpeedLabel(rate)}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
}

export interface SpeedPickerModalProps extends SpeedPickerProps {
  visible: boolean;
  title: string;
  onClose: () => void;
}

/** Modal sheet wrapper for SpeedPicker in global Settings and per-podcast Settings. */
export function SpeedPickerModal({
  visible,
  title,
  onClose,
  theme,
  ...pickerProps
}: SpeedPickerModalProps) {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      {/* The tap-to-close backdrop sits behind the sheet, not around it, so the sheet's
          body scrolls on iOS and Android. */}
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
              paddingBottom: Math.max(20, insets.bottom + 12),
              maxHeight: bottomSheetMaxHeight(windowHeight, insets.top),
            },
          ]}
        >
          {/* Scrolls at large text; Done stays on screen below it. */}
          <ScrollView style={styles.sheetScroll} contentContainerStyle={styles.sheetContent} bounces={false}>
            <Text style={[styles.modalTitle, { color: theme.colors.text }]}>{title}</Text>
            <SpeedPicker theme={theme} {...pickerProps} />
          </ScrollView>
          <TouchableOpacity
            activeOpacity={0.8}
            accessibilityRole="button"
            onPress={onClose}
            style={[styles.doneBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Text chrome style={[styles.doneBtnText, { color: theme.colors.accentText }]}>
              Done
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: 10,
  },
  wrapCompact: {
    gap: 6,
  },
  useGlobalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: 1,
  },
  useGlobalText: {
    fontSize: 15,
  },
  stepperRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  stepBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  valueCenter: {
    flex: 1,
    alignItems: 'center',
  },
  valueText: {
    fontSize: 28,
    fontWeight: '700',
  },
  valueTextCompact: {
    fontSize: 24,
    fontWeight: '700',
  },
  rangeCaption: {
    fontSize: 12,
    marginTop: 1,
  },
  sliderTrackBox: {
    position: 'relative',
    justifyContent: 'center',
  },
  androidUnplayedTrack: {
    position: 'absolute',
    left: ANDROID_THUMB_TRAVEL_INSET,
    right: ANDROID_THUMB_TRAVEL_INSET,
    height: ANDROID_TRACK_HEIGHT,
    borderRadius: ANDROID_TRACK_HEIGHT / 2,
  },
  slider: {
    width: '100%',
    height: 38,
  },
  sliderCompact: {
    width: '100%',
    height: 32,
  },
  presetGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  presetChip: {
    minWidth: '30%',
    flexGrow: 1,
    minHeight: 44,
    paddingHorizontal: 8,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  presetChipCompact: {
    minWidth: '15%',
    flexGrow: 1,
    minHeight: 38,
    paddingHorizontal: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  presetChipText: {
    fontSize: 13,
    fontWeight: '700',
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
    paddingHorizontal: 20,
    paddingTop: 18,
    gap: 14,
  },
  sheetScroll: {
    flexShrink: 1,
  },
  sheetContent: {
    gap: 14,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '700',
    textAlign: 'center',
  },
  doneBtn: {
    minHeight: 46,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
  doneBtnText: {
    fontSize: 15,
    fontWeight: '700',
  },
});
