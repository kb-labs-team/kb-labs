import type { Metadata } from 'next';
import { DocsLayout } from '@/components/DocsLayout';
import { ErrorIndexPage } from '@/components/ErrorCatalog';
import { KB_CREATE_ERROR_CATEGORIES } from '@/lib/kb-create-errors';

type Props = {
  params: Promise<{ locale: string }>;
};

const EDIT_URL =
  'https://github.com/kb-labs-team/kb-labs/blob/main/sites/web/apps/docs/lib/kb-create-errors.ts';

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  if (locale === 'ru') {
    return {
      title: 'Коды ошибок kb-create',
      description: 'Справочник кодов ошибок установщика kb-create, причины и команды восстановления.',
    };
  }
  return {
    title: 'kb-create Error Codes',
    description: 'Actionable causes, fix commands, and log inspection steps for kb-create error codes.',
  };
}

export default async function ErrorsIndexRoute({ params }: Props) {
  const { locale } = await params;
  const isRu = locale === 'ru';

  const toc = [
    {
      id: 'inspect-logs',
      text: isRu ? 'Как смотреть логи и запускать doctor' : 'Inspect logs and run doctor',
      level: 2 as const,
    },
    {
      id: 'error-codes',
      text: isRu ? 'Коды ошибок' : 'Error codes',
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
      pageTitle={isRu ? 'Коды ошибок kb-create' : 'kb-create Error Codes'}
      pageDescription={
        isRu
          ? 'Причины сбоев, точные команды для исправления и проверка журнала <dataDir>/logs/kb-create.jsonl.'
          : 'Plain-language causes, copyable fix commands, and how to inspect <dataDir>/logs/kb-create.jsonl.'
      }
      editUrl={EDIT_URL}
    >
      <ErrorIndexPage locale={locale} />
    </DocsLayout>
  );
}
