/**
 * Renders all 29 alternate Spruce app icon assets (iOS 1024x1024 opaque RGB PNGs,
 * Android adaptive foreground/background PNGs, and 5 shared Android monochrome PNGs)
 * using rsvg-convert, and rewrites ONLY the `expo-alternate-app-icons` plugin entry
 * in `app.json` (preserving `./plugins/withAppIconAliases` immediately after it).
 *
 * Today's default icon files (`assets/icon.png`, `assets/android-icon-*.png`) are
 * never modified.
 *
 * Usage (Node 22+ native TypeScript):
 *   node scripts/app-icons/generate.ts
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');
const zlib = require('node:zlib') as typeof import('node:zlib');

const { ICON_PALETTES } = require(
  '../../src/engine/appIcons/palettes.ts'
) as typeof import('../../src/engine/appIcons/palettes');
const { renderIconSvg } = require(
  '../../src/engine/appIcons/templates.ts'
) as typeof import('../../src/engine/appIcons/templates');
const {
  ALTERNATE_ICON_CHOICES,
  ICON_PICTURES,
  iconPictureKebab,
  nativeIconName,
} = require(
  '../../src/engine/appIcons/catalog.ts'
) as typeof import('../../src/engine/appIcons/catalog');
/* eslint-enable @typescript-eslint/no-require-imports */

const REPO_ROOT = path.resolve(__dirname, '../..');
const IOS_DIR = path.join(REPO_ROOT, 'assets', 'app-icons', 'ios');
const ANDROID_DIR = path.join(REPO_ROOT, 'assets', 'app-icons', 'android');
const APP_JSON_PATH = path.join(REPO_ROOT, 'app.json');

const ICON_SIZE_PX = 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const RSVG_CONVERT = fs.existsSync('/opt/homebrew/bin/rsvg-convert')
  ? '/opt/homebrew/bin/rsvg-convert'
  : 'rsvg-convert';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface DecodedPngMeta {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  idat: Buffer;
}

function parsePng(png: Buffer, label: string): DecodedPngMeta {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`${label}: invalid PNG signature`);
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts: Buffer[] = [];
  let sawIhdr = false;
  let sawIend = false;

  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.length) {
      throw new Error(`${label}: truncated PNG chunk ${type}`);
    }
    const data = png.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend) {
    throw new Error(`${label}: PNG missing IHDR or IEND`);
  }
  return {
    width,
    height,
    bitDepth,
    colorType,
    interlace,
    idat: Buffer.concat(idatParts),
  };
}

/**
 * Verifies an opaque PNG (all alpha bytes === 255) and writes a deterministic
 * 8-bit RGB (color type 2, zero alpha channel) PNG required by iOS App Store icons.
 */
