/**
 * Loads the font binaries bundled with this package for `next/og` (Satori).
 * The assets are from google/fonts revision
 * 97b86ff6f36da243cc5de16185f9e82eebec2970 and carry their OFL licenses next
 * to the binaries. Keeping them local makes static image generation hermetic.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const fontCache = new Map<string, Promise<ArrayBuffer>>();

interface FontRequest {
  /** Family name in fontsource slug form, e.g. "inter", "plus-jakarta-sans". */
  family: string;
  /** Numeric weight, e.g. 400, 500, 800. */
  weight: number;
  /** Subset, defaults to "latin". */
  subset?: string;
  /** "normal" or "italic", defaults to "normal". */
  style?: 'normal' | 'italic';
}

export async function loadFont(req: FontRequest): Promise<ArrayBuffer> {
  const subset = req.subset ?? 'latin';
  const style = req.style ?? 'normal';
  const key = `${req.family}@${req.weight}-${style}-${subset}`;

  const cached = fontCache.get(key);
  if (cached) return cached;

  const asset = FONT_ASSETS[key];
  if (!asset) {
    throw new Error(`No bundled OG font is available for ${key}`);
  }

  const promise = readFile(asset).then((font) => {
    const bytes = new Uint8Array(font.byteLength);
    bytes.set(font);
    return bytes.buffer;
  });

  fontCache.set(key, promise);
  return promise;
}

const FONT_ASSETS: Record<string, string> = {
  'plus-jakarta-sans@800-normal-latin': join(
    process.cwd(),
    '../../packages/og/assets/fonts/PlusJakartaSans-ExtraBold.ttf',
  ),
  'inter@500-normal-latin': join(process.cwd(), '../../packages/og/assets/fonts/Inter-Medium.ttf'),
};
