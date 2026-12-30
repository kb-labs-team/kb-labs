/**
 * UIJsonViewer component - JSON content viewer
 *
 * Displays JSON data with syntax highlighting and collapsible nodes.
 * NO hardcoded colors, uses Ant Design theme.
 * @demoArgs {"data":{"service":"gateway","status":"healthy","replicas":3},"collapsed":false,"indent":2,"showLineNumbers":true}
 */

import * as React from 'react';
import { theme } from 'antd';
import { UIBox } from '../primitives/UIBox';

const { useToken } = theme;

export interface UIJsonViewerProps {
  /** JSON data to display */
  data: any;
  /** Collapsed by default */
  collapsed?: boolean;
  /** Indentation size */
  indent?: number;
  /** Show line numbers */
  showLineNumbers?: boolean;
  /** Wrap long lines within the viewer. */
  wrapLines?: boolean;
  /** Additional CSS class */
  className?: string;
  /** Additional styles */
  style?: React.CSSProperties;
}

/**
 * UIJsonViewer - JSON content viewer
 *
 * Note: This is a basic implementation. For production use, consider:
 * - react-json-view for interactive JSON viewer
 * - @uiw/react-json-view for modern alternative
 *
 * @example
 * ```tsx
 * <UIJsonViewer data={jsonData} />
 *
 * <UIJsonViewer
 *   data={{ name: "John", age: 30, active: true }}
 *   collapsed={false}
 *   showLineNumbers
 * />
 *
 * <UIJsonViewer
 *   data={apiResponse}
 *   indent={4}
 * />
 * ```
 */
export function UIJsonViewer({
  data,
  collapsed: _collapsed = false,
  indent = 2,
  showLineNumbers = false,
  wrapLines = false,
  className,
  style: customStyle,
}: UIJsonViewerProps) {
  const { token } = useToken();

  // TODO: Implement collapse/expand functionality
  // const [isCollapsed, setIsCollapsed] = React.useState(_collapsed);

  const jsonString = React.useMemo(() => {
    try {
      return JSON.stringify(data, null, indent);
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : 'Invalid JSON'}`;
    }
  }, [data, indent]);

  const lines = jsonString.split('\n');

  const style: React.CSSProperties = {
    backgroundColor: token.colorBgContainer,
    borderRadius: token.borderRadius,
    border: `1px solid ${token.colorBorder}`,
    overflow: 'auto',
    minWidth: 0,
    maxWidth: '100%',
    maxHeight: '600px',
    ...customStyle,
  };

  const codeStyle: React.CSSProperties = {
    display: 'block',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '13px',
    lineHeight: '1.6',
    padding: token.padding,
    margin: 0,
    whiteSpace: wrapLines ? 'pre-wrap' : 'pre',
    ...(wrapLines ? { overflowWrap: 'anywhere' } : {}),
    color: token.colorText,
  };

  const lineNumberStyle: React.CSSProperties = {
    display: 'inline-block',
    width: '40px',
    color: token.colorTextSecondary,
    userSelect: 'none',
    textAlign: 'right',
    marginRight: token.marginSM,
  };

  return (
    <UIBox className={className} style={style}>
      <pre style={codeStyle}>
        {showLineNumbers
          ? lines.map((line, index) => (
              <div key={index}>
                <span style={lineNumberStyle}>{index + 1}</span>
                <span>{renderJsonLineTokens(line, token)}</span>
              </div>
            ))
          : lines.map((line, index) => (
              <React.Fragment key={index}>
                {index > 0 ? '\n' : null}
                {renderJsonLineTokens(line, token)}
              </React.Fragment>
            ))}
      </pre>
    </UIBox>
  );
}

type JsonViewerTokenPalette = ReturnType<typeof useToken>['token'];

const JSON_TOKEN_PATTERN =
  /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:true|false|null)\b/g;

/**
 * Pure React JSON syntax highlighter — never uses dangerouslySetInnerHTML.
 */
function renderJsonLineTokens(line: string, token: JsonViewerTokenPalette): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  JSON_TOKEN_PATTERN.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = JSON_TOKEN_PATTERN.exec(line)) !== null) {
    const start = match.index;
    const text = match[0];
    if (start > lastIndex) {
      nodes.push(line.slice(lastIndex, start));
    }

    let color: string;
    if (text.startsWith('"')) {
      const rest = line.slice(start + text.length);
      color = /^\s*:/.test(rest) ? token.colorPrimary : token.colorSuccess;
    } else if (text === 'true' || text === 'false') {
      color = token.colorInfo;
    } else if (text === 'null') {
      color = token.colorTextSecondary;
    } else {
      color = token.colorWarning;
    }

    nodes.push(
      <span key={`${start}-${text.length}`} style={{ color }}>
        {text}
      </span>,
    );
    lastIndex = start + text.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }

  return nodes;
}
