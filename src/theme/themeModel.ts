/**
 * Pure Theme, Base Surface, Accent Tint, and One-Tap Style Combo Resolver.
 * Zero React Native / Expo imports so 100% unit-testable in Node.
 */

import { AccentTintId, ThemePreference } from '../models/types';

export interface PineThemeColors {
  // Pine Brand & Accent
  pineBg: string;
  accent: string;
  accentPressed: string;
  accentSubtle: string;
  accentText: string;

  // Surfaces
  background: string;
  groupedBackground: string;
  surface: string;
  surfaceElevated: string;
  surfaceHighlight: string;
  tabBarBackground: string;
  headerBackground: string;

  // Text Hierarchy
  text: string;
  textSecondary: string;
  textTertiary: string;
  textMuted: string;

  // Borders & Dividers
  separator: string;
  border: string;

  // Semantic Indicators
  unplayedDot: string;
  inProgressDot: string;
  playedCheck: string;
  badgeBackground: string;
  badgeText: string;
  downloadActive: string;
  downloadedBadge: string;
  starred: string;
  destructive: string;
  destructiveSubtle: string;
  warning: string;

  // Player specific
  playerBackground: string;
  scrubberTrack: string;
  scrubberFill: string;
  scrubberThumb: string;
  artworkPlaceholder: string;
}

export interface PineTheme {
  isDark: boolean;
  baseId: Exclude<ThemePreference, 'system'>;
  accentId: AccentTintId;
  colors: PineThemeColors;
}

export interface AccentTintOption {
  id: AccentTintId;
  label: string;
  swatch: string;
  light: {
    accent: string;
    accentPressed: string;
    accentSubtle: string;
    accentText: string;
    badgeBackground: string;
    badgeText: string;
    inProgressDot: string;
  };
  dark: {
    accent: string;
    accentPressed: string;
    accentSubtle: string;
    accentText: string;
    badgeBackground: string;
    badgeText: string;
    inProgressDot: string;
  };
}

export interface BaseThemeOption {
  id: ThemePreference;
  label: string;
  subtitle: string;
  previewBg: string;
  previewSurface: string;
  isDarkPreview: boolean;
}

export interface StyleComboPreset {
  id: string;
  name: string;
  subtitle: string;
  theme: ThemePreference;
  accentTint: AccentTintId;
}

