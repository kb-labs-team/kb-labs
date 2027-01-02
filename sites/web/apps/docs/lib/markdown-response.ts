import { NextResponse } from 'next/server';
import { renderC4Mermaid, type C4DiagramId } from '@/lib/c4-diagrams';
import { getResolvedPage, type DocLocale } from '@/lib/resolved-docs';
import { ALLOWED_SEARCH_LOCALES } from '@/lib/search-safety';

function serializeFrontmatter(data: Record<string, unknown>): string {
  const lines = ['---'];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      lines.push(`${key}: [${value.map((v) => JSON.stringify(String(v))).join(', ')}]`);
    } else {
      lines.push(`${key}: ${JSON.stringify(String(value))}`);
    }
  }
  lines.push('---');
  return lines.join('\n');
}

export function buildMarkdownResponse(rawLocale: string | null, rawParts: string[]): NextResponse {
  if (!rawLocale || !ALLOWED_SEARCH_LOCALES.has(rawLocale)) {
    return NextResponse.json({ error: 'Invalid locale' }, { status: 400 });
  }
  const locale = rawLocale as DocLocale;

  const cleanParts = rawParts
    .map((part, idx) => (idx === rawParts.length - 1 ? part.replace(/\.md$/, '') : part))
    .filter(Boolean);

  if (cleanParts.length === 0) {
    return NextResponse.json({ error: 'Missing slug' }, { status: 400 });
  }

  if (cleanParts.some((part) => part === '..' || part === '.' || part.includes('\\'))) {
    return NextResponse.json({ error: 'Invalid slug' }, { status: 400 });
  }

  const resolved = getResolvedPage(locale, cleanParts);
  if (!resolved) {
    return NextResponse.json({ error: 'Page not found' }, { status: 404 });
  }

  const header = serializeFrontmatter({
    title: resolved.frontmatter.title,
    description: resolved.frontmatter.description,
    updatedAt: resolved.frontmatter.updatedAt,
    locale: resolved.isFallback ? 'en' : locale,
    tab: resolved.tab,
  });

  const effectiveLocale = resolved.isFallback ? 'en' : locale;
  const passportLabels = effectiveLocale === 'ru'
    ? { appliesTo: 'Где работает', role: 'Роль', apiKey: 'Ключ API', prerequisites: 'Требуется' }
    : { appliesTo: 'Applies to', role: 'Role', apiKey: 'API key', prerequisites: 'Prerequisites' };

  const expandedMarkdown = resolved.resolvedMarkdown
    .replace(
      /<ContextPassport\s+([\s\S]*?)\/>/g,
      (_match, rawAttrs: string) => {
        const get = (name: string) => rawAttrs.match(new RegExp(`${name}="([^"]*)"`))?.[1]?.trim();
        const parts: string[] = [];
        const appliesTo = get('appliesTo');
        const role = get('role');
        const apiKey = get('apiKey');
        const prerequisites = get('prerequisites');
        if (appliesTo) parts.push(`**${passportLabels.appliesTo}:** ${appliesTo}`);
        if (role) parts.push(`**${passportLabels.role}:** \`${role}\``);
        if (apiKey) parts.push(`**${passportLabels.apiKey}:** ${apiKey}`);
        if (prerequisites) parts.push(`**${passportLabels.prerequisites}:** ${prerequisites}`);
        return parts.length > 0 ? `> ${parts.join(' · ')}` : '';
      },
    )
    .replace(
      /<Details\s+summary="([^"]+)"\s*>([\s\S]*?)<\/Details>/g,
      (_match, summary: string, inner: string) => `\n#### ${summary}\n\n${inner.trim()}\n`,
    )
    .replace(
      /<C4Diagram\s+id="([^"]+)"\s*\/>/g,
      (_match, id) => {
        const mermaid = renderC4Mermaid(id as C4DiagramId, effectiveLocale);
        return mermaid ? `\`\`\`mermaid\n${mermaid}\n\`\`\`` : '';
      },
    )
    .replace(
      /<StudioScreen\s+([^>]*?)\/>/gs,
      (_match, rawAttrs: string) => {
        const get = (name: string) => {
          const m = rawAttrs.match(new RegExp(`${name}="([^"]*)"`));
          return m?.[1];
        };
        const title = get('title') ?? 'Studio screen';
        const route = get('route') ?? '/';
        const caption = get('caption');
        const src = get('src');
        if (src) {
          return `![${title}](${src})${caption ? `\n\n_${caption}_` : ''}`;
        }
        return `> **Studio screen (\`${route}\`) — ${title}**${caption ? `: ${caption}` : ''}`;
      },
    )
    .replace(/<Tabs[^>]*>/g, '')
    .replace(/<\/Tabs>/g, '')
    .replace(/<Tab\s+label="([^"]+)"[^>]*>/g, (_match, label: string) => `\n#### ${label}\n`)
    .replace(/<\/Tab>/g, '');

  const body = `${header}\n\n# ${resolved.frontmatter.title}\n\n${expandedMarkdown.trim()}\n`;

  return new NextResponse(body, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': 'inline',
      'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
    },
  });
}
