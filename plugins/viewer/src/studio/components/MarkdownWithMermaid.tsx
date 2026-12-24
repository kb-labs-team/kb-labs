import { useEffect, useId, useMemo, useState } from 'react';
import { UIAlert, UIMarkdownViewer } from '@kb-labs/sdk/studio';
import { splitMarkdownMermaid } from '../markdown-mermaid.js';
import { sanitizeDiagramSvg } from '../sanitize-svg.js';

type ViewerTranslateFn = (key: string, params?: Record<string, string | number>, fallback?: string) => string;

export async function renderSanitizedMermaid(
  id: string,
  diagramContent: string,
  themeMode: 'dark' | 'light',
): Promise<string> {
  const { default: mermaid } = await import('mermaid');
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: themeMode === 'dark' ? 'dark' : 'default',
  });
  const { svg } = await mermaid.render(id, diagramContent);
  return sanitizeDiagramSvg(svg);
}

function InlineMermaidBlock({
  content,
  mode,
  t,
}: {
  content: string;
  mode: 'dark' | 'light';
  t: ViewerTranslateFn;
}) {
  const reactId = useId();
  const safeId = `viewer-inline-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [svgHtml, setSvgHtml] = useState('');
  const [renderError, setRenderError] = useState<string>();

  useEffect(() => {
    let active = true;
    setSvgHtml('');
    setRenderError(undefined);
    void renderSanitizedMermaid(safeId, content, mode)
      .then((sanitized) => {
        if (active) {
          setSvgHtml(sanitized);
        }
      })
      .catch((reason: unknown) => {
        if (active) {
          setRenderError(
            reason instanceof Error
              ? reason.message
              : t('diagram.renderError', undefined, 'Unable to render diagram.'),
          );
        }
      });
    return () => {
      active = false;
    };
  }, [content, mode, safeId, t]);

  if (renderError) {
    return (
      <div className="kb-viewer-inline-diagram-fallback">
        <UIAlert
          variant="warning"
          showIcon
          message={t('diagram.inlineFallback', undefined, 'Could not render Mermaid diagram; showing source.')}
          description={renderError}
        />
        <pre className="kb-viewer-code-block">{content}</pre>
      </div>
    );
  }

  if (!svgHtml) {
    return <pre className="kb-viewer-code-block">{content}</pre>;
  }

  return (
    <div
      className="kb-viewer-diagram-container kb-viewer-inline-diagram"
      dangerouslySetInnerHTML={{ __html: svgHtml }}
    />
  );
}

export function MarkdownWithMermaid({
  content,
  mode,
  t,
}: {
  content: string;
  mode: 'dark' | 'light';
  t: ViewerTranslateFn;
}) {
  const segments = useMemo(() => splitMarkdownMermaid(content), [content]);

  return (
    <div className="kb-viewer-markdown-wrap">
      {segments.map((segment, index) =>
        segment.kind === 'mermaid' ? (
          <InlineMermaidBlock
            key={`mermaid-${index}`}
            content={segment.content}
            mode={mode}
            t={t}
          />
        ) : (
          <div key={`md-${index}`} className="kb-viewer-md-segment">
            <UIMarkdownViewer content={segment.content} />
          </div>
        ),
      )}
    </div>
  );
}
