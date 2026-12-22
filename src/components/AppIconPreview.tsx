import React, { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import { SvgXml } from 'react-native-svg';
import type { IconChoice } from '../engine/appIcons/catalog';
import { ICON_PALETTES } from '../engine/appIcons/palettes';
import { renderIconSvg } from '../engine/appIcons/templates';
import type { PineTheme } from '../theme/theme';

interface AppIconPreviewProps {
  choice: IconChoice;
  size: number;
  theme: PineTheme;
}

/**
 * Renders any Spruce app icon live from its shared SVG template inside an iOS-proportioned
 * rounded square with a subtle hairline border so light (Snow) and dark icons stay crisp on
 * every app theme. Decorative only (hidden from assistive technologies).
 */
export function AppIconPreview({ choice, size, theme }: AppIconPreviewProps) {
  const xml = useMemo(
    () => renderIconSvg(choice.picture, ICON_PALETTES[choice.color], 'full'),
    [choice.picture, choice.color]
  );

  const borderRadius = Math.round(size * 0.2237);
  const borderColor = theme.isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.12)';

  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.frame,
        {
          width: size,
          height: size,
          borderRadius,
          borderColor,
        },
      ]}
    >
      <SvgXml xml={xml} width={size} height={size} />
    </View>
  );
}

const styles = StyleSheet.create({
  frame: {
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
  },
});
