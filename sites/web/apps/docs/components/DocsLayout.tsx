import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { ArrowLeft, ArrowRight, ArrowUpRight, FileText, Terminal } from 'lucide-react';
import { getFullDocsNavigation, type DocLocale, type DocMaturity, type TabId, type TranslationPolicy } from '@/lib/resolved-docs';
import { CopyMarkdownButton } from './CopyMarkdownButton';
import { DocsHeader } from './DocsHeader';
import { DocsBodyWrapper, DocsDrawerProvider } from './DocsBodyWrapper';
import { DocsFeedback } from './DocsFeedback';
import { DocsSidebar } from './DocsSidebar';
import { DocsToc, type TocItem } from './DocsToc';
import { TranslationBanner } from './TranslationBanner';
import s from './DocsLayout.module.css';

type DocsLayoutProps = {
  children: React.ReactNode;
  locale: string;
  activeTab?: TabId;
  toc: TocItem[];
  slug: string[];
  urlSlug?: string;
  isFallback: boolean;
  isOutdatedTranslation?: boolean;
  translationPolicy?: TranslationPolicy;
  isIndex?: boolean;
  wide?: boolean;
  pageTitle?: string;
  pageDescription?: string;
  pageUpdatedAt?: string;
  maturity?: DocMaturity;
  editUrl?: string;
  breadcrumbs?: Array<{ label: string; href: string }>;
  prevPage?: { label: string; href: string };
  nextPage?: { label: string; href: string };
};

export async function DocsLayout({
  children,
  locale,
  activeTab = 'use',
  toc,
  slug,
  urlSlug,
  isFallback,
  isOutdatedTranslation = false,
  translationPolicy = 'optional',
  isIndex,
  wide = false,
  pageTitle,
  pageDescription,
  maturity = 'stable',
  editUrl,
  breadcrumbs,
  prevPage,
  nextPage,
}: DocsLayoutProps) {
  const t = await getTranslations('page');
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';
  const nav = getFullDocsNavigation(safeLocale);
  const resolvedUrlSlug = urlSlug ?? slug.join('/');

  const editLocale = isFallback ? 'en' : locale;
  const editFilePath = isIndex ? `${resolvedUrlSlug}/index` : resolvedUrlSlug;
  const computedEditUrl = editUrl
    ?? `https://github.com/kb-labs-team/kb-labs/blob/master/sites/web/apps/docs/content/${editLocale}/${editFilePath}.mdx`;

  const showMissingBanner = isFallback && locale !== 'en' && translationPolicy !== 'shared';
  const showOutdatedBanner = !showMissingBanner && isOutdatedTranslation && locale === 'ru';
  const showMarkdownActions = Boolean(
    resolvedUrlSlug
    && !resolvedUrlSlug.startsWith('reference/ui-kit/')
    && !resolvedUrlSlug.startsWith('errors'),
  );

  const sidebarSlot = <DocsSidebar nav={nav} />;
  const mdHref = showMarkdownActions ? `/${locale}/${resolvedUrlSlug}.md` : undefined;
  const tocSlot = <DocsToc items={toc} mdHref={mdHref} editUrl={computedEditUrl} />;
  const contentSlot = (
    <div className={`${s.contentInner}${wide ? ` ${s.contentInnerWide}` : ''}`}>
      {breadcrumbs && breadcrumbs.length > 0 && (
        <nav className={s.breadcrumb} aria-label="Breadcrumb">
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <span key={`${crumb.href}-${idx}`} className={s.breadcrumbItem}>
                {idx > 0 && <span className={s.breadcrumbSep} aria-hidden="true">›</span>}
                {isLast ? (
                  <span className={s.breadcrumbCurrent}>{crumb.label}</span>
                ) : (
                  <Link href={crumb.href} className={s.breadcrumbLink}>
                    {crumb.label}
                  </Link>
                )}
              </span>
            );
          })}
        </nav>
      )}
      <article className={`prose ${s.article}`}>
        {showMissingBanner && <TranslationBanner slug={slug} variant="missing" />}
        {showOutdatedBanner && <TranslationBanner slug={slug} variant="outdated" />}
        {pageTitle && (
          <div className={s.pageHeader}>
            <div className={s.pageHeaderTop}>
              <div className={s.titleGroup}>
                <h1>{pageTitle}</h1>
                {maturity === 'beta' && <span className={s.betaBadge}>{t('betaBadge')}</span>}
              </div>
              {showMarkdownActions && <CopyMarkdownButton locale={locale} urlSlug={resolvedUrlSlug} />}
            </div>
            {pageDescription && <p className={s.pageDescription}>{pageDescription}</p>}
            {maturity === 'beta' && <p className={s.betaNote}>{t('betaNote')}</p>}
          </div>
        )}
        {children}
      </article>
      {(prevPage || nextPage) && (
        <nav className={s.pager} aria-label="Page pagination">
          {prevPage ? (
            <Link href={prevPage.href} className={`${s.pagerCard} ${s.pagerPrev}`}>
              <span className={s.pagerMeta}><ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" /> {t('previous')}</span>
              <span className={s.pagerLabel}>{prevPage.label}</span>
            </Link>
          ) : <div />}
          {nextPage ? (
            <Link href={nextPage.href} className={`${s.pagerCard} ${s.pagerNext}`}>
              <span className={s.pagerMeta}>{t('next')} <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" /></span>
              <span className={s.pagerLabel}>{nextPage.label}</span>
            </Link>
          ) : <div />}
        </nav>
      )}
      <footer className={s.pageFooter}>
        <div className={s.mobileUtilities}>
          {mdHref && (
            <a href={mdHref} className={s.footerUtilLink} target="_blank" rel="noopener noreferrer">
              <FileText size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('viewMarkdown')}</span>
            </a>
          )}
          <a href="/mcp" className={s.footerUtilLink} target="_blank" rel="noopener noreferrer">
            <Terminal size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{t('docsMcp')}</span>
          </a>
          <a href={computedEditUrl} className={s.footerUtilLink} target="_blank" rel="noopener noreferrer">
            <ArrowUpRight size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{t('editOnGithub')}</span>
          </a>
        </div>
        <DocsFeedback />
      </footer>
    </div>
  );

  return (
    <DocsDrawerProvider>
      <div className={s.root}>
        <DocsHeader locale={locale} slug={slug} activeTab={activeTab} />
        <DocsBodyWrapper sidebar={sidebarSlot} toc={tocSlot} hasToc={true}>
          {contentSlot}
        </DocsBodyWrapper>
      </div>
    </DocsDrawerProvider>
  );
}
