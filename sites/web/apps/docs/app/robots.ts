import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/resolved-docs';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: ['/', '/api/og', '/llms.txt', '/mcp'],
        disallow: ['/api/search-index', '/api/markdown'],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
