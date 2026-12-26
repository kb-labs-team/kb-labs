import { type NextRequest } from 'next/server';
import { buildMarkdownResponse } from '@/lib/markdown-response';

export const dynamic = 'force-dynamic';

type RouteContext = {
  params: Promise<{ locale: string; slug: string[] }>;
};

export async function GET(_req: NextRequest, context: RouteContext) {
  const { locale, slug } = await context.params;
  return buildMarkdownResponse(locale, slug);
}
