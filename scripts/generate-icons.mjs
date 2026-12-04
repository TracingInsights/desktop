/**
 * Generate the desktop app icons from desktop/assets/icon.png — the
 * TracingInsights logo (#00ff00 green field, dark monogram + wordmark):
 *
 *   build/icon.png  — 1024×1024 (Linux + master source)
 *   build/icon.icns — macOS (multi-size, incl. 1024 for Retina)
 *   build/icon.ico  — Windows (16–256)
 *   build/icons/<N>x<N>.png — Linux icon set, 16–512 (desktop entries, docks,
 *                    Flatpak, which drops icons larger than 512 px)
 *   src/app-icon.png — 256 px window icon packaged with the app (Linux and
 *                    Windows windows / taskbars; build/ is not in the asar)
 *   build/appx/*.png — Microsoft Store (MSIX) tiles, read by electron-builder's
 *                    appx target (electron-builder.yml → appx). Every base
 *                    name must exist: a missing one silently ships
 *                    electron-builder's sample art. The `.scale-200` /
 *                    `.targetsize-N` names make it run makepri (resources.pri).
 *                    The wide tile is the logo centred on its own green.
 *
 * Pipeline: the 400×400 logo PNG is embedded as a data URL in a tiny SVG
 * wrapper, resvg-wasm renders it → 1024 PNG; png2icons converts the PNG to
 * ICNS/ICO in pure JS (no native tools, works on any platform).
 *
 * Run:  cd desktop && bun run icons
 *       (root: bun run desktop:icons)
 *
 * The script self-verifies: it decodes the PNG and samples a few pixels
 * (green background, dark monogram strokes) plus the green/dark pixel
 * fractions, so a broken render is caught immediately instead of shipping
 * a blank icon.
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { Resvg, initWasm } from '@resvg/resvg-wasm';

const require_ = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = join(__dirname, '..');
const BUILD_DIR = join(DESKTOP_DIR, 'build');
const SOURCE_PNG = join(DESKTOP_DIR, 'assets', 'icon.png');
const ICON_SIZE = 1024;
const LINUX_SIZES = [16, 32, 48, 64, 128, 256, 512];
const ICONS_DIR = join(BUILD_DIR, 'icons');
const APP_ICON = join(DESKTOP_DIR, 'src', 'app-icon.png');
const APP_ICON_SIZE = 256;
const APPX_DIR = join(BUILD_DIR, 'appx');
// The logo's own background (assets/icon.png edge pixels), so the wide
// tile's side bands match it. electron-builder.yml appx.backgroundColor too.
const LOGO_GREEN = '#00ff01';
/**
 * Store tiles: [file, width, height]. Base names at 100 % scale, plus 200 %
 * and the Square44x44Logo target sizes (taskbar, Start, Alt+Tab).
 */
const APPX_TILES = [
  ['StoreLogo.png', 50, 50],
  ['StoreLogo.scale-200.png', 100, 100],
  ['Square44x44Logo.png', 44, 44],
  ['Square44x44Logo.scale-200.png', 88, 88],
  ['Square44x44Logo.targetsize-16.png', 16, 16],
  ['Square44x44Logo.targetsize-24.png', 24, 24],
  ['Square44x44Logo.targetsize-32.png', 32, 32],
  ['Square44x44Logo.targetsize-48.png', 48, 48],
  ['Square44x44Logo.targetsize-256.png', 256, 256],
  ['Square150x150Logo.png', 150, 150],
  ['Square150x150Logo.scale-200.png', 300, 300],
  ['Wide310x150Logo.png', 310, 150],
  ['Wide310x150Logo.scale-200.png', 620, 300]
];

// ---------------------------------------------------------------------------
// resvg-wasm init (same pattern as src/lib/og/generate.ts)
// ---------------------------------------------------------------------------

let wasmReady = null;
function ensureWasm() {
  if (!wasmReady) {
    const wasmPath = require_.resolve('@resvg/resvg-wasm/index_bg.wasm');
    wasmReady = initWasm(readFileSync(wasmPath));
  }
  return wasmReady;
}

function renderPng(svg, size) {
  const resvg = new Resvg(svg, {
    font: { loadSystemFonts: false },
    fitTo: { mode: 'width', value: size }
  });
  let image;
  try {
    image = resvg.render();
    return Buffer.from(image.asPng());
  } finally {
    image?.free();
    resvg.free();
  }
}

// ---------------------------------------------------------------------------
// Minimal PNG decoder (IHDR + IDAT, unfilter) — used only for pixel checks
// ---------------------------------------------------------------------------

