import { UISkeletonDetail, UIAlert, UICard, UIEmptyState, UIMarkdownViewer } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';

export interface PluginMarkdownHeaderContext {
  title?: string;
  id?: string;
}

export interface PluginMarkdownContentProps {
  content: string | null;
  loading: boolean;
  error: string | null;
  emptyText?: string;
  plain?: boolean;
  stripHeader?: PluginMarkdownHeaderContext;
}

const STANDALONE_EXTERNAL_IMAGE_RE = /^!\[[^\]]*\]\(\s*https?:\/\/[^)\s]+(?:\s+"[^"]*")?\s*\)$/i;
const LINKED_EXTERNAL_IMAGE_RE = /^\[!\[[^\]]*\]\(\s*https?:\/\/[^)\s]+(?:\s+"[^"]*")?\s*\)\]\(\s*[^)\s]+(?:\s+"[^"]*")?\s*\)$/i;

function isBadgeOnlyLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) {
    return false;
  }
  const tokens = trimmed.match(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)|!\[[^\]]*\]\([^)]*\)/g);
  if (!tokens || tokens.length === 0) {
    return false;
  }
  const remainder = trimmed
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)|!\[[^\]]*\]\([^)]*\)/g, '')
    .trim();
  if (remainder.length > 0) {
    return false;
  }
  return tokens.every((token) =>
    LINKED_EXTERNAL_IMAGE_RE.test(token.trim()) || STANDALONE_EXTERNAL_IMAGE_RE.test(token.trim()),
  );
}

/**
 * Cleans plugin README markdown for editorial display inside Studio detail pages:
 * - Drops a duplicate leading H1 when it repeats the package name or ID.
 * - Drops standalone external image badge rows (e.g. shields.io badges) that would
 *   otherwise degrade into `[Image: license] [Image: platform]` text links.
 */
export function cleanPluginReadme(content: string, context?: PluginMarkdownHeaderContext): string {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const candidates = new Set(
    [context?.title, context?.id]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim().toLowerCase()),
  );

  // Strip duplicate leading H1 (allowing leading blank lines)
  let firstContentIdx = 0;
  while (firstContentIdx < lines.length && lines[firstContentIdx]!.trim() === '') {
    firstContentIdx += 1;
  }
  if (firstContentIdx < lines.length && candidates.size > 0) {
    const h1Match = /^#\s+(.+?)\s*#*$/.exec(lines[firstContentIdx]!.trim());
    if (h1Match && candidates.has(h1Match[1]!.trim().toLowerCase())) {
      lines.splice(firstContentIdx, 1);
    }
  }

  // Strip standalone external badge-only lines outside fenced code blocks
  let inFence = false;
  const filtered: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      filtered.push(line);
      continue;
    }
    if (!inFence && isBadgeOnlyLine(line)) {
      continue;
    }
    filtered.push(line);
  }

  return filtered
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function PluginMarkdownContent({
  content,
  loading,
  error,
  emptyText,
  plain = false,
  stripHeader,
}: PluginMarkdownContentProps) {
  const { t } = useLocale();
  const resolvedEmptyText = emptyText ?? t('plugins.detail.noContent', undefined, 'No content available');
  if (loading) {
    return (
      <UISkeletonDetail variant="document" />
    );
  }
  if (error) {
    return <UIAlert variant="error" message={t('plugins.detail.failedToLoadContent', undefined, 'Failed to load content')} description={error} showIcon />;
  }
  if (content === null) {
    return <UIEmptyState description={resolvedEmptyText} />;
  }
  const renderedContent = stripHeader ? cleanPluginReadme(content, stripHeader) : content;
  if (!renderedContent.trim()) {
    return <UIEmptyState description={resolvedEmptyText} />;
  }
  if (plain) return <UIMarkdownViewer content={renderedContent} style={{ padding: 0 }} />;
  return (
    <UICard>
      <UIMarkdownViewer content={renderedContent} />
    </UICard>
  );
}
