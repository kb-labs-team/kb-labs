import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { DocsLayout } from '@/components/DocsLayout';
import { ErrorIndexPage } from '@/components/ErrorCatalog';
import { KB_CREATE_ERROR_CATEGORIES } from '@/lib/kb-create-errors';
import { getTabDefinition, SITE_URL, type DocLocale } from '@/lib/resolved-docs';

type Props = {
  params: Promise<{ locale: string }>;
};

const EDIT_URL =
  'https://github.com/kb-labs-team/kb-labs/blob/master/sites/web/apps/docs/lib/kb-create-errors.ts';
const LOG_PATH = '<dataDir>/logs/kb-create.jsonl';

function safeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';
  const t = await getTranslations({ locale: safeLocale, namespace: 'errors' });
  const title = t('metaTitle');
  const description = t('metaDescription');
  const url = `${SITE_URL}/${safeLocale}/errors`;
  const ogUrl = `${SITE_URL}/api/og?${new URLSearchParams({ title, description, badge: 'kb-create' }).toString()}`;

  return {
    title,
    description,
    alternates: {
      canonical: url,
      languages: {
        en: `${SITE_URL}/en/errors`,
        ru: `${SITE_URL}/ru/errors`,
        'x-default': `${SITE_URL}/en/errors`,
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

export default async function ErrorsIndexRoute({ params }: Props) {
  const { locale } = await params;
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';
  const isRu = safeLocale === 'ru';
  const t = await getTranslations({ locale: safeLocale, namespace: 'errors' });
  const refLabel = getTabDefinition('reference').label[safeLocale];

  const breadcrumbs = [
    { label: 'KB Labs', href: `/${safeLocale}` },
    { label: refLabel, href: `/${safeLocale}/reference` },
    { label: t('pageTitle'), href: `/${safeLocale}/errors` },
  ];

  const toc = [
    { id: 'inspect-logs', text: t('tocInspectLogs'), level: 2 as const },
    { id: 'error-codes', text: t('tocErrorCodes'), level: 2 as const },
    ...KB_CREATE_ERROR_CATEGORIES.map((category) => ({
      id: category.id,
      text: isRu ? category.titleRu : category.titleEn,
      level: 3 as const,
    })),
  ];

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
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(breadcrumbJsonLd) }} />
      <DocsLayout
        locale={safeLocale}
        activeTab="reference"
        toc={toc}
        slug={['errors']}
        urlSlug="errors"
        isFallback={false}
        translationPolicy="shared"
        isIndex
        pageTitle={t('pageTitle')}
        pageDescription={t('pageDescription', { logPath: LOG_PATH })}
        editUrl={EDIT_URL}
        breadcrumbs={breadcrumbs}
      >
        <ErrorIndexPage locale={safeLocale} />
      </DocsLayout>
    </>
  );
}