function ensureOpaqueRgbPng(png: Buffer, label: string): Buffer {
  const meta = parsePng(png, label);
  if (meta.width !== ICON_SIZE_PX || meta.height !== ICON_SIZE_PX) {
    throw new Error(`${label}: expected ${ICON_SIZE_PX}x${ICON_SIZE_PX}, got ${meta.width}x${meta.height}`);
  }
  if (meta.bitDepth !== 8 || meta.interlace !== 0) {
    throw new Error(`${label}: unsupported bitDepth=${meta.bitDepth} interlace=${meta.interlace}`);
  }
  if (meta.colorType === 2) {
    return png;
  }
  if (meta.colorType !== 6) {
    throw new Error(`${label}: expected RGB (2) or RGBA (6) PNG, got colorType=${meta.colorType}`);
  }

  const inflated = zlib.inflateSync(meta.idat);
  const srcBpp = 4;
  const srcStride = meta.width * srcBpp;
  const expectedLen = meta.height * (1 + srcStride);
  if (inflated.length !== expectedLen) {
    throw new Error(`${label}: unexpected inflated length ${inflated.length} !== ${expectedLen}`);
  }

  const prevRow = Buffer.alloc(srcStride);
  const currRow = Buffer.alloc(srcStride);
  const rgbBpp = 3;
  const rgbStride = meta.width * rgbBpp;
  const outRaw = Buffer.alloc(meta.height * (1 + rgbStride));
  const prevRgb = Buffer.alloc(rgbStride);
  const currRgb = Buffer.alloc(rgbStride);

  for (let y = 0; y < meta.height; y += 1) {
    const srcOffset = y * (1 + srcStride);
    const filter = inflated[srcOffset];
    for (let i = 0; i < srcStride; i += 1) {
      const raw = inflated[srcOffset + 1 + i];
      const a = i >= srcBpp ? currRow[i - srcBpp] : 0;
      const b = prevRow[i];
      const c = i >= srcBpp ? prevRow[i - srcBpp] : 0;
      let val: number;
      if (filter === 0) val = raw;
      else if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      else throw new Error(`${label}: unsupported PNG filter ${filter}`);
      currRow[i] = val;
    }

    // Verify 100% opacity and strip alpha channel
    for (let x = 0; x < meta.width; x += 1) {
      const si = x * 4;
      const alpha = currRow[si + 3];
      if (alpha !== 255) {
        throw new Error(`${label}: transparent pixel at (${x}, ${y}) alpha=${alpha}`);
      }
      const di = x * 3;
      currRgb[di] = currRow[si];
      currRgb[di + 1] = currRow[si + 1];
      currRgb[di + 2] = currRow[si + 2];
    }

    // Encode row with PNG Paeth filter (type 4) for compact deterministic output
    const outOffset = y * (1 + rgbStride);
    outRaw[outOffset] = 4;
    for (let i = 0; i < rgbStride; i += 1) {
      const a = i >= rgbBpp ? currRgb[i - rgbBpp] : 0;
      const b = prevRgb[i];
      const c = i >= rgbBpp ? prevRgb[i - rgbBpp] : 0;
      outRaw[outOffset + 1 + i] = (currRgb[i] - paethPredictor(a, b, c)) & 0xff;
    }

    currRow.copy(prevRow);
    currRgb.copy(prevRgb);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(meta.width, 0);
  ihdr.writeUInt32BE(meta.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB (no alpha)
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // non-interlaced

  const compressed = zlib.deflateSync(outRaw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderSvgToPng(
  svg: string,
  sizePx: number,
  label: string,
  backgroundHex?: string
): Buffer {
  const args = ['-w', String(sizePx), '-h', String(sizePx), '-f', 'png'];
  if (backgroundHex) {
    args.push('-b', backgroundHex);
  }
  const res = spawnSync(RSVG_CONVERT, args, {
    input: svg,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`${label}: failed to spawn ${RSVG_CONVERT}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${label}: rsvg-convert exited ${res.status}: ${res.stderr.toString('utf8')}`);
  }
  const stderr = res.stderr.toString('utf8').trim();
  if (stderr.length > 0) {
    throw new Error(`${label}: rsvg-convert emitted warnings: ${stderr}`);
  }
  return res.stdout;
}

function removeStaleFiles(dir: string, keepNames: Set<string>): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    if (!keepNames.has(entry)) {
      fs.rmSync(path.join(dir, entry), { force: true });
    }
  }
}

interface AlternateIconPluginEntry {
  name: string;
  ios: string;
  android: {
    foregroundImage: string;
    backgroundImage: string;
    monochromeImage: string;
  };
}

function updateAppJsonPlugins(entries: AlternateIconPluginEntry[]): void {
  const raw = fs.readFileSync(APP_JSON_PATH, 'utf8');
  const parsed = JSON.parse(raw) as {
    expo?: { plugins?: unknown[] };
  };
  if (!parsed.expo || !Array.isArray(parsed.expo.plugins)) {
    throw new Error('app.json is missing expo.plugins array');
  }

  const plugins = [...parsed.expo.plugins];
  const isAltEntry = (item: unknown): boolean =>
    item === 'expo-alternate-app-icons' ||
    (Array.isArray(item) && item[0] === 'expo-alternate-app-icons');
  const isAliasEntry = (item: unknown): boolean =>
    item === './plugins/withAppIconAliases' ||
    (Array.isArray(item) && item[0] === './plugins/withAppIconAliases');

  const existingAltIdx = plugins.findIndex(isAltEntry);
  const existingAliasItem = plugins.find(isAliasEntry) ?? './plugins/withAppIconAliases';

  // Remove existing alias plugin so we always place it immediately after expo-alternate-app-icons
  const withoutAlias = plugins.filter((item) => !isAliasEntry(item));
  const altIdxAfterAliasRemoval = withoutAlias.findIndex(isAltEntry);
  const newAltTuple: [string, AlternateIconPluginEntry[]] = ['expo-alternate-app-icons', entries];

  if (altIdxAfterAliasRemoval >= 0) {
    withoutAlias.splice(altIdxAfterAliasRemoval, 1, newAltTuple, existingAliasItem);
  } else {
    // Insert cleanly right after ./plugins/withCarPlay (or before expo-font if CarPlay moved)
    const carPlayIdx = withoutAlias.findIndex(
      (item) =>
        item === './plugins/withCarPlay' ||
        (Array.isArray(item) && item[0] === './plugins/withCarPlay')
    );
    const insertAt = carPlayIdx >= 0 ? carPlayIdx + 1 : withoutAlias.length;
    withoutAlias.splice(insertAt, 0, newAltTuple, existingAliasItem);
  }

  // Keep existingAltIdx referenced cleanly for deterministic logic
  void existingAltIdx;

  parsed.expo.plugins = withoutAlias;
  const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
  if (serialized !== raw) {
    fs.writeFileSync(APP_JSON_PATH, serialized, 'utf8');
  }
}

function main(): void {
  fs.mkdirSync(IOS_DIR, { recursive: true });
  fs.mkdirSync(ANDROID_DIR, { recursive: true });

  const expectedIosFiles = new Set<string>();
  const expectedAndroidFiles = new Set<string>();
  let totalBytes = 0;

  // 1. Render 5 shared Android monochrome layers (one per picture, transparent RGBA PNG)
  for (const pic of ICON_PICTURES) {
    const kebab = iconPictureKebab(pic.id);
    const filename = `mono-${kebab}.png`;
    expectedAndroidFiles.add(filename);
    const svg = renderIconSvg(pic.id, ICON_PALETTES.forest, 'monochrome');
    const png = renderSvgToPng(svg, ICON_SIZE_PX, `android/${filename}`);
    const meta = parsePng(png, `android/${filename}`);
    if (meta.width !== ICON_SIZE_PX || meta.height !== ICON_SIZE_PX) {
      throw new Error(`android/${filename}: unexpected dimensions ${meta.width}x${meta.height}`);
    }
    fs.writeFileSync(path.join(ANDROID_DIR, filename), png);
    totalBytes += png.length;
  }

  // 2. Render all 29 alternate icons for iOS (opaque RGB) and Android (fg RGBA + bg RGB)
  const pluginEntries: AlternateIconPluginEntry[] = [];

  for (const choice of ALTERNATE_ICON_CHOICES) {
    const name = nativeIconName(choice);
    if (!name) {
      throw new Error(`Unexpected default choice in ALTERNATE_ICON_CHOICES: ${JSON.stringify(choice)}`);
    }
    const palette = ICON_PALETTES[choice.color];
    const primaryBgHex = Array.isArray(palette.background)
      ? palette.background[0]
      : palette.background;
    const kebab = iconPictureKebab(choice.picture);

    // iOS 1024x1024 opaque RGB PNG (color type 2, zero alpha channel for App Store ITMS-90717)
    const iosFile = `${name}.png`;
    expectedIosFiles.add(iosFile);
    const iosSvg = renderIconSvg(choice.picture, palette, 'full');
    const iosRaw = renderSvgToPng(iosSvg, ICON_SIZE_PX, `ios/${iosFile}`, primaryBgHex);
    const iosPng = ensureOpaqueRgbPng(iosRaw, `ios/${iosFile}`);
    fs.writeFileSync(path.join(IOS_DIR, iosFile), iosPng);
    totalBytes += iosPng.length;

    // Android adaptive foreground (1024x1024 transparent RGBA PNG)
    const fgFile = `${kebab}-${choice.color}-fg.png`;
    expectedAndroidFiles.add(fgFile);
    const fgSvg = renderIconSvg(choice.picture, palette, 'foreground');
    const fgPng = renderSvgToPng(fgSvg, ICON_SIZE_PX, `android/${fgFile}`);
    const fgMeta = parsePng(fgPng, `android/${fgFile}`);
    if (fgMeta.width !== ICON_SIZE_PX || fgMeta.height !== ICON_SIZE_PX) {
      throw new Error(`android/${fgFile}: unexpected dimensions ${fgMeta.width}x${fgMeta.height}`);
    }
    fs.writeFileSync(path.join(ANDROID_DIR, fgFile), fgPng);
    totalBytes += fgPng.length;

    // Android adaptive background (1024x1024 opaque RGB PNG)
    const bgFile = `${kebab}-${choice.color}-bg.png`;
    expectedAndroidFiles.add(bgFile);
    const bgSvg = renderIconSvg(choice.picture, palette, 'background');
    const bgRaw = renderSvgToPng(bgSvg, ICON_SIZE_PX, `android/${bgFile}`, primaryBgHex);
    const bgPng = ensureOpaqueRgbPng(bgRaw, `android/${bgFile}`);
    fs.writeFileSync(path.join(ANDROID_DIR, bgFile), bgPng);
    totalBytes += bgPng.length;

    pluginEntries.push({
      name,
      ios: `./assets/app-icons/ios/${iosFile}`,
      android: {
        foregroundImage: `./assets/app-icons/android/${fgFile}`,
        backgroundImage: `./assets/app-icons/android/${bgFile}`,
        monochromeImage: `./assets/app-icons/android/mono-${kebab}.png`,
      },
    });
  }

  removeStaleFiles(IOS_DIR, expectedIosFiles);
  removeStaleFiles(ANDROID_DIR, expectedAndroidFiles);
  updateAppJsonPlugins(pluginEntries);

  const mb = (totalBytes / (1024 * 1024)).toFixed(2);
  console.log(
    `Generated ${expectedIosFiles.size} iOS PNGs + ${expectedAndroidFiles.size} Android PNGs (${mb} MB total) and updated app.json.`
  );
}

main();