export const ACCENT_TINT_OPTIONS: AccentTintOption[] = [
  {
    id: 'slate',
    label: 'Classic Neutral',
    swatch: '#2C3440',
    light: {
      accent: '#2C3440',
      accentPressed: '#1A2029',
      accentSubtle: '#ECEEF2',
      accentText: '#FFFFFF',
      badgeBackground: '#E8EBF0',
      badgeText: '#242B35',
      inProgressDot: '#4B5563',
    },
    dark: {
      accent: '#94A3B8',
      accentPressed: '#7C8CA3',
      accentSubtle: '#262A30',
      accentText: '#0B0D10',
      badgeBackground: '#2B3038',
      badgeText: '#D5DCE6',
      inProgressDot: '#B0BCCB',
    },
  },
  {
    id: 'ocean',
    label: 'Ocean Blue',
    swatch: '#2563EB',
    light: {
      accent: '#005EC4',
      accentPressed: '#004899',
      accentSubtle: '#EBF3FE',
      accentText: '#FFFFFF',
      badgeBackground: '#E2EEFD',
      badgeText: '#004899',
      inProgressDot: '#2563EB',
    },
    dark: {
      accent: '#58A6FF',
      accentPressed: '#3B8CEB',
      accentSubtle: '#17273C',
      accentText: '#06111F',
      badgeBackground: '#1C304A',
      badgeText: '#A8D1FF',
      inProgressDot: '#79B8FF',
    },
  },
  {
    id: 'pine',
    label: 'Spruce Green',
    swatch: '#2E8B57',
    light: {
      accent: '#185C37',
      accentPressed: '#0F4026',
      accentSubtle: '#EAF2ED',
      accentText: '#FFFFFF',
      badgeBackground: '#E4ECE7',
      badgeText: '#144B2D',
      inProgressDot: '#26804E',
    },
    dark: {
      accent: '#4CC380',
      accentPressed: '#38A467',
      accentSubtle: '#1B3627',
      accentText: '#07170F',
      badgeBackground: '#1F3F2D',
      badgeText: '#8CE5B2',
      inProgressDot: '#68D095',
    },
  },
  {
    id: 'crimson',
    label: 'Crimson',
    swatch: '#E53935',
    light: {
      accent: '#C62828',
      accentPressed: '#9A1B1B',
      accentSubtle: '#FDECEC',
      accentText: '#FFFFFF',
      badgeBackground: '#FBE4E4',
      badgeText: '#9A1B1B',
      inProgressDot: '#E53935',
    },
    dark: {
      accent: '#FF6B6B',
      accentPressed: '#E65050',
      accentSubtle: '#351A1C',
      accentText: '#1A0505',
      badgeBackground: '#401F21',
      badgeText: '#FFB0B0',
      inProgressDot: '#FF8585',
    },
  },
  {
    id: 'overcast',
    label: 'Warm Orange',
    swatch: '#F97316',
    light: {
      accent: '#C2410C',
      accentPressed: '#9A3412',
      accentSubtle: '#FFF1E6',
      accentText: '#FFFFFF',
      badgeBackground: '#FFEDD5',
      badgeText: '#9A3412',
      inProgressDot: '#EA580C',
    },
    dark: {
      accent: '#FB923C',
      accentPressed: '#EA7A22',
      accentSubtle: '#352212',
      accentText: '#1A0D04',
      badgeBackground: '#402915',
      badgeText: '#FDBA74',
      inProgressDot: '#FDBA74',
    },
  },
  {
    id: 'bitcoin',
    label: 'Amber Gold',
    swatch: '#F7931A',
    light: {
      accent: '#A84B07',
      accentPressed: '#8A3C04',
      accentSubtle: '#FEF4DC',
      accentText: '#FFFFFF',
      badgeBackground: '#FDE8B4',
      badgeText: '#78350F',
      inProgressDot: '#D97706',
    },
    dark: {
      accent: '#F7931A',
      accentPressed: '#D97B0E',
      accentSubtle: '#35240E',
      accentText: '#170E03',
      badgeBackground: '#402B11',
      badgeText: '#FCD34D',
      inProgressDot: '#FBBF24',
    },
  },
  {
    id: 'violet',
    label: 'Violet',
    swatch: '#8B5CF6',
    light: {
      accent: '#6D28D9',
      accentPressed: '#5B21B6',
      accentSubtle: '#F1EBFE',
      accentText: '#FFFFFF',
      badgeBackground: '#EDE9FE',
      badgeText: '#5B21B6',
      inProgressDot: '#7C3AED',
    },
    dark: {
      accent: '#B095FF',
      accentPressed: '#9474F5',
      accentSubtle: '#281E40',
      accentText: '#120A24',
      badgeBackground: '#32254E',
      badgeText: '#E2D9FF',
      inProgressDot: '#C8B5FF',
    },
  },
  {
    id: 'coral',
    label: 'Coral',
    swatch: '#F43F5E',
    light: {
      accent: '#BE123C',
      accentPressed: '#9F1239',
      accentSubtle: '#FFEAF0',
      accentText: '#FFFFFF',
      badgeBackground: '#FFE4E6',
      badgeText: '#9F1239',
      inProgressDot: '#E11D48',
    },
    dark: {
      accent: '#FB7185',
      accentPressed: '#F43F5E',
      accentSubtle: '#361923',
      accentText: '#1C060D',
      badgeBackground: '#421E2A',
      badgeText: '#FECDD3',
      inProgressDot: '#FDA4AF',
    },
  },
  {
    id: 'teal',
    label: 'Teal',
    swatch: '#14B8A6',
    light: {
      accent: '#0F766E',
      accentPressed: '#115E59',
      accentSubtle: '#E6F7F5',
      accentText: '#FFFFFF',
      badgeBackground: '#CCFBF1',
      badgeText: '#115E59',
      inProgressDot: '#0D9488',
    },
    dark: {
      accent: '#2DD4BF',
      accentPressed: '#14B8A6',
      accentSubtle: '#153432',
      accentText: '#041A18',
      badgeBackground: '#1A3F3D',
      badgeText: '#99F6E4',
      inProgressDot: '#5EEAD4',
    },
  },
];

