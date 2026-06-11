#!/usr/bin/env node
/**
 * generate-brand-icons.js — single source of truth for the Workbook brand mark.
 *
 * The mark: a flat geometric open book (two skewed pages, Catppuccin
 * mauve→blue gradient) with a terminal cursor on the right page.
 * Edit the constants below to re-skin a deployment, then run:
 *
 *   node scripts/generate-brand-icons.js
 *
 * Renders every icon the web app, PWA manifest, docs and mobile app need.
 * Requires sharp (already a dependency).
 */

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..');

// ---- palette (Catppuccin Mocha) --------------------------------------------
const BG = '#1e1e2e'; // base
const GRAD_FROM = '#cba6f7'; // mauve
const GRAD_TO = '#89b4fa'; // blue
const CURSOR = '#a6e3a1'; // green
const PAGE_INK = '#1e1e2e'; // text lines on pages

/**
 * The open-book mark, centered on (0,0) in a 1024 viewBox.
 * `ink` overrides the page fill for monochrome variants; `cursorBlink`
 * adds a blink animation (docs/README only — keep app icons static).
 */
function mark({ ink = null, cursorBlink = false } = {}) {
  const pageFill = ink || 'url(#pages)';
  const lineFill = ink ? BG : PAGE_INK;
  const cursorFill = ink || CURSOR;
  const blink = cursorBlink
    ? '<animate attributeName="opacity" values="1;1;0;0;1" keyTimes="0;0.5;0.52;0.98;1" dur="1.2s" repeatCount="indefinite"/>'
    : '';
  // Pages: rounded outer corners (44), near-sharp inner corners at the
  // spine (14) so the silhouette reads as an open book, not two cards.
  const leftPage = 'M -42 -165 H -268 Q -312 -165 -312 -121 V 121 Q -312 165 -268 165 H -42 Q -28 165 -28 151 V -151 Q -28 -165 -42 -165 Z';
  const rightPage = 'M 42 -165 H 268 Q 312 -165 312 -121 V 121 Q 312 165 268 165 H 42 Q 28 165 28 151 V -151 Q 28 -165 42 -165 Z';
  return `
  <g transform="translate(0,22)">
    <g transform="skewY(8)">
      <path d="${leftPage}" fill="${pageFill}"/>
      <rect x="-262" y="-92" width="180" height="26" rx="13" fill="${lineFill}" opacity="0.32"/>
      <rect x="-262" y="-22" width="138" height="26" rx="13" fill="${lineFill}" opacity="0.32"/>
      <rect x="-262" y="48" width="160" height="26" rx="13" fill="${lineFill}" opacity="0.32"/>
    </g>
    <g transform="skewY(-8)">
      <path d="${rightPage}" fill="${pageFill}"/>
      <rect x="78" y="-92" width="58" height="26" rx="13" fill="${lineFill}" opacity="0.32"/>
      <rect x="154" y="-99" width="36" height="40" rx="7" fill="${cursorFill}">${blink}</rect>
    </g>
  </g>`;
}

const DEFS = `
  <defs>
    <linearGradient id="pages" x1="-312" y1="0" x2="312" y2="0" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="${GRAD_FROM}"/>
      <stop offset="1" stop-color="${GRAD_TO}"/>
    </linearGradient>
  </defs>`;

/** Bare mark on transparent — header/login logo, splash, docs. */
function markSvg(opts = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">${DEFS}
  <g transform="translate(512,512)">${mark(opts)}</g>
</svg>`;
}

/** App-tile: rounded square on Mocha base — favicons, PWA, app icons. */
function tileSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">${DEFS}
  <rect width="1024" height="1024" rx="232" fill="${BG}"/>
  <rect x="4" y="4" width="1016" height="1016" rx="228" fill="none" stroke="#cdd6f4" stroke-opacity="0.08" stroke-width="8"/>
  <g transform="translate(512,512) scale(1.08)">${mark()}</g>
</svg>`;
}

/** Android adaptive foreground: mark inside the 66% safe zone, transparent. */
function adaptiveFgSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">${DEFS}
  <g transform="translate(512,512) scale(1)">${mark()}</g>
</svg>`;
}

/** Android monochrome: solid white mark, transparent. */
function monoSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <g transform="translate(512,512) scale(1)">${mark({ ink: '#ffffff' })}</g>
</svg>`;
}

async function png(svg, size, out) {
  await sharp(Buffer.from(svg)).resize(size, size).png().toFile(path.join(ROOT, out));
  console.log(`  ${out} (${size}x${size})`);
}

async function main() {
  const markBuf = markSvg();
  const tileBuf = tileSvg();

  console.log('web/public:');
  fs.writeFileSync(path.join(ROOT, 'src/web/public/logo.svg'), markBuf);
  await png(markBuf, 512, 'src/web/public/logo.png');
  await png(markBuf, 512, 'src/web/public/logo-cropped.png');
  await png(tileBuf, 32, 'src/web/public/favicon-32.png');
  await png(tileBuf, 192, 'src/web/public/favicon-192.png');
  await png(tileBuf, 180, 'src/web/public/apple-touch-icon.png');
  await png(tileBuf, 512, 'src/web/public/icon-512.png');

  console.log('docs:');
  fs.writeFileSync(path.join(ROOT, 'docs/images/logo-animated.svg'), markSvg({ cursorBlink: true }));
  await png(markBuf, 512, 'docs/images/logo.png');

  console.log('mobile:');
  await png(tileBuf, 1024, 'mobile/assets/images/icon.png');
  await png(markBuf, 1024, 'mobile/assets/images/splash-icon.png');
  await png(tileBuf, 48, 'mobile/assets/images/favicon.png');
  await png(adaptiveFgSvg(), 512, 'mobile/assets/images/android-icon-foreground.png');
  await png(monoSvg(), 432, 'mobile/assets/images/android-icon-monochrome.png');
  await sharp({ create: { width: 512, height: 512, channels: 4, background: BG } })
    .png().toFile(path.join(ROOT, 'mobile/assets/images/android-icon-background.png'));
  console.log('  mobile/assets/images/android-icon-background.png (512x512)');

  fs.copyFileSync(path.join(ROOT, 'src/web/public/logo-cropped.png'), path.join(ROOT, 'logo-cropped.png'));
  console.log('done.');
}

main().catch((err) => { console.error(err); process.exit(1); });