function decodePng(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error('not a PNG');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  let offset = 8;
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (bitDepth !== 8 || colorType !== 6) {
    throw new Error(
      `unsupported PNG format (depth ${bitDepth}, color ${colorType})`
    );
  }

  const raw = inflateSync(Buffer.concat(idat));
  const channels = 4;
  const stride = width * channels;
  const out = Buffer.alloc(width * height * channels);
  const bytesPerPixel = channels;

  // Reverse the per-row filters (0 None, 1 Sub, 2 Up, 3 Average, 4 Paeth).
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowStart = y * stride;
    const prevStart = rowStart - stride;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = raw[y * (stride + 1) + 1 + x];
      const left = x >= bytesPerPixel ? out[rowStart + x - bytesPerPixel] : 0;
      const up = y > 0 ? out[prevStart + x] : 0;
      const upLeft =
        y > 0 && x >= bytesPerPixel ? out[prevStart + x - bytesPerPixel] : 0;
      let value = rawByte;
      switch (filter) {
        case 0:
          break;
        case 1:
          value = rawByte + left;
          break;
        case 2:
          value = rawByte + up;
          break;
        case 3:
          value = rawByte + ((left + up) >> 1);
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          const predictor =
            pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          value = rawByte + predictor;
          break;
        }
        default:
          throw new Error(`unknown PNG filter ${filter}`);
      }
      out[rowStart + x] = value & 0xff;
    }
  }
  return { width, height, data: out };
}

function samplePixel(png, x, y) {
  const idx = (y * png.width + x) * 4;
  return {
    r: png.data[idx],
    g: png.data[idx + 1],
    b: png.data[idx + 2],
    a: png.data[idx + 3]
  };
}

function hex({ r, g, b, a }) {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}${a < 255 ? `/${a}` : ''}`;
}

function isNearGreen(p) {
  // Logo background: #00ff00.
  return p.g > 200 && p.r < 80 && p.b < 80 && p.a > 200;
}

function isNearDark(p) {
  // Logo monogram strokes: near-black / #011627 navy.
  return p.r < 60 && p.g < 60 && p.b < 60 && p.a > 200;
}

// ---------------------------------------------------------------------------
// Container-level format checks (ICNS 1024 Retina entry, ICO 256px entry)
// ---------------------------------------------------------------------------

/** true when the ICNS contains a 1024×1024 entry (ic10 or ic14). */
function icnsHas1024(buf) {
  if (buf.subarray(0, 4).toString('ascii') !== 'icns') return false;
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const type = buf.toString('ascii', offset, offset + 4);
    const length = buf.readUInt32BE(offset + 4);
    if (type === 'ic10' || type === 'ic14') return true;
    if (length < 8 || offset + length > buf.length) break;
    offset += length;
  }
  return false;
}

/** true when the ICO contains a 256×256 entry (width byte 0 == 256). */
function icoHas256(buf) {
  if (buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return false;
  const count = buf.readUInt16LE(4);
  for (let i = 0; i < count; i += 1) {
    if (buf[6 + i * 16] === 0) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// png2icons (pure-JS ICNS/ICO encoder)
// ---------------------------------------------------------------------------

async function loadPng2Icons() {
  const mod = await import('png2icons');
  return {
    createICNS: mod.createICNS ?? mod.default?.createICNS,
    createICO: mod.createICO ?? mod.default?.createICO,
    BICUBIC: mod.BICUBIC ?? 2
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

await ensureWasm();
// Wrap the logo PNG in an SVG so resvg can rasterize it at 1024 (data URLs
// are decoded internally — no resource loading needed).
const logo = readFileSync(SOURCE_PNG);
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}"><image href="data:image/png;base64,${logo.toString('base64')}" width="${ICON_SIZE}" height="${ICON_SIZE}"/></svg>`;

console.log('rendering icon.png → 1024×1024 icon.png …');
const png = renderPng(svg, ICON_SIZE);

// Pixel self-check against the logo (400-space points × 2.56 → 1024-space):
//   corners           green background  (#00ff00)
//   (512, 215)        monogram top bar  (dark)
//   (317, 389)        monogram left     (dark)
//   (596, 512)        monogram lower    (dark)
// Plus whole-image green/dark fractions so a blank or swapped render fails
// even if every sample point happens to land on a valid color.
const decoded = decodePng(png);
if (decoded.width !== ICON_SIZE || decoded.height !== ICON_SIZE) {
  throw new Error(
    `expected ${ICON_SIZE}×${ICON_SIZE}, got ${decoded.width}×${decoded.height}`
  );
}
const samples = {
  cornerTL: samplePixel(decoded, 8, 8),
  cornerBR: samplePixel(decoded, ICON_SIZE - 8, ICON_SIZE - 8),
  bar: samplePixel(decoded, 512, 215),
  stem: samplePixel(decoded, 317, 389),
  lower: samplePixel(decoded, 596, 512)
};
for (const [name, p] of Object.entries(samples)) {
  console.log(`  ${name.padEnd(8)} ${hex(p)}`);
}
let greenPixels = 0;
let darkPixels = 0;
const total = decoded.width * decoded.height;
for (let i = 0; i < total; i += 1) {
  const p = {
    r: decoded.data[i * 4],
    g: decoded.data[i * 4 + 1],
    b: decoded.data[i * 4 + 2],
    a: decoded.data[i * 4 + 3]
  };
  if (isNearGreen(p)) greenPixels += 1;
  else if (isNearDark(p)) darkPixels += 1;
}
const greenPct = (100 * greenPixels) / total;
const darkPct = (100 * darkPixels) / total;
console.log(`  green ${greenPct.toFixed(1)}% · dark ${darkPct.toFixed(1)}%`);
const checks = {
  'corner TL is green': isNearGreen(samples.cornerTL),
  'corner BR is green': isNearGreen(samples.cornerBR),
  'monogram bar is dark': isNearDark(samples.bar),
  'monogram left is dark': isNearDark(samples.stem),
  'monogram lower is dark': isNearDark(samples.lower),
  'majority green background': greenPct > 50,
  'monogram present (>5% dark)': darkPct > 5
};
const failed = Object.entries(checks).filter(([, ok]) => !ok);
if (failed.length > 0) {
  throw new Error(
    `icon render failed checks: ${failed.map(([name]) => name).join(', ')}`
  );
}