export const BASE_THEME_OPTIONS: BaseThemeOption[] = [
  {
    id: 'system',
    label: 'System',
    subtitle: 'Matches your device light & dark mode',
    previewBg: '#1C1C1E',
    previewSurface: '#F2F2F7',
    isDarkPreview: true,
  },
  {
    id: 'light',
    label: 'Crisp Light',
    subtitle: 'Pure white canvas & clean neutral surfaces',
    previewBg: '#FFFFFF',
    previewSurface: '#F2F2F7',
    isDarkPreview: false,
  },
  {
    id: 'dark',
    label: 'Charcoal Dark',
    subtitle: 'Low-glare neutral charcoal surfaces',
    previewBg: '#111113',
    previewSurface: '#1C1C1E',
    isDarkPreview: true,
  },
  {
    id: 'oled',
    label: 'OLED Black',
    subtitle: 'Pure #000000 background for OLED screens',
    previewBg: '#000000',
    previewSurface: '#121214',
    isDarkPreview: true,
  },
  {
    id: 'sepia',
    label: 'Warm Sepia',
    subtitle: 'Paper-warm light mode easy on the eyes',
    previewBg: '#F8F3E8',
    previewSurface: '#EFE7D6',
    isDarkPreview: false,
  },
  {
    id: 'forest',
    label: 'Spruce Forest',
    subtitle: 'Optional deep evergreen dark palette',
    previewBg: '#081B12',
    previewSurface: '#0F2A1D',
    isDarkPreview: true,
  },
];

export const STYLE_COMBO_PRESETS: StyleComboPreset[] = [
  {
    id: 'classic_neutral',
    name: 'Classic Neutral',
    subtitle: 'Default · System light & dark + Classic Slate',
    theme: 'system',
    accentTint: 'slate',
  },
  {
    id: 'clean_blue',
    name: 'Clean Blue',
    subtitle: 'System light & dark + Ocean Blue',
    theme: 'system',
    accentTint: 'ocean',
  },
  {
    id: 'crisp_light',
    name: 'Crisp Light',
    subtitle: 'Pure white + Classic Slate',
    theme: 'light',
    accentTint: 'slate',
  },
  {
    id: 'nordic_slate',
    name: 'Nordic Slate',
    subtitle: 'Charcoal dark + Ocean Blue',
    theme: 'dark',
    accentTint: 'ocean',
  },
  {
    id: 'oled_neutral',
    name: 'OLED Black',
    subtitle: 'True black + Classic Slate',
    theme: 'oled',
    accentTint: 'slate',
  },
  {
    id: 'downcast_dark',
    name: 'Crimson Dark',
    subtitle: 'Charcoal dark + Crimson',
    theme: 'dark',
    accentTint: 'crimson',
  },
  {
    id: 'bitcoin_midnight',
    name: 'Amber Midnight',
    subtitle: 'OLED black + Amber Gold',
    theme: 'oled',
    accentTint: 'bitcoin',
  },
  {
    id: 'warm_sepia',
    name: 'Warm Sepia',
    subtitle: 'Parchment light + Warm Orange',
    theme: 'sepia',
    accentTint: 'overcast',
  },
  {
    id: 'pine_forest',
    name: 'Spruce Forest',
    subtitle: 'Deep evergreen + Spruce Green',
    theme: 'forest',
    accentTint: 'pine',
  },
];

const BASE_SURFACES: Record<
  Exclude<ThemePreference, 'system'>,
  {
    isDark: boolean;
    pineBg: string;
    background: string;
    groupedBackground: string;
    surface: string;
    surfaceElevated: string;
    surfaceHighlight: string;
    tabBarBackground: string;
    headerBackground: string;
    text: string;
    textSecondary: string;
    textTertiary: string;
    textMuted: string;
    separator: string;
    border: string;
    playedCheck: string;
    starred: string;
    destructive: string;
    destructiveSubtle: string;
    warning: string;
    playerBackground: string;
    scrubberTrack: string;
    scrubberThumb: string;
    artworkPlaceholder: string;
  }
