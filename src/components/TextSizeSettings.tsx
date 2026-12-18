import React from 'react';
import { StyleSheet, TextStyle, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Text } from './ScaledText';
import { AdjustableControl } from './AdjustableControl';
import { GroupedSection, SettingsRow } from './DowncastUI';
import { usePineStore } from '../store/usePineStore';
import { hapticSelection } from '../engine/utils/haptics';
import { PINE_TYPOGRAPHY, PineTheme } from '../theme/theme';
import { TextArea, useChromeTextScale, useTextSizes } from '../theme/textSizeContext';
import {
  canDecreaseTextSize,
  canIncreaseTextSize,
  DEFAULT_TEXT_SIZES,
  isDefaultTextSizes,
  nextTextSizeStep,
  normalizeTextSizes,
  previousTextSizeStep,
  textSizeLabel,
  TextSizeKey,
  textSizeSpokenValue,
} from '../theme/textScale';

interface TextSizeControl {
  key: TextSizeKey;
  label: string;
  spokenLabel: string;
  preview: string;
  /** The area's own base style, so the preview looks like the real text. */
  previewStyle: TextStyle;
}

const STEP_ICON_SIZE = 20;
const STEP_HIT_SLOP = { top: 6, bottom: 6, left: 6, right: 6 };
/** Room for "200%" so the buttons do not move as the value changes. */
const VALUE_MIN_WIDTH = 58;

const styles = StyleSheet.create({
  // The Reset row always follows, so every stepper has a separator.
  control: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  // Wraps: at large sizes the stepper moves under its label instead of squeezing it.
  line: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 12,
    rowGap: 6,
  },
  label: {
    ...PINE_TYPOGRAPHY.rowTitle,
    flexGrow: 1,
    flexShrink: 1,
  },
  stepper: {
    flexDirection: 'row',
    alignItems: 'center',
    marginLeft: 'auto',
  },
  stepButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  value: {
    ...PINE_TYPOGRAPHY.tabular,
    fontSize: 16,
    fontWeight: '600',
    textAlign: 'center',
    paddingHorizontal: 6,
  },
  preview: {
    marginTop: 4,
  },
  menusPreview: { ...PINE_TYPOGRAPHY.rowTitle },
  chaptersPreview: { fontSize: 16, fontWeight: '500' },
  notesPreview: { fontSize: 17, lineHeight: 24 },
  transcriptsPreview: { fontSize: 14, lineHeight: 21 },
});

const TEXT_SIZE_CONTROLS: readonly TextSizeControl[] = [
  {
    key: 'all',
    label: 'All Text',
    spokenLabel: 'All text size',
    preview: 'Text everywhere in Spruce',
    previewStyle: styles.menusPreview,
  },
  {
    key: 'menus',
    label: 'Menus & Lists',
    spokenLabel: 'Menus and lists text size',
    preview: 'Podcasts, Downloads, Settings',
    previewStyle: styles.menusPreview,
  },
  {
    key: 'chapters',
    label: 'Chapters',
    spokenLabel: 'Chapters text size',
    preview: 'Chapter 3: The interview',
    previewStyle: styles.chaptersPreview,
  },
  {
    key: 'notes',
    label: 'Notes',
    spokenLabel: 'Notes text size',
    preview: 'Key points from this episode',
    previewStyle: styles.notesPreview,
  },
  {
    key: 'transcripts',
    label: 'Transcripts',
    spokenLabel: 'Transcripts text size',
    preview: 'And that is how the show began.',
    previewStyle: styles.transcriptsPreview,
  },
];

/** Steps one size from the saved value at press time, so quick taps never get lost. */
function stepTextSize(key: TextSizeKey, step: (percent: number) => number): void {
  const state = usePineStore.getState();
  const current = normalizeTextSizes(state.settings.textSizes);
  const next = step(current[key]);
  if (next === current[key]) return;
  hapticSelection();
  state.updateGlobalSettings({ textSizes: { ...current, [key]: next } }).catch(() => {});
}

function StepButton({
  icon,
  disabled,
  onPress,
  theme,
}: {
  icon: 'remove' | 'add';
  disabled: boolean;
  onPress: () => void;
  theme: PineTheme;
}) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled}
      hitSlop={STEP_HIT_SLOP}
      activeOpacity={0.6}
      style={[styles.stepButton, { backgroundColor: theme.colors.surfaceHighlight }]}
    >
      <Ionicons
        name={icon}
        size={STEP_ICON_SIZE}
        color={disabled ? theme.colors.textTertiary : theme.colors.accent}
      />
    </TouchableOpacity>
  );
}

function TextSizeStepper({
  control,
  percent,
  theme,
}: {
  control: TextSizeControl;
  percent: number;
  theme: PineTheme;
}) {
  // The value is chrome: capped, so the stepper always fits beside or under its label.
  const valueScale = useChromeTextScale('menus');
  const canDecrease = canDecreaseTextSize(percent);
  const canIncrease = canIncreaseTextSize(percent);
  const decrease = () => stepTextSize(control.key, previousTextSizeStep);
  const increase = () => stepTextSize(control.key, nextTextSizeStep);
  return (
    <View style={[styles.control, { borderBottomColor: theme.colors.separator }]}>
      <AdjustableControl
        label={control.spokenLabel}
        valueText={textSizeSpokenValue(percent)}
        onIncrement={increase}
        onDecrement={decrease}
      >
        <View style={styles.line}>
          <Text style={[styles.label, { color: theme.colors.text }]}>{control.label}</Text>
          <View style={styles.stepper}>
            <StepButton icon="remove" disabled={!canDecrease} onPress={decrease} theme={theme} />
            <Text
              chrome
              numberOfLines={1}
              style={[
                styles.value,
                { color: theme.colors.text, minWidth: VALUE_MIN_WIDTH * valueScale },
              ]}
            >
              {textSizeLabel(percent)}
            </Text>
            <StepButton icon="add" disabled={!canIncrease} onPress={increase} theme={theme} />
          </View>
        </View>
      </AdjustableControl>
      {/* A sample only: the stepper already speaks the size. */}
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <TextArea area={control.key}>
          <Text style={[control.previewStyle, styles.preview, { color: theme.colors.textSecondary }]}>
            {control.preview}
          </Text>
        </TextArea>
      </View>
    </View>
  );
}

/** Settings > Appearance > Text Size: All Text, then one size per area, and Reset. */
export function TextSizeSection({ theme }: { theme: PineTheme }) {
  const sizes = useTextSizes();
  const allDefault = isDefaultTextSizes(sizes);
  return (
    <GroupedSection
      title="Text Size"
      footer="Each area's size adds to All Text. Your phone's text size still applies."
      theme={theme}
    >
      {TEXT_SIZE_CONTROLS.map((control) => (
        <TextSizeStepper
          key={control.key}
          control={control}
          percent={sizes[control.key]}
          theme={theme}
        />
      ))}
      <SettingsRow
        title="Reset Text Sizes"
        icon="refresh"
        disabled={allDefault}
        showChevron={false}
        onPress={() => {
          hapticSelection();
          usePineStore
            .getState()
            .updateGlobalSettings({ textSizes: DEFAULT_TEXT_SIZES })
            .catch(() => {});
        }}
        isLast
        theme={theme}
      />
    </GroupedSection>
  );
}
