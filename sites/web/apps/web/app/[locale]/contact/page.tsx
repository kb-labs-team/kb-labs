import type { Metadata } from 'next';
import { setRequestLocale, getTranslations } from 'next-intl/server';
import { routing } from '@/i18n/routing';
import { SiteFooter } from '@/components/SiteFooter';
import { SiteHeader } from '@/components/SiteHeader';
import {
  AnimateOnScroll,
  Container,
  DotPattern,
  Eyebrow,
  GlowCard,
  Section,
} from '@kb-labs/web-site-ui';
import {
  Bug,
  FileText,
  Github,
  Mail,
  MessageCircle,
  Users,
} from 'lucide-react';
import { buildPageMetadata } from '@/lib/page-metadata';
import {
  FOUNDER_TELEGRAM_URL,
  GITHUB_URL,
  HELLO_EMAIL,
  LEGAL_EMAIL,
  PARTNERS_EMAIL,
  PRESS_EMAIL,
  PRIVACY_EMAIL,
  SALES_EMAIL,
  SECURITY_EMAIL,
} from '@/lib/site-config';

type Props = { params: Promise<{ locale: string }> };

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'contact' });
  return buildPageMetadata({
    locale,
    title: t('meta.title'),
    description: t('meta.description'),
    path: '/contact',
    imageSegment: 'contact',
  });
}

// Map icon keys to lucide components
const CHANNEL_ICONS = [Mail, Bug, Users, FileText];
const COMMUNITY_ICONS = [Github, MessageCircle];

type ChannelItem = { label: string; description: string; action: string; href: string; external: boolean };
type CommunityItem = { label: string; description: string; href: string };

export default async function ContactPage({ params }: Props) {
  const { locale: _locale } = await params;
  setRequestLocale(_locale);

  const t = await getTranslations({ locale: _locale, namespace: 'contact' });
  const channels = t.raw('channels') as ChannelItem[];
  const community = t.raw('community') as CommunityItem[];

  const channelHrefs = [
    `mailto:${SALES_EMAIL}`,
    `${GITHUB_URL}/issues`,
    `mailto:${PARTNERS_EMAIL}`,
    `mailto:${PRESS_EMAIL}`,
  ];
  const communityHrefs = [GITHUB_URL, FOUNDER_TELEGRAM_URL];
  const directEmails = [
    { label: t('generalLabel'), address: HELLO_EMAIL },
    { label: t('salesLabel'), address: SALES_EMAIL },
    { label: t('securityLabel'), address: SECURITY_EMAIL },
    { label: t('privacyLabel'), address: PRIVACY_EMAIL },
    { label: t('legalLabel'), address: LEGAL_EMAIL },
  ];

  return (
    <>
      <SiteHeader />
      <main>

        {/* Hero */}
        <section className="relative overflow-hidden border-b border-line py-10 pb-8 sm:py-20 sm:pb-16">
          <DotPattern className="absolute inset-0 z-0 opacity-40" />
          <Container className="relative z-10">
            <AnimateOnScroll>
              <div className="mx-auto max-w-3xl text-center">
                <Eyebrow className="mb-4">{t('heroEyebrow')}</Eyebrow>
                <h1 className="mb-5 text-4xl font-bold leading-tight tracking-tight text-kb-text sm:text-5xl lg:text-6xl">
                  {t('heroTitle')}
                </h1>
                <p className="mx-auto max-w-xl text-lg leading-relaxed text-muted/70">
                  {t('heroDescription')}
                </p>
              </div>
            </AnimateOnScroll>
          </Container>
        </section>

        {/* Channels */}
        <Section className="border-b border-line">
          <Container>
            <AnimateOnScroll>
              <div className="mx-auto max-w-2xl">
                <Eyebrow className="mb-6">{t('channelsEyebrow')}</Eyebrow>
                <div className="grid gap-3 sm:grid-cols-2">
                  {channels.map((ch, i) => {
                    const Icon = CHANNEL_ICONS[i];
                    return (
                      <AnimateOnScroll key={ch.label} delay={i * 50}>
                        <GlowCard className="flex h-full flex-col rounded-2xl border border-line p-5">
                          <div className="mb-3 flex size-9 items-center justify-center rounded-lg border border-line bg-bg text-muted">
                            <Icon size={18} />
                          </div>
                          <p className="mb-1 text-sm font-semibold text-kb-text">{ch.label}</p>
                          <p className="mb-4 flex-1 text-sm leading-relaxed text-muted/60">{ch.description}</p>
                          <a
                            href={channelHrefs[i] ?? ch.href}
                            target={ch.external ? '_blank' : undefined}
                            rel={ch.external ? 'noopener noreferrer' : undefined}
                            className="text-sm text-accent hover:underline underline-offset-4"
                          >
                            {ch.action}
                          </a>
                        </GlowCard>
                      </AnimateOnScroll>
                    );
                  })}
                </div>
              </div>
            </AnimateOnScroll>
          </Container>
        </Section>

        {/* Community + Location */}
        <Section className="bg-surface/40">
          <Container>
            <AnimateOnScroll>
              <div className="mx-auto max-w-2xl">
                <div className="grid gap-10 sm:grid-cols-2 sm:items-stretch">

                  {/* Community */}
                  <div>
                    <Eyebrow className="mb-6">{t('communityEyebrow')}</Eyebrow>
                    <div className="flex flex-col gap-3">
                      {community.map((item, i) => {
                        const Icon = COMMUNITY_ICONS[i];
                        return (
                          <a
                            key={item.label}
                            href={communityHrefs[i] ?? item.href}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-start gap-3 rounded-2xl border border-line bg-surface p-4 transition-colors hover:border-accent/30 hover:bg-surface/80"
                          >
                            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-bg text-muted">
                              <Icon size={16} />
                            </div>
                            <div>
                              <p className="text-sm font-semibold text-kb-text">{item.label}</p>
                              <p className="text-sm text-muted/60">{item.description}</p>
                            </div>
                          </a>
                        );
                      })}
                    </div>
                  </div>

                  {/* Location + email */}
                  <div className="flex flex-col">
                    <Eyebrow className="mb-6">{t('locationEyebrow')}</Eyebrow>
                    <div className="flex flex-1 flex-col justify-between rounded-2xl border border-line bg-surface p-6">
                      <p className="border-b border-line pb-4 text-sm text-muted">{t('locationDesc')}</p>
                      <div className="mt-2 divide-y divide-line/60">
                        {directEmails.map((item) => (
                          <div key={item.address} className="flex items-center justify-between gap-4 py-2.5 text-sm">
                            <span className="text-muted/85">{item.label}</span>
                            {/* i18n-ignore: email address */}
                            <a
                              href={`mailto:${item.address}`}
                              className="font-mono text-[0.8rem] text-kb-text transition-colors hover:text-accent"
                            >
                              {item.address}
                            </a>
                          </div>
                        ))}
                      </div>
                    </div>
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
