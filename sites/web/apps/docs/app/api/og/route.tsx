import { NextRequest } from 'next/server';
import { renderOgImage } from '@kb-labs/web-og';

export const runtime = 'nodejs';

function clamp(value: string | null, fallback: string, maxLength: number): string {
  const cleaned = (value ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1).trimEnd()}…` : cleaned;
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const title = clamp(searchParams.get('title'), 'KB Labs Docs', 90);
  const description = clamp(
    searchParams.get('description'),
    'Self-hosted agentic infrastructure you own.',
    180,
  );
  const badge = clamp(searchParams.get('badge'), 'Docs', 32);

  return renderOgImage({
    title,
    description,
    badge,
    url: 'docs.kblabs.ru',
  });
}
