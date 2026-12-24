import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import {
  Accordion,
  AnimateOnScroll,
  BorderBeam,
  Button,
  Container,
  ControlPlaneDiagram,
  DotPattern,
  Eyebrow,
  GradientText,
  ManifestSurfaceDiagram,
  PainCards,
  Section,
  SectionHeader,
  StatCard,
  Tabs,
} from '@kb-labs/web-site-ui';
import type {
  ControlPlaneDiagramLabels,
  ManifestSurfaceDiagramLabels,
} from '@kb-labs/web-site-ui';
import { Github, Terminal } from 'lucide-react';
import { MediaShowcaseSlot } from '@/components/MediaShowcaseSlot';
import { SiteFooter } from '@/components/SiteFooter';
import { SiteHeader } from '@/components/SiteHeader';
import { routing } from '@/i18n/routing';
import { MEDIA_SLOTS } from '@/lib/media-slots';
import { buildPageMetadata } from '@/lib/page-metadata';
import {
  CODESPACES_URL,
  DOCS_URL,
  FOUNDER_GITHUB_URL,
  GITHUB_URL,
  SITE_NAME,
  SITE_URL,
  X_URL,
} from '@/lib/site-config';

type Props = { params: Promise<{ locale: string }> };

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale });
  return buildPageMetadata({
    locale,
    title: t('home.meta.title'),
    description: t('home.meta.description'),
    imageSegment: 'default',
  });
}

