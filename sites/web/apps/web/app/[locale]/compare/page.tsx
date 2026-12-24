import type { Metadata } from 'next';
import { setRequestLocale, getTranslations } from 'next-intl/server';
import { routing } from '@/i18n/routing';
import { SiteFooter } from '@/components/SiteFooter';
import { SiteHeader } from '@/components/SiteHeader';
import {
  Accordion,
  AnimateOnScroll,
  BorderBeam,
  Button,
  ComparisonTable,
  Container,
  DotPattern,
  Eyebrow,
  GradientText,
  Section,
} from '@kb-labs/web-site-ui';
import type { AccordionItem, ComparisonCategory } from '@kb-labs/web-site-ui';
import { buildPageMetadata } from '@/lib/page-metadata';
import { DOCS_URL } from '@/lib/site-config';

type Props = { params: Promise<{ locale: string }> };

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'compare' });
  return buildPageMetadata({
    locale,
    title: t('meta.title'),
    description: t('meta.description'),
    path: '/compare',
    imageSegment: 'compare',
  });
}

export default async function ComparePage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

  const t = await getTranslations({ locale, namespace: 'compare' });

  const tableHeaders = t.raw('tableHeaders') as string[];
  const tableCategories = t.raw('tableCategories') as ComparisonCategory[];
  const alternatives = t.raw('alternatives') as Array<{
    num: string;
    label: string;
    verdict: string;
    good: string[];
    kb: string[];
    note: string | null;
  }>;
  const objections = t.raw('objections') as Array<{ q: string; a: string }>;

  const faqJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: objections.map((obj) => ({
      '@type': 'Question',
      name: obj.q,
      acceptedAnswer: {
        '@type': 'Answer',
        text: obj.a,
      },
    })),
  };

  return (
    <>
      <SiteHeader />
      <main>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }}
        />

        {/* Hero */}
        <section
          data-analytics-section="compare_hero"
          className="relative overflow-hidden border-b border-line py-10 pb-8 sm:py-20 sm:pb-16"
        >
          <DotPattern className="absolute inset-0 z-0 opacity-30" />
          <Container className="relative z-10">
            <AnimateOnScroll>
              <div className="mx-auto max-w-3xl text-center">
                <Eyebrow className="mb-4">{t('heroEyebrow')}</Eyebrow>
                <h1 className="mb-5 text-4xl font-bold leading-tight tracking-tight text-kb-text sm:text-5xl lg:text-6xl">
                  {t('heroTitle')} <GradientText>{t('heroTitleHighlight')}</GradientText>
                </h1>
                <p className="mx-auto max-w-xl text-lg leading-relaxed text-muted/65">
                  {t('heroDescription')}
                </p>
              </div>
            </AnimateOnScroll>
          </Container>
        </section>

        {/* Feature matrix */}
        <Section data-analytics-section="compare_matrix" className="border-b border-line bg-surface/30">
          <Container>
            <AnimateOnScroll>
              <div className="mb-8 text-center">
                <Eyebrow className="mb-3">{t('matrixEyebrow')}</Eyebrow>
                <h2 className="text-2xl font-bold tracking-tight text-kb-text">{t('matrixTitle')}</h2>
              </div>
              <ComparisonTable
                headers={tableHeaders}
                categories={tableCategories}
                highlightCol={1}
                highlightBadge={t('youBadge')}
              />
              <p className="mt-3 text-right text-sm text-muted/50">
                {t('matrixLegend')}
              </p>
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* Deep-dive sections */}
        <div data-analytics-section="compare_alternatives">
          {alternatives.map((alt, i) => (
            <Section
              key={alt.num}
              className={`border-b border-line${i % 2 === 1 ? ' bg-surface/30' : ''}`}
            >
              <Container>
                <AnimateOnScroll>
                  <div className="grid gap-10 lg:grid-cols-[220px,1fr]">
                    <div className="flex flex-col gap-2">
                      <span className="text-5xl font-bold leading-none text-muted/50">{alt.num}</span>
                      <span className="mt-2 text-sm font-semibold uppercase tracking-widest text-muted/50">
                        vs
                      </span>
                      <span className="text-sm font-semibold text-kb-text">{alt.label}</span>
                    </div>

                    <div>
                      <p className="mb-6 text-xl font-semibold leading-snug text-kb-text">
                        {alt.verdict}
                      </p>

                      <div className="grid gap-6 sm:grid-cols-2">
                        <div>
                          <p className="mb-3 text-[0.65rem] font-semibold uppercase tracking-widest text-muted/55 dark:text-muted/40">
                            {t('goodLabel')}
                          </p>
                          <ul className="space-y-2">
                            {alt.good.map((item) => (
                              <li key={item} className="flex items-start gap-2 text-sm text-muted/65">
                                <span className="mt-0.5 flex-shrink-0 text-muted/45 dark:text-muted/30">✓</span>
                                {item}
                              </li>
                            ))}
                          </ul>
                        </div>

                        <div>
                          <p className="mb-3 text-[0.65rem] font-semibold uppercase tracking-widest text-accent/80">
                            {t('kbLabel')}
                          </p>
                          <ul className="space-y-2">
                            {alt.kb.map((item) => (
                              <li key={item} className="flex items-start gap-2 text-sm text-muted/80">
                                <span className="mt-0.5 flex-shrink-0 text-accent">→</span>
                                {item}
                              </li>
                            ))}
                          </ul>
                        </div>
                      </div>

                      {alt.note && (
                        <p className="mt-5 rounded-xl border border-line bg-surface/50 px-4 py-3 text-sm italic text-muted/65">
                          {alt.note}
                        </p>
                      )}
                    </div>
                  </div>
                </AnimateOnScroll>
              </Container>
            </Section>
          ))}
        </div>

        {/* Objections */}
        <Section data-analytics-section="compare_objections" className="border-b border-line">
          <Container>
            <AnimateOnScroll>
              <div className="mb-10 text-center">
                <Eyebrow className="mb-3">{t('objectionsEyebrow')}</Eyebrow>
                <h2 className="text-2xl font-bold tracking-tight text-kb-text">
                  {t('objectionsTitle')}
                </h2>
              </div>
              <div className="mx-auto max-w-2xl">
                <Accordion
                  items={objections.map((obj): AccordionItem => ({
                    id: obj.q,
                    question: obj.q,
                    answer: obj.a,
                  }))}
                />
              </div>
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* CTA */}
        <Section data-analytics-section="compare_cta" className="bg-bg">
          <Container>
            <AnimateOnScroll>
              <div className="relative overflow-hidden rounded-3xl border border-line bg-bg px-5 py-10 text-center sm:px-8 sm:py-16">
                <BorderBeam />
                <div className="relative z-10">
                  <h2 className="mb-3 text-3xl font-bold tracking-tight text-kb-text">
                    {t('ctaTitle')}
                  </h2>
                  <p className="mx-auto mb-8 max-w-md text-base text-muted/65">
                    {t('ctaDescription')}
                  </p>
                  <div className="flex flex-wrap justify-center gap-3">
                    <Button
                      variant="primary"
                      size="lg"
                      href={`/${locale}/install`}
                      data-analytics="cta_install"
                      data-analytics-location="compare_cta"
                    >
                      {t('installBtn')}
                    </Button>
                    <Button variant="secondary" size="lg" href={DOCS_URL} target="_blank" rel="noopener noreferrer">
                      {t('docsBtn')}
                    </Button>
                  </div>
                </div>
              </div>
            </AnimateOnScroll>
          </Container>
        </Section>
      </main>
      <SiteFooter />
    </>
  );
}
