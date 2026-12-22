/**
 * Pure single-source catalog for Spruce's 30 app icons (5 pictures x 6 colors).
 * Zero React Native / Expo / Node imports and zero runtime relative imports so
 * Node 22 scripts, Node unit tests, and the Expo app consume this directly.
 */

import type { IconColor, IconPicture } from './palettes';

export type { IconColor, IconPicture } from './palettes';

export interface IconChoice {
  picture: IconPicture;
  color: IconColor;
}

export interface IconPictureOption {
  readonly id: IconPicture;
  readonly name: string;
}

export interface IconColorOption {
  readonly id: IconColor;
  readonly name: string;
}

export const ICON_PICTURES: readonly IconPictureOption[] = Object.freeze([
  Object.freeze({ id: 'classic', name: 'Classic' }),
  Object.freeze({ id: 'nightSky', name: 'Night Sky' }),
  Object.freeze({ id: 'winter', name: 'Winter' }),
  Object.freeze({ id: 'pixel', name: 'Pixel' }),
  Object.freeze({ id: 'retro', name: 'Retro' }),
]);

export const ICON_COLORS: readonly IconColorOption[] = Object.freeze([
  Object.freeze({ id: 'forest', name: 'Forest' }),
  Object.freeze({ id: 'midnight', name: 'Midnight' }),
  Object.freeze({ id: 'snow', name: 'Snow' }),
  Object.freeze({ id: 'ember', name: 'Ember' }),
  Object.freeze({ id: 'ocean', name: 'Ocean' }),
  Object.freeze({ id: 'aurora', name: 'Aurora' }),
]);

export const DEFAULT_ICON_CHOICE: Readonly<IconChoice> = Object.freeze({
  picture: 'classic',
  color: 'forest',
});

const PICTURE_PASCAL = new Map<IconPicture, string>([
  ['classic', 'Classic'],
  ['nightSky', 'NightSky'],
  ['winter', 'Winter'],
  ['pixel', 'Pixel'],
  ['retro', 'Retro'],
]);

const COLOR_PASCAL = new Map<IconColor, string>([
  ['forest', 'Forest'],
  ['midnight', 'Midnight'],
  ['snow', 'Snow'],
  ['ember', 'Ember'],
  ['ocean', 'Ocean'],
  ['aurora', 'Aurora'],
]);

const PICTURE_KEBAB = new Map<IconPicture, string>([
  ['classic', 'classic'],
  ['nightSky', 'night-sky'],
  ['winter', 'winter'],
  ['pixel', 'pixel'],
  ['retro', 'retro'],
]);

const PICTURE_NAME = new Map<IconPicture, string>(ICON_PICTURES.map((p) => [p.id, p.name]));
const COLOR_NAME = new Map<IconColor, string>(ICON_COLORS.map((c) => [c.id, c.name]));

export function iconChoicesEqual(a: IconChoice, b: IconChoice): boolean {
  return a.picture === b.picture && a.color === b.color;
}

/**
 * Returns the PascalCase native alternate icon name (e.g. "NightSkyEmber"),
 * or `null` for the default icon (Classic + Forest) or invalid runtime inputs.
 */
export function nativeIconName(choice: IconChoice): string | null {
  if (!choice) return null;
  if (
    choice.picture === DEFAULT_ICON_CHOICE.picture &&
    choice.color === DEFAULT_ICON_CHOICE.color
  ) {
    return null;
  }
  const pic = PICTURE_PASCAL.get(choice.picture);
  const col = COLOR_PASCAL.get(choice.color);
  if (!pic || !col) return null;
  return `${pic}${col}`;
}

export const ALTERNATE_ICON_CHOICES: readonly Readonly<IconChoice>[] = Object.freeze(
  ICON_PICTURES.flatMap((pic) =>
    ICON_COLORS.filter(
      (col) => !(pic.id === DEFAULT_ICON_CHOICE.picture && col.id === DEFAULT_ICON_CHOICE.color)
    ).map((col) => Object.freeze({ picture: pic.id, color: col.id }))
  )
);

const NATIVE_NAME_TO_CHOICE: ReadonlyMap<string, Readonly<IconChoice>> = new Map(
  ALTERNATE_ICON_CHOICES.flatMap((choice): [string, Readonly<IconChoice>][] => {
    const name = nativeIconName(choice);
    return name ? [[name, choice]] : [];
  })
);

/**
 * Resolves a native icon name from `getAppIconName()` back to an `IconChoice`.
 * `null`, `undefined`, `'Default'`, unknown names, or mismatched casing map to Classic + Forest.
 */
export function iconChoiceFromNative(name: string | null | undefined): IconChoice {
  if (typeof name === 'string') {
    const found = NATIVE_NAME_TO_CHOICE.get(name);
    if (found) {
      return { picture: found.picture, color: found.color };
    }
  }
  return { picture: DEFAULT_ICON_CHOICE.picture, color: DEFAULT_ICON_CHOICE.color };
}

export function getIconPictureName(picture: IconPicture): string {
  return PICTURE_NAME.get(picture) ?? 'Classic';
}

export function getIconColorName(color: IconColor): string {
  return COLOR_NAME.get(color) ?? 'Forest';
}

export function formatIconChoiceLabel(choice: IconChoice): string {
  return `${getIconPictureName(choice.picture)} · ${getIconColorName(choice.color)}`;
}

export function iconPictureKebab(picture: IconPicture): string {
  return PICTURE_KEBAB.get(picture) ?? 'classic';
}
