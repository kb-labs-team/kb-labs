/**
 * @demoArgs {"content":"# Architecture note\n\nThe **gateway** validates access tokens before routing requests.\n\n- REST API\n- MCP API"}
 */
import * as React from 'react';
import { theme } from 'antd';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { UIBox } from '../primitives/UIBox';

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
  return wrapper.innerHTML;
}

export function sanitizeUIMarkdown(content: string, allowExternalImages = false): string {
  const parser = new Marked({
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
  const parsed = parser.parse(content) as string;
  return sanitizeMarkdownHtml(parsed, allowExternalImages);
}

export function UIMarkdownViewer({
  content,
  className,
  style: customStyle,
  allowExternalImages = false,
}: UIMarkdownViewerProps) {
  const { token } = useToken();

  const css = `
    .kb-md { font-size: ${token.fontSize}px; line-height: 1.6; color: ${token.colorText}; font-family: ${token.fontFamily}; }
    .kb-md > *:first-child { margin-top: 0; }
    .kb-md > *:last-child { margin-bottom: 0; }
    .kb-md h1,.kb-md h2,.kb-md h3,.kb-md h4,.kb-md h5,.kb-md h6 { font-weight:600; line-height:1.3; margin:1.2em 0 0.4em; color:${token.colorTextHeading}; }
    .kb-md h1:first-child,.kb-md h2:first-child,.kb-md h3:first-child { margin-top:0; }
    .kb-md h1 { font-size:1.5em; padding-bottom:0.3em; border-bottom:1px solid ${token.colorBorderSecondary}; }
    .kb-md h2 { font-size:1.25em; padding-bottom:0.2em; border-bottom:1px solid ${token.colorBorderSecondary}; }
    .kb-md h3 { font-size:1.1em; }
    .kb-md h4 { font-size:1em; }
    .kb-md p { margin:0.6em 0; color:inherit; }
    .kb-md a { color:${token.colorPrimary}; text-decoration:none; }
    .kb-md a:hover { text-decoration:underline; }
    .kb-md code { font-family:${token.fontFamilyCode}; font-size:0.875em; background:${token.colorFillTertiary}; color:${token.colorTextSecondary}; padding:0.15em 0.4em; border-radius:${token.borderRadiusSM}px; }
    .kb-md pre { background:${token.colorFillQuaternary}; border:1px solid ${token.colorBorderSecondary}; border-radius:${token.borderRadius}px; padding:12px 16px; overflow-x:auto; margin:0.75em 0; }
    .kb-md pre code { background:none; padding:0; font-size:0.85em; color:${token.colorText}; }
    .kb-md ul,.kb-md ol { padding-left:1.5em; margin:0.6em 0; }
    .kb-md ul { list-style: disc; }
    .kb-md ol { list-style: decimal; }
    .kb-md ul ul { list-style: circle; }
    .kb-md ol ol, .kb-md ul ol { list-style: decimal; }
    .kb-md li { margin:0.2em 0; list-style: inherit; }
    .kb-md li::marker { color:${token.colorTextTertiary}; }
    .kb-md blockquote { margin:0.75em 0; padding:0.4em 1em; border-left:4px solid ${token.colorPrimaryBorder}; background:${token.colorFillQuaternary}; color:${token.colorTextSecondary}; border-radius:0 ${token.borderRadiusSM}px ${token.borderRadiusSM}px 0; }
    .kb-md blockquote p { margin:0; }
    .kb-md hr { border:none; border-top:1px solid ${token.colorBorderSecondary}; margin:1.2em 0; }
    .kb-md table { width:100%; border-collapse:collapse; margin:0.75em 0; font-size:0.9em; }
    .kb-md th,.kb-md td { border:1px solid ${token.colorBorderSecondary}; padding:6px 10px; text-align:left; }
    .kb-md th { background:${token.colorFillTertiary}; font-weight:600; }
    .kb-md tr:nth-child(even) td { background:${token.colorFillQuaternary}; }
    .kb-md img { max-width:100%; border-radius:${token.borderRadius}px; }
  `;

  const html = sanitizeUIMarkdown(content, allowExternalImages);

  return (
    <UIBox className={className} style={{ padding: token.padding, ...customStyle }}>
      <style>{css}</style>
      <div
        className="kb-md"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </UIBox>
  );
}
