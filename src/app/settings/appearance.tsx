import React from 'react';
import {
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../../components/ScaledText';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { usePineStore } from '../../store/usePineStore';
import {
  ACCENT_TINT_OPTIONS,
  BASE_THEME_OPTIONS,
  getAccentTintOption,
  getActiveStyleLabel,
  resolveTheme,
  STYLE_COMBO_PRESETS,
  usePineTheme,
} from '../../theme/theme';
import { router } from 'expo-router';
import { AppIconPreview } from '../../components/AppIconPreview';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import { useCurrentAppIcon } from '../../components/useAppIcon';
import { formatIconChoiceLabel } from '../../engine/appIcons/catalog';
import { useEffectiveFontScale, useTextSizes } from '../../theme/textSizeContext';
import { LARGE_TEXT_SCALE, textSizeSummary } from '../../theme/textScale';
import { AccentTintId, ThemePreference } from '../../models/types';
import { useReadableContentStyle } from '../../components/safeLayout';

/**
 * Appearance & Style Changer:
 *  - Curated One-Tap Style Combos (Pine Forest, Downcast Dark, OLED Black, Bitcoin Midnight,
 *    Nordic Slate, Warm Sepia, Crisp Light)
 *  - Independent Base Surface Theme selector (System, Light, Dark, OLED Black, Pine Forest, Sepia)
 *  - Independent Accent Tint swatches (8 curated colors) updating every screen & player live!
 *  - A Text Size row opening the Text Size screen (all text, menus, chapters, notes, transcripts)
 */
export default function AppearanceSettingsScreen() {
  const settings = usePineStore((s) => s.settings);
  const updateGlobalSettings = usePineStore((s) => s.updateGlobalSettings);
  const theme = usePineTheme();
  const readableContent = useReadableContentStyle();
  const textSizes = useTextSizes();
  const effectiveFontScale = useEffectiveFontScale();
  const appIcon = useCurrentAppIcon();

  const currentAccent: AccentTintId = settings.accentTint ?? 'slate';
  const currentBase: ThemePreference = settings.theme ?? 'system';

  const triggerHaptic = () => {
    if (settings.hapticFeedback) {
      Haptics.selectionAsync().catch(() => {});
    }
  };

  const applyCombo = (nextTheme: ThemePreference, nextAccent: AccentTintId) => {
    triggerHaptic();
    updateGlobalSettings({ theme: nextTheme, accentTint: nextAccent }).catch(() => {});
  };

  const applyBase = (nextTheme: ThemePreference) => {
    triggerHaptic();
    updateGlobalSettings({ theme: nextTheme }).catch(() => {});
  };

  const applyAccent = (nextAccent: AccentTintId) => {
    triggerHaptic();
    updateGlobalSettings({ accentTint: nextAccent }).catch(() => {});
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 48 }, readableContent]}
    >
      {/* Live Mini Preview Card */}
      <View
        style={[
          styles.previewCard,
          {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.previewHeaderRow}>
          <View
            style={[
              styles.previewIconBox,
              { backgroundColor: theme.colors.accentSubtle },
            ]}
          >
            <Ionicons name="color-palette" size={20} color={theme.colors.accent} />
          </View>
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={[styles.previewTitle, { color: theme.colors.text }]}>
              {getActiveStyleLabel(currentBase, currentAccent)}
            </Text>
            <Text style={[styles.previewSub, { color: theme.colors.textSecondary }]}>
              Updates tabs, buttons, badges &amp; player live
            </Text>
          </View>
          <View
            style={[
              styles.previewPill,
              { backgroundColor: theme.colors.accent },
            ]}
          >
            <Text chrome style={[styles.previewPillText, { color: theme.colors.accentText }]}>
              Active
            </Text>
          </View>
        </View>
        <View style={[styles.previewTrack, { backgroundColor: theme.colors.scrubberTrack }]}>
          <View
            style={[
              styles.previewTrackFill,
              { backgroundColor: theme.colors.accent, width: '64%' },
            ]}
          />
        </View>
      </View>

      {/* Text Size & App Icon */}
      <GroupedSection theme={theme}>
        <SettingsRow
          icon="text"
          title="Text Size"
          value={textSizeSummary(textSizes)}
          // New with Text Size: from large text on (the phone's size included), the summary
          // goes under the title and both wrap.
          valueBelow={effectiveFontScale >= LARGE_TEXT_SCALE}
          onPress={() => router.push('/settings/text-size')}
          isLast={!appIcon.supported}
          theme={theme}
        />
        {appIcon.supported ? (
          <SettingsRow
            leftElement={<AppIconPreview choice={appIcon.current} size={29} theme={theme} />}
            title="App Icon"
            subtitle={formatIconChoiceLabel(appIcon.current)}
            subtitleNumberOfLines={0}
            valueBelow={effectiveFontScale >= LARGE_TEXT_SCALE}
            onPress={() => router.push('/settings/app-icon')}
            isLast
            theme={theme}
          />
        ) : null}
      </GroupedSection>

      {/* 1. Curated One-Tap Style Combos */}
      <GroupedSection
        title="One-Tap Style Combos"
        footer="Pick a curated surface + tint combo, or mix and match any base theme and accent color below."
        theme={theme}
      >
        {STYLE_COMBO_PRESETS.map((combo, idx) => {
          const isSelected =
            currentBase === combo.theme && currentAccent === combo.accentTint;
          const preview = resolveTheme(
            combo.theme,
            theme.isDark ? 'dark' : 'light',
            combo.accentTint
          );
          const isLast = idx === STYLE_COMBO_PRESETS.length - 1;
          return (
            <TouchableOpacity
              key={combo.id}
              activeOpacity={0.7}
              onPress={() => applyCombo(combo.theme, combo.accentTint)}
              style={[
                styles.comboRow,
                !isLast && {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              {/* Mini Dual-Color App Swatch */}
              <View
                style={[
                  styles.comboSwatchOuter,
                  {
                    backgroundColor: preview.colors.background,
                    borderColor: isSelected
                      ? theme.colors.accent
                      : theme.colors.border,
                    borderWidth: isSelected ? 2 : 1,
                  },
                ]}
              >
                <View
                  style={[
                    styles.comboSwatchBar,
                    { backgroundColor: preview.colors.surface },
                  ]}
                />
                <View
                  style={[
                    styles.comboSwatchDot,
                    { backgroundColor: preview.colors.accent },
                  ]}
                />
              </View>

              <View style={{ flex: 1, marginLeft: 12 }}>
                <Text style={[styles.comboTitle, { color: theme.colors.text }]}>
                  {combo.name}
                </Text>
                <Text style={[styles.comboSub, { color: theme.colors.textSecondary }]}>
                  {combo.subtitle}
                </Text>
              </View>

              {isSelected ? (
                <Ionicons
                  name="checkmark-circle"
                  size={22}
                  color={theme.colors.accent}
                />
              ) : (
                <View
                  style={[
                    styles.radioEmpty,
                    { borderColor: theme.colors.border },
                  ]}
                />
              )}
            </TouchableOpacity>
          );
        })}
      </GroupedSection>

      {/* 2. Mix & Match Accent Tints */}
      <GroupedSection title="Accent Tint" theme={theme}>
        <View style={styles.swatchGrid}>
          {ACCENT_TINT_OPTIONS.map((opt) => {
            const active = currentAccent === opt.id;
            const resolvedColor = theme.isDark ? opt.dark.accent : opt.light.accent;
            return (
              <TouchableOpacity
                key={opt.id}
                onPress={() => applyAccent(opt.id)}
                activeOpacity={0.75}
                style={[
                  styles.accentChip,
                  {
                    backgroundColor: active
                      ? theme.colors.accentSubtle
                      : theme.colors.surfaceElevated,
                    borderColor: active ? resolvedColor : theme.colors.border,
                    borderWidth: active ? 1.5 : StyleSheet.hairlineWidth,
                  },
                ]}
              >
                <View
                  style={[
                    styles.accentCircle,
                    { backgroundColor: resolvedColor },
                  ]}
                >
                  {active ? (
                    <Ionicons
                      name="checkmark"
                      size={13}
                      color={theme.isDark ? opt.dark.accentText : opt.light.accentText}
                    />
                  ) : null}
                </View>
                <Text
                  chrome
                  numberOfLines={1}
                  style={[
                    styles.accentChipLabel,
                    { color: active ? theme.colors.text : theme.colors.textSecondary },
                  ]}
                >
                  {opt.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </GroupedSection>

      {/* 3. Mix & Match Base Surface Theme */}
      <GroupedSection title="Base Surface Theme" theme={theme}>
        {BASE_THEME_OPTIONS.map((opt, idx) => {
          const active = currentBase === opt.id;
          const isLast = idx === BASE_THEME_OPTIONS.length - 1;
          const accentOpt = getAccentTintOption(currentAccent);
          return (
            <TouchableOpacity
              key={opt.id}
              activeOpacity={0.7}
              onPress={() => applyBase(opt.id)}
              style={[
                styles.comboRow,
                !isLast && {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              <View
                style={[
                  styles.baseSwatch,
                  {
                    backgroundColor: opt.previewBg,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    borderWidth: active ? 2 : 1,
                  },
                ]}
              >
                {opt.id === 'system' ? (
                  <View style={styles.splitHalf} />
                ) : (
                  <View
                    style={[
                      styles.baseAccentMini,
                      {
                        backgroundColor: opt.isDarkPreview
                          ? accentOpt.dark.accent
                          : accentOpt.light.accent,
                      },
                    ]}
                  />
                )}
              </View>
              <View style={{ flex: 1, marginLeft: 12 }}>
                <Text style={[styles.comboTitle, { color: theme.colors.text }]}>
                  {opt.label}
                </Text>
                <Text style={[styles.comboSub, { color: theme.colors.textSecondary }]}>
                  {opt.subtitle}
                </Text>
              </View>
              {active ? (
                <Ionicons
                  name="checkmark-circle"
                  size={22}
                  color={theme.colors.accent}
                />
              ) : null}
            </TouchableOpacity>
          );
        })}
      </GroupedSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  previewCard: {
    marginHorizontal: 16,
    marginTop: 16,
    padding: 14,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  previewHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  previewIconBox: {
    width: 38,
    height: 38,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewTitle: {
    fontSize: 15.5,
    fontWeight: '700',
  },
  previewSub: {
    fontSize: 12,
    marginTop: 2,
  },
  previewPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  previewPillText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  previewTrack: {
    height: 5,
    borderRadius: 3,
    overflow: 'hidden',
    marginTop: 12,
  },
  previewTrackFill: {
    height: '100%',
    borderRadius: 3,
  },
  comboRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  comboSwatchOuter: {
    width: 40,
    height: 30,
    borderRadius: 8,
    padding: 4,
    justifyContent: 'space-between',
    overflow: 'hidden',
  },
  comboSwatchBar: {
    height: 7,
    borderRadius: 3,
    width: '72%',
  },
  comboSwatchDot: {
    width: 11,
    height: 11,
    borderRadius: 6,
    alignSelf: 'flex-end',
  },
  comboTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  comboSub: {
    fontSize: 12.5,
    marginTop: 1,
  },
  radioEmpty: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
  },
  swatchGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    padding: 12,
    gap: 8,
  },
  accentChip: {
    width: '48.5%',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 10,
    gap: 8,
  },
  accentCircle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  accentChipLabel: {
    fontSize: 13.5,
    fontWeight: '600',
    flex: 1,
  },
  baseSwatch: {
    width: 34,
    height: 26,
    borderRadius: 7,
    overflow: 'hidden',
    alignItems: 'flex-end',
    justifyContent: 'flex-end',
    padding: 3,
  },
  splitHalf: {
    position: 'absolute',
    right: 0,
    top: 0,
    bottom: 0,
    width: '50%',
    backgroundColor: '#FFFFFF',
  },
  baseAccentMini: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
});
