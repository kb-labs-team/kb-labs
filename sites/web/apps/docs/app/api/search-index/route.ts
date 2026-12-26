import { NextRequest, NextResponse } from 'next/server';
import { getFullSearchIndex, type DocLocale } from '@/lib/resolved-docs';
import { parseSearchLocale } from '@/lib/search-safety';

export const dynamic = 'force-dynamic';

export type { SearchRecord } from '@/lib/resolved-docs';

const cachedIndexByLocale = new Map<string, ReturnType<typeof getFullSearchIndex>>();

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const locale = parseSearchLocale(searchParams.get('locale')) as DocLocale | null;
  if (!locale) {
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

  const records = getFullSearchIndex(locale);

  if (process.env.NODE_ENV === 'production') {
    cachedIndexByLocale.set(locale, records);
  }

  return NextResponse.json(records, {
    headers: { 'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400' },
  });
}
