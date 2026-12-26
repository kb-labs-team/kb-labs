#!/usr/bin/env node
/**
 * optimize-images.mjs — Automatic WebP conversion & blurred LQIP manifest generator.
 *
 * Scans <publicDir>/<imagesRelDir> for raster images (.png, .jpg, .jpeg, .webp, .avif),
 * emits sibling .webp files when missing or stale (quality 82, max width 2400px),
 * and writes deterministic generated/media-manifest.json with exact dimensions and
 * tiny blurred WebP base64 blurDataURLs for next/image blur-up placeholders.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const CONVERTIBLE_EXTS = new Set(['.png', '.jpg', '.jpeg']);
const SUPPORTED_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif']);
const MAX_WIDTH = 2400;
const WEBP_QUALITY = 82;
const WEBP_EFFORT = 5;
const LQIP_WIDTH = 24;
const LQIP_QUALITY = 45;

function walkImages(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkImages(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SUPPORTED_EXTS.has(ext)) out.push(full);
    }
  }
  return out.sort();
}

function toPosixPublicUrl(publicDir, absPath) {
  const rel = path.relative(publicDir, absPath).split(path.sep).join('/');
  return `/${rel}`;
}

export async function optimizeImagesDir({
  publicDir,
  imagesRelDir = 'images',
  manifestPath,
}) {
  const imagesDir = path.join(publicDir, imagesRelDir);
  const manifest = {};
  let converted = 0;
  let skipped = 0;

  if (fs.existsSync(imagesDir)) {
    const files = walkImages(imagesDir);
    const convertibleSet = new Set(
      files.filter((f) => CONVERTIBLE_EXTS.has(path.extname(f).toLowerCase())),
    );

    // 1. Convert PNG/JPG/JPEG -> sibling .webp when missing or outdated
    for (const file of convertibleSet) {
      const webpPath = file.slice(0, -path.extname(file).length) + '.webp';
      const srcStat = fs.statSync(file);
      const needsConvert =
        !fs.existsSync(webpPath) || fs.statSync(webpPath).mtimeMs < srcStat.mtimeMs;

      if (needsConvert) {
        await sharp(file)
          .resize({ width: MAX_WIDTH, withoutEnlargement: true })
          .webp({ quality: WEBP_QUALITY, effort: WEBP_EFFORT })
          .toFile(webpPath);
        converted += 1;
      } else {
        skipped += 1;
      }
    }

    // 2. Re-scan and build manifest with exact dimensions + blurDataURL
    const allFiles = walkImages(imagesDir);
    const metaCache = new Map();

    async function readMeta(targetPath) {
      if (metaCache.has(targetPath)) return metaCache.get(targetPath);
      const img = sharp(targetPath);
      const meta = await img.metadata();
      const lqipBuf = await sharp(targetPath)
        .resize({ width: LQIP_WIDTH, withoutEnlargement: true })
        .blur(2)
        .webp({ quality: LQIP_QUALITY })
        .toBuffer();
      const entry = {
        src: toPosixPublicUrl(publicDir, targetPath),
        width: meta.width ?? 1440,
        height: meta.height ?? 900,
        blurDataURL: `data:image/webp;base64,${lqipBuf.toString('base64')}`,
      };
      metaCache.set(targetPath, entry);
      return entry;
    }

    for (const file of allFiles) {
      const ext = path.extname(file).toLowerCase();
      const webpSibling = CONVERTIBLE_EXTS.has(ext)
        ? file.slice(0, -ext.length) + '.webp'
        : null;
      const targetPath = webpSibling && fs.existsSync(webpSibling) ? webpSibling : file;
      const entry = await readMeta(targetPath);
      manifest[toPosixPublicUrl(publicDir, file)] = entry;
      if (webpSibling && fs.existsSync(webpSibling)) {
        manifest[toPosixPublicUrl(publicDir, webpSibling)] = entry;
      }
    }
  }

  const sorted = Object.fromEntries(
    Object.keys(manifest)
      .sort()
      .map((key) => [key, manifest[key]]),
  );

  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');

  return {
    entries: Object.keys(sorted).length,
    converted,
    skipped,
    manifest: sorted,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const appRoot = path.resolve(scriptDir, '..');
  const result = await optimizeImagesDir({
    publicDir: path.join(appRoot, 'public'),
    imagesRelDir: 'images',
    manifestPath: path.join(appRoot, 'generated', 'media-manifest.json'),
  });
  console.log(
    `[docs:images] ${result.entries} manifest entries (${result.converted} converted, ${result.skipped} up-to-date)`,
  );
}
