import { NextRequest } from 'next/server';
import { buildMarkdownResponse } from '@/lib/markdown-response';

export const dynamic = 'force-dynamic';

export function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const rawLocale = searchParams.get('locale');
  const rawSlug = (searchParams.get('slug') ?? '').replace(/^\/+|\/+$/g, '');
  const parts = rawSlug ? rawSlug.split('/').filter(Boolean) : [];
  return buildMarkdownResponse(rawLocale, parts);
}
