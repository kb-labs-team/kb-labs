import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { routing } from '@/i18n/routing';
import { SiteFooter } from '@/components/SiteFooter';
import { SiteHeader } from '@/components/SiteHeader';
import { CommandField } from '@/components/CommandField';
import { PlatformCommand, PlatformBinaryTable } from '@/components/platform';
import { buildPageMetadata } from '@/lib/page-metadata';
import {
  CODESPACES_URL,
  DOCS_URL,
  GITHUB_RELEASES_URL,
  GITHUB_TELEMETRY_SOURCE_URL,
  INSTALL_SCRIPT_URL,
  SITE_NAME,
  SITE_URL,
} from '@/lib/site-config';
import {
  AnimateOnScroll,
  Button,
  Container,
  DotPattern,
  Eyebrow,
  GlowCard,
  GradientText,
  Section,
} from '@kb-labs/web-site-ui';
import {
  BookOpen,
  CheckCircle2,
  Download,
  FolderOpen,
  Layers,
  Lightbulb,
  Monitor,
  Package,
  Play,
  ShieldCheck,
  Terminal,
} from 'lucide-react';

type Props = { params: Promise<{ locale: string }> };

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale });
  return buildPageMetadata({
    locale,
    title: t('install.meta.title'),
    description: t('install.meta.description'),
    path: '/install',
    imageSegment: 'install',
  });
}

const FALLBACK_TAG = 'v0.4.0-binaries';

async function getLatestBinariesTag(): Promise<string> {
  try {
    const res = await fetch(
      'https://api.github.com/repos/kb-labs-team/kb-labs/releases?per_page=20',
      { next: { revalidate: 3600 }, headers: { Accept: 'application/vnd.github+json' } },
    );
    if (!res.ok) return FALLBACK_TAG;
    const releases = (await res.json()) as Array<{ tag_name?: string; draft?: boolean }>;
    const hit = releases.find(
      (r) => !r.draft && typeof r.tag_name === 'string' && r.tag_name.endsWith('-binaries'),
    );
    return hit?.tag_name ?? FALLBACK_TAG;
  } catch {
    return FALLBACK_TAG;
  }
}

