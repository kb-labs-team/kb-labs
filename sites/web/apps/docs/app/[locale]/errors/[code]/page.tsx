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

type Props = {
  params: Promise<{ locale: string; code: string }>;
};

const EDIT_URL =
  'https://github.com/kb-labs-team/kb-labs/blob/main/sites/web/apps/docs/lib/kb-create-errors.ts';

export function generateStaticParams() {
  return ['en', 'ru'].flatMap((locale) =>
    KB_CREATE_ERRORS.map((entry) => ({
      locale,
      code: entry.code,
    })),
  );
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { code } = await params;
  const entry = findKbCreateError(code);
  if (!entry) return {};
  return {
    title: `${entry.code} — kb-create Error`,
    description: entry.summary,
  };
}

export default async function ErrorCodeRoute({ params }: Props) {
  const { locale, code } = await params;
  const entry = findKbCreateError(code);
  if (!entry) notFound();

  const t = await getTranslations({ locale, namespace: 'errors' });
  const related = getKbCreateErrorsByCategory(entry.category)
    .filter((item) => item.code !== entry.code)
    .slice(0, 6);

  const toc = [
    { id: 'cause', text: t('tocCause'), level: 2 as const },
    { id: 'fix', text: t('tocFix'), level: 2 as const },
    { id: 'inspect-logs', text: t('tocDetailInspectLogs'), level: 2 as const },
    ...(related.length > 0
      ? [{ id: 'related', text: t('tocRelated'), level: 2 as const }]
      : []),
  ];

  return (
    <DocsLayout
      locale={locale}
      toc={toc}
      slug={['errors', entry.code]}
      isFallback={false}
      isIndex={false}
      pageTitle={entry.code}
      pageDescription={entry.summary}
      editUrl={EDIT_URL}
    >
      <ErrorDetailPage entry={entry} related={related} locale={locale} />
    </DocsLayout>
  );
}
