import path from 'node:path';
import { fileURLToPath } from 'node:url';
import createNextIntlPlugin from 'next-intl/plugin';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const withNextIntl = createNextIntlPlugin('./i18n/request.ts');

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  pageExtensions: ['ts', 'tsx', 'mdx'],
  images: {
    formats: ['image/avif', 'image/webp'],
    deviceSizes: [384, 640, 750, 828, 1080, 1200, 1440, 1920],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    minimumCacheTTL: 31536000,
  },
  transpilePackages: ['@kb-labs/sdk', '@kb-labs/studio-ui-kit', '@kb-labs/web-i18n', '@kb-labs/web-site-tokens', 'next-intl'],
  outputFileTracingRoot: process.env.NEXT_TRACING_ROOT ?? path.join(currentDir, '../../'),
  outputFileTracingIncludes: {
    '/opengraph-image': ['../../packages/og/assets/fonts/*.ttf'],
    '/[locale]/opengraph-image': ['../../packages/og/assets/fonts/*.ttf'],
    '/api/og': ['../../packages/og/assets/fonts/*.ttf'],
    '/[locale]/[[...slug]]': ['./content/**/*', './snippets/**/*'],
    '/api/search-index': ['./content/**/*', './snippets/**/*'],
    '/api/markdown/[locale]/[...slug]': ['./content/**/*', './snippets/**/*'],
    '/mcp': ['./content/**/*', './snippets/**/*'],
  },
  async rewrites() {
    return [
      {
        source: '/:locale(en|ru)/:s1.md',
        destination: '/api/markdown/:locale/:s1',
      },
      {
        source: '/:locale(en|ru)/:s1/:s2.md',
        destination: '/api/markdown/:locale/:s1/:s2',
      },
      {
        source: '/:locale(en|ru)/:s1/:s2/:s3.md',
        destination: '/api/markdown/:locale/:s1/:s2/:s3',
      },
    ];
  },
};

export default withNextIntl(nextConfig);
