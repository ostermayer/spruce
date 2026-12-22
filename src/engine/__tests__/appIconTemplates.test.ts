import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { XMLValidator } from 'fast-xml-parser';
import {
  ICON_PALETTES,
  type IconColor,
  type IconLayer,
  type IconPalette,
  type IconPicture,
} from '../appIcons/palettes';
import { renderIconSvg } from '../appIcons/templates';

const ROOT = path.resolve(__dirname, '../../..');

const PICTURES: IconPicture[] = ['classic', 'nightSky', 'winter', 'pixel', 'retro'];
const COLORS: IconColor[] = ['forest', 'midnight', 'snow', 'ember', 'ocean', 'aurora'];
const LAYERS: IconLayer[] = ['full', 'foreground', 'background', 'monochrome'];

const HEX_COLOR_RE = /^#[0-9A-F]{6}$/;

function parseHexChannel(hex: string, offset: number): number {
  const srgb = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const r = parseHexChannel(hex, 1);
  const g = parseHexChannel(hex, 3);
  const b = parseHexChannel(hex, 5);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function backgroundStops(bg: IconPalette['background']): string[] {
  return Array.isArray(bg) ? [bg[0], bg[1]] : [bg];
}

function normalizePathData(d: string): string {
  return d.trim().replace(/\s+/g, ' ');
}

function extractPathDataList(svg: string): string[] {
  const paths: string[] = [];
  const tagRe = /<path\b[^>]*>/g;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRe.exec(svg)) !== null) {
    const dMatch = /\bd="([^"]+)"/.exec(tagMatch[0]);
    if (dMatch) paths.push(normalizePathData(dMatch[1]));
  }
  return paths;
}

function extractIds(svg: string): string[] {
  const ids: string[] = [];
  const re = /\bid="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(svg)) !== null) {
    ids.push(match[1]);
  }
  return ids;
}

function extractColorAttributes(svg: string): { attr: string; value: string }[] {
  const results: { attr: string; value: string }[] = [];
  const re = /\b(fill|stroke|stop-color)="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(svg)) !== null) {
    results.push({ attr: match[1], value: match[2] });
  }
  return results;
}

describe('App icon palettes', () => {
  it('defines exactly the six approved colors with valid hex tokens', () => {
    assert.deepEqual(Object.keys(ICON_PALETTES), COLORS);
    for (const color of COLORS) {
      const palette = ICON_PALETTES[color];
      for (const stop of backgroundStops(palette.background)) {
        assert.match(stop, HEX_COLOR_RE, `${color} background stop ${stop}`);
      }
      assert.match(palette.tree, HEX_COLOR_RE, `${color} tree ${palette.tree}`);
      assert.match(palette.accent, HEX_COLOR_RE, `${color} accent ${palette.accent}`);
    }
  });

  it('keeps Forest aligned with pine-logo.svg brand colors', () => {
    assert.equal(ICON_PALETTES.forest.background, '#0D2B1D');
    assert.equal(ICON_PALETTES.forest.tree, '#FFFFFF');
  });

  it('maintains strong contrast for tree and accent against every background stop', () => {
    for (const color of COLORS) {
      const palette = ICON_PALETTES[color];
      for (const bg of backgroundStops(palette.background)) {
        const treeContrast = contrastRatio(palette.tree, bg);
        assert.ok(
          treeContrast >= 7.0,
          `${color}: tree ${palette.tree} vs bg ${bg} contrast ${treeContrast.toFixed(2)} < 7.0`
        );
        const accentContrast = contrastRatio(palette.accent, bg);
        assert.ok(
          accentContrast >= 3.5,
          `${color}: accent ${palette.accent} vs bg ${bg} contrast ${accentContrast.toFixed(2)} < 3.5`
        );
      }
    }
  });
});