> = {
  light: {
    isDark: false,
    pineBg: '#0D2B1D',
    background: '#FFFFFF',
    groupedBackground: '#F2F2F7',
    surface: '#FFFFFF',
    surfaceElevated: '#F8F8FA',
    surfaceHighlight: '#ECECF0',
    tabBarBackground: '#F8F8FA',
    headerBackground: '#F8F8FA',
    text: '#1C1C1E',
    textSecondary: '#545458',
    textTertiary: '#6C6C70',
    textMuted: '#707075',
    separator: '#D8D8DC',
    border: '#C7C7CC',
    playedCheck: '#6E6E73',
    starred: '#B45309',
    destructive: '#C62828',
    destructiveSubtle: '#FDECEC',
    warning: '#A15C07',
    playerBackground: '#F8F8FA',
    scrubberTrack: '#D8D8DC',
    scrubberThumb: '#1C1C1E',
    artworkPlaceholder: '#E5E5EA',
  },
  dark: {
    isDark: true,
    pineBg: '#0D2B1D',
    background: '#111113',
    groupedBackground: '#000000',
    surface: '#1C1C1E',
    surfaceElevated: '#262629',
    surfaceHighlight: '#2E2E32',
    tabBarBackground: '#141416',
    headerBackground: '#141416',
    text: '#F5F5F7',
    textSecondary: '#AEAEB2',
    textTertiary: '#96969C',
    textMuted: '#8C8C93',
    separator: '#2C2C30',
    border: '#38383D',
    playedCheck: '#8C8C93',
    starred: '#F5B841',
    destructive: '#FF5A57',
    destructiveSubtle: '#351A1C',
    warning: '#F5A623',
    playerBackground: '#111113',
    scrubberTrack: '#36363B',
    scrubberThumb: '#F5F5F7',
    artworkPlaceholder: '#2C2C2E',
  },
  oled: {
    isDark: true,
    pineBg: '#0D2B1D',
    background: '#000000',
    groupedBackground: '#000000',
    surface: '#121214',
    surfaceElevated: '#1C1C1F',
    surfaceHighlight: '#27272B',
    tabBarBackground: '#000000',
    headerBackground: '#000000',
    text: '#F5F7FA',
    textSecondary: '#ADADB2',
    textTertiary: '#94949B',
    textMuted: '#8A8A91',
    separator: '#242428',
    border: '#323238',
    playedCheck: '#8A8A91',
    starred: '#F5B841',
    destructive: '#FF5A57',
    destructiveSubtle: '#351A1C',
    warning: '#F5A623',
    playerBackground: '#000000',
    scrubberTrack: '#2C2C30',
    scrubberThumb: '#FFFFFF',
    artworkPlaceholder: '#1E1E22',
  },
  forest: {
    isDark: true,
    pineBg: '#0D2B1D',
    background: '#081B12',
    groupedBackground: '#05120C',
    surface: '#0F2A1D',
    surfaceElevated: '#173A29',
    surfaceHighlight: '#204C36',
    tabBarBackground: '#091E14',
    headerBackground: '#0A2116',
    text: '#F0F7F3',
    textSecondary: '#A8C7B5',
    textTertiary: '#94B9A4',
    textMuted: '#8CB39D',
    separator: '#1F4431',
    border: '#2A5940',
    playedCheck: '#8CB39D',
    starred: '#F5B841',
    destructive: '#FF6B68',
    destructiveSubtle: '#3A1D20',
    warning: '#F5A623',
    playerBackground: '#07170F',
    scrubberTrack: '#224A35',
    scrubberThumb: '#F0F7F3',
    artworkPlaceholder: '#173A29',
  },
  sepia: {
    isDark: false,
    pineBg: '#0D2B1D',
    background: '#F8F3E8',
    groupedBackground: '#EFE7D6',
    surface: '#FBF7EE',
    surfaceElevated: '#F2E9D8',
    surfaceHighlight: '#E6DAC4',
    tabBarBackground: '#F4ECDC',
    headerBackground: '#F4ECDC',
    text: '#241C14',
    textSecondary: '#594B3C',
    textTertiary: '#6D5D4C',
    textMuted: '#6C5C4B',
    separator: '#D8CCB6',
    border: '#C8B99F',
    playedCheck: '#6C5C4B',
    starred: '#B45309',
    destructive: '#B92B22',
    destructiveSubtle: '#F9E5E3',
    warning: '#9A5400',
    playerBackground: '#F4ECDC',
    scrubberTrack: '#D4C7AF',
    scrubberThumb: '#241C14',
    artworkPlaceholder: '#E4D8C1',
  },
};

