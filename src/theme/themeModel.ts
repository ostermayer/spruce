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
    id: 'pine',
    label: 'Spruce Green',
    swatch: '#34C759',
    light: {
      accent: '#185C37',
      accentPressed: '#0F4026',
      accentSubtle: '#E6F2EB',
      accentText: '#FFFFFF',
      badgeBackground: '#E4ECE7',
      badgeText: '#144B2D',
      inProgressDot: '#26804E',
    },
    dark: {
      accent: '#46B877',
      accentPressed: '#349B61',
      accentSubtle: '#143222',
      accentText: '#07170F',
      badgeBackground: '#1A3626',
      badgeText: '#7CE0A6',
      inProgressDot: '#5CC98A',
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
      accent: '#FF5252',
      accentPressed: '#E03E3E',
      accentSubtle: '#351517',
      accentText: '#1A0505',
      badgeBackground: '#3D181A',
      badgeText: '#FF9A9A',
      inProgressDot: '#FF6E6E',
    },
  },
  {
    id: 'overcast',
    label: 'Overcast Orange',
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
      accentSubtle: '#331F0E',
      accentText: '#1A0D04',
      badgeBackground: '#3B2310',
      badgeText: '#FDBA74',
      inProgressDot: '#FDBA74',
    },
  },
  {
    id: 'bitcoin',
    label: 'Bitcoin Gold',
    swatch: '#F7931A',
    light: {
      accent: '#B45309',
      accentPressed: '#92400E',
      accentSubtle: '#FEF3C7',
      accentText: '#FFFFFF',
      badgeBackground: '#FDE68A',
      badgeText: '#78350F',
      inProgressDot: '#D97706',
    },
    dark: {
      accent: '#F7931A',
      accentPressed: '#D97B0E',
      accentSubtle: '#34220B',
      accentText: '#170E03',
      badgeBackground: '#3B270D',
      badgeText: '#FCD34D',
      inProgressDot: '#FBBF24',
    },
  },
  {
    id: 'ocean',
    label: 'Ocean Blue',
    swatch: '#2563EB',
    light: {
      accent: '#1D4ED8',
      accentPressed: '#1E40AF',
      accentSubtle: '#E8F0FE',
      accentText: '#FFFFFF',
      badgeBackground: '#DBEAFE',
      badgeText: '#1E40AF',
      inProgressDot: '#2563EB',
    },
    dark: {
      accent: '#4DA3FF',
      accentPressed: '#3489E6',
      accentSubtle: '#12263D',
      accentText: '#051121',
      badgeBackground: '#162D47',
      badgeText: '#93C5FD',
      inProgressDot: '#60A5FA',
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
      accent: '#A78BFA',
      accentPressed: '#8B5CF6',
      accentSubtle: '#261A3D',
      accentText: '#120A24',
      badgeBackground: '#2D1E47',
      badgeText: '#DDD6FE',
      inProgressDot: '#C4B5FD',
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
      accentSubtle: '#361520',
      accentText: '#1C060D',
      badgeBackground: '#3E1925',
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
      accentSubtle: '#10302E',
      accentText: '#041A18',
      badgeBackground: '#133835',
      badgeText: '#99F6E4',
      inProgressDot: '#5EEAD4',
    },
  },
];

export const BASE_THEME_OPTIONS: BaseThemeOption[] = [
  {
    id: 'system',
    label: 'System',
    subtitle: 'Matches iOS / Android light & dark mode',
    previewBg: '#1C231F',
    previewSurface: '#F2F2F7',
    isDarkPreview: true,
  },
  {
    id: 'light',
    label: 'Crisp Light',
    subtitle: 'Clean white canvas & soft grouped cards',
    previewBg: '#FFFFFF',
    previewSurface: '#F2F2F7',
    isDarkPreview: false,
  },
  {
    id: 'dark',
    label: 'Charcoal Dark',
    subtitle: 'Low-glare dark obsidian surfaces',
    previewBg: '#0B0E0C',
    previewSurface: '#151A17',
    isDarkPreview: true,
  },
  {
    id: 'oled',
    label: 'OLED Black',
    subtitle: 'Pure #000000 background for OLED screens',
    previewBg: '#000000',
    previewSurface: '#0E100F',
    isDarkPreview: true,
  },
  {
    id: 'forest',
    label: 'Spruce Forest',
    subtitle: 'Deep signature evergreen #0D2B1D palette',
    previewBg: '#081B12',
    previewSurface: '#0F2E20',
    isDarkPreview: true,
  },
  {
    id: 'sepia',
    label: 'Warm Sepia',
    subtitle: 'Paper-warm light mode easy on the eyes',
    previewBg: '#F7F1E4',
    previewSurface: '#EFE6D5',
    isDarkPreview: false,
  },
];

