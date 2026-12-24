import type { Metadata } from 'next';
import localFont from 'next/font/local';
import { NextIntlClientProvider } from 'next-intl';
import { getMessages, getTranslations, setRequestLocale } from 'next-intl/server';
// Shared keys serialised into __NEXT_DATA__ for client components (nav, footer, ui, notFound).
// request.ts already limits getMessages() to _shared + page chunk — we further restrict
// what the client receives to only the keys needed by layout-level components.
const CLIENT_SHARED_KEYS = ['nav', 'footer', 'ui', 'notFound', 'cookieBanner'] as const;
import { Analytics } from '@/components/Analytics';
import { AnnouncementBar } from '@/components/AnnouncementBar';
import { RuntimeConfigProvider } from '@/components/RuntimeConfigProvider';
import { ThemeApplicator } from '@/components/ThemeApplicator';
import { DeferredCookieBanner } from '@/components/DeferredCookieBanner';
import {
  FOUNDER_GITHUB_URL,
  GITHUB_URL,
  NPM_ORG_URL,
  SITE_NAME,
  SITE_URL,
  X_URL,
} from '@/lib/site-config';
import { routing } from '@/i18n/routing';
import '../globals.css';
import '@kb-labs/web-site-ui/tokens.css';

const headingFont = localFont({
  src: [
    { path: '../fonts/plus-jakarta-sans-latin.woff2', weight: '200 800', style: 'normal' },
    { path: '../fonts/plus-jakarta-sans-cyrillic-ext.woff2', weight: '200 800', style: 'normal' },
  ],
  variable: '--font-heading',
  display: 'swap',
});

const bodyFont = localFont({
  src: [
    { path: '../fonts/inter-latin.woff2', weight: '100 900', style: 'normal' },
    { path: '../fonts/inter-cyrillic.woff2', weight: '100 900', style: 'normal' },
  ],
  variable: '--font-body',
  display: 'swap',
});

type Props = {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
};

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale });

  return {
    metadataBase: new URL(SITE_URL),
    title: { default: SITE_NAME, template: `%s — ${SITE_NAME}` },
    description: t('meta.siteDescription'),
    openGraph: {
      type: 'website',
      siteName: SITE_NAME,
      title: { default: SITE_NAME, template: `%s — ${SITE_NAME}` },
      description: t('meta.siteDescription'),
      url: `${SITE_URL}/${locale}`,
    },
    twitter: {
      card: 'summary_large_image',
      title: { default: SITE_NAME, template: `%s — ${SITE_NAME}` },
      description: t('meta.siteDescription'),
    },
    alternates: {
      canonical: `${SITE_URL}/${locale}`,
      languages: { ru: `${SITE_URL}/ru`, en: `${SITE_URL}/en`, 'x-default': `${SITE_URL}/en` },
    },
  };
}

const organizationSchema = {
  '@context': 'https://schema.org',
  '@type': 'Organization',
  name: SITE_NAME,
  url: SITE_URL,
  logo: `${SITE_URL}/en/opengraph-image`,
  foundingDate: '2025',
  founder: { '@type': 'Person', name: 'Kirill Baranov', url: FOUNDER_GITHUB_URL },
  sameAs: [GITHUB_URL, NPM_ORG_URL, X_URL],
  description:
    'Apache-2.0 self-hosted Studio and MCP plugin platform for reliable AI engineering: worktree agents, capability manifests, approval-gated workflows, and pluggable adapters.',
};

export default async function LocaleLayout({ children, params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);
  const allMessages = await getMessages();
  // Only pass shared keys to the client — page-specific translations are RSC-only.
  const clientMessages = Object.fromEntries(
    CLIENT_SHARED_KEYS.filter((k) => allMessages[k] !== undefined).map((k) => [k, allMessages[k]]),
  );

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: `(function(){try{var t=localStorage.getItem('kb-theme');var s=t||(window.matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');if(s==='dark')document.documentElement.classList.add('dark')}catch(e){}})()` }} />
      </head>
      <body className={`${headingFont.variable} ${bodyFont.variable}`}>
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationSchema) }} />
        <NextIntlClientProvider messages={clientMessages}>
          <RuntimeConfigProvider>
            <ThemeApplicator />
            <AnnouncementBar locale={locale} />
            {children}
            <Analytics locale={locale} />
            <DeferredCookieBanner />
          </RuntimeConfigProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