describe('App icon SVG templates', () => {
  it('renders well-formed 1024x1024 SvgXml-safe SVG with no <text> and strict palette colors for all 120 combinations', () => {
    const nonMonochromeGlobalIds = new Map<string, string>();

    for (const picture of PICTURES) {
      for (const color of COLORS) {
        const palette = ICON_PALETTES[color];
        const allowedPaletteColors = new Set<string>([
          ...backgroundStops(palette.background).map((c) => c.toUpperCase()),
          palette.tree.toUpperCase(),
          palette.accent.toUpperCase(),
          'NONE',
          'TRANSPARENT',
        ]);

        for (const layer of LAYERS) {
          const label = `${picture}/${color}/${layer}`;
          const svg = renderIconSvg(picture, palette, layer);

          // Well-formed XML
          const valid = XMLValidator.validate(svg);
          assert.equal(valid, true, `${label} invalid XML: ${JSON.stringify(valid)}`);

          // Root <svg> attributes
          assert.match(svg, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `${label} missing xmlns`);
          assert.match(svg, /^<svg\b[^>]*viewBox="0 0 1024 1024"/, `${label} missing 1024 viewBox`);
          assert.match(svg, /^<svg\b[^>]*width="1024"/, `${label} missing width=1024`);
          assert.match(svg, /^<svg\b[^>]*height="1024"/, `${label} missing height=1024`);

          // Zero text elements
          assert.doesNotMatch(svg, /<text\b/i, `${label} must not contain <text>`);
          assert.doesNotMatch(svg, /<tspan\b/i, `${label} must not contain <tspan>`);

          // react-native-svg SvgXml safety
          assert.doesNotMatch(svg, /<filter\b/i, `${label} must not contain <filter>`);
          assert.doesNotMatch(svg, /<mask\b/i, `${label} must not contain <mask>`);
          assert.doesNotMatch(svg, /<style\b/i, `${label} must not contain <style>`);
          assert.doesNotMatch(svg, /<use\b/i, `${label} must not contain <use>`);
          assert.doesNotMatch(svg, /\b(?:rgba|rgb|hsla|hsl)\s*\(/i, `${label} must not contain rgb()/rgba()/hsl()`);

          // Unique & resolved <defs> IDs
          const ids = extractIds(svg);
          assert.equal(new Set(ids).size, ids.length, `${label} has duplicate defs IDs`);
          const idSet = new Set(ids);

          const urlRefs = [...svg.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]);
          for (const ref of urlRefs) {
            assert.ok(idSet.has(ref), `${label} references undefined url(#${ref})`);
          }

          if (layer !== 'monochrome') {
            for (const id of ids) {
              const previous = nonMonochromeGlobalIds.get(id);
              assert.equal(
                previous,
                undefined,
                `${label} defs id "${id}" collides with ${previous}`
              );
              nonMonochromeGlobalIds.set(id, label);
            }
          }

          // Every rendered shape outside <clipPath> must declare an explicit fill (no implicit SVG #000000)
          const withoutClipPaths = svg.replace(/<clipPath\b[^>]*>[\s\S]*?<\/clipPath>/g, '');
          const shapeTags = withoutClipPaths.match(/<(?:path|rect|circle|ellipse|polygon)\b[^>]*>/g) ?? [];
          assert.ok(shapeTags.length > 0, `${label} has no drawable shapes`);
          for (const tag of shapeTags) {
            assert.match(tag, /\bfill="[^"]+"/, `${label} shape missing explicit fill: ${tag}`);
          }

          // Strict color allowlist
          const colorAttrs = extractColorAttributes(svg);
          assert.ok(colorAttrs.length > 0, `${label} has no color attributes`);
          for (const { attr, value } of colorAttrs) {
            if (value.startsWith('url(#')) {
              const refId = value.slice(5, -1);
              assert.ok(idSet.has(refId), `${label} ${attr} references missing id ${refId}`);
              continue;
            }
            const normalized = value.toUpperCase();
            if (layer === 'monochrome') {
              assert.ok(
                normalized === '#FFFFFF' || normalized === 'NONE',
                `${label} monochrome ${attr}="${value}" must be #FFFFFF or none`
              );
            } else {
              assert.ok(
                allowedPaletteColors.has(normalized),
                `${label} ${attr}="${value}" not in allowed palette colors`
              );
            }
          }

          // Layer-specific background and safe-zone rules
          const fullBleedBgRectRe =
            /<rect\b(?=[^>]*\bwidth="1024")(?=[^>]*\bheight="1024")[^>]*>/;
          const fullBleedMatch = fullBleedBgRectRe.exec(svg);

          if (layer === 'full' || layer === 'background') {
            assert.ok(fullBleedMatch, `${label} must have a full-bleed 1024x1024 background rect`);
            assert.doesNotMatch(fullBleedMatch[0], /\brx=/, `${label} background rect must not have rx`);
            assert.doesNotMatch(fullBleedMatch[0], /\bry=/, `${label} background rect must not have ry`);
            assert.doesNotMatch(
              fullBleedMatch[0],
              /\bfill="(?:none|transparent)"/i,
              `${label} background rect must be opaque`
            );
          } else {
            assert.equal(fullBleedMatch, null, `${label} must have a transparent background`);
          }
        }
      }
    }
  });

  it('produces identical monochrome SVG across all 6 palettes and distinct silhouettes per picture', () => {
    const monoByPicture = new Map<IconPicture, string>();
    for (const picture of PICTURES) {
      const first = renderIconSvg(picture, ICON_PALETTES[COLORS[0]], 'monochrome');
      for (const color of COLORS.slice(1)) {
        const next = renderIconSvg(picture, ICON_PALETTES[color], 'monochrome');
        assert.equal(next, first, `${picture} monochrome differed for ${color}`);
      }
      monoByPicture.set(picture, first);
    }
    assert.equal(new Set(monoByPicture.values()).size, PICTURES.length, 'each picture needs its own monochrome silhouette');
  });

  it('reproduces assets/pine-logo.svg shapes and colors for classic + forest full and monochrome', () => {
    const pineLogoSvg = fs.readFileSync(path.join(ROOT, 'assets/pine-logo.svg'), 'utf8');
    const pineMonoSvg = fs.readFileSync(path.join(ROOT, 'assets/pine-logo-monochrome.svg'), 'utf8');
    const expectedPaths = extractPathDataList(pineLogoSvg);
    assert.equal(expectedPaths.length, 7, 'pine-logo.svg should have 6 broadcast waves + 1 spruce silhouette');

    const classicFull = renderIconSvg('classic', ICON_PALETTES.forest, 'full');
    assert.deepEqual(extractPathDataList(classicFull), expectedPaths);
    assert.match(classicFull, /<rect\b[^>]*width="1024"[^>]*height="1024"[^>]*fill="#0D2B1D"/);
    assert.doesNotMatch(classicFull, /\brx="220"/);
    assert.match(classicFull, /stroke="#FFFFFF"[^>]*stroke-width="28"[^>]*stroke-linecap="round"/);
    assert.match(classicFull, /stroke="#FFFFFF"[^>]*stroke-width="30"[^>]*stroke-linecap="round"/);
    assert.match(classicFull, /<path\b[^>]*fill="#FFFFFF"/);

    const classicMono = renderIconSvg('classic', ICON_PALETTES.forest, 'monochrome');
    assert.deepEqual(extractPathDataList(classicMono), extractPathDataList(pineMonoSvg));
  });

  it('renders cleanly through rsvg-convert with zero warnings when installed', () => {
    const rsvgPath = fs.existsSync('/opt/homebrew/bin/rsvg-convert')
      ? '/opt/homebrew/bin/rsvg-convert'
      : 'rsvg-convert';
    const probe = spawnSync(rsvgPath, ['--version'], { encoding: 'utf8' });
    if (probe.error || probe.status !== 0) {
      return;
    }

    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const samples: [IconPicture, IconColor, IconLayer][] = [
      ['classic', 'forest', 'full'],
      ['nightSky', 'midnight', 'full'],
      ['winter', 'snow', 'full'],
      ['pixel', 'ember', 'full'],
      ['retro', 'aurora', 'full'],
      ['retro', 'ocean', 'foreground'],
      ['nightSky', 'forest', 'background'],
      ['pixel', 'snow', 'monochrome'],
    ];

    for (const [picture, color, layer] of samples) {
      const svg = renderIconSvg(picture, ICON_PALETTES[color], layer);
      const res = spawnSync(rsvgPath, ['-w', '128', '-h', '128', '-f', 'png'], {
        input: svg,
        maxBuffer: 4 * 1024 * 1024,
      });
      assert.equal(res.status, 0, `rsvg-convert failed for ${picture}/${color}/${layer}: ${res.stderr.toString()}`);
      assert.equal(
        res.stderr.toString().trim(),
        '',
        `rsvg-convert emitted warnings for ${picture}/${color}/${layer}: ${res.stderr.toString()}`
      );
      assert.ok(
        res.stdout.subarray(0, 8).equals(pngMagic),
        `rsvg-convert did not output PNG bytes for ${picture}/${color}/${layer}`
      );
    }
  });
});

