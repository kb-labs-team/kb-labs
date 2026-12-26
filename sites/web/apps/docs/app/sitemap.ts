import type { MetadataRoute } from 'next';
import { KB_CREATE_ERRORS } from '@/lib/kb-create-errors';
import { getAllCanonicalPages, hasLocaleTranslation, SITE_URL } from '@/lib/resolved-docs';

export default function sitemap(): MetadataRoute.Sitemap {
  const entries: MetadataRoute.Sitemap = [];
  const pages = getAllCanonicalPages({ includeVirtual: true });
  const fallbackDate = new Date();

  // Localized Home pages
  for (const locale of ['en', 'ru'] as const) {
    entries.push({
      url: `${SITE_URL}/${locale}`,
      lastModified: fallbackDate,
      changeFrequency: 'weekly',
      priority: 1.0,
      alternates: {
        languages: {
          en: `${SITE_URL}/en`,
          ru: `${SITE_URL}/ru`,
          'x-default': `${SITE_URL}/en`,
        },
      },
    });
  }

  for (const page of pages) {
    const lastModified = page.updatedAt ? new Date(page.updatedAt) : fallbackDate;
    const languages = {
      en: `${SITE_URL}/en/${page.urlSlug}`,
      ru: `${SITE_URL}/ru/${page.urlSlug}`,
      'x-default': `${SITE_URL}/en/${page.urlSlug}`,
    };

    entries.push({
      url: `${SITE_URL}/en/${page.urlSlug}`,
      lastModified,
      changeFrequency: page.type === 'auto' ? 'weekly' : 'monthly',
      priority: page.priority,
      alternates: { languages },
    });

    if (page.translation === 'shared' || hasLocaleTranslation('ru', page.urlSlug)) {
      entries.push({
        url: `${SITE_URL}/ru/${page.urlSlug}`,
        lastModified,
        changeFrequency: page.type === 'auto' ? 'weekly' : 'monthly',
        priority: page.priority,
        alternates: { languages },
      });
    }
  }

  // kb-create error index + 81 detail pages
  const errorPaths = ['/errors', ...KB_CREATE_ERRORS.map((entry) => `/errors/${entry.code}`)];
  for (const errorPath of errorPaths) {
    const languages = {
      en: `${SITE_URL}/en${errorPath}`,
      ru: `${SITE_URL}/ru${errorPath}`,
      'x-default': `${SITE_URL}/en${errorPath}`,
    };
    entries.push({
      url: `${SITE_URL}/en${errorPath}`,
      lastModified: fallbackDate,
      changeFrequency: 'monthly',
      priority: errorPath === '/errors' ? 0.8 : 0.6,
      alternates: { languages },
    });
    entries.push({
      url: `${SITE_URL}/ru${errorPath}`,
      lastModified: fallbackDate,
      changeFrequency: 'monthly',
      priority: errorPath === '/errors' ? 0.8 : 0.6,
      alternates: { languages },
    });
  }

  return entries;
}
