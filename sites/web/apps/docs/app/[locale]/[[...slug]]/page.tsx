import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { DocsHome } from '@/components/DocsHome';
import { DocsLayout } from '@/components/DocsLayout';
import {
  CliReferenceCatalog,
  PlatformErrorCatalog,
  SdkExportsCatalog,
  type CliGroup,
  type ErrorArea,
  type SdkPackage,
} from '@/components/ReferenceCatalogs';
import { sdkEntrypointId, sdkImportPath } from '@/lib/sdk-helpers';
import { UiKitComponentPage } from '@/components/UiKitCatalog';
import generatedCliReference from '../../../generated/cli-reference.json';
import generatedErrorsCatalog from '../../../generated/errors-catalog.json';
import generatedSdkExports from '../../../generated/sdk-exports.json';
import { getDocPage } from '@/lib/content';
import {
  getAllCanonicalPages,
  getTabDefinition,
  SITE_URL,
  type DocLocale,
} from '@/lib/resolved-docs';
import {
  findUiKitComponent,
  getUiKitCategories,
  getUiKitPrevNext,
  hasUiKitVariantsShowcase,
  sanitizeUiKitDescription,
  UI_KIT_CATEGORY_LABELS,
} from '@/lib/ui-kit-docs';

type Props = {
  params: Promise<{ locale: string; slug?: string[] }>;
};

export function generateStaticParams() {
  const pages = getAllCanonicalPages({ includeVirtual: true });
  const params: Array<{ locale: string; slug: string[] }> = [];

  for (const locale of ['en', 'ru']) {
    params.push({ locale, slug: [] });
    for (const page of pages) {
      params.push({ locale, slug: page.urlSlug.split('/') });
    }
  }
  return params;
}

function ogImageUrl(title: string, description: string, badge: string): string {
  const qs = new URLSearchParams({ title, description, badge });
  return `${SITE_URL}/api/og?${qs.toString()}`;
}

function safeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale, slug } = await params;
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';

  if (!slug || slug.length === 0) {
    const t = await getTranslations({ locale: safeLocale, namespace: 'site' });
    const title = t('title');
    const description = t('description');
    const ogUrl = ogImageUrl(title, description, t('ogBadge'));
    return {
      title: { absolute: title },
      description,
      alternates: {
        canonical: `${SITE_URL}/${safeLocale}`,
        languages: {
          en: `${SITE_URL}/en`,
          ru: `${SITE_URL}/ru`,
          'x-default': `${SITE_URL}/en`,
        },
      },
      openGraph: {
        type: 'website',
        url: `${SITE_URL}/${safeLocale}`,
        title,
        description,
        locale: safeLocale === 'ru' ? 'ru_RU' : 'en_US',
        images: [{ url: ogUrl, width: 1200, height: 630, alt: title }],
      },
      twitter: {
        card: 'summary_large_image',
        title,
        description,
        images: [ogUrl],
      },
    };
  }

  const slugPath = slug.join('/');
  const doc = await getDocPage(safeLocale, slug);
  const component = findUiKitComponent(slug);

  if (!doc && component) {
    const title = component.name;
    const description = sanitizeUiKitDescription(component.description, component.name)
      || `${component.name} Studio UI Kit component reference.`;
    const url = `${SITE_URL}/${safeLocale}/${slugPath}`;
    const ogUrl = ogImageUrl(title, description, 'UI Kit');
    return {
      title,
      description,
      alternates: {
        canonical: url,
        languages: {
          en: `${SITE_URL}/en/${slugPath}`,
          ru: `${SITE_URL}/ru/${slugPath}`,
          'x-default': `${SITE_URL}/en/${slugPath}`,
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

  if (!doc) return {};

  const isUnindexedFallback = doc.isFallback && doc.translationPolicy !== 'shared';
  const canonicalUrl = isUnindexedFallback
    ? `${SITE_URL}/en/${slugPath}`
    : `${SITE_URL}/${safeLocale}/${slugPath}`;
  const tabLabel = getTabDefinition(doc.tab).label[safeLocale];
  const ogUrl = ogImageUrl(doc.frontmatter.title, doc.frontmatter.description ?? '', tabLabel);

  return {
    title: doc.frontmatter.title,
    description: doc.frontmatter.description,
    keywords: doc.frontmatter.keywords,
    ...(isUnindexedFallback ? { robots: { index: false, follow: true } } : {}),
    alternates: {
      canonical: canonicalUrl,
      languages: {
        en: `${SITE_URL}/en/${slugPath}`,
        ru: `${SITE_URL}/ru/${slugPath}`,
        'x-default': `${SITE_URL}/en/${slugPath}`,
      },
    },
    openGraph: {
      type: 'article',
      url: canonicalUrl,
      title: doc.frontmatter.title,
      description: doc.frontmatter.description,
      locale: safeLocale === 'ru' ? 'ru_RU' : 'en_US',
      ...(doc.frontmatter.updatedAt ? { modifiedTime: doc.frontmatter.updatedAt } : {}),
      images: [{ url: ogUrl, width: 1200, height: 630, alt: doc.frontmatter.title }],
    },
    twitter: {
      card: 'summary_large_image',
      title: doc.frontmatter.title,
      description: doc.frontmatter.description,
      images: [ogUrl],
    },
  };
}

export default async function DocPage({ params }: Props) {
  const { locale, slug } = await params;
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';

  if (!slug || slug.length === 0) {
    return <DocsHome locale={safeLocale} />;
  }

  const doc = await getDocPage(safeLocale, slug);
  const component = findUiKitComponent(slug);
  if (!doc && !component) notFound();

  if (!doc && component) {
    const slugPath = slug.join('/');
    const tUiKit = await getTranslations({ locale: safeLocale, namespace: 'uiKit' });
    const cleanDescription = sanitizeUiKitDescription(component.description, component.name)
      || tUiKit('fallbackDesc', {
        category: UI_KIT_CATEGORY_LABELS[component.category]?.[safeLocale] ?? component.category,
        count: component.props.length,
      });
    const componentToc = [
      { id: 'playground', text: tUiKit('sectionPlayground'), level: 2 as const },
      ...(hasUiKitVariantsShowcase(component)
        ? [{ id: 'variants', text: tUiKit('sectionVariants'), level: 2 as const }]
        : []),
      ...(component.examples.length > 0
        ? [{ id: 'examples', text: tUiKit('sectionExamples'), level: 2 as const }]
        : []),
      ...(component.props.length > 0
        ? [{ id: 'props-api', text: tUiKit('sectionPropsApi'), level: 2 as const }]
        : []),
    ];
    const { prevPage, nextPage } = getUiKitPrevNext(component.name, safeLocale);
    return (
      <DocsLayout
        locale={safeLocale}
        activeTab="reference"
        toc={componentToc}
        slug={slug}
        urlSlug={slugPath}
        isFallback={false}
        translationPolicy="shared"
        isIndex={false}
        wide={true}
        pageTitle={component.name}
        pageDescription={cleanDescription}
        prevPage={prevPage}
        nextPage={nextPage}
        breadcrumbs={[
          { label: 'KB Labs', href: `/${safeLocale}` },
          { label: getTabDefinition('reference').label[safeLocale], href: `/${safeLocale}/reference` },
          { label: 'Studio UI Kit', href: `/${safeLocale}/reference/ui-kit` },
          { label: component.name, href: `/${safeLocale}/${slugPath}` },
        ]}
      >
        <UiKitComponentPage component={component} />
      </DocsLayout>
    );
  }

  if (!doc) notFound();

  const articleUrl = `${SITE_URL}/${safeLocale}/${doc.urlSlug}`;
  const techArticleJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'TechArticle',
    headline: doc.frontmatter.title,
    description: doc.frontmatter.description,
    url: articleUrl,
    inLanguage: doc.isFallback ? 'en' : safeLocale,
    ...(doc.frontmatter.updatedAt ? { dateModified: doc.frontmatter.updatedAt } : {}),
    publisher: {
      '@type': 'Organization',
      name: 'KB Labs',
      url: 'https://kblabs.ru',
    },
  };

  const breadcrumbJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: doc.breadcrumbs.map((crumb, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: crumb.label,
      item: `${SITE_URL}${crumb.href}`,
    })),
  };

  const isCliCatalog = doc.urlSlug === 'reference/cli';
  const isErrorsCatalog = doc.urlSlug === 'reference/errors';
  const isSdkCatalog = doc.urlSlug === 'reference/sdk-api';
  const isUiKitCatalog = doc.urlSlug === 'reference/ui-kit';
  const isWideCatalog = isCliCatalog || isErrorsCatalog || isSdkCatalog || isUiKitCatalog || doc.tab === 'architecture';

  const cliGroups = generatedCliReference.groups as CliGroup[];
  const errorAreas = generatedErrorsCatalog.areas as ErrorArea[];
  const sdkPackages = generatedSdkExports.packages as SdkPackage[];

  const effectiveToc = isCliCatalog
    ? cliGroups.map((g) => ({ id: g.group, text: `kb ${g.group}`, level: 2 as const }))
    : isErrorsCatalog
      ? errorAreas.map((a) => ({ id: a.area, text: a.area, level: 2 as const }))
      : isSdkCatalog
        ? sdkPackages.flatMap((pkg) =>
            pkg.entrypoints.map((ep) => ({
              id: sdkEntrypointId(pkg.name, ep.subpath),
              text: sdkImportPath(pkg.name, ep.subpath),
              level: 2 as const,
            })),
          )
        : isUiKitCatalog
          ? getUiKitCategories().map((cat) => ({
              id: cat,
              text: UI_KIT_CATEGORY_LABELS[cat]?.[safeLocale] ?? cat,
              level: 2 as const,
            }))
          : doc.headings;

  const effectiveBody = isCliCatalog
    ? <CliReferenceCatalog groups={cliGroups} />
    : isErrorsCatalog
      ? <PlatformErrorCatalog areas={errorAreas} />
      : isSdkCatalog
        ? <SdkExportsCatalog packages={sdkPackages} />
        : doc.content;

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(techArticleJsonLd) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(breadcrumbJsonLd) }} />
      <DocsLayout
        locale={safeLocale}
        activeTab={doc.tab}
        toc={effectiveToc}
        slug={slug}
        urlSlug={doc.urlSlug}
        isFallback={doc.isFallback}
        isOutdatedTranslation={doc.isOutdatedTranslation}
        translationPolicy={doc.translationPolicy}
        isIndex={doc.isIndex}
        wide={isWideCatalog}
        pageTitle={doc.frontmatter.title}
        pageDescription={doc.frontmatter.description}
        pageUpdatedAt={doc.frontmatter.updatedAt}
        maturity={doc.maturity}
        editUrl={doc.editUrl}
        breadcrumbs={doc.breadcrumbs}
        prevPage={doc.prevPage}
        nextPage={doc.nextPage}
      >
        {effectiveBody}
      </DocsLayout>
    </>
  );
}
