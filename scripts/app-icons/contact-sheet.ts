/**
 * Renders all 30 full Spruce app icons (5 pictures x 6 colors) plus all 5 Android
 * monochrome silhouettes using rsvg-convert into individual tiles and one labeled
 * presentation contact sheet at /Volumes/WT/scratch/spruce/app-icons/contact-sheet.png.
 *
 * Usage (Node 22+ native TypeScript):
 *   node scripts/app-icons/contact-sheet.ts
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

type IconColor = import('../../src/engine/appIcons/palettes').IconColor;
type IconPicture = import('../../src/engine/appIcons/palettes').IconPicture;

const { ICON_PALETTES } = require(
  '../../src/engine/appIcons/palettes.ts'
) as typeof import('../../src/engine/appIcons/palettes');
const { renderIconSvg } = require(
  '../../src/engine/appIcons/templates.ts'
) as typeof import('../../src/engine/appIcons/templates');
/* eslint-enable @typescript-eslint/no-require-imports */

const OUT_DIR = '/Volumes/WT/scratch/spruce/app-icons';
const TILES_DIR = path.join(OUT_DIR, 'tiles');
const CONTACT_SHEET_PATH = path.join(OUT_DIR, 'contact-sheet.png');

const RSVG_CONVERT = fs.existsSync('/opt/homebrew/bin/rsvg-convert')
  ? '/opt/homebrew/bin/rsvg-convert'
  : 'rsvg-convert';

const FONT_STACK = "'System Font', -apple-system, 'SF Pro Display', sans-serif";

const PICTURES: readonly { id: IconPicture; label: string; subtitle: string }[] = [
  { id: 'classic', label: 'Classic', subtitle: 'Spruce & waves' },
  { id: 'nightSky', label: 'Night Sky', subtitle: 'Moon & North Star' },
  { id: 'winter', label: 'Winter', subtitle: 'Snowflakes & drifts' },
  { id: 'pixel', label: 'Pixel', subtitle: '8-bit spruce' },
  { id: 'retro', label: 'Retro', subtitle: '70s badge & sunset' },
];

