import path from 'node:path';
import { fileURLToPath } from 'node:url';
import createNextIntlPlugin from 'next-intl/plugin';

const currentDir = path.dirname(fileURLToPath(import.meta.url));

const withNextIntl = createNextIntlPlugin('./i18n/request.ts');

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  pageExtensions: ['ts', 'tsx', 'mdx'],
  transpilePackages: ['@kb-labs/sdk', '@kb-labs/studio-ui-kit', '@kb-labs/web-i18n', '@kb-labs/web-site-tokens', 'next-intl'],
  outputFileTracingRoot: process.env.NEXT_TRACING_ROOT ?? path.join(currentDir, '../../'),
  outputFileTracingIncludes: {
    '/opengraph-image': ['../../packages/og/assets/fonts/*.ttf'],
    '/[locale]/opengraph-image': ['../../packages/og/assets/fonts/*.ttf'],
  },
};

export default withNextIntl(nextConfig);
