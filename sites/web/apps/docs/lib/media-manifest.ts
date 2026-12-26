import rawManifest from '../generated/media-manifest.json';

export interface MediaAssetMeta {
  src: string;
  width: number;
  height: number;
  blurDataURL: string;
}

const manifest = rawManifest as Record<string, MediaAssetMeta>;

export const FALLBACK_BLUR_DATA_URL =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNiIgaGVpZ2h0PSIxMCI+PHJlY3Qgd2lkdGg9IjE2IiBoZWlnaHQ9IjEwIiBmaWxsPSIjMWUyNTM1Ii8+PC9zdmc+';

export function resolveMediaAsset(rawSrc: string): MediaAssetMeta {
  const entry = manifest[rawSrc];
  if (entry) return entry;
  return {
    src: rawSrc,
    width: 1440,
    height: 900,
    blurDataURL: FALLBACK_BLUR_DATA_URL,
  };
}
