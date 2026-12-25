import type { MetadataRoute } from 'next';
import { buildNavFromContent } from '@/nav.config';
import { KB_CREATE_ERRORS } from '@/lib/kb-create-errors';

const DOCS_URL = 'https://docs.kblabs.ru';

export default function sitemap(): MetadataRoute.Sitemap {
  const nav = buildNavFromContent('en');
  const entries: MetadataRoute.Sitemap = [];

  const allHrefs = [
    ...nav.flatMap((group) => group.items.map((item) => item.href)),
    ...KB_CREATE_ERRORS.map((entry) => `/en/errors/${entry.code}`),
  ];

  const uniqueHrefs = [...new Set(allHrefs)];

  for (const href of uniqueHrefs) {
    const slugPath = href.replace(/^\/en/, '');

    entries.push({
      url: `${DOCS_URL}/ru${slugPath}`,
      lastModified: new Date(),
      changeFrequency: 'weekly',
      priority: 0.8,
      alternates: {
        languages: {
          ru: `${DOCS_URL}/ru${slugPath}`,
          en: `${DOCS_URL}/en${slugPath}`,
          'x-default': `${DOCS_URL}${slugPath}`,
        },
      },
    });
  }

  return entries;
}