export default async function InstallPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

  const t = await getTranslations({ locale });

  const latestTag = await getLatestBinariesTag();
  const installCmd = `curl -fsSL ${INSTALL_SCRIPT_URL} | sh`;
  const pinUnix = `curl -fsSL ${INSTALL_SCRIPT_URL} | sh -s -- --version ${latestTag}`;
  const checksumCmd = `curl -fsSL https://github.com/kb-labs-team/kb-labs/releases/download/${latestTag}/checksums.txt | grep kb-create-linux-amd64`;

  const docsHost = DOCS_URL.replace(/^https?:\/\//, '');

  const PREREQS = [
    { icon: Package, label: 'Node.js 24.x', note: 'nodejs.org/en/download' }, // i18n-ignore
    { icon: Terminal, label: 'pnpm / Corepack', note: 'corepack enable' }, // i18n-ignore
    { icon: Monitor, label: t('install.prereqs.os'), note: t('install.prereqs.osNote') },
  ];

  const STEPS = [
    {
      icon: Download,
      num: '01',
      title: t('install.quickInstall.steps.0.title'),
      cmd: installCmd,
      note: t('install.quickInstall.steps.0.note'),
      usePlatform: true,
    },
    {
      icon: FolderOpen,
      num: '02',
      title: t('install.quickInstall.steps.1.title'),
      cmd: 'kb-create', // i18n-ignore
      note: t('install.quickInstall.steps.1.note'),
      usePlatform: false,
    },
    {
      icon: CheckCircle2,
      num: '03',
      title: t('install.quickInstall.steps.2.title'),
      cmd: 'kb doctor', // i18n-ignore
      note: t('install.quickInstall.steps.2.note'),
      usePlatform: false,
    },
  ];

  const AFTER = [
    {
      icon: Package,
      title: t('install.afterInstall.installPlugin'),
      cmd: 'kb marketplace install @kb-labs/agents @kb-labs/mind @kb-labs/review @kb-labs/commit @kb-labs/release', // i18n-ignore
    },
    {
      icon: Play,
      title: t('install.afterInstall.steps.0.title'),
      href: CODESPACES_URL,
      linkLabel: t('install.afterInstall.codespacesLink'),
      external: true,
    },
    {
      icon: BookOpen,
      title: t('install.afterInstall.steps.1.title'),
      href: DOCS_URL,
      linkLabel: `${docsHost} →`, // i18n-ignore
      external: true,
    },
    {
      icon: Lightbulb,
      title: t('install.afterInstall.examples'),
      href: '/use-cases',
      linkLabel: t('install.afterInstall.examplesLink'),
      external: false,
    },
  ];

  const softwareJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: SITE_NAME,
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'macOS, Linux',
    license: 'https://www.apache.org/licenses/LICENSE-2.0',
    url: `${SITE_URL}/${locale}/install`,
    downloadUrl: GITHUB_RELEASES_URL,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  };

  return (
    <>
      <SiteHeader />
      <main>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(softwareJsonLd) }}
        />

        {/* ── Hero ── */}
        <section
          data-analytics-section="install_hero"
          className="relative overflow-hidden border-b border-line py-12 pb-10 sm:py-24 sm:pb-20"
        >
          <DotPattern className="absolute inset-0 z-0 opacity-40" />
          <Container className="relative z-10">
            <AnimateOnScroll>
              <div className="mx-auto max-w-3xl text-center">
                <Eyebrow className="mb-4">{t('install.hero.eyebrow2')}</Eyebrow>
                <h1 className="mb-6 text-4xl font-bold leading-tight tracking-tight sm:text-5xl lg:text-6xl">
                  <GradientText>{t('install.hero.titleLine1')}</GradientText>
                  <br />
                  <span className="text-kb-text">{t('install.hero.titleLine2')}</span>
                </h1>
                <p className="mx-auto mb-10 max-w-xl text-lg leading-relaxed text-muted/75">
                  {t('install.hero.description2')}
                </p>
                <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-end sm:justify-center">
                  <PlatformCommand commands={{ unix: installCmd }} className="w-full sm:w-auto sm:min-w-[360px]" />
                  <Button
                    variant="secondary"
                    size="lg"
                    href={CODESPACES_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-analytics="cta_codespaces"
                    data-analytics-location="install_hero"
                  >
                    {t('install.hero.codespacesBtn')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="lg"
                    href={GITHUB_RELEASES_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t('install.hero.releasesBtn')}
                  </Button>
                </div>
              </div>
            </AnimateOnScroll>
          </Container>
        </section>

        {/* ── Prerequisites ── */}
        <Section data-analytics-section="install_prereqs" className="border-b border-line bg-surface/40">
          <Container>
            <AnimateOnScroll>
              <div className="mx-auto max-w-2xl">
                <Eyebrow className="mb-6">{t('install.prerequisites.title')}</Eyebrow>
                <div className="grid gap-3 sm:grid-cols-3 sm:items-stretch">
                  {PREREQS.map((p, i) => {
                    const Icon = p.icon;
                    return (
                      <AnimateOnScroll key={p.label} delay={i * 50} className="h-full">
                        <div className="flex h-full flex-col gap-3 rounded-2xl border border-line bg-surface p-5">
                          <div className="flex size-9 items-center justify-center rounded-lg border border-line bg-bg text-muted">
                            <Icon size={16} />
                          </div>
                          <div className="flex flex-col gap-1">
                            <p className="text-sm font-semibold text-kb-text">{p.label}</p>
                            <p className="break-words text-sm text-muted/60">{p.note}</p>
                          </div>
                        </div>
                      </AnimateOnScroll>
                    );
                  })}
                </div>
              </div>
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* ── Quick Install steps ── */}
        <Section data-analytics-section="install_steps" className="border-b border-line">
          <Container>
            <AnimateOnScroll>
              <div className="mx-auto max-w-2xl">
                <Eyebrow className="mb-4">{t('install.quickInstall.title')}</Eyebrow>
                <h2 className="mb-8 text-3xl font-bold tracking-tight text-kb-text">
                  {t('install.quickInstall.heading')}
                </h2>
                <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
                  {STEPS.map((step) => {
                    const Icon = step.icon;
                    return (
                      <div key={step.num} className="flex gap-5 px-5 py-5">
                        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-bg text-muted">
                          <Icon size={17} />
                        </div>
                        <div className="min-w-0 flex-1 space-y-3">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-[0.65rem] font-bold text-muted/45 dark:text-muted/50">
                              {step.num}
                            </span>
                            <h3 className="text-sm font-semibold text-kb-text">{step.title}</h3>
                          </div>
                          {step.usePlatform ? (
                            <PlatformCommand commands={{ unix: step.cmd }} />
                          ) : (
                            <CommandField text={step.cmd} />
                          )}
                          <p className="text-sm text-muted/60">{step.note}</p>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Transparent opt-in telemetry note */}
                <div className="mt-6 rounded-2xl border border-line bg-surface/60 p-5">
                  <div className="mb-2 flex items-center gap-2">
                    <ShieldCheck size={16} className="text-emerald-500" />
                    <span className="font-mono text-[0.65rem] font-semibold uppercase tracking-wider text-muted/60">
                      {t('install.telemetry.eyebrow')}
                    </span>
                  </div>
                  <p className="mb-1 text-sm font-semibold text-kb-text">{t('install.telemetry.title')}</p>
                  <p className="mb-3 text-sm leading-relaxed text-muted/65">{t('install.telemetry.body')}</p>
                  <a
                    href={GITHUB_TELEMETRY_SOURCE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-mono text-xs text-accent underline underline-offset-4 hover:text-kb-text"
                  >
                    {t('install.telemetry.linkLabel')}
                  </a>
                </div>
              </div>
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* ── Pin version + Enterprise ── */}
        <Section data-analytics-section="install_pin" className="border-b border-line bg-surface/40">
          <Container>
            <AnimateOnScroll>
              <div className="mx-auto max-w-2xl">
                <div className="grid gap-8 lg:grid-cols-2">
                  <div>
                    <Eyebrow className="mb-4">{t('install.pinVersion.title')}</Eyebrow>
                    <h2 className="mb-2 text-xl font-bold tracking-tight text-kb-text">
                      {t('install.pinVersion.heading')}
                    </h2>
                    <p className="mb-5 text-sm leading-relaxed text-muted/65">
                      {t('install.pinVersion.description')}
                    </p>
                    <PlatformCommand commands={{ unix: pinUnix }} />
                    <p className="mb-2 mt-5 text-sm font-semibold text-kb-text">
                      {t('install.pinVersion.checksumTitle')}
                    </p>
                    <CommandField text={checksumCmd} />
                  </div>

                  <GlowCard className="flex flex-col justify-between rounded-2xl border border-line p-6">
                    <div>
                      <div className="mb-3 flex size-9 items-center justify-center rounded-lg border border-line bg-bg text-muted">
                        <Layers size={17} />
                      </div>
                      <Eyebrow className="mb-3">Team &amp; Enterprise</Eyebrow>
                      <p className="mb-6 text-sm leading-relaxed text-muted/65">
                        {t('install.enterprise.description')}
                      </p>
                    </div>
                    <Button variant="secondary" href={`/${locale}/enterprise`}>
                      {t('install.enterprise.link')}
                    </Button>
                  </GlowCard>
                </div>
              </div>
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* ── Binaries ── */}
        <Section data-analytics-section="install_binaries" className="border-b border-line">
          <Container>
            <AnimateOnScroll>
              <div className="mx-auto max-w-2xl">
                <Eyebrow className="mb-4">{t('install.binaries.eyebrow')}</Eyebrow>
                <h2 className="mb-2 text-2xl font-bold tracking-tight text-kb-text">
                  {t('install.binaries.heading')}
                </h2>
                <p className="mb-8 text-sm leading-relaxed text-muted/65">
                  {t('install.binaries.subheading')}
                </p>
                <PlatformBinaryTable
                  binaries={[
                    { platform: 'macOS (Apple Silicon)', file: 'kb-create-darwin-arm64' }, // i18n-ignore
                    { platform: 'macOS (Intel)', file: 'kb-create-darwin-amd64' }, // i18n-ignore
                    { platform: 'Linux (x86_64)', file: 'kb-create-linux-amd64' }, // i18n-ignore
                    { platform: 'Linux (ARM64)', file: 'kb-create-linux-arm64' }, // i18n-ignore
                  ]}
                  downloadLabel={t('install.binaries.downloadBtn')}
                  baseUrl="https://github.com/kb-labs-team/kb-labs/releases/latest/download"
                  colPlatform={t('install.binaries.colPlatform')}
                  colBinary={t('install.binaries.colBinary')}
                  colDownload={t('install.binaries.colDownload')}
                />
              </div>
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* ── After install ── */}
        <Section data-analytics-section="install_after" className="bg-surface/40">
          <Container>
            <AnimateOnScroll>
              <div className="mx-auto max-w-2xl">
                <Eyebrow className="mb-4">{t('install.afterInstall.eyebrow')}</Eyebrow>
                <h2 className="mb-8 text-2xl font-bold tracking-tight text-kb-text">
                  {t('install.afterInstall.heading')}
                </h2>
                <div className="grid gap-3 sm:grid-cols-2">
                  {AFTER.map((item, i) => {
                    const Icon = item.icon;
                    return (
                      <AnimateOnScroll key={item.title} delay={i * 50}>
                        <GlowCard className="flex h-full flex-col gap-4 rounded-2xl border border-line p-5">
                          <div className="flex size-9 items-center justify-center rounded-lg border border-line bg-bg text-muted">
                            <Icon size={17} />
                          </div>
                          <p className="text-sm font-semibold text-kb-text">{item.title}</p>
                          {item.cmd ? (
                            <CommandField text={item.cmd} />
                          ) : (
                            <Button
                              variant="secondary"
                              size="sm"
                              href={item.external ? item.href : `/${locale}${item.href}`}
                              {...(item.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                            >
                              {item.linkLabel}
                            </Button>
                          )}
                        </GlowCard>
                      </AnimateOnScroll>
                    );
                  })}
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