export const STYLE_COMBO_PRESETS: StyleComboPreset[] = [
  {
    id: 'pine_forest',
    name: 'Spruce Forest',
    subtitle: 'Deep evergreen + Spruce Green',
    theme: 'forest',
    accentTint: 'pine',
  },
  {
    id: 'downcast_dark',
    name: 'Downcast Dark',
    subtitle: 'Charcoal dark + Classic Crimson',
    theme: 'dark',
    accentTint: 'crimson',
  },
  {
    id: 'oled_emerald',
    name: 'OLED Black',
    subtitle: 'True black + Emerald Green',
    theme: 'oled',
    accentTint: 'pine',
  },
  {
    id: 'bitcoin_midnight',
    name: 'Bitcoin Midnight',
    subtitle: 'OLED black + Bitcoin Gold',
    theme: 'oled',
    accentTint: 'bitcoin',
  },
  {
    id: 'nordic_slate',
    name: 'Nordic Slate',
    subtitle: 'Charcoal dark + Ocean Blue',
    theme: 'dark',
    accentTint: 'ocean',
  },
  {
    id: 'warm_sepia',
    name: 'Warm Sepia',
    subtitle: 'Parchment light + Amber Orange',
    theme: 'sepia',
    accentTint: 'overcast',
  },
  {
    id: 'crisp_light',
    name: 'Crisp Light',
    subtitle: 'Clean white + Spruce Green',
    theme: 'light',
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
    surfaceElevated: '#F9FAF9',
    surfaceHighlight: '#ECEFED',
    tabBarBackground: '#F7F8F7',
    headerBackground: '#F7F8F7',
    text: '#111613',
    textSecondary: '#58625C',
    textTertiary: '#8A948E',
    textMuted: '#99A19C',
    separator: '#DCDFD9',
    border: '#CDD2CE',
    playedCheck: '#94A099',
    starred: '#D98A16',
    destructive: '#C9302C',
    warning: '#C77700',
    playerBackground: '#F6F8F6',
    scrubberTrack: '#D4DCD7',
    scrubberThumb: '#185C37',
    artworkPlaceholder: '#143826',
  },
  dark: {
    isDark: true,
    pineBg: '#0D2B1D',
    background: '#0B0E0C',
    groupedBackground: '#000000',
    surface: '#151A17',
    surfaceElevated: '#1C231F',
    surfaceHighlight: '#242D28',
    tabBarBackground: '#101512',
    headerBackground: '#101512',
    text: '#F2F6F3',
    textSecondary: '#9CA8A1',
    textTertiary: '#6B7770',
    textMuted: '#5D6862',
    separator: '#252E29',
    border: '#2E3933',
    playedCheck: '#5E6B63',
    starred: '#F0B23A',
    destructive: '#EF5350',
    warning: '#F0A538',
    playerBackground: '#0B0F0D',
    scrubberTrack: '#2A352F',
    scrubberThumb: '#F2F6F3',
    artworkPlaceholder: '#0D2B1D',
  },
  oled: {
    isDark: true,
    pineBg: '#0D2B1D',
    background: '#000000',
    groupedBackground: '#000000',
    surface: '#0E1110',
    surfaceElevated: '#161A18',
    surfaceHighlight: '#1F2623',
    tabBarBackground: '#000000',
    headerBackground: '#000000',
    text: '#F5F7F6',
    textSecondary: '#9AA39E',
    textTertiary: '#68716C',
    textMuted: '#57605B',
    separator: '#1D2421',
    border: '#262F2B',
    playedCheck: '#5A645E',
    starred: '#F0B23A',
    destructive: '#EF5350',
    warning: '#F0A538',
    playerBackground: '#000000',
    scrubberTrack: '#262C29',
    scrubberThumb: '#FFFFFF',
    artworkPlaceholder: '#0D1E15',
  },
  forest: {
    isDark: true,
    pineBg: '#0D2B1D',
    background: '#081B12',
    groupedBackground: '#05120C',
    surface: '#0F2A1D',
    surfaceElevated: '#153726',
    surfaceHighlight: '#1C4631',
    tabBarBackground: '#091E14',
    headerBackground: '#0A2116',
    text: '#F0F7F3',
    textSecondary: '#9CBBA9',
    textTertiary: '#6D8F7B',
    textMuted: '#5C7C69',
    separator: '#1C3F2D',
    border: '#244E38',
    playedCheck: '#5F826E',
    starred: '#F5B841',
    destructive: '#F26461',
    warning: '#F0A538',
    playerBackground: '#07170F',
    scrubberTrack: '#1E4330',
    scrubberThumb: '#F0F7F3',
    artworkPlaceholder: '#0D2B1D',
  },
  sepia: {
    isDark: false,
    pineBg: '#0D2B1D',
    background: '#F8F3E8',
    groupedBackground: '#EFE7D6',
    surface: '#FBF7EE',
    surfaceElevated: '#F4ECDC',
    surfaceHighlight: '#E7DEC9',
    tabBarBackground: '#F4ECDC',
    headerBackground: '#F4ECDC',
    text: '#2B2218',
    textSecondary: '#6A5B4B',
    textTertiary: '#938370',
    textMuted: '#A19280',
    separator: '#DDD2BE',
    border: '#CFC2AA',
    playedCheck: '#9C8C79',
    starred: '#C97B10',
    destructive: '#B93228',
    warning: '#B96B00',
    playerBackground: '#F4ECDC',
    scrubberTrack: '#D8CCB6',
    scrubberThumb: '#2B2218',
    artworkPlaceholder: '#3E3022',
  },
};

