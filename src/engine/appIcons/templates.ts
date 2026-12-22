/**
 * Pure SVG templates for Spruce's 5 app icon pictures across all 4 rendering layers.
 * Zero React Native / Expo / Node imports; strictly react-native-svg (SvgXml) safe.
 */

import type { IconLayer, IconPalette, IconPicture } from './palettes';

const SVG_OPEN = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">';
const SVG_CLOSE = '</svg>';

// Classic's waves and Pixel's corners reach farther from the center.
// Keep every visible pixel inside the Android 66 dp safe circle (108 dp layer).
function safeZoneOpen(picture: IconPicture): string {
  const scale = picture === 'classic' || picture === 'pixel' ? 0.70 : 0.76;
  return '<g transform="translate(512 512) scale(' + scale + ') translate(-512 -512)">';
}
const SAFE_ZONE_CLOSE = '</g>';

/** Exact feathered wild spruce silhouette from assets/pine-logo.svg. */
const CLASSIC_SPRUCE_PATH =
  'M 512 196 C 519 258 532 326 566 376 C 550 374 538 368 530 358 C 542 396 566 430 604 452 C 584 452 570 446 560 436 L 576 462 C 562 460 550 452 540 440 C 552 480 584 514 634 534 C 610 536 594 530 582 520 L 604 548 C 586 546 570 536 558 524 L 568 546 C 554 542 544 532 536 518 C 554 564 596 600 662 622 C 634 624 614 618 598 606 L 624 636 C 602 634 584 624 570 610 L 584 636 C 566 630 552 618 542 602 C 562 652 614 692 688 714 C 656 718 634 712 616 698 L 648 730 C 622 728 600 716 584 700 L 600 732 C 578 724 560 710 546 692 C 568 746 628 788 712 808 C 676 816 650 812 628 798 L 666 832 C 636 830 612 818 594 800 L 614 834 C 588 826 566 810 550 788 L 532 786 L 536 904 L 488 904 L 492 786 L 474 788 C 458 810 436 826 410 834 L 430 800 C 412 818 388 830 358 832 L 396 798 C 374 812 348 816 312 808 C 396 788 456 746 478 692 C 464 710 446 724 424 732 L 440 700 C 424 716 402 728 376 730 L 408 698 C 390 712 368 718 336 714 C 410 692 462 652 482 602 C 472 618 458 630 440 636 L 454 610 C 440 624 422 634 400 636 L 426 606 C 410 618 390 624 362 622 C 428 600 470 564 488 518 C 480 532 470 542 456 546 L 466 524 C 454 536 438 546 420 548 L 442 520 C 430 530 414 536 390 534 C 440 514 472 480 484 440 C 474 452 462 460 448 462 L 464 436 C 454 446 440 452 420 452 C 458 430 482 396 494 358 C 486 368 474 374 458 376 C 492 326 505 258 512 196 Z';

/** Exact 6 symmetrical broadcast wave paths from assets/pine-logo.svg. */
const CLASSIC_WAVES: readonly { d: string; strokeWidth: number }[] = [
  { d: 'M 442 212 C 406 244 406 286 442 318', strokeWidth: 28 },
  { d: 'M 390 166 C 330 222 330 308 390 364', strokeWidth: 30 },
  { d: 'M 340 120 C 254 202 254 328 340 410', strokeWidth: 30 },
  { d: 'M 582 212 C 618 244 618 286 582 318', strokeWidth: 28 },
  { d: 'M 634 166 C 694 222 694 308 634 364', strokeWidth: 30 },
  { d: 'M 684 120 C 770 202 770 328 684 410', strokeWidth: 30 },
];

function parseHexChannel(hex: string, offset: number): number {
  const srgb = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  return (
    0.2126 * parseHexChannel(hex, 1) +
    0.7152 * parseHexChannel(hex, 3) +
    0.0722 * parseHexChannel(hex, 5)
  );
}

function isLightBackground(palette: IconPalette): boolean {
  const stops = Array.isArray(palette.background) ? palette.background : [palette.background];
  const avg = stops.reduce((sum, hex) => sum + relativeLuminance(hex), 0) / stops.length;
  return avg > 0.5;
}

