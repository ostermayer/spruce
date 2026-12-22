import React from 'react';
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AppIconPreview } from '../../components/AppIconPreview';
import { GroupedSection } from '../../components/DowncastUI';
import { READABLE_CONTENT_MAX_WIDTH } from '../../components/layoutMath';
import { useReadableContentStyle } from '../../components/safeLayout';
import { Text } from '../../components/ScaledText';
import { useAppIconPicker } from '../../components/useAppIcon';
import {
  formatIconChoiceLabel,
  ICON_COLORS,
  ICON_PICTURES,
  iconChoicesEqual,
} from '../../engine/appIcons/catalog';
import { maxChromeTextScale } from '../../theme/textScale';
import { usePhoneFontScale } from '../../theme/textSizeContext';
import { PINE_TYPOGRAPHY, usePineTheme } from '../../theme/theme';

const PLATFORM_NOTE =
  Platform.OS === 'ios'
    ? 'iPhone shows a notice when the icon changes.'
    : 'If the icon disappears from your Home Screen, add Spruce again from the app list.';

const TILE_LABEL_FONT_SIZE = 13;
const SWATCH_GAP = 10;
const CARD_PADDING = 12;
const SECTION_MARGIN = 16;

/**
 * Settings > Appearance > App Icon:
 * Pick one of 5 pictures and one of 6 colors (30 icons) with a live SVG preview.
 * Only "Use This Icon" applies the change; browsing never modifies the Home Screen icon.
 */
