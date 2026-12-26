import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { optimizeImagesDir } from './optimize-images.mjs';

test('optimizeImagesDir converts PNG to WebP, records dimensions/blurDataURL, and is idempotent', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-docs-img-'));
  try {
    const publicDir = path.join(tmp, 'public');
    const studioDir = path.join(publicDir, 'images', 'studio');
    const manifestPath = path.join(tmp, 'generated', 'media-manifest.json');
    fs.mkdirSync(studioDir, { recursive: true });

    const pngPath = path.join(studioDir, 'test.png');
    await sharp({
      create: {
        width: 1600,
        height: 1000,
        channels: 4,
        background: { r: 20, g: 40, b: 80, alpha: 1 },
      },
    })
      .png()
      .toFile(pngPath);

    const first = await optimizeImagesDir({ publicDir, manifestPath });
    const webpPath = path.join(studioDir, 'test.webp');

    assert.equal(fs.existsSync(webpPath), true);
    assert.equal(first.converted, 1);
    assert.equal(first.skipped, 0);

    const rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const pngEntry = rawManifest['/images/studio/test.png'];
    const webpEntry = rawManifest['/images/studio/test.webp'];

    assert.ok(pngEntry);
    assert.deepEqual(pngEntry, webpEntry);
    assert.equal(pngEntry.src, '/images/studio/test.webp');
    assert.equal(pngEntry.width, 1600);
    assert.equal(pngEntry.height, 1000);
    assert.equal(pngEntry.blurDataURL.startsWith('data:image/webp;base64,'), true);

    const decoded = Buffer.from(
      pngEntry.blurDataURL.replace('data:image/webp;base64,', ''),
      'base64',
    );
    assert.ok(decoded.length > 0);

    // Second run must skip regenerating up-to-date WebP
    const second = await optimizeImagesDir({ publicDir, manifestPath });
    assert.equal(second.converted, 0);
    assert.equal(second.skipped, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