export default async function HomePage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations({ locale });

  const painItems = t.raw('home.painSection.pains') as Array<{ title: string; description: string }>;
  const trustStats = t.raw('home.trustSection.stats') as Array<{
    value: string;
    label: string;
    description: string;
  }>;
  const manifestDiagramLabels = t.raw('home.manifestsSection.diagram') as ManifestSurfaceDiagramLabels;
  const architectureDiagramLabels = t.raw('home.architectureSection.diagram') as ControlPlaneDiagramLabels;

  type FaqItem = { id: string; question: string; answer: string };
  const faqItems = t.raw('home.faqSection.items') as FaqItem[];

  const INTEGRATION_CATEGORIES = [
    {
      label: t('home.integrationsSection.cats.llm'),
      note: t('home.integrationsSection.llmNote'),
      items: ['OpenAI', 'OpenAI-compatible', 'ILLM'],
    },
    {
      label: t('home.integrationsSection.cats.vector'),
      items: ['SQLite Vector (built-in)', 'Qdrant', 'Voyage AI'],
    },
    {
      label: t('home.integrationsSection.cats.databases'),
      items: ['SQLite (built-in)', 'MongoDB', 'DuckDB', 'Redis'],
    },
    {
      label: t('home.integrationsSection.cats.storage'),
      items: ['Local FS (built-in)', 'Git Worktrees', 'S3', 'Docker'],
    },
    {
      label: t('home.integrationsSection.cats.comms'),
      items: ['GitHub', 'ClickUp', 'Telegram'],
    },
    {
      label: t('home.integrationsSection.cats.observability'),
      items: ['Pino', 'SQLite Analytics', 'Ring Buffer'],
    },
  ] satisfies Array<{ label: string; note?: string; items: string[] }>;

  const SHOWCASE_TABS = [
    {
      id: 'mcp',
      slot: MEDIA_SLOTS.mcpHub,
      label: t('home.showcase.tabs.mcp.label'),
      summary: t('home.showcase.tabs.mcp.summary'),
      command: t('home.showcase.tabs.mcp.command'),
      alt: t('home.showcase.tabs.mcp.alt'),
    },
    {
      id: 'worktree',
      slot: MEDIA_SLOTS.worktreeAgent,
      label: t('home.showcase.tabs.worktree.label'),
      summary: t('home.showcase.tabs.worktree.summary'),
      command: t('home.showcase.tabs.worktree.command'),
      alt: t('home.showcase.tabs.worktree.alt'),
    },
    {
      id: 'release',
      slot: MEDIA_SLOTS.releaseActivity,
      label: t('home.showcase.tabs.release.label'),
      summary: t('home.showcase.tabs.release.summary'),
      command: t('home.showcase.tabs.release.command'),
      alt: t('home.showcase.tabs.release.alt'),
    },
  ];

  const softwareJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: SITE_NAME,
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'macOS, Linux',
    license: 'https://www.apache.org/licenses/LICENSE-2.0',
    url: `${SITE_URL}/${locale}`,
    downloadUrl: `${SITE_URL}/${locale}/install`,
    description: t('home.meta.description'),
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
    },
    author: {
      '@type': 'Person',
      name: 'Kirill Baranov',
      url: FOUNDER_GITHUB_URL,
    },
  };

  const faqJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faqItems.map((item) => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.answer,
      },
    })),
  };

  return (
    <>
      <SiteHeader />
      <main>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(softwareJsonLd) }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }}
        />

        {/* ── Hero ──────────────────────────────────────────────── */}
        <div
          data-analytics-section="hero"
          className="relative overflow-hidden bg-surface pb-16 pt-16 sm:pb-24 sm:pt-28"
        >
          <div
            aria-hidden
            className="pointer-events-none absolute left-1/2 top-1/2 h-[540px] w-[740px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent/[0.07] blur-[120px]"
          />
          <DotPattern className="opacity-[0.35]" />
          <Container>
            <div className="relative z-10 flex flex-col items-center text-center">
              <Eyebrow className="mb-5">{t('home.hero.eyebrow')}</Eyebrow>
              <h1 className="mb-5 text-[clamp(2.2rem,5vw,3.75rem)] font-bold leading-[1.06] tracking-tight text-kb-text">
                <GradientText shimmer>{t('home.hero.titleLine1')}</GradientText>
                <span className="block">{t('home.hero.titleLine2')}</span>
              </h1>
              <p className="mb-8 max-w-[54ch] text-[1.05rem] leading-[1.75] text-muted">
                {t('home.hero.description')}
              </p>
              <div className="mb-4 flex flex-wrap justify-center gap-3">
                <Button
                  variant="primary"
                  size="lg"
                  href={`/${locale}/install`}
                  data-analytics="cta_install"
                  data-analytics-location="hero"
                >
                  <Terminal className="size-4" />
                  {t('home.hero.installBtn')}
                </Button>
                <Button
                  variant="secondary"
                  size="lg"
                  href={GITHUB_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-analytics="cta_github"
                  data-analytics-location="hero"
                >
                  <Github className="size-4" />
                  {t('home.hero.githubBtn')}
                </Button>
              </div>
              <p className="mb-12 font-mono text-[0.75rem] text-muted/60">
                {t('home.hero.subNote')}
              </p>
              <div className="w-full max-w-[820px]">
                <MediaShowcaseSlot
                  slot={MEDIA_SLOTS.heroTrailer}
                  alt={t('home.hero.trailerAlt')}
                />
              </div>
            </div>
          </Container>
        </div>

        {/* ── Inside Studio (merged 3-tab showcase) ─────────────── */}
        <Section size="md" data-analytics-section="showcase">
          <Container>
            <AnimateOnScroll animation="fade">
              <SectionHeader
                eyebrow={t('home.showcase.eyebrow')}
                title={t('home.showcase.title')}
                subtitle={t('home.showcase.subtitle')}
              />
            </AnimateOnScroll>
            <AnimateOnScroll animation="slide-up" delay={60}>
              <Tabs
                variant="card"
                items={SHOWCASE_TABS.map((tab) => ({
                  id: tab.id,
                  label: tab.label,
                  content: (
                    <div className="p-4 sm:p-6">
                      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        <p className="max-w-[56ch] text-sm leading-relaxed text-muted">
                          {tab.summary}
                        </p>
                        <code className="shrink-0 overflow-x-auto rounded-lg border border-line bg-bg px-3 py-1.5 font-mono text-xs text-kb-text">
                          {tab.command}
                        </code>
                      </div>
                      <MediaShowcaseSlot slot={tab.slot} alt={tab.alt} />
                    </div>
                  ),
                }))}
              />
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* ── Pain points ───────────────────────────────────────── */}
        <Section size="md" data-analytics-section="pains">
          <Container>
            <AnimateOnScroll animation="fade">
              <SectionHeader
                eyebrow={t('home.painSection.eyebrow')}
                title={t('home.painSection.title')}
              />
            </AnimateOnScroll>
            <AnimateOnScroll animation="slide-up" delay={60}>
              <PainCards items={painItems} />
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* ── Capability manifests ──────────────────────────────── */}
        <Section size="md" data-analytics-section="manifests">
          <Container>
            <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-[0.85fr_1.35fr] lg:gap-16">
              <AnimateOnScroll animation="fade">
                <div className="flex flex-col gap-4">
                  <Eyebrow>{t('home.manifestsSection.eyebrow')}</Eyebrow>
                  <h2 className="text-[clamp(1.6rem,3vw,2.2rem)] font-bold leading-[1.12] tracking-tight text-kb-text">
                    {t('home.manifestsSection.title')}
                  </h2>
                  <p className="text-[1rem] leading-[1.8] text-muted">
                    {t('home.manifestsSection.para1')}
                  </p>
                </div>
              </AnimateOnScroll>
              <AnimateOnScroll animation="slide-left" delay={80}>
                <ManifestSurfaceDiagram labels={manifestDiagramLabels} />
              </AnimateOnScroll>
            </div>
          </Container>
        </Section>

        {/* ── Under the hood ────────────────────────────────────── */}
        <Section size="md" data-analytics-section="architecture">
          <Container>
            <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-[1.35fr_0.85fr] lg:gap-16">
              <AnimateOnScroll animation="slide-up" delay={80}>
                <ControlPlaneDiagram labels={architectureDiagramLabels} />
              </AnimateOnScroll>
              <AnimateOnScroll animation="fade">
                <div className="flex flex-col gap-4">
                  <Eyebrow>{t('home.architectureSection.eyebrow')}</Eyebrow>
                  <h2 className="text-[clamp(1.6rem,3vw,2.2rem)] font-bold leading-[1.12] tracking-tight text-kb-text">
                    {t('home.architectureSection.title')}
                  </h2>
                  <p className="text-[1rem] leading-[1.8] text-muted">
                    {t('home.architectureSection.para1')}
                  </p>
                </div>
              </AnimateOnScroll>
            </div>
          </Container>
        </Section>

        {/* ── Integrations / Adapters ───────────────────────────── */}
        <Section size="md" data-analytics-section="integrations">
          <Container>
            <AnimateOnScroll animation="fade">
              <SectionHeader
                eyebrow={t('home.integrationsSection.eyebrow')}
                title={t('home.integrationsSection.title')}
                subtitle={t('home.integrationsSection.subtitle')}
              />
            </AnimateOnScroll>
            <AnimateOnScroll animation="slide-up" delay={60}>
              <div className="overflow-hidden rounded-2xl border border-line">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3">
                  {INTEGRATION_CATEGORIES.map((cat) => (
                    <div
                      key={cat.label}
                      className="border-b border-r border-line p-5 last-of-type:border-b-0 [&:nth-child(3n)]:border-r-0 [&:nth-last-child(-n+3)]:border-b-0"
                    >
                      <p className="mb-1 text-[0.68rem] font-semibold uppercase tracking-[0.1em] text-muted/50">
                        {cat.label}
                      </p>
                      {cat.note && (
                        <p className="mb-2.5 text-[0.72rem] text-muted/60">{cat.note}</p>
                      )}
                      <div className="flex flex-wrap gap-1.5">
                        {cat.items.map((item) => (
                          <span
                            key={item}
                            className="rounded-md border border-line bg-surface px-2 py-0.5 font-mono text-[0.75rem] text-kb-text/80 dark:border-white/15 dark:bg-white/[0.07]"
                          >
                            {item}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="border-t border-line bg-bg px-5 py-3">
                  <p className="text-[0.8rem] text-muted/60">
                    {t('home.integrationsSection.notFound')}{' '}
                    <a
                      href={`${DOCS_URL}/en/guides/first-adapter`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-2 hover:text-muted"
                    >
                      {t('home.integrationsSection.writeAdapter')}
                    </a>{' '}
                    {t('home.integrationsSection.adapterSuffix')}
                  </p>
                </div>
              </div>
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* ── Trust & Stats ─────────────────────────────────────── */}
        <Section size="md" data-analytics-section="trust">
          <Container>
            <AnimateOnScroll animation="fade">
              <SectionHeader
                eyebrow={t('home.trustSection.eyebrow')}
                title={
                  <>
                    {t('home.trustSection.titleStart')}{' '}
                    <GradientText shimmer>{t('home.trustSection.titleHighlight')}</GradientText>{' '}
                    {t('home.trustSection.titleSuffix')}
                  </>
                }
                subtitle={t('home.trustSection.subtitle')}
              />
            </AnimateOnScroll>
            <AnimateOnScroll animation="slide-up" delay={80}>
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
                {trustStats.map((stat) => (
                  <StatCard
                    key={stat.label}
                    value={stat.value}
                    label={stat.label}
                    description={stat.description}
                  />
                ))}
              </div>
            </AnimateOnScroll>

            <AnimateOnScroll animation="fade" delay={120}>
              <div className="mt-14 flex flex-col items-center gap-4 border-t border-line pt-12 text-center">
                <blockquote className="max-w-[54ch] text-[1.08rem] font-medium leading-[1.75] text-kb-text/85">
                  {t('home.trustSection.quote')}
                </blockquote>
                <div className="flex items-center gap-3 text-[0.82rem] text-muted/65">
                  <span className="block h-px w-8 bg-line-strong" />
                  <span className="flex items-center gap-2">
                    {/* i18n-ignore */}
                    Kirill Baranov &middot;{' '}
                    <a
                      href={FOUNDER_GITHUB_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-2 hover:text-kb-text"
                    >
                      {/* i18n-ignore */}
                      GitHub
                    </a>
                    &middot;{' '}
                    <a
                      href={X_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-2 hover:text-kb-text"
                    >
                      {/* i18n-ignore */}
                      X
                    </a>
                  </span>
                  <span className="block h-px w-8 bg-line-strong" />
                </div>
              </div>
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* ── FAQ ───────────────────────────────────────────────── */}
        <Section size="md" data-analytics-section="faq">
          <Container maxWidth="720px">
            <AnimateOnScroll animation="fade">
              <SectionHeader eyebrow={t('home.faqSection.eyebrow')} title={t('home.faqSection.title')} />
              <Accordion items={faqItems} />
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* ── Final CTA ─────────────────────────────────────────── */}
        <Section size="md" data-analytics-section="final_cta">
          <Container>
            <div className="relative overflow-hidden rounded-3xl border border-line bg-bg px-5 py-12 text-center shadow-sm sm:px-8 sm:py-20">
              <BorderBeam />
              <div
                aria-hidden
                className="pointer-events-none absolute left-1/2 top-1/2 h-[320px] w-[500px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent/[0.07] blur-[80px]"
              />
              <div className="relative z-10 flex flex-col items-center gap-5">
                <Eyebrow>{t('home.ctaSection.eyebrow')}</Eyebrow>
                <h2 className="max-w-[22ch] text-[clamp(1.75rem,3.5vw,2.4rem)] font-bold leading-[1.1] tracking-tight text-kb-text">
                  {t('home.ctaSection.title')}
                </h2>
                <p className="max-w-[46ch] text-[1rem] leading-[1.75] text-muted">
                  {t('home.ctaSection.description')}
                </p>
                <div className="flex flex-wrap justify-center gap-3 pt-1">
                  <Button
                    variant="primary"
                    size="lg"
                    href={`/${locale}/install`}
                    data-analytics="cta_install"
                    data-analytics-location="final_cta"
                  >
                    {t('home.ctaSection.installBtn')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="lg"
                    href={GITHUB_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-analytics="cta_github"
                    data-analytics-location="final_cta"
                  >
                    <Github className="size-4" />
                    {t('home.ctaSection.githubBtn')}
                  </Button>
                </div>
                <a
                  href={CODESPACES_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-analytics="cta_codespaces"
                  data-analytics-location="final_cta"
                  className="pt-1 text-xs text-muted/65 underline underline-offset-4 transition-colors hover:text-kb-text"
                >
                  {t('home.ctaSection.codespacesLink')}
                </a>
              </div>
            </div>
          </Container>
        </Section>
      </main>
      <SiteFooter />
    </>
  );
}
