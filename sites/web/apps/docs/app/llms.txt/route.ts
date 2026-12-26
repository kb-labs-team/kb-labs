import { NextResponse } from 'next/server';
import { buildLlmsTxt } from '@/lib/resolved-docs';

export const dynamic = 'force-static';

export function GET() {
  return new NextResponse(buildLlmsTxt(), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
    },
  });
}
