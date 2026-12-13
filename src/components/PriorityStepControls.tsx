import React from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { PineTheme } from '../theme/theme';
import {
  LOWER_PRIORITY,
  PodcastPriorityLevel,
  PriorityStep,
  priorityStepLabel,
  RAISE_PRIORITY,
  stepPriority,
} from '../engine/library/podcastPriority';

const CHEVRON_SIZE = 19;

interface PriorityStepControlsProps {
  title: string;
  level: PodcastPriorityLevel;
  onStep: (next: PodcastPriorityLevel) => void;
  theme: PineTheme;
}

/**
 * Podcasts tab, Edit with the Priority sort: raise or lower one show by one level.
 * Each button names the level it moves to, and is off at Top or Last.
 */
export function PriorityStepControls({ title, level, onStep, theme }: PriorityStepControlsProps) {
  return (
    <View style={styles.controls}>
      <StepButton step={RAISE_PRIORITY} title={title} level={level} onStep={onStep} theme={theme} />
      <StepButton step={LOWER_PRIORITY} title={title} level={level} onStep={onStep} theme={theme} />
    </View>
  );
}

function StepButton({
  step,
  title,
  level,
  onStep,
  theme,
}: PriorityStepControlsProps & { step: PriorityStep }) {
  const next = stepPriority(level, step);
  const disabled = next === level;
  return (
    <TouchableOpacity
      onPress={() => onStep(next)}
      disabled={disabled}
      style={styles.button}
      accessibilityRole="button"
      accessibilityLabel={priorityStepLabel(title, level, step)}
      accessibilityState={{ disabled }}
    >
      <Ionicons
        name={step === RAISE_PRIORITY ? 'chevron-up' : 'chevron-down'}
        size={CHEVRON_SIZE}
        color={disabled ? theme.colors.textTertiary : theme.colors.accent}
      />
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  controls: { flexDirection: 'row', alignItems: 'center' },
  button: { padding: 6 },
});