// Write through a clean slate so a failed regeneration cannot leave stale
// files behind (e.g. an old icon.icns next to a new icon.png).
mkdirSync(BUILD_DIR, { recursive: true });
for (const file of ['icon.png', 'icon.icns', 'icon.ico']) {
  rmSync(join(BUILD_DIR, file), { force: true });
}
writeFileSync(join(BUILD_DIR, 'icon.png'), png);
console.log(`  wrote build/icon.png (${(png.length / 1024).toFixed(0)} KiB)`);

const { createICNS, createICO, BICUBIC } = await loadPng2Icons();
if (!createICNS || !createICO) {
  throw new Error('png2icons import failed — check the package export shape');
}

const icns = createICNS(png, BICUBIC, 0);
if (!icns) throw new Error('png2icons failed to encode icns');
writeFileSync(join(BUILD_DIR, 'icon.icns'), icns);
console.log(`  wrote build/icon.icns (${(icns.length / 1024).toFixed(0)} KiB)`);

const ico = createICO(png, BICUBIC, 0, true);
if (!ico) throw new Error('png2icons failed to encode ico');
writeFileSync(join(BUILD_DIR, 'icon.ico'), ico);
console.log(`  wrote build/icon.ico (${(ico.length / 1024).toFixed(0)} KiB)`);

// Format sanity: PNG magic, ICNS 'icns' magic, ICO 00 00 01 00 header.
const pngHeader = png.subarray(0, 4).toString('hex');
const icnsHeader = icns.subarray(0, 4).toString('ascii');
const icoHeader = ico.subarray(0, 4).toString('hex');
if (pngHeader !== '89504e47') throw new Error('icon.png magic mismatch');
if (icnsHeader !== 'icns') throw new Error('icon.icns magic mismatch');
if (icoHeader !== '00000100') throw new Error('icon.ico magic mismatch');
if (!icnsHas1024(icns)) {
  throw new Error('icon.icns is missing a 1024×1024 Retina entry (ic10/ic14)');
}
if (!icoHas256(ico)) {
  throw new Error('icon.ico is missing a 256×256 entry');
}
// Linux icon set + the packaged window icon, each rendered from the logo at
// its own size (sharper than downscaling the 1024 render).
const svgAt = (size) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><image href="data:image/png;base64,${logo.toString('base64')}" width="${size}" height="${size}"/></svg>`;
rmSync(ICONS_DIR, { recursive: true, force: true });
mkdirSync(ICONS_DIR, { recursive: true });
for (const size of LINUX_SIZES) {
  const out = renderPng(svgAt(size), size);
  const check = decodePng(out);
  if (check.width !== size || !isNearGreen(samplePixel(check, 1, 1))) {
    throw new Error(`build/icons/${size}x${size}.png failed its check`);
  }
  writeFileSync(join(ICONS_DIR, `${size}x${size}.png`), out);
}
console.log(`  wrote build/icons/ (${LINUX_SIZES.join(', ')} px)`);
const appIcon = renderPng(svgAt(APP_ICON_SIZE), APP_ICON_SIZE);
writeFileSync(APP_ICON, appIcon);
console.log(`  wrote src/app-icon.png (${APP_ICON_SIZE} px)`);

// Microsoft Store tiles: the logo at full height, centred on its own green
// when the tile is wider than it is tall.
const tileSvg = (width, height) => {
  const x = (width - height) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="${LOGO_GREEN}"/><image href="data:image/png;base64,${logo.toString('base64')}" x="${x}" y="0" width="${height}" height="${height}"/></svg>`;
};
rmSync(APPX_DIR, { recursive: true, force: true });
mkdirSync(APPX_DIR, { recursive: true });
for (const [file, width, height] of APPX_TILES) {
  const out = renderPng(tileSvg(width, height), width);
  const check = decodePng(out);
  const centre = samplePixel(
    check,
    Math.floor(width / 2),
    Math.floor(height / 2)
  );
  if (
    check.width !== width ||
    check.height !== height ||
    !isNearGreen(samplePixel(check, 0, 0)) ||
    !isNearGreen(samplePixel(check, width - 1, height - 1)) ||
    centre.a !== 255
  ) {
    throw new Error(`build/appx/${file} failed its check`);
  }
  writeFileSync(join(APPX_DIR, file), out);
}
console.log(`  wrote build/appx/ (${APPX_TILES.length} Store tiles)`);

console.log('\nAll icon checks passed.');
