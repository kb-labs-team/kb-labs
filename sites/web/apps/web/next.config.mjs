import path from 'node:path';
import { fileURLToPath } from 'node:url';
import createNextIntlPlugin from 'next-intl/plugin';
import createMDX from '@next/mdx';
import remarkGfm from 'remark-gfm';

const currentDir = path.dirname(fileURLToPath(import.meta.url));

const withNextIntl = createNextIntlPlugin('./i18n/request.ts');
const withMDX = createMDX({
  extension: /\.mdx?$/,
  options: {
    remarkPlugins: [remarkGfm],
  },
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  pageExtensions: ['ts', 'tsx', 'mdx'],
  images: {
    formats: ['image/avif', 'image/webp'],
    minimumCacheTTL: 31536000,
  },
  transpilePackages: [
    '@kb-labs/web-i18n',
    '@kb-labs/web-data-source',
    '@kb-labs/web-site-tokens',
    '@kb-labs/web-site-ui',
  ],
  outputFileTracingRoot: process.env.NEXT_TRACING_ROOT ?? path.join(currentDir, '../../'),
  outputFileTracingIncludes: {
    '/': ['./middleware.ts'],
    '/[locale]/**/opengraph-image': ['../../packages/og/assets/fonts/*.ttf'],
    '/[locale]/opengraph-image': ['../../packages/og/assets/fonts/*.ttf'],
  },
};

export default withNextIntl(withMDX(nextConfig));

