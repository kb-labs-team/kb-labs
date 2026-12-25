import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { DocsLayout } from '@/components/DocsLayout';
import { ErrorIndexPage } from '@/components/ErrorCatalog';
import { KB_CREATE_ERROR_CATEGORIES } from '@/lib/kb-create-errors';

type Props = {
  params: Promise<{ locale: string }>;
};

const EDIT_URL =
  'https://github.com/kb-labs-team/kb-labs/blob/main/sites/web/apps/docs/lib/kb-create-errors.ts';
const LOG_PATH = '<dataDir>/logs/kb-create.jsonl';

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'errors' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
  };
}

export default async function ErrorsIndexRoute({ params }: Props) {
  const { locale } = await params;
  const isRu = locale === 'ru';
  const t = await getTranslations({ locale, namespace: 'errors' });

  const toc = [
    {
      id: 'inspect-logs',
      text: t('tocInspectLogs'),
      level: 2 as const,
    },
    {
      id: 'error-codes',
      text: t('tocErrorCodes'),
      level: 2 as const,
    },
    ...KB_CREATE_ERROR_CATEGORIES.map((category) => ({
      id: category.id,
      text: isRu ? category.titleRu : category.titleEn,
      level: 3 as const,
    })),
  ];

  return (
    <DocsLayout
      locale={locale}
      toc={toc}
      slug={['errors']}
      isFallback={false}
      isIndex
      pageTitle={t('pageTitle')}
      pageDescription={t('pageDescription', { logPath: LOG_PATH })}
      editUrl={EDIT_URL}
    >
      <ErrorIndexPage locale={locale} />
    </DocsLayout>
  );
}
