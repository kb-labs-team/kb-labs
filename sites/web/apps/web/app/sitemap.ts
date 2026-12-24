import fs from 'node:fs';
import path from 'node:path';
import type { MetadataRoute } from 'next';

import { listBlogPosts } from '@/lib/content';
import { SITE_URL } from '@/lib/site-config';

const BUILD_DATE = new Date();
const CONTENT_ROOT = path.resolve(process.cwd(), '../../content');

const staticRoutes: Array<{ path: string; priority: number; changeFrequency: MetadataRoute.Sitemap[0]['changeFrequency'] }> = [
  { path: '', priority: 1.0, changeFrequency: 'weekly' },
  { path: '/install', priority: 0.9, changeFrequency: 'monthly' },
  // Product pages — real URL structure under /product/
  { path: '/product/workflows', priority: 0.9, changeFrequency: 'monthly' },
  { path: '/product/plugins', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/product/state-broker', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/product/studio', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/product/gateway', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/product/kb-deploy', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/product/kb-dev', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/product/kb-devkit', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/product/kb-monitor', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/product/marketplace', priority: 0.7, changeFrequency: 'weekly' },
  // Solutions
  { path: '/solutions/release-automation', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/solutions/code-quality', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/solutions/code-intelligence', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/solutions/monorepo-ops', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/solutions/observability', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/solutions/platform-api', priority: 0.8, changeFrequency: 'monthly' },
  // Content & marketing
  { path: '/blog', priority: 0.7, changeFrequency: 'weekly' },
  { path: '/changelog', priority: 0.7, changeFrequency: 'weekly' },
  { path: '/compare', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/use-cases', priority: 0.7, changeFrequency: 'monthly' },
  { path: '/pricing', priority: 0.7, changeFrequency: 'monthly' },
  { path: '/roadmap', priority: 0.6, changeFrequency: 'monthly' },
  { path: '/about', priority: 0.7, changeFrequency: 'monthly' },
  { path: '/security', priority: 0.6, changeFrequency: 'monthly' },
  { path: '/enterprise', priority: 0.6, changeFrequency: 'monthly' },
  { path: '/contact', priority: 0.5, changeFrequency: 'monthly' },
];

export default function sitemap(): MetadataRoute.Sitemap {
  const entries: MetadataRoute.Sitemap = [];

  for (const { path: routePath, priority, changeFrequency } of staticRoutes) {
    const alternates = {
      languages: {
        en: `${SITE_URL}/en${routePath}`,
        ru: `${SITE_URL}/ru${routePath}`,
        'x-default': `${SITE_URL}/en${routePath}`,
      },
    };
    entries.push(
      {
        url: `${SITE_URL}/en${routePath}`,
        lastModified: BUILD_DATE,
        alternates,
        changeFrequency,
        priority,
      },
      {
        url: `${SITE_URL}/ru${routePath}`,
        lastModified: BUILD_DATE,
        alternates,
        changeFrequency,
        priority,
      },
    );
  }

  const posts = listBlogPosts('en').filter((p) => !p.frontmatter.draft);
  for (const post of posts) {
    const ruExists = fs.existsSync(path.join(CONTENT_ROOT, 'blog', 'ru', `${post.slug}.mdx`));
    const lastModified = post.frontmatter.date ? new Date(post.frontmatter.date) : BUILD_DATE;
    const alternates = {
      languages: {
        en: `${SITE_URL}/en/blog/${post.slug}`,
        ...(ruExists ? { ru: `${SITE_URL}/ru/blog/${post.slug}` } : {}),
        'x-default': `${SITE_URL}/en/blog/${post.slug}`,
      },
    };

    entries.push({
      url: `${SITE_URL}/en/blog/${post.slug}`,
      lastModified,
      alternates,
      changeFrequency: 'monthly',
      priority: 0.7,
    });

    if (ruExists) {
      entries.push({
        url: `${SITE_URL}/ru/blog/${post.slug}`,
        lastModified,
        alternates,
        changeFrequency: 'monthly',
        priority: 0.7,
      });
    }
  }

  return entries;
}
