import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { DocsLayout } from '@/components/DocsLayout';
import { ErrorDetailPage } from '@/components/ErrorCatalog';
import {
  KB_CREATE_ERRORS,
  findKbCreateError,
  getKbCreateErrorsByCategory,
} from '@/lib/kb-create-errors';
import { getTabDefinition, SITE_URL, type DocLocale } from '@/lib/resolved-docs';

type Props = {
  params: Promise<{ locale: string; code: string }>;
};

const EDIT_URL =
  'https://github.com/kb-labs-team/kb-labs/blob/master/sites/web/apps/docs/lib/kb-create-errors.ts';

function safeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

export function generateStaticParams() {
  return ['en', 'ru'].flatMap((locale) =>
    KB_CREATE_ERRORS.map((entry) => ({
      locale,
      code: entry.code,
    })),
  );
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale, code } = await params;
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';
  const entry = findKbCreateError(code);
  if (!entry) return {};
  const title = `${entry.code} (kb-create)`;
  const description = entry.summary;
  const url = `${SITE_URL}/${safeLocale}/errors/${entry.code}`;
  const ogUrl = `${SITE_URL}/api/og?${new URLSearchParams({ title, description, badge: 'Error Code' }).toString()}`;

  return {
    title,
    description,
    alternates: {
      canonical: url,
      languages: {
        en: `${SITE_URL}/en/errors/${entry.code}`,
        ru: `${SITE_URL}/ru/errors/${entry.code}`,
        'x-default': `${SITE_URL}/en/errors/${entry.code}`,
      },
    },
    openGraph: {
      type: 'article',
      url,
      title,
      description,
      locale: safeLocale === 'ru' ? 'ru_RU' : 'en_US',
      images: [{ url: ogUrl, width: 1200, height: 630, alt: title }],
    },
    twitter: { card: 'summary_large_image', title, description, images: [ogUrl] },
  };
}

export default async function ErrorCodeRoute({ params }: Props) {
  const { locale, code } = await params;
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';
  const entry = findKbCreateError(code);
  if (!entry) notFound();

  const t = await getTranslations({ locale: safeLocale, namespace: 'errors' });
  const refLabel = getTabDefinition('reference').label[safeLocale];
  const related = getKbCreateErrorsByCategory(entry.category)
    .filter((item) => item.code !== entry.code)
    .slice(0, 6);

  const breadcrumbs = [
    { label: 'KB Labs', href: `/${safeLocale}` },
    { label: refLabel, href: `/${safeLocale}/reference` },
    { label: t('pageTitle'), href: `/${safeLocale}/errors` },
    { label: entry.code, href: `/${safeLocale}/errors/${entry.code}` },
  ];

  const toc = [
    { id: 'cause', text: t('tocCause'), level: 2 as const },
    { id: 'fix', text: t('tocFix'), level: 2 as const },
    { id: 'inspect-logs', text: t('tocDetailInspectLogs'), level: 2 as const },
    ...(related.length > 0 ? [{ id: 'related', text: t('tocRelated'), level: 2 as const }] : []),
  ];

  const articleJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'TechArticle',
    headline: entry.code,
    description: entry.summary,
    url: `${SITE_URL}/${safeLocale}/errors/${entry.code}`,
    inLanguage: safeLocale,
    publisher: { '@type': 'Organization', name: 'KB Labs', url: 'https://kblabs.ru' },
  };

  const breadcrumbJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: breadcrumbs.map((crumb, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: crumb.label,
      item: `${SITE_URL}${crumb.href}`,
    })),
  };

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(articleJsonLd) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(breadcrumbJsonLd) }} />
      <DocsLayout
        locale={safeLocale}
        activeTab="reference"
        toc={toc}
        slug={['errors', entry.code]}
        urlSlug={`errors/${entry.code}`}
        isFallback={false}
        translationPolicy="shared"
        isIndex={false}
        pageTitle={entry.code}
        pageDescription={entry.summary}
        editUrl={EDIT_URL}
        breadcrumbs={breadcrumbs}
      >
        <ErrorDetailPage entry={entry} related={related} locale={safeLocale} />
      </DocsLayout>
    </>
  );
}
