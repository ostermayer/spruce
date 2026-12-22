import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALTERNATE_ICON_CHOICES,
  DEFAULT_ICON_CHOICE,
  formatIconChoiceLabel,
  getIconColorName,
  getIconPictureName,
  ICON_COLORS,
  ICON_PICTURES,
  iconChoiceFromNative,
  iconChoicesEqual,
  iconPictureKebab,
  nativeIconName,
  type IconChoice,
} from '../appIcons/catalog';
import { ICON_PALETTES } from '../appIcons/palettes';

describe('App icon catalog', () => {
  it('lists the 5 pictures and 6 colors in approved display order with exact names', () => {
    assert.deepEqual(
      ICON_PICTURES.map((p) => ({ id: p.id, name: p.name })),
      [
        { id: 'classic', name: 'Classic' },
        { id: 'nightSky', name: 'Night Sky' },
        { id: 'winter', name: 'Winter' },
        { id: 'pixel', name: 'Pixel' },
        { id: 'retro', name: 'Retro' },
      ]
    );
    assert.deepEqual(
      ICON_COLORS.map((c) => ({ id: c.id, name: c.name })),
      [
        { id: 'forest', name: 'Forest' },
        { id: 'midnight', name: 'Midnight' },
        { id: 'snow', name: 'Snow' },
        { id: 'ember', name: 'Ember' },
        { id: 'ocean', name: 'Ocean' },
        { id: 'aurora', name: 'Aurora' },
      ]
    );
    assert.deepEqual(
      ICON_COLORS.map((c) => c.id),
      Object.keys(ICON_PALETTES)
    );
    assert.deepEqual(DEFAULT_ICON_CHOICE, { picture: 'classic', color: 'forest' });
  });

  it('maps choices to PascalCase native names and Classic + Forest to null', () => {
    assert.equal(nativeIconName(DEFAULT_ICON_CHOICE), null);
    assert.equal(nativeIconName({ picture: 'classic', color: 'forest' }), null);
    assert.equal(nativeIconName({ picture: 'nightSky', color: 'ember' }), 'NightSkyEmber');
    assert.equal(nativeIconName({ picture: 'classic', color: 'midnight' }), 'ClassicMidnight');
    assert.equal(nativeIconName({ picture: 'winter', color: 'snow' }), 'WinterSnow');
    assert.equal(nativeIconName({ picture: 'pixel', color: 'ocean' }), 'PixelOcean');
    assert.equal(nativeIconName({ picture: 'retro', color: 'aurora' }), 'RetroAurora');
  });

  it('produces 30 unique native names across all 5 x 6 combinations and 29 alternates in display order', () => {
    const allNames: (string | null)[] = [];
    for (const pic of ICON_PICTURES) {
      for (const col of ICON_COLORS) {
        allNames.push(nativeIconName({ picture: pic.id, color: col.id }));
      }
    }
    assert.equal(allNames.length, 30);
    assert.equal(new Set(allNames).size, 30);
    assert.equal(allNames.filter((n) => n === null).length, 1);

    assert.equal(ALTERNATE_ICON_CHOICES.length, 29);
    assert.deepEqual(ALTERNATE_ICON_CHOICES[0], { picture: 'classic', color: 'midnight' });
    assert.deepEqual(ALTERNATE_ICON_CHOICES[ALTERNATE_ICON_CHOICES.length - 1], {
      picture: 'retro',
      color: 'aurora',
    });
    for (const choice of ALTERNATE_ICON_CHOICES) {
      const name = nativeIconName(choice);
      assert.ok(typeof name === 'string' && name.length > 0);
      assert.match(name, /^[A-Z][A-Za-z]+$/, `expected PascalCase ASCII name, got ${name}`);
      assert.notEqual(name, 'Default');
    }
  });

  it('round-trips all 29 alternates through iconChoiceFromNative and maps unknown or default names to Classic + Forest', () => {
    for (const choice of ALTERNATE_ICON_CHOICES) {
      const nativeName = nativeIconName(choice);
      assert.ok(nativeName !== null);
      assert.deepEqual(iconChoiceFromNative(nativeName), choice);
    }

    // Review Focus 3: null, undefined, Default, empty, unknown, wrong case, prototype keys -> default
    const fallbackInputs: (string | null | undefined)[] = [
      null,
      undefined,
      'Default',
      'ClassicForest',
      '',
      ' ',
      'NightSkyPlaid',
      'nightskyember',
      'NIGHTSKYEMBER',
      'NightSkyEmber ',
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
    ];
    for (const input of fallbackInputs) {
      assert.deepEqual(
        iconChoiceFromNative(input),
        DEFAULT_ICON_CHOICE,
        `expected default for ${JSON.stringify(input)}`
      );
    }

    // Never leaks a mutable shared reference
    const first = iconChoiceFromNative(null);
    first.color = 'ember';
    assert.deepEqual(iconChoiceFromNative(null), DEFAULT_ICON_CHOICE);
    assert.deepEqual(DEFAULT_ICON_CHOICE, { picture: 'classic', color: 'forest' });
  });

  it('guards nativeIconName against invalid runtime inputs', () => {
    assert.equal(
      nativeIconName({ picture: '__proto__' as IconChoice['picture'], color: 'forest' }),
      null
    );
    assert.equal(
      nativeIconName({ picture: 'classic', color: 'constructor' as IconChoice['color'] }),
      null
    );
  });

  it('provides equality, display label, and kebab-case helpers', () => {
    assert.equal(
      iconChoicesEqual({ picture: 'nightSky', color: 'ember' }, { picture: 'nightSky', color: 'ember' }),
      true
    );
    assert.equal(
      iconChoicesEqual({ picture: 'nightSky', color: 'ember' }, { picture: 'nightSky', color: 'ocean' }),
      false
    );
    assert.equal(getIconPictureName('nightSky'), 'Night Sky');
    assert.equal(getIconColorName('aurora'), 'Aurora');
    assert.equal(formatIconChoiceLabel({ picture: 'nightSky', color: 'ember' }), 'Night Sky · Ember');
    assert.equal(formatIconChoiceLabel(DEFAULT_ICON_CHOICE), 'Classic · Forest');
    assert.equal(iconPictureKebab('classic'), 'classic');
    assert.equal(iconPictureKebab('nightSky'), 'night-sky');
    assert.equal(iconPictureKebab('winter'), 'winter');
    assert.equal(iconPictureKebab('pixel'), 'pixel');
    assert.equal(iconPictureKebab('retro'), 'retro');
  });
});