export function getAccentTintOption(accentTint?: AccentTintId): AccentTintOption {
  return (
    ACCENT_TINT_OPTIONS.find((opt) => opt.id === accentTint) ?? ACCENT_TINT_OPTIONS[0]
  );
}

export function resolveTheme(
  preference: ThemePreference,
  systemScheme: 'light' | 'dark' | null | undefined,
  accentTint: AccentTintId = 'pine'
): PineTheme {
  const baseId: Exclude<ThemePreference, 'system'> =
    preference === 'system'
      ? systemScheme === 'dark'
        ? 'dark'
        : 'light'
      : BASE_SURFACES[preference]
        ? preference
        : 'dark';

  const base = BASE_SURFACES[baseId];
  const accentOpt = getAccentTintOption(accentTint);
  const accentSet = base.isDark ? accentOpt.dark : accentOpt.light;

  return {
    isDark: base.isDark,
    baseId,
    accentId: accentOpt.id,
    colors: {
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
    },
  };
}

export function getActiveStyleLabel(
  preference: ThemePreference,
  accentTint: AccentTintId = 'pine'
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

export const LIGHT_THEME: PineTheme = resolveTheme('light', 'light', 'pine');
export const DARK_THEME: PineTheme = resolveTheme('dark', 'dark', 'pine');

/**
 * Overcast-inspired native system typography tokens (Apple San Francisco on iOS,
 * native system sans on Android — zero external web fonts).
 * Calm medium-weight headings with subtle tight display tracking and tabular numerals
 * for timers, durations, and playback speeds.
 */
export const PINE_TYPOGRAPHY = {
  screenHeader: {
    fontSize: 17,
    fontWeight: '600' as const,
  },
  sectionHeading: {
    fontSize: 15,
    fontWeight: '500' as const,
    letterSpacing: -0.2,
  },
  rowTitle: {
    fontSize: 16.5,
    fontWeight: '500' as const,
    letterSpacing: -0.2,
  },
  displayTitle: {
    fontSize: 22,
    fontWeight: '600' as const,
    letterSpacing: -0.3,
  },
  tabular: {
    fontVariant: ['tabular-nums'] as ['tabular-nums'],
  },
} as const;
