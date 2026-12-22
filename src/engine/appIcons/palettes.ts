/**
 * Pure color palettes and shared types for Spruce's App Icon Picker.
 * Zero React Native / Expo / Node imports so both Node scripts and
 * react-native-svg (SvgXml) consume this module directly.
 */

export type IconPicture = 'classic' | 'nightSky' | 'winter' | 'pixel' | 'retro';

export type IconColor = 'forest' | 'midnight' | 'snow' | 'ember' | 'ocean' | 'aurora';

export type IconLayer = 'full' | 'foreground' | 'background' | 'monochrome';

export interface IconPalette {
  /** Single solid hex background or a two-stop [top, bottom] gradient. */
  background: string | [string, string];
  /** Primary spruce silhouette color. */
  tree: string;
  /** Secondary motif color (stars, moon, snowflakes, pixel waves, retro badge). */
  accent: string;
}

export const ICON_PALETTES: Record<IconColor, IconPalette> = {
  forest: {
    background: '#0D2B1D',
    tree: '#FFFFFF',
    accent: '#6CE5A8',
  },
  midnight: {
    background: ['#0B122B', '#1B2A59'],
    tree: '#F8FAFF',
    accent: '#F7C96B',
  },
  snow: {
    background: ['#F5F9FC', '#DCE8F2'],
    tree: '#0D2B1D',
    accent: '#226291',
  },
  ember: {
    background: ['#330C18', '#7D2419'],
    tree: '#FFF6E8',
    accent: '#FFAF42',
  },
  ocean: {
    background: ['#071E36', '#0E566A'],
    tree: '#F2FEFC',
    accent: '#4DE8E0',
  },
  aurora: {
    background: ['#2B104A', '#0E4E5A'],
    tree: '#F4F7FF',
    accent: '#5EF7C5',
  },
};