function round1(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function paletteSlug(palette: IconPalette): string {
  const bg = Array.isArray(palette.background)
    ? `${palette.background[0]}-${palette.background[1]}`
    : palette.background;
  return `${bg}-${palette.tree}-${palette.accent}`
    .replace(/#/g, '')
    .toLowerCase();
}

function makeDefId(
  picture: IconPicture,
  layer: IconLayer,
  palette: IconPalette,
  token: string
): string {
  return `spruce-${picture}-${layer}-${paletteSlug(palette)}-${token}`;
}

/**
 * Full-bleed 1024x1024 opaque background rect (no rx/ry) plus any gradient <defs>.
 */
function buildBaseBackground(
  picture: IconPicture,
  layer: IconLayer,
  palette: IconPalette
): { defs: string[]; body: string } {
  if (Array.isArray(palette.background)) {
    const gradId = makeDefId(picture, layer, palette, 'bg');
    return {
      defs: [
        `<linearGradient id="${gradId}" x1="0.18" y1="0" x2="0.82" y2="1">` +
          `<stop offset="0%" stop-color="${palette.background[0]}"/>` +
          `<stop offset="100%" stop-color="${palette.background[1]}"/>` +
          '</linearGradient>',
      ],
      body: `<rect width="1024" height="1024" fill="url(#${gradId})"/>`,
    };
  }
  return {
    defs: [],
    body: `<rect width="1024" height="1024" fill="${palette.background}"/>`,
  };
}

function renderClassicSubject(color: string): string {
  const waves = CLASSIC_WAVES.map(
    (wave) =>
      `<path d="${wave.d}" fill="none" stroke="${color}" stroke-width="${wave.strokeWidth}" stroke-linecap="round"/>`
  ).join('');
  return `${waves}<path fill="${color}" d="${CLASSIC_SPRUCE_PATH}"/>`;
}

/**
 * True vector two-arc crescent moon path (zero background-colored circle overlap).
 * Inner bite circle is offset by (dx, dy) from outer circle center (cx, cy).
 */
function crescentMoonPath(
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  dx: number,
  dy: number
): string {
  const dist = Math.hypot(dx, dy);
  const a = (rOuter * rOuter - rInner * rInner + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(0, rOuter * rOuter - a * a));
  const ux = dx / dist;
  const uy = dy / dist;
  const mx = cx + a * ux;
  const my = cy + a * uy;
  const px = -uy;
  const py = ux;

  const x1 = mx - h * px;
  const y1 = my - h * py;
  const x2 = mx + h * px;
  const y2 = my + h * py;

  const largeArcOuter = a > 0 ? 1 : 0;
  const largeArcInner = a > dist ? 1 : 0;

  return (
    `M ${round1(x1)} ${round1(y1)} ` +
    `A ${round1(rOuter)} ${round1(rOuter)} 0 ${largeArcOuter} 0 ${round1(x2)} ${round1(y2)} ` +
    `A ${round1(rInner)} ${round1(rInner)} 0 ${largeArcInner} 1 ${round1(x1)} ${round1(y1)} Z`
  );
}

/** Crisp 4-point celestial flare star with smooth quadratic curves. */
function fourPointStarPath(cx: number, cy: number, radius: number): string {
  const top = round1(cy - radius);
  const bottom = round1(cy + radius);
  const left = round1(cx - radius);
  const right = round1(cx + radius);
  const sx = round1(cx);
  const sy = round1(cy);
  return (
    `M ${sx} ${top} ` +
    `Q ${sx} ${sy} ${right} ${sy} ` +
    `Q ${sx} ${sy} ${sx} ${bottom} ` +
    `Q ${sx} ${sy} ${left} ${sy} ` +
    `Q ${sx} ${sy} ${sx} ${top} Z`
  );
}

const NIGHT_SKY_MOON_PATH = crescentMoonPath(292, 272, 84, 72, 44, -26);

function renderNightSkyScenery(
  picture: IconPicture,
  layer: IconLayer,
  palette: IconPalette
): { defs: string[]; body: string } {
  const haloId = makeDefId(picture, layer, palette, 'halo');
  const defs = [
    `<radialGradient id="${haloId}" cx="50%" cy="32%" r="48%">` +
      `<stop offset="0%" stop-color="${palette.accent}" stop-opacity="0.22"/>` +
      `<stop offset="60%" stop-color="${palette.accent}" stop-opacity="0.06"/>` +
      `<stop offset="100%" stop-color="${palette.accent}" stop-opacity="0"/>` +
      '</radialGradient>',
  ];

  // Subtle celestial halo, outer corner stars, and moonlit alpine ridges at base
  const body =
    `<rect width="1024" height="1024" fill="url(#${haloId})"/>` +
    `<circle cx="136" cy="148" r="10" fill="${palette.accent}" fill-opacity="0.45"/>` +
    `<circle cx="888" cy="166" r="11" fill="${palette.accent}" fill-opacity="0.45"/>` +
    `<circle cx="116" cy="540" r="9" fill="${palette.accent}" fill-opacity="0.35"/>` +
    `<circle cx="904" cy="524" r="9" fill="${palette.accent}" fill-opacity="0.35"/>` +
    `<path fill="${palette.tree}" fill-opacity="0.09" d="M 0 806 L 166 716 L 348 794 L 520 726 L 716 798 L 876 704 L 1024 784 L 1024 1024 L 0 1024 Z"/>` +
    `<path fill="${palette.tree}" fill-opacity="0.15" d="M 0 874 Q 256 802 512 862 T 1024 844 L 1024 1024 L 0 1024 Z"/>`;

  return { defs, body };
}

function renderNightSkySubject(treeColor: string, accentColor: string): string {
  // Spruce slightly scaled (0.91) so North Star crowns spire comfortably inside safe zone
  const tree = `<g transform="translate(512 894) scale(0.91) translate(-512 -904)"><path fill="${treeColor}" d="${CLASSIC_SPRUCE_PATH}"/></g>`;
  const moon = `<path fill="${accentColor}" d="${NIGHT_SKY_MOON_PATH}"/>`;

  const stars = [
    // Hero North Star directly crowning the spruce spire
    { cx: 512, cy: 156, r: 52 },
    // Upper-right balancing star
    { cx: 742, cy: 256, r: 42 },
    // Mid-right constellation star
    { cx: 804, cy: 406, r: 28 },
    // Mid-left balancing star below the crescent
    { cx: 228, cy: 432, r: 30 },
    // Smaller rhythmic stars
    { cx: 650, cy: 178, r: 24 },
    { cx: 402, cy: 186, r: 22 },
  ]
    .map((star) => `<path fill="${accentColor}" d="${fourPointStarPath(star.cx, star.cy, star.r)}"/>`)
    .join('');

  const starDots = [
    { cx: 734, cy: 526, r: 12 },
    { cx: 286, cy: 548, r: 11 },
    { cx: 652, cy: 368, r: 10 },
    { cx: 368, cy: 382, r: 10 },
  ]
    .map((dot) => `<circle cx="${dot.cx}" cy="${dot.cy}" r="${dot.r}" fill="${accentColor}"/>`)
    .join('');

  return `${moon}${stars}${starDots}${tree}`;
}

/**
 * Crisp 6-fold (60-degree) geometric crystal snowflake built from a single
 * stroke path so spokes and chevron tines stay bold even at 29 pt.
 */
function snowflakePath(cx: number, cy: number, radius: number, rotationDeg = 0): string {
  const segments: string[] = [];
  const branchOrigin = radius * 0.52;
  const branchLen = radius * 0.34;
  const chevronSpread = (55 * Math.PI) / 180;
  const rotRad = (rotationDeg * Math.PI) / 180;

  for (let i = 0; i < 6; i += 1) {
    const angle = (i * Math.PI) / 3 - Math.PI / 2 + rotRad;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const tipX = cx + radius * cosA;
    const tipY = cy + radius * sinA;
    segments.push(`M ${round1(cx)} ${round1(cy)} L ${round1(tipX)} ${round1(tipY)}`);

    const bx = cx + branchOrigin * cosA;
    const by = cy + branchOrigin * sinA;
    const leftAngle = angle - chevronSpread;
    const rightAngle = angle + chevronSpread;
    const lx = bx + branchLen * Math.cos(leftAngle);
    const ly = by + branchLen * Math.sin(leftAngle);
    const rx = bx + branchLen * Math.cos(rightAngle);
    const ry = by + branchLen * Math.sin(rightAngle);
    segments.push(
      `M ${round1(lx)} ${round1(ly)} L ${round1(bx)} ${round1(by)} L ${round1(rx)} ${round1(ry)}`
    );
  }
  return segments.join(' ');
}

function renderWinterScenery(
  picture: IconPicture,
  layer: IconLayer,
  palette: IconPalette
): { defs: string[]; body: string } {
  const glowId = makeDefId(picture, layer, palette, 'frost');
  const lightBg = isLightBackground(palette);
  const driftColor = lightBg ? palette.accent : palette.tree;
  const farDriftOpacity = lightBg ? '0.14' : '0.11';
  const nearDriftOpacity = lightBg ? '0.22' : '0.19';

  const defs = [
    `<radialGradient id="${glowId}" cx="50%" cy="26%" r="48%">` +
      `<stop offset="0%" stop-color="${palette.accent}" stop-opacity="0.18"/>` +
      `<stop offset="65%" stop-color="${palette.accent}" stop-opacity="0.05"/>` +
      `<stop offset="100%" stop-color="${palette.accent}" stop-opacity="0"/>` +
      '</radialGradient>',
  ];

  // Soft polar frost glow, gentle corner flurries, and frost-white (dark bg) / glacial-blue (Snow) snowdrifts
  const body =
    `<rect width="1024" height="1024" fill="url(#${glowId})"/>` +
    `<circle cx="132" cy="184" r="12" fill="${palette.accent}" fill-opacity="0.38"/>` +
    `<circle cx="892" cy="168" r="11" fill="${palette.accent}" fill-opacity="0.38"/>` +
    `<circle cx="118" cy="616" r="11" fill="${palette.accent}" fill-opacity="0.32"/>` +
    `<circle cx="904" cy="596" r="12" fill="${palette.accent}" fill-opacity="0.32"/>` +
    `<path fill="${driftColor}" fill-opacity="${farDriftOpacity}" d="M 0 778 Q 260 698 528 766 T 1024 748 L 1024 1024 L 0 1024 Z"/>` +
    `<path fill="${driftColor}" fill-opacity="${nearDriftOpacity}" d="M 0 854 Q 320 792 640 848 T 1024 824 L 1024 1024 L 0 1024 Z"/>`;

  return { defs, body };
}

function renderWinterSubject(treeColor: string, accentColor: string): string {
  const tree = `<g transform="translate(512 888) scale(0.91) translate(-512 -904)"><path fill="${treeColor}" d="${CLASSIC_SPRUCE_PATH}"/></g>`;

  const crystals = [
    { cx: 300, cy: 274, r: 72, sw: 14, rot: 0 },
    { cx: 726, cy: 262, r: 66, sw: 14, rot: 0 },
    { cx: 238, cy: 486, r: 52, sw: 12, rot: 30 },
    { cx: 786, cy: 468, r: 54, sw: 12, rot: 30 },
  ]
    .map(
      (flake) =>
        `<path d="${snowflakePath(flake.cx, flake.cy, flake.r, flake.rot)}" fill="none" stroke="${accentColor}" stroke-width="${flake.sw}" stroke-linecap="round" stroke-linejoin="round"/>`
    )
    .join('');

  // Natural asymmetric snowfall scatter that lets the spire tip breathe
  const flurries = [
    { cx: 422, cy: 174, r: 12 },
    { cx: 610, cy: 196, r: 10 },
    { cx: 446, cy: 298, r: 9 },
    { cx: 368, cy: 404, r: 12 },
    { cx: 672, cy: 368, r: 11 },
    { cx: 288, cy: 618, r: 13 },
    { cx: 744, cy: 598, r: 11 },
  ]
    .map((dot) => `<circle cx="${dot.cx}" cy="${dot.cy}" r="${dot.r}" fill="${accentColor}"/>`)
    .join('');

  return `${crystals}${flurries}${tree}`;
}

/**
 * Stitches a set of integer pixel-grid cells into a single seam-free unified
 * orthogonal SVG path (M/H/V/Z). Avoids Cairo / react-native-svg anti-aliasing
 * hairlines between adjacent pixel tiles at every scale.
 */
function pixelGridToPath(
  cells: readonly [number, number][],
  originX: number,
  originY: number,
  cellSize: number
): string {
  const occupied = new Set<string>();
  for (const [col, row] of cells) {
    occupied.add(`${col},${row}`);
  }

  type DirEdge = { toX: number; toY: number; dx: number; dy: number; used: boolean };
  const outgoing = new Map<string, DirEdge[]>();

  const addEdge = (fromX: number, fromY: number, toX: number, toY: number) => {
    const key = `${fromX},${fromY}`;
    let list = outgoing.get(key);
    if (!list) {
      list = [];
      outgoing.set(key, list);
    }
    list.push({ toX, toY, dx: toX - fromX, dy: toY - fromY, used: false });
  };

  for (const [col, row] of cells) {
    if (!occupied.has(`${col},${row - 1}`)) addEdge(col, row, col + 1, row);
    if (!occupied.has(`${col + 1},${row}`)) addEdge(col + 1, row, col + 1, row + 1);
    if (!occupied.has(`${col},${row + 1}`)) addEdge(col + 1, row + 1, col, row + 1);
    if (!occupied.has(`${col - 1},${row}`)) addEdge(col, row + 1, col, row);
  }

  const keys = [...outgoing.keys()].sort((a, b) => {
    const [ax, ay] = a.split(',').map(Number);
    const [bx, by] = b.split(',').map(Number);
    return ay !== by ? ay - by : ax - bx;
  });

  const subpaths: string[] = [];

  for (const startKey of keys) {
    const startEdges = outgoing.get(startKey);
    if (!startEdges) continue;

    for (const firstEdge of startEdges) {
      if (firstEdge.used) continue;

      const [startX, startY] = startKey.split(',').map(Number);
      const loop: [number, number][] = [[startX, startY]];

      let currEdge: DirEdge | undefined = firstEdge;
      while (currEdge) {
        const activeEdge: DirEdge = currEdge;
        activeEdge.used = true;
        const nx: number = activeEdge.toX;
        const ny: number = activeEdge.toY;
        if (nx === startX && ny === startY) break;
        loop.push([nx, ny]);

        const nextList: DirEdge[] = outgoing.get(`${nx},${ny}`) ?? [];
        const available: DirEdge[] = nextList.filter((e) => !e.used);
        if (available.length === 0) break;
        if (available.length === 1) {
          currEdge = available[0];
        } else {
          // At a diagonal pinch vertex, take the sharp right turn so loops stay non-crossing
          const rightDx = -activeEdge.dy;
          const rightDy = activeEdge.dx;
          currEdge =
            available.find((e) => e.dx === rightDx && e.dy === rightDy) ?? available[0];
        }
      }

      // Drop collinear intermediate points along straight runs
      const corners: [number, number][] = [];
      const n = loop.length;
      for (let i = 0; i < n; i += 1) {
        const prev = loop[(i - 1 + n) % n];
        const curr = loop[i];
        const next = loop[(i + 1) % n];
        const collinearX = prev[0] === curr[0] && curr[0] === next[0];
        const collinearY = prev[1] === curr[1] && curr[1] === next[1];
        if (!collinearX && !collinearY) {
          corners.push(curr);
        }
      }

      if (corners.length >= 4) {
        const parts: string[] = [
          `M ${originX + corners[0][0] * cellSize} ${originY + corners[0][1] * cellSize}`,
        ];
        for (let i = 1; i < corners.length; i += 1) {
          const [px, py] = corners[i - 1];
          const [cx, cy] = corners[i];
          if (cx !== px) {
            parts.push(`H ${originX + cx * cellSize}`);
          } else if (cy !== py) {
            parts.push(`V ${originY + cy * cellSize}`);
          }
        }
        parts.push('Z');
        subpaths.push(parts.join(' '));
      }
    }
  }

  return subpaths.join(' ');
}

function spanRow(row: number, cStart: number, cEnd: number): [number, number][] {
  const out: [number, number][] = [];
  for (let c = cStart; c <= cEnd; c += 1) {
    out.push([c, row]);
  }
  return out;
}

// 25x25 coarse integer pixel grid (40 px cells, origin (12, 12) => dead center at col/row 12 = 512)
const PIXEL_ORIGIN = 12;
const PIXEL_CELL = 40;

const PIXEL_SPRUCE_CELLS: [number, number][] = [
  // Tall slender broadcast spire (matching classic spruce proportions)
  [12, 4],
  [12, 5],
  [12, 6],
  [12, 7],
  // Tier 1
  ...spanRow(8, 11, 13),
  ...spanRow(9, 10, 14),
  ...spanRow(10, 11, 13),
  // Tier 2
  ...spanRow(11, 9, 15),
  ...spanRow(12, 10, 14),
  // Tier 3
  ...spanRow(13, 8, 16),
  ...spanRow(14, 9, 15),
  // Tier 4
  ...spanRow(15, 7, 17),
  ...spanRow(16, 8, 16),
  // Tier 5 (wide flaring evergreen base boughs — progressive overhang from Tier 4)
  ...spanRow(17, 6, 18),
  ...spanRow(18, 5, 19),
  // Trunk grounded cleanly on y=932 horizon plane (still within Android 66% safe zone)
  [12, 19],
  [12, 20],
  [12, 21],
  [12, 22],
];

const PIXEL_WAVE_LEFT: [number, number][] = [
  // Inner stepped arc (zero orthogonal or diagonal touches with outer arc or tree)
  [9, 4],
  [8, 5],
  [8, 6],
  [9, 7],
  // Outer stepped arc (all within Android 66% safe circle)
  [7, 3],
  [6, 4],
  [5, 5],
  [5, 6],
  [5, 7],
  [6, 8],
  [7, 9],
];

const PIXEL_WAVE_CELLS: [number, number][] = [
  ...PIXEL_WAVE_LEFT,
  ...PIXEL_WAVE_LEFT.map(([c, r]): [number, number] => [24 - c, r]),
];

/**
 * Edge-to-edge checkerboard pixel dither band across rows 21..22 (y=852..932).
 * Extends col 0 left to x=0 and col 24 right to x=1024 so there is zero 12 px
 * edge gap above the full-bleed y=932 ground bar.
 */
const PIXEL_HORIZON_DITHER_PATH = (() => {
  const parts: string[] = [];
  const row21Y = PIXEL_ORIGIN + 21 * PIXEL_CELL; // 852
  const row22Y = PIXEL_ORIGIN + 22 * PIXEL_CELL; // 892
  for (let c = 0; c < 25; c += 2) {
    const x1 = c === 0 ? 0 : PIXEL_ORIGIN + c * PIXEL_CELL;
    const x2 = c === 24 ? 1024 : PIXEL_ORIGIN + (c + 1) * PIXEL_CELL;
    parts.push(`M ${x1} ${row21Y} H ${x2} V ${row21Y + PIXEL_CELL} H ${x1} Z`);
  }
  for (let c = 1; c < 25; c += 2) {
    const x1 = PIXEL_ORIGIN + c * PIXEL_CELL;
    const x2 = PIXEL_ORIGIN + (c + 1) * PIXEL_CELL;
    parts.push(`M ${x1} ${row22Y} H ${x2} V ${row22Y + PIXEL_CELL} H ${x1} Z`);
  }
  return parts.join(' ');
})();

const PIXEL_SPARKLE_CELLS: [number, number][] = [
  [3, 3],
  [21, 3],
  [3, 12],
  [21, 12],
  [2, 17],
  [22, 17],
];

const PIXEL_SPRUCE_PATH = pixelGridToPath(PIXEL_SPRUCE_CELLS, PIXEL_ORIGIN, PIXEL_ORIGIN, PIXEL_CELL);
const PIXEL_WAVES_PATH = pixelGridToPath(PIXEL_WAVE_CELLS, PIXEL_ORIGIN, PIXEL_ORIGIN, PIXEL_CELL);
const PIXEL_SPARKLES_PATH = pixelGridToPath(
  PIXEL_SPARKLE_CELLS,
  PIXEL_ORIGIN,
  PIXEL_ORIGIN,
  PIXEL_CELL
);

function renderPixelScenery(palette: IconPalette): string {
  // Grounded edge-to-edge dithered 8-bit horizon + pixel sparkles
  return (
    `<path fill="${palette.accent}" fill-opacity="0.18" d="${PIXEL_HORIZON_DITHER_PATH}"/>` +
    `<rect x="0" y="932" width="1024" height="92" fill="${palette.accent}" fill-opacity="0.24"/>` +
    `<path fill="${palette.accent}" fill-opacity="0.45" d="${PIXEL_SPARKLES_PATH}"/>`
  );
}

function renderPixelSubject(treeColor: string, accentColor: string): string {
  return (
    `<path fill="${accentColor}" d="${PIXEL_WAVES_PATH}"/>` +
    `<path fill="${treeColor}" d="${PIXEL_SPRUCE_PATH}"/>`
  );
}

/**
 * Vintage 1970s National Park / broadcast hi-fi circular badge.
 * Horizontal sunset bands part diagonally around the feathered spruce silhouette
 * with a clean screen-print breathing gap so the tree pops in all 6 palettes.
 */
interface RetroStripeSpec {
  y: number;
  h: number;
  topHalfGap: number;
  bottomHalfGap: number;
  opacity: number;
}

const RETRO_SUNSET_STRIPES: readonly RetroStripeSpec[] = [
  // 5 sunset bands hugging the spruce's concave flare (~26 px uniform breathing gap, no heavy bottom plinth)
  { y: 492, h: 42, topHalfGap: 102, bottomHalfGap: 118, opacity: 0.9 },
  { y: 554, h: 38, topHalfGap: 124, bottomHalfGap: 138, opacity: 0.82 },
  { y: 612, h: 34, topHalfGap: 144, bottomHalfGap: 156, opacity: 0.74 },
  { y: 666, h: 30, topHalfGap: 162, bottomHalfGap: 174, opacity: 0.66 },
  { y: 716, h: 28, topHalfGap: 180, bottomHalfGap: 194, opacity: 0.58 },
];

const RETRO_ARCS: readonly { d: string; strokeWidth: number }[] = [
  // Crisp geometric concentric retro broadcast arcs flanking the upper spire inside the badge
  { d: 'M 432 296 C 392 332 392 380 432 416', strokeWidth: 22 },
  { d: 'M 378 250 C 314 308 314 404 378 462', strokeWidth: 22 },
  { d: 'M 592 296 C 632 332 632 380 592 416', strokeWidth: 22 },
  { d: 'M 646 250 C 710 308 710 404 646 462', strokeWidth: 22 },
];

function retroStripePath(stripe: RetroStripeSpec): string {
  const y1 = stripe.y;
  const y2 = stripe.y + stripe.h;
  const leftTop = 512 - stripe.topHalfGap;
  const leftBot = 512 - stripe.bottomHalfGap;
  const rightTop = 512 + stripe.topHalfGap;
  const rightBot = 512 + stripe.bottomHalfGap;
  // Overshoot outer circle x (150..874) and clip cleanly to inner badge circle r=342
  return (
    `M 150 ${y1} L ${leftTop} ${y1} L ${leftBot} ${y2} L 150 ${y2} Z ` +
    `M ${rightTop} ${y1} L 874 ${y1} L 874 ${y2} L ${rightBot} ${y2} Z`
  );
}

function renderRetroScenery(
  picture: IconPicture,
  layer: IconLayer,
  palette: IconPalette
): { defs: string[]; body: string } {
  const haloId = makeDefId(picture, layer, palette, 'retro-glow');
  const defs = [
    `<radialGradient id="${haloId}" cx="50%" cy="50%" r="46%">` +
      `<stop offset="0%" stop-color="${palette.accent}" stop-opacity="0.16"/>` +
      `<stop offset="65%" stop-color="${palette.accent}" stop-opacity="0.04"/>` +
      `<stop offset="100%" stop-color="${palette.accent}" stop-opacity="0"/>` +
      '</radialGradient>',
  ];
  return {
    defs,
    body: `<rect width="1024" height="1024" fill="url(#${haloId})"/>`,
  };
}

function renderRetroSubject(
  picture: IconPicture,
  layer: IconLayer,
  palette: IconPalette,
  isMonochrome: boolean
): { defs: string[]; body: string } {
  const treeColor = isMonochrome ? '#FFFFFF' : palette.tree;
  const accentColor = isMonochrome ? '#FFFFFF' : palette.accent;

  const outerRing =
    `<circle cx="512" cy="512" r="384" fill="none" stroke="${accentColor}" stroke-width="26"/>`;

  const arcs = RETRO_ARCS.map(
    (arc) =>
      `<path d="${arc.d}" fill="none" stroke="${accentColor}" stroke-width="${arc.strokeWidth}" stroke-linecap="round"/>`
  ).join('');

  const tree =
    `<g transform="translate(512 852) scale(0.81) translate(-512 -904)">` +
    `<path fill="${treeColor}" d="${CLASSIC_SPRUCE_PATH}"/>` +
    '</g>';

  if (isMonochrome) {
    // Clean high-legibility monochrome badge: bold ring + arcs + curved horizon wings hugging r=340
    const monoHorizon =
      '<path fill="#FFFFFF" d="' +
      'M 172.4 528 L 396 528 L 384 564 L 176 564 A 340 340 0 0 1 172.4 528 Z ' +
      'M 628 528 L 851.6 528 A 340 340 0 0 1 848 564 L 640 564 Z ' +
      'M 184.1 602 L 372 602 L 360 638 L 196.2 638 A 340 340 0 0 1 184.1 602 Z ' +
      'M 652 602 L 839.9 602 A 340 340 0 0 1 827.8 638 L 664 638 Z"/>';
    return {
      defs: [],
      body: `${outerRing}${arcs}${monoHorizon}${tree}`,
    };
  }

  const clipId = makeDefId(picture, layer, palette, 'badge-clip');
  const defs = [`<clipPath id="${clipId}"><circle cx="512" cy="512" r="342"/></clipPath>`];
  const stripes =
    `<g clip-path="url(#${clipId})">` +
    RETRO_SUNSET_STRIPES.map(
      (stripe) =>
        `<path fill="${accentColor}" fill-opacity="${stripe.opacity}" d="${retroStripePath(stripe)}"/>`
    ).join('') +
    '</g>';

  return {
    defs,
    body: `${outerRing}${stripes}${arcs}${tree}`,
  };
}

function assembleSvg(defs: string[], body: string): string {
  const defsMarkup = defs.length > 0 ? `<defs>${defs.join('')}</defs>` : '';
  return `${SVG_OPEN}${defsMarkup}${body}${SVG_CLOSE}`;
}

export function renderIconSvg(
  picture: IconPicture,
  palette: IconPalette,
  layer: IconLayer
): string {
  if (layer === 'monochrome') {
    let monoSubject: string;
    switch (picture) {
      case 'classic':
        monoSubject = renderClassicSubject('#FFFFFF');
        break;
      case 'nightSky':
        monoSubject = renderNightSkySubject('#FFFFFF', '#FFFFFF');
        break;
      case 'winter':
        monoSubject = renderWinterSubject('#FFFFFF', '#FFFFFF');
        break;
      case 'pixel':
        monoSubject = renderPixelSubject('#FFFFFF', '#FFFFFF');
        break;
      case 'retro':
        monoSubject = renderRetroSubject(picture, layer, palette, true).body;
        break;
    }
    return assembleSvg([], `${safeZoneOpen(picture)}${monoSubject}${SAFE_ZONE_CLOSE}`);
  }

  const defs: string[] = [];
  const parts: string[] = [];

  if (layer === 'full' || layer === 'background') {
    const baseBg = buildBaseBackground(picture, layer, palette);
    defs.push(...baseBg.defs);
    parts.push(baseBg.body);

    switch (picture) {
      case 'classic':
        break;
      case 'nightSky': {
        const scenery = renderNightSkyScenery(picture, layer, palette);
        defs.push(...scenery.defs);
        parts.push(scenery.body);
        break;
      }
      case 'winter': {
        const scenery = renderWinterScenery(picture, layer, palette);
        defs.push(...scenery.defs);
        parts.push(scenery.body);
        break;
      }
      case 'pixel':
        parts.push(renderPixelScenery(palette));
        break;
      case 'retro': {
        const scenery = renderRetroScenery(picture, layer, palette);
        defs.push(...scenery.defs);
        parts.push(scenery.body);
        break;
      }
    }
  }

  if (layer === 'full' || layer === 'foreground') {
    let subjectBody = '';
    switch (picture) {
      case 'classic':
        subjectBody = renderClassicSubject(palette.tree);
        break;
      case 'nightSky':
        subjectBody = renderNightSkySubject(palette.tree, palette.accent);
        break;
      case 'winter':
        subjectBody = renderWinterSubject(palette.tree, palette.accent);
        break;
      case 'pixel':
        subjectBody = renderPixelSubject(palette.tree, palette.accent);
        break;
      case 'retro': {
        const retro = renderRetroSubject(picture, layer, palette, false);
        defs.push(...retro.defs);
        subjectBody = retro.body;
        break;
      }
    }

    if (layer === 'foreground') {
      parts.push(`${safeZoneOpen(picture)}${subjectBody}${SAFE_ZONE_CLOSE}`);
    } else {
      parts.push(subjectBody);
    }
  }

  return assembleSvg(defs, parts.join(''));
}
