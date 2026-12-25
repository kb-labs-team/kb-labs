import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import { NextRequest, NextResponse } from 'next/server';
import { parseSearchLocale } from '@/lib/search-safety';
import { KB_CREATE_ERRORS } from '@/lib/kb-create-errors';

export const dynamic = 'force-dynamic';

export type SearchRecord = {
  slug: string;
  title: string;
  description: string;
  body: string;
};

const contentRoot = path.resolve(process.cwd(), 'content');
const cachedIndexByLocale = new Map<string, SearchRecord[]>();

function collectMdxFiles(dir: string, base = ''): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('_')) continue;
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...collectMdxFiles(path.join(dir, entry.name), rel));
    } else if (entry.name.endsWith('.mdx')) {
      files.push(rel);
    }
  }
  return files;
}

function fileToSlug(locale: string, rel: string): string {
  const clean = rel
    .replace(/\.mdx$/, '')
    .replace(/\/index$/, '')
    .replace(/^index$/, '');
  return `/${locale}/${clean}`.replace(/\/$/, '') || `/${locale}`;
}

function stripMdx(content: string): string {
  return content
    .replace(/^---[\s\S]*?---/, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]+`/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_]{1,3}([^*_]+)[*_]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const locale = parseSearchLocale(searchParams.get('locale'));
  if (!locale) {
    return NextResponse.json({ error: 'Invalid locale' }, { status: 400 });
  }

  const localeDir = path.resolve(contentRoot, locale);
  const enDir = path.resolve(contentRoot, 'en');
  const rootPrefix = `${contentRoot}${path.sep}`;
  if (!localeDir.startsWith(rootPrefix) || !enDir.startsWith(rootPrefix)) {
    return NextResponse.json({ error: 'Invalid locale' }, { status: 400 });
  }

  if (process.env.NODE_ENV === 'production') {
    const cached = cachedIndexByLocale.get(locale);
    if (cached) {
      return NextResponse.json(cached, {
        headers: { 'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400' },
      });
    }
  }

  const enFiles = collectMdxFiles(enDir);
  const localeFiles = new Set(collectMdxFiles(localeDir));

  const records: SearchRecord[] = [];

  for (const rel of enFiles) {
    // Use translated file if available, otherwise English fallback
    const sourceDir = localeFiles.has(rel) ? localeDir : enDir;
    const raw = fs.readFileSync(path.join(sourceDir, rel), 'utf8');
    const { content, data } = matter(raw);

    if (data.hidden) continue;

    const slug = fileToSlug(locale, rel);
    const body = stripMdx(content);

    records.push({
      slug,
      title: (data.title as string) ?? slug,
      description: (data.description as string) ?? '',
      body,
    });
  }

  records.push({
    slug: `/${locale}/errors`,
    title: locale === 'ru' ? 'Коды ошибок kb-create' : 'kb-create Error Codes',
    description:
      locale === 'ru'
        ? 'Причины, команды восстановления и проверка логов kb-create.'
        : 'Actionable causes, fix commands, and log inspection for kb-create error codes.',
    body: KB_CREATE_ERRORS.map((entry) => entry.code).join(' '),
  });

  for (const entry of KB_CREATE_ERRORS) {
    records.push({
      slug: `/${locale}/errors/${entry.code}`,
      title: entry.code,
      description: entry.summary,
      body: `${entry.cause} ${entry.fixSteps.join(' ')} ${entry.fixCommands.join(' ')}`,
    });
  }

  if (process.env.NODE_ENV === 'production') {
    cachedIndexByLocale.set(locale, records);
  }

  return NextResponse.json(records, {
    headers: { 'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400' },
  });
}