export default function AppIconSettingsScreen() {
  const theme = usePineTheme();
  const readableContent = useReadableContentStyle();
  const { width: windowWidth } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const phoneFontScale = usePhoneFontScale();
  const { supported, state, canApplySelection, pickPicture, pickColor, apply } = useAppIconPicker();

  // Size picture tiles and color swatch columns for the largest chrome scale reachable at this
  // phone font size so labels wrap cleanly and never clip or break mid-word at Text Size 200%
  // or the largest accessibility font size.
  const reachScale = maxChromeTextScale(phoneFontScale);
  const pictureTileMinWidth = Math.max(88, Math.ceil(5.2 * TILE_LABEL_FONT_SIZE * reachScale + 18));

  const cardInnerWidth =
    Math.min(windowWidth - insets.left - insets.right, READABLE_CONTENT_MAX_WIDTH) -
    SECTION_MARGIN * 2 -
    CARD_PADDING * 2;
  const minColorTileWidth = Math.max(92, Math.ceil(4.6 * TILE_LABEL_FONT_SIZE * reachScale + 16));
  const colorCols =
    (cardInnerWidth - SWATCH_GAP * 2) / 3 >= minColorTileWidth
      ? 3
      : (cardInnerWidth - SWATCH_GAP) / 2 >= minColorTileWidth
        ? 2
        : 1;
  const colorTileBasis = colorCols === 3 ? '29%' : colorCols === 2 ? '46%' : '100%';

  if (!supported) {
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
        contentContainerStyle={[styles.scrollContent, readableContent]}
      >
        <View
          style={[
            styles.unsupportedCard,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.separator,
            },
          ]}
        >
          <Text style={[styles.unsupportedText, { color: theme.colors.textSecondary }]}>
            Alternate app icons are not supported on this device.
          </Text>
        </View>
      </ScrollView>
    );
  }

  const isCurrent = !state.uncertain && iconChoicesEqual(state.selected, state.current);
  const selectedLabel = formatIconChoiceLabel(state.selected);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[styles.scrollContent, readableContent]}
    >
      {/* Live Preview */}
      <View
        style={[
          styles.previewCard,
          {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.separator,
          },
        ]}
      >
        <View style={styles.previewShadow}>
          <AppIconPreview choice={state.selected} size={112} theme={theme} />
        </View>
        <Text style={[styles.previewName, { color: theme.colors.text }]}>{selectedLabel}</Text>
        <Text chrome style={[styles.previewHint, { color: theme.colors.textSecondary }]}>
          {isCurrent ? 'Current icon' : 'Preview'}
        </Text>
      </View>

      {/* Picture Picker (horizontal scroll of 5 pictures in chosen color) */}
      <GroupedSection title="Picture" theme={theme}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.pictureRow}
        >
          {ICON_PICTURES.map((pic) => {
            const selected = state.selected.picture === pic.id;
            return (
              <TouchableOpacity
                key={pic.id}
                accessibilityRole="button"
                accessibilityLabel={`${pic.name} picture`}
                accessibilityState={{ selected, disabled: state.applying }}
                disabled={state.applying}
                activeOpacity={0.72}
                onPress={() => pickPicture(pic.id)}
                style={[
                  styles.pictureTile,
                  {
                    minWidth: pictureTileMinWidth,
                    backgroundColor: selected
                      ? theme.colors.accentSubtle
                      : theme.colors.surfaceElevated,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                    borderWidth: selected ? 2 : StyleSheet.hairlineWidth,
                  },
                ]}
              >
                <View style={styles.iconWrap}>
                  <AppIconPreview
                    choice={{ picture: pic.id, color: state.selected.color }}
                    size={60}
                    theme={theme}
                  />
                  {selected ? (
                    <View
                      style={[
                        styles.checkBadge,
                        { backgroundColor: theme.colors.surface },
                      ]}
                    >
                      <Ionicons
                        name="checkmark-circle"
                        size={18}
                        color={theme.colors.accent}
                      />
                    </View>
                  ) : null}
                </View>
                <Text
                  chrome
                  style={[
                    styles.tileLabel,
                    {
                      color: selected ? theme.colors.text : theme.colors.textSecondary,
                      fontWeight: selected ? '600' : '500',
                    },
                  ]}
                >
                  {pic.name}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </GroupedSection>

      {/* Color Picker (6 colors showing the selected picture in each color) */}
      <GroupedSection title="Color" theme={theme}>
        <View style={styles.colorGrid}>
          {ICON_COLORS.map((col) => {
            const selected = state.selected.color === col.id;
            return (
              <TouchableOpacity
                key={col.id}
                accessibilityRole="button"
                accessibilityLabel={`${col.name} color`}
                accessibilityState={{ selected, disabled: state.applying }}
                disabled={state.applying}
                activeOpacity={0.72}
                onPress={() => pickColor(col.id)}
                style={[
                  styles.colorTile,
                  colorCols === 1 && styles.colorTileRow,
                  {
                    flexBasis: colorTileBasis,
                    backgroundColor: selected
                      ? theme.colors.accentSubtle
                      : theme.colors.surfaceElevated,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                    borderWidth: selected ? 2 : StyleSheet.hairlineWidth,
                  },
                ]}
              >
                <View style={styles.iconWrap}>
                  <AppIconPreview
                    choice={{ picture: state.selected.picture, color: col.id }}
                    size={48}
                    theme={theme}
                  />
                  {selected ? (
                    <View
                      style={[
                        styles.checkBadge,
                        { backgroundColor: theme.colors.surface },
                      ]}
                    >
                      <Ionicons
                        name="checkmark-circle"
                        size={16}
                        color={theme.colors.accent}
                      />
                    </View>
                  ) : null}
                </View>
                <Text
                  chrome
                  style={[
                    styles.tileLabel,
                    colorCols === 1 && styles.tileLabelLeft,
                    {
                      color: selected ? theme.colors.text : theme.colors.textSecondary,
                      fontWeight: selected ? '600' : '500',
                    },
                  ]}
                >
                  {col.name}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </GroupedSection>

      {/* Apply Button, Error, and Platform Note */}
      <View style={styles.actionSection}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="Use This Icon"
          accessibilityState={{
            disabled: !canApplySelection,
            selected: isCurrent,
            busy: state.applying,
          }}
          disabled={!canApplySelection}
          activeOpacity={0.78}
          onPress={() => {
            apply().catch(() => {});
          }}
          style={[
            styles.applyButton,
            {
              backgroundColor:
                canApplySelection || state.applying
                  ? theme.colors.accent
                  : theme.colors.surfaceHighlight,
            },
          ]}
        >
          {state.applying ? (
            <ActivityIndicator
              size="small"
              color={theme.colors.accentText}
              style={styles.applySpinner}
            />
          ) : null}
          <Text
            chrome
            style={[
              styles.applyButtonText,
              {
                color:
                  canApplySelection || state.applying
                    ? theme.colors.accentText
                    : theme.colors.textSecondary,
              },
            ]}
          >
            Use This Icon
          </Text>
        </TouchableOpacity>

        {state.error ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            style={[styles.errorText, { color: theme.colors.destructive }]}
          >
            {state.error}
          </Text>
        ) : null}

        <Text style={[styles.platformNote, { color: theme.colors.textSecondary }]}>
          {PLATFORM_NOTE}
        </Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scrollContent: {
    paddingBottom: 48,
  },
  unsupportedCard: {
    marginHorizontal: SECTION_MARGIN,
    marginTop: 20,
    padding: 18,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  unsupportedText: {
    ...PINE_TYPOGRAPHY.rowTitle,
    textAlign: 'center',
  },
  previewCard: {
    marginHorizontal: SECTION_MARGIN,
    marginTop: 18,
    paddingVertical: 22,
    paddingHorizontal: 16,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
  },
  previewShadow: {
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 4,
  },
  previewName: {
    fontSize: 18,
    fontWeight: '600',
    marginTop: 14,
    textAlign: 'center',
  },
  previewHint: {
    fontSize: 13,
    fontWeight: '500',
    marginTop: 4,
    textAlign: 'center',
  },
  pictureRow: {
    paddingHorizontal: CARD_PADDING,
    paddingVertical: 14,
    gap: SWATCH_GAP,
  },
  pictureTile: {
    alignItems: 'center',
    justifyContent: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 12,
    borderRadius: 12,
    minHeight: 104,
  },
  colorGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    padding: CARD_PADDING,
    gap: SWATCH_GAP,
  },
  colorTile: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
    paddingVertical: 10,
    borderRadius: 12,
    minHeight: 92,
  },
  colorTileRow: {
    flexDirection: 'row',
    justifyContent: 'flex-start',
    paddingHorizontal: 14,
    gap: 14,
    minHeight: 68,
  },
  iconWrap: {
    position: 'relative',
  },
  checkBadge: {
    position: 'absolute',
    right: -5,
    bottom: -5,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tileLabel: {
    fontSize: TILE_LABEL_FONT_SIZE,
    marginTop: 8,
    textAlign: 'center',
    flexShrink: 1,
  },
  tileLabelLeft: {
    marginTop: 0,
    textAlign: 'left',
    flex: 1,
  },
  actionSection: {
    marginHorizontal: SECTION_MARGIN,
    marginTop: 22,
  },
  applyButton: {
    minHeight: 50,
    borderRadius: 12,
    paddingHorizontal: 20,
    paddingVertical: 13,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  applySpinner: {
    marginRight: 8,
  },
  applyButtonText: {
    fontSize: 17,
    fontWeight: '600',
    textAlign: 'center',
    flexShrink: 1,
  },
  errorText: {
    fontSize: 14,
    fontWeight: '500',
    textAlign: 'center',
    marginTop: 12,
  },
  platformNote: {
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
    marginTop: 12,
    paddingHorizontal: 8,
  },
});
