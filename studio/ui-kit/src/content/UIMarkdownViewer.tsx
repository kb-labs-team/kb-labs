/**
 * @demoArgs {"content":"# Architecture note\n\nThe **gateway** validates access tokens before routing requests.\n\n- REST API\n- MCP API"}
 */
import * as React from 'react';
import { theme } from 'antd';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import clsx from 'clsx';
import { UIBox } from '../primitives/UIBox';
import styles from './UIMarkdownViewer.module.css';

const { useToken } = theme;

export interface UIMarkdownViewerProps {
  content: string;
  className?: string;
  style?: React.CSSProperties;
  /** Allow rendering external http(s) images inline (disabled by default to prevent zero-click exfiltration). */
  allowExternalImages?: boolean;
}

const FORBIDDEN_MARKDOWN_TAGS = [
  'svg',
  'math',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'style',
  'video',
  'audio',
  'source',
  'track',
  'picture',
];
const FORBIDDEN_MARKDOWN_ATTRS = ['style', 'srcset', 'poster', 'ping', 'background'];

function isSameOriginImageSrc(src: string): boolean {
  const trimmed = src.trim();
  return trimmed.startsWith('/') && !trimmed.startsWith('//') && !/[\u0000-\u0020\u007f\\]/.test(trimmed);
}

function isHttpUrl(src: string): boolean {
  const trimmed = src.trim();
  return /^https?:\/\//i.test(trimmed);
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function createMarkdownParser(allowExternalImages: boolean): Marked {
  return new Marked({
    renderer: {
      image({ href, title, text }: { href: string; title?: string | null; text: string }): string {
        const src = href ?? '';
        const alt = text ?? '';
        if (isSameOriginImageSrc(src)) {
          const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
          return `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}"${titleAttr} referrerpolicy="no-referrer" />`;
        }
        if (allowExternalImages && isHttpUrl(src)) {
          const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
          return `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}"${titleAttr} referrerpolicy="no-referrer" />`;
        }
        if (isHttpUrl(src)) {
          const label = alt ? `[Image: ${alt}]` : `[Image: ${src.trim()}]`;
          return `<a href="${escapeAttr(src.trim())}" target="_blank" rel="noopener noreferrer">${escapeAttr(label)}</a>`;
        }
        return escapeAttr(alt ? `[Image: ${alt}]` : '[Image]');
      },
    },
  });
}

const DEFAULT_PARSER = createMarkdownParser(false);
const EXTERNAL_IMAGES_PARSER = createMarkdownParser(true);

function sanitizeMarkdownHtml(rawHtml: string, allowExternalImages: boolean): string {
  const wrapper = DOMPurify.sanitize(rawHtml, {
    FORBID_TAGS: FORBIDDEN_MARKDOWN_TAGS,
    FORBID_ATTR: FORBIDDEN_MARKDOWN_ATTRS,
    RETURN_DOM: true,
  });
  const images = Array.from(wrapper.querySelectorAll('img'));
  for (const img of images) {
    const src = img.getAttribute('src') ?? '';
    const alt = img.getAttribute('alt') ?? '';
    if (isSameOriginImageSrc(src)) {
      img.setAttribute('referrerpolicy', 'no-referrer');
      continue;
    }
    if (allowExternalImages && isHttpUrl(src)) {
      img.setAttribute('referrerpolicy', 'no-referrer');
      continue;
    }
    if (isHttpUrl(src)) {
      const link = wrapper.ownerDocument.createElement('a');
      link.setAttribute('href', src.trim());
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      link.textContent = alt ? `[Image: ${alt}]` : `[Image: ${src.trim()}]`;
      img.replaceWith(link);
    } else {
      const text = wrapper.ownerDocument.createTextNode(alt ? `[Image: ${alt}]` : '[Image]');
      img.replaceWith(text);
    }
  }
  const tables = Array.from(wrapper.querySelectorAll('table'));
  for (const table of tables) {
    if (table.parentElement?.classList.contains('kb-md-table-wrap')) {
      continue;
    }
    const tableWrap = wrapper.ownerDocument.createElement('div');
    tableWrap.className = 'kb-md-table-wrap';
    table.replaceWith(tableWrap);
    tableWrap.appendChild(table);
  }
  return wrapper.innerHTML;
}

export function sanitizeUIMarkdown(content: string, allowExternalImages = false): string {
  const parser = allowExternalImages ? EXTERNAL_IMAGES_PARSER : DEFAULT_PARSER;
  const parsed = parser.parse(content) as string;
  return sanitizeMarkdownHtml(parsed, allowExternalImages);
}

export const UIMarkdownViewer = React.memo(function UIMarkdownViewer({
  content,
  className,
  style: customStyle,
  allowExternalImages = false,
}: UIMarkdownViewerProps) {
  const { token } = useToken();
  const html = React.useMemo(
    () => sanitizeUIMarkdown(content, allowExternalImages),
    [content, allowExternalImages],
  );

  return (
    <UIBox className={className} style={{ padding: token.padding, minWidth: 0, maxWidth: '100%', ...customStyle }}>
      <div
        className={clsx('kb-md', styles.md)}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </UIBox>
  );
});