export function getAccentTintOption(accentTint?: AccentTintId): AccentTintOption {
  return (
    ACCENT_TINT_OPTIONS.find((opt) => opt.id === accentTint) ?? ACCENT_TINT_OPTIONS[0]
  );
}

const RESOLVED_THEME_CACHE = new Map<string, PineTheme>();

export function resolveTheme(
  preference: ThemePreference,
  systemScheme: 'light' | 'dark' | null | undefined,
  accentTint: AccentTintId = 'slate'
): PineTheme {
  const baseId: Exclude<ThemePreference, 'system'> =
    preference === 'system'
      ? systemScheme === 'dark'
        ? 'dark'
        : 'light'
      : BASE_SURFACES[preference]
        ? preference
        : 'dark';

  const accentOpt = getAccentTintOption(accentTint);
  const cacheKey = `${baseId}:${accentOpt.id}`;
  const cached = RESOLVED_THEME_CACHE.get(cacheKey);
  if (cached) {
    return cached;
  }

  const base = BASE_SURFACES[baseId];
  const accentSet = base.isDark ? accentOpt.dark : accentOpt.light;

  const colors: PineThemeColors = Object.freeze({
    ...base,
    accent: accentSet.accent,
    accentPressed: accentSet.accentPressed,
    accentSubtle: accentSet.accentSubtle,
    accentText: accentSet.accentText,
    unplayedDot: accentSet.accent,
    inProgressDot: accentSet.inProgressDot,
    badgeBackground: accentSet.badgeBackground,
    badgeText: accentSet.badgeText,
    downloadActive: accentSet.accent,
    downloadedBadge: accentSet.accent,
    scrubberFill: accentSet.accent,
    scrubberThumb: base.isDark ? base.scrubberThumb : accentSet.accent,
  });

  const resolved: PineTheme = Object.freeze({
    isDark: base.isDark,
    baseId,
    accentId: accentOpt.id,
    colors,
  });

  RESOLVED_THEME_CACHE.set(cacheKey, resolved);
  return resolved;
}

export function getActiveStyleLabel(
  preference: ThemePreference,
  accentTint: AccentTintId = 'slate'
): string {
  const matchedCombo = STYLE_COMBO_PRESETS.find(
    (c) => c.theme === preference && c.accentTint === accentTint
  );
  if (matchedCombo) return matchedCombo.name;
  const baseLabel =
    BASE_THEME_OPTIONS.find((b) => b.id === preference)?.label ?? 'System';
  const accentLabel = getAccentTintOption(accentTint).label;
  return `${baseLabel} • ${accentLabel}`;
}

export const LIGHT_THEME: PineTheme = resolveTheme('light', 'light', 'slate');
export const DARK_THEME: PineTheme = resolveTheme('dark', 'dark', 'slate');

/**
 * Native iOS Human Interface Guidelines typography tokens (Apple San Francisco on iOS,
 * native system sans on Android — zero external web fonts and zero manual negative
 * letterSpacing so CoreText preserves San Francisco's optical tracking tables).
 */
export const PINE_TYPOGRAPHY = {
  screenHeader: {
    fontSize: 17,
    fontWeight: '600' as const,
  },
  sectionHeading: {
    fontSize: 13,
    fontWeight: '400' as const,
  },
  rowTitle: {
    fontSize: 17,
    fontWeight: '400' as const,
  },
  displayTitle: {
    fontSize: 22,
    fontWeight: '700' as const,
  },
  tabular: {
    fontVariant: ['tabular-nums'] as ['tabular-nums'],
  },
} as const;
