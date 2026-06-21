'use strict';

/*
 * Rasterizes the APGG icon SVGs (assets-src/) into the PNG sources that
 * @capacitor/assets consumes (assets/), then writes a downscaled preview.
 *
 *   node build-icons.js            # build assets/ + preview
 *   then: npx capacitor-assets generate --android
 */

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const SRC = path.join(__dirname, 'assets-src');
const OUT = path.join(__dirname, 'assets');
fs.mkdirSync(OUT, { recursive: true });

const bgSvg = fs.readFileSync(path.join(SRC, 'icon-bg.svg'));
const artSvg = fs.readFileSync(path.join(SRC, 'icon-art.svg'));

(async () => {
  const bg = await sharp(bgSvg, { density: 384 }).resize(1024, 1024).png().toBuffer();
  const art = await sharp(artSvg, { density: 384 }).resize(1024, 1024).png().toBuffer();

  // Adaptive icon background (full-bleed) and foreground (transparent art).
  await sharp(bg).toFile(path.join(OUT, 'icon-background.png'));
  await sharp(art).toFile(path.join(OUT, 'icon-foreground.png'));

  // Legacy / round / web icon = background + art composited.
  const composite = await sharp(bg).composite([{ input: art }]).png().toBuffer();
  await sharp(composite).toFile(path.join(OUT, 'icon-only.png'));

  // Small preview for eyeballing (well under the image-read limit).
  await sharp(composite).resize(360, 360).png().toFile(path.join(SRC, 'preview.png'));

  // Circle-masked preview simulates the most aggressive launcher mask, to make
  // sure nothing important (ear tips, veggie bottoms) gets clipped.
  const circle = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><circle cx="512" cy="512" r="512" fill="#fff"/></svg>');
  const mask = await sharp(circle, { density: 384 }).resize(1024, 1024).png().toBuffer();
  const masked = await sharp(composite).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
  await sharp(masked).resize(360, 360).png().toFile(path.join(SRC, 'preview-circle.png'));

  // Branded splash (green backdrop + the art centered), light & dark the same.
  const splashBg = await sharp(bgSvg, { density: 384 }).resize(2732, 2732).png().toBuffer();
  const artBig = await sharp(artSvg, { density: 384 }).resize(1200, 1200).png().toBuffer();
  const splash = await sharp(splashBg).composite([{ input: artBig, gravity: 'center' }]).png().toBuffer();
  await sharp(splash).toFile(path.join(OUT, 'splash.png'));
  await sharp(splash).toFile(path.join(OUT, 'splash-dark.png'));

  console.log('Wrote assets/{icon-background,icon-foreground,icon-only,splash,splash-dark}.png + previews');
})().catch((e) => { console.error(e); process.exit(1); });