const COLORS: readonly { id: IconColor; label: string }[] = [
  { id: 'forest', label: 'Forest' },
  { id: 'midnight', label: 'Midnight' },
  { id: 'snow', label: 'Snow' },
  { id: 'ember', label: 'Ember' },
  { id: 'ocean', label: 'Ocean' },
  { id: 'aurora', label: 'Aurora' },
];

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderSvgToPng(svg: string, width: number, height: number): Buffer {
  const res = spawnSync(RSVG_CONVERT, ['-w', String(width), '-h', String(height), '-f', 'png'], {
    input: svg,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`Failed to spawn ${RSVG_CONVERT}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`rsvg-convert exited ${res.status}: ${res.stderr.toString('utf8')}`);
  }
  const stderr = res.stderr.toString('utf8').trim();
  if (stderr.length > 0) {
    throw new Error(`rsvg-convert emitted warnings: ${stderr}`);
  }
  return res.stdout;
}

function main(): void {
  fs.mkdirSync(TILES_DIR, { recursive: true });

  const tilePngBase64 = new Map<string, string>();
  const monoPngBase64 = new Map<IconPicture, string>();

  // Render all 30 full icons + 5 monochrome layers as high-res individual PNG tiles
  for (const pic of PICTURES) {
    for (const col of COLORS) {
      const svg = renderIconSvg(pic.id, ICON_PALETTES[col.id], 'full');
      const png = renderSvgToPng(svg, 512, 512);
      const tilePath = path.join(TILES_DIR, `${pic.id}-${col.id}.png`);
      fs.writeFileSync(tilePath, png);
      tilePngBase64.set(`${pic.id}:${col.id}`, png.toString('base64'));
    }

    const monoSvg = renderIconSvg(pic.id, ICON_PALETTES.forest, 'monochrome');
    const monoPng = renderSvgToPng(monoSvg, 512, 512);
    const monoTilePath = path.join(TILES_DIR, `${pic.id}-monochrome.png`);
    fs.writeFileSync(monoTilePath, monoPng);
    monoPngBase64.set(pic.id, monoPng.toString('base64'));
  }

  // Contact sheet grid geometry
  const padX = 72;
  const headerH = 148;
  const colHeaderH = 56;
  const rowLabelW = 224;
  const tileSize = 216;
  const tileRadius = 48; // ~22.2% iOS icon squircle corner radius
  const colGap = 36;
  const monoDividerGap = 52;
  const rowGap = 44;
  const footerH = 176;

  const gridStartX = padX + rowLabelW;
  const gridStartY = headerH + colHeaderH;

  const colorColX = (colIndex: number) => gridStartX + colIndex * (tileSize + colGap);
  const monoDividerX = colorColX(COLORS.length - 1) + tileSize + Math.round(monoDividerGap / 2);
  const monoColX = colorColX(COLORS.length - 1) + tileSize + monoDividerGap;
  const rowY = (rowIndex: number) => gridStartY + rowIndex * (tileSize + rowGap);

  const sheetW = monoColX + tileSize + padX;
  const gridBottomY = rowY(PICTURES.length - 1) + tileSize;
  const sheetH = gridBottomY + 56 + footerH;

  const defs: string[] = [];
  const elements: string[] = [];

  // Background
  elements.push(`<rect width="${sheetW}" height="${sheetH}" fill="#16191F"/>`);

  // Header
  elements.push(
    `<text x="${padX}" y="68" fill="#F5F7FA" font-family="${FONT_STACK}" font-size="38" font-weight="700">` +
      `${escapeXml('Spruce App Icons — Contact Sheet')}` +
      '</text>'
  );
  elements.push(
    `<text x="${padX}" y="106" fill="#9AA4B2" font-family="${FONT_STACK}" font-size="19" font-weight="400">` +
      `${escapeXml('5 Pictures × 6 Colors (30 Full Icons) + 5 Android Monochrome Silhouettes · Classic · Forest is Default')}` +
      '</text>'
  );
  elements.push(
    `<line x1="${padX}" y1="${headerH - 12}" x2="${sheetW - padX}" y2="${headerH - 12}" stroke="#2A303B" stroke-width="2"/>`
  );

  // Column headers (6 colors)
  COLORS.forEach((col, ci) => {
    const cx = colorColX(ci) + tileSize / 2;
    const pal = ICON_PALETTES[col.id];
    const swatchBg = Array.isArray(pal.background) ? pal.background[1] : pal.background;
    const isDefaultCol = col.id === 'forest';
    const label = isDefaultCol ? `${col.label} (default)` : col.label;
    const approxTextWidth = label.length * 10.6;
    const dotX = Math.round(cx - approxTextWidth / 2 - 12);
    elements.push(
      `<circle cx="${dotX}" cy="${headerH + 24}" r="7" fill="${swatchBg}" stroke="#FFFFFF" stroke-opacity="0.35" stroke-width="1.5"/>`
    );
    elements.push(
      `<text x="${cx + 8}" y="${headerH + 31}" text-anchor="middle" fill="#E5E9F0" font-family="${FONT_STACK}" font-size="20" font-weight="600">` +
        `${escapeXml(label)}` +
        '</text>'
    );
  });

  // Monochrome column divider and header
  elements.push(
    `<line x1="${monoDividerX}" y1="${headerH + 8}" x2="${monoDividerX}" y2="${gridBottomY + 14}" stroke="#2D3440" stroke-width="2" stroke-dasharray="6 8"/>`
  );
  elements.push(
    `<text x="${monoColX + tileSize / 2}" y="${headerH + 31}" text-anchor="middle" fill="#C7D0DC" font-family="${FONT_STACK}" font-size="20" font-weight="600">` +
      `${escapeXml('Monochrome')}` +
      '</text>'
  );

  // Grid rows
  PICTURES.forEach((pic, ri) => {
    const y = rowY(ri);
    const labelCenterY = y + tileSize / 2;

    // Row title & subtitle
    elements.push(
      `<text x="${padX}" y="${labelCenterY - 6}" fill="#F5F7FA" font-family="${FONT_STACK}" font-size="24" font-weight="600">` +
        `${escapeXml(pic.label)}` +
        '</text>'
    );
    elements.push(
      `<text x="${padX}" y="${labelCenterY + 22}" fill="#8B95A5" font-family="${FONT_STACK}" font-size="16" font-weight="400">` +
        `${escapeXml(pic.subtitle)}` +
        '</text>'
    );

    // 6 color tiles
    COLORS.forEach((col, ci) => {
      const x = colorColX(ci);
      const clipId = `tile-clip-${pic.id}-${col.id}`;
      defs.push(
        `<clipPath id="${clipId}"><rect x="${x}" y="${y}" width="${tileSize}" height="${tileSize}" rx="${tileRadius}" ry="${tileRadius}"/></clipPath>`
      );

      // Subtle grounded shadow + card framing
      elements.push(
        `<rect x="${x}" y="${y + 6}" width="${tileSize}" height="${tileSize}" rx="${tileRadius}" ry="${tileRadius}" fill="#000000" fill-opacity="0.38"/>`
      );

      const b64 = tilePngBase64.get(`${pic.id}:${col.id}`) ?? '';
      elements.push(
        `<image x="${x}" y="${y}" width="${tileSize}" height="${tileSize}" clip-path="url(#${clipId})" href="data:image/png;base64,${b64}"/>`
      );

      // Subtle hairline border so light Snow and dark Midnight icons both read sharply
      const isDefaultCell = pic.id === 'classic' && col.id === 'forest';
      elements.push(
        `<rect x="${x}" y="${y}" width="${tileSize}" height="${tileSize}" rx="${tileRadius}" ry="${tileRadius}" fill="none" stroke="${isDefaultCell ? '#6CE5A8' : '#FFFFFF'}" stroke-opacity="${isDefaultCell ? '0.85' : '0.14'}" stroke-width="${isDefaultCell ? '3' : '1.5'}"/>`
      );

      if (isDefaultCell) {
        const badgeW = 196;
        const badgeH = 26;
        const badgeX = x + (tileSize - badgeW) / 2;
        const badgeY = y + tileSize + 9;
        elements.push(
          `<rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" rx="13" fill="#183D2B" stroke="#6CE5A8" stroke-opacity="0.6" stroke-width="1"/>`
        );
        elements.push(
          `<text x="${x + tileSize / 2}" y="${badgeY + 18}" text-anchor="middle" fill="#A6F4CB" font-family="${FONT_STACK}" font-size="13" font-weight="600">` +
            `${escapeXml('Classic · Forest (default)')}` +
            '</text>'
        );
      }
    });

    // Monochrome column tile (adaptive circular safe-zone ring guide + dark themed well)
    const mx = monoColX;
    const monoClipId = `tile-clip-${pic.id}-mono`;
    defs.push(
      `<clipPath id="${monoClipId}"><circle cx="${mx + tileSize / 2}" cy="${y + tileSize / 2}" r="${tileSize / 2}"/></clipPath>`
    );

    elements.push(
      `<rect x="${mx}" y="${y + 6}" width="${tileSize}" height="${tileSize}" rx="${tileRadius}" ry="${tileRadius}" fill="#000000" fill-opacity="0.32"/>`
    );
    elements.push(
      `<rect x="${mx}" y="${y}" width="${tileSize}" height="${tileSize}" rx="${tileRadius}" ry="${tileRadius}" fill="#222731" stroke="#FFFFFF" stroke-opacity="0.14" stroke-width="1.5"/>`
    );
    // Faint 66% Android safe-zone guide circle for visual QA
    elements.push(
      `<circle cx="${mx + tileSize / 2}" cy="${y + tileSize / 2}" r="${Math.round(tileSize * 0.33)}" fill="none" stroke="#6CE5A8" stroke-opacity="0.28" stroke-width="1.5" stroke-dasharray="5 5"/>`
    );
    const monoB64 = monoPngBase64.get(pic.id) ?? '';
    elements.push(
      `<image x="${mx}" y="${y}" width="${tileSize}" height="${tileSize}" clip-path="url(#${monoClipId})" href="data:image/png;base64,${monoB64}"/>`
    );
  });

  // Bottom small-size legibility strip (simulating 29 pt / 58 px @2x Appearance thumbnails on dark & light wells)
  const stripTop = gridBottomY + 54;
  elements.push(
    `<line x1="${padX}" y1="${stripTop - 16}" x2="${sheetW - padX}" y2="${stripTop - 16}" stroke="#2A303B" stroke-width="2"/>`
  );
  elements.push(
    `<text x="${padX}" y="${stripTop + 18}" fill="#C7D0DC" font-family="${FONT_STACK}" font-size="18" font-weight="600">` +
      `${escapeXml('Small-Scale Legibility Check (29 pt / 58 px @2x across all 6 palettes)')}` +
      '</text>'
  );

  // Dark surface strip (left) and light surface strip (right)
  const miniSize = 58;
  const miniRadius = 13;
  const miniGap = 16;
  const stripY = stripTop + 36;

  // Light card preview on right half to verify Snow & dark icons on iOS light Settings surface
  const lightWellW = Math.round((sheetW - padX * 2 - 24) / 2);
  const darkWellX = padX;
  const lightWellX = padX + lightWellW + 24;

  elements.push(
    `<rect x="${darkWellX}" y="${stripY}" width="${lightWellW}" height="96" rx="16" fill="#0F1217" stroke="#2B313C" stroke-width="1.5"/>`
  );
  elements.push(
    `<rect x="${lightWellX}" y="${stripY}" width="${lightWellW}" height="96" rx="16" fill="#F2F2F7" stroke="#D1D1D6" stroke-width="1.5"/>`
  );

  // Put 10 curated small previews on dark surface (all 5 pictures in Forest + 5 varied colors)
  const darkMiniSet: [IconPicture, IconColor][] = [
    ['classic', 'forest'],
    ['nightSky', 'midnight'],
    ['winter', 'snow'],
    ['pixel', 'ember'],
    ['retro', 'ocean'],
    ['classic', 'aurora'],
    ['nightSky', 'snow'],
    ['winter', 'forest'],
    ['pixel', 'aurora'],
    ['retro', 'ember'],
  ];

  // Put 10 curated small previews on light iOS Settings surface (especially testing Snow + all 5 pictures)
  const lightMiniSet: [IconPicture, IconColor][] = [
    ['classic', 'snow'],
    ['nightSky', 'snow'],
    ['winter', 'snow'],
    ['pixel', 'snow'],
    ['retro', 'snow'],
    ['classic', 'forest'],
    ['nightSky', 'midnight'],
    ['winter', 'ocean'],
    ['pixel', 'ember'],
    ['retro', 'aurora'],
  ];

  const renderMiniRow = (
    items: [IconPicture, IconColor][],
    startX: number,
    prefix: string,
    borderColor: string
  ) => {
    const totalW = items.length * miniSize + (items.length - 1) * miniGap;
    const offsetX = startX + Math.round((lightWellW - totalW) / 2);
    const my = stripY + Math.round((96 - miniSize) / 2);
    items.forEach(([pic, col], idx) => {
      const mx = offsetX + idx * (miniSize + miniGap);
      const cid = `mini-${prefix}-${idx}`;
      defs.push(
        `<clipPath id="${cid}"><rect x="${mx}" y="${my}" width="${miniSize}" height="${miniSize}" rx="${miniRadius}" ry="${miniRadius}"/></clipPath>`
      );
      const b64 = tilePngBase64.get(`${pic}:${col}`) ?? '';
      elements.push(
        `<image x="${mx}" y="${my}" width="${miniSize}" height="${miniSize}" clip-path="url(#${cid})" href="data:image/png;base64,${b64}"/>`
      );
      elements.push(
        `<rect x="${mx}" y="${my}" width="${miniSize}" height="${miniSize}" rx="${miniRadius}" ry="${miniRadius}" fill="none" stroke="${borderColor}" stroke-opacity="0.18" stroke-width="1"/>`
      );
    });
  };

  renderMiniRow(darkMiniSet, darkWellX, 'dark', '#FFFFFF');
  renderMiniRow(lightMiniSet, lightWellX, 'light', '#000000');

  const sheetSvg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${sheetW} ${sheetH}" width="${sheetW}" height="${sheetH}">` +
    `<defs>${defs.join('')}</defs>` +
    `${elements.join('')}` +
    '</svg>';

  const sheetPng = renderSvgToPng(sheetSvg, sheetW, sheetH);
  fs.writeFileSync(CONTACT_SHEET_PATH, sheetPng);

  console.log(`Rendered 30 full tiles + 5 monochrome tiles to ${TILES_DIR}`);
  console.log(`Rendered contact sheet (${sheetW}x${sheetH}) to ${CONTACT_SHEET_PATH}`);
}

main();
