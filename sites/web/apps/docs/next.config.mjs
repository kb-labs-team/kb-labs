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
  async redirects() {
    return [
      { source: '/:locale(en|ru)/quick-start', destination: '/:locale/use/quick-start', permanent: true },
      { source: '/:locale(en|ru)/installation', destination: '/:locale/use/installation', permanent: true },
      { source: '/:locale(en|ru)/architecture/solo-overview', destination: '/:locale/architecture/runtime-and-gateway', permanent: true },
      { source: '/:locale(en|ru)/concepts/overview', destination: '/:locale/architecture/runtime-and-gateway', permanent: true },
      { source: '/:locale(en|ru)/concepts/execution-model', destination: '/:locale/architecture/security-and-isolation', permanent: true },
      { source: '/:locale(en|ru)/concepts/permissions', destination: '/:locale/architecture/security-and-isolation', permanent: true },
      { source: '/:locale(en|ru)/concepts', destination: '/:locale/architecture', permanent: true },
      { source: '/:locale(en|ru)/guides/first-workflow', destination: '/:locale/build/first-workflow', permanent: true },
      { source: '/:locale(en|ru)/guides/first-plugin', destination: '/:locale/build/first-plugin', permanent: true },
      { source: '/:locale(en|ru)/guides/first-adapter', destination: '/:locale/build/first-adapter', permanent: true },
      { source: '/:locale(en|ru)/guides/add-studio-page', destination: '/:locale/build/studio-ui-kit', permanent: true },
      { source: '/:locale(en|ru)/guides/troubleshooting', destination: '/:locale/use/settings-and-diagnostics', permanent: true },
      { source: '/:locale(en|ru)/guides/release-journey-coverage', destination: '/:locale/reference', permanent: true },
      { source: '/:locale(en|ru)/plugins', destination: '/:locale/build/first-plugin', permanent: true },
      { source: '/:locale(en|ru)/adapters', destination: '/:locale/build/first-adapter', permanent: true },
      { source: '/:locale(en|ru)/workflows', destination: '/:locale/build/first-workflow', permanent: true },
      { source: '/:locale(en|ru)/sdk', destination: '/:locale/build', permanent: true },
      { source: '/:locale(en|ru)/sdk/plugin-api/studio', destination: '/:locale/build/studio-ui-kit', permanent: true },
      { source: '/:locale(en|ru)/sdk/commands', destination: '/:locale/build/first-plugin', permanent: true },
      { source: '/:locale(en|ru)/sdk/routes', destination: '/:locale/build/first-plugin', permanent: true },
      { source: '/:locale(en|ru)/product-sdk/:path*', destination: '/:locale/build', permanent: true },
      { source: '/:locale(en|ru)/operations/self-hosted-cloud', destination: '/:locale/deploy/cloud-and-vps', permanent: true },
    ];
  },
};

export default withNextIntl(nextConfig);
