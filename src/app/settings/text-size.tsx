import React from 'react';
import { ScrollView } from 'react-native';
import { usePineTheme } from '../../theme/theme';
import { useReadableContentStyle } from '../../components/safeLayout';
import { TextSizeControls, TextSizePreviews } from '../../components/TextSizeSettings';

/**
 * Settings > Appearance > Text Size: the five steppers and Reset at the top, the sample lines
 * below them, so the stepper being tapped stays in place while the samples grow.
 */
export default function TextSizeSettingsScreen() {
  const theme = usePineTheme();
  const readableContent = useReadableContentStyle();
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 48 }, readableContent]}
    >
      <TextSizeControls theme={theme} />
      <TextSizePreviews theme={theme} />
    </ScrollView>
  );
}