it('keeps the visible Android artwork inside the 66 dp circle on a 108 dp layer', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PNG } = require('pngjs');
  const dir = path.join(ROOT, 'assets/app-icons/android');
  const plugins = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8')).expo.plugins;
  const entries = plugins.find((entry: unknown[]) => entry[0] === 'expo-alternate-app-icons')[1];
  const files = new Set<string>();
  for (const { android } of entries) {
    files.add(path.basename(android.foregroundImage));
    files.add(path.basename(android.monochromeImage));
  }
  assert.equal(files.size, 34);
  for (const name of files) {
    const { width, height, data } = PNG.sync.read(fs.readFileSync(path.join(dir, name)));
    assert.equal(width, height);
    const radius = width * 33 / 108;
    let maxSquared = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!data[4 * (y * width + x) + 3]) continue;
        maxSquared = Math.max(maxSquared, (x + 0.5 - width / 2) ** 2 + (y + 0.5 - height / 2) ** 2);
      }
    }
    assert.ok(maxSquared > 0 && maxSquared <= radius ** 2, name + ' radius ' + Math.sqrt(maxSquared));
  }
});

it('leaves unrecognized drafts alone when regenerating icons', () => {
  const script = fs.readFileSync(path.join(ROOT, 'scripts/app-icons/generate.ts'), 'utf8');
  assert.doesNotMatch(script, /fs\.(rmSync|unlinkSync|rmdirSync)\(/);
});
