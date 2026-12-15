/**
 * UIDiffViewer — renders unified git diff with line highlighting.
 * Uses design tokens for theming (light/dark compatible).
 * @demoArgs {"diff":"- const enabled = false;\n+ const enabled = true;","showLineNumbers":true,"maxHeight":320}
 */

import { theme } from 'antd';
import { UITypographyText } from '../primitives';

export interface UIDiffViewerProps {
  /** Raw diff string (git diff output) */
  diff: string;
  /** Show line numbers (default: true) */
  showLineNumbers?: boolean;
  /** Max height in pixels (default: 500) */
  maxHeight?: number;
  /** Custom className */
  className?: string;
  /** Custom style */
  style?: React.CSSProperties;
}

type LineType = 'add' | 'remove' | 'context' | 'header';

function getLineType(line: string): LineType {
  if (line.startsWith('@@')) { return 'header'; }
  if (line.startsWith('+')) { return 'add'; }
  if (line.startsWith('-')) { return 'remove'; }
  return 'context';
}

export function UIDiffViewer({
  diff,
  showLineNumbers = true,
  maxHeight = 500,
  className,
  style,
}: UIDiffViewerProps) {
  const { token } = theme.useToken();
  const lineStyles: Record<LineType, { bg: string; border: string; color: string }> = {
    add: { bg: token.colorSuccessBg, border: token.colorSuccessBorder, color: token.colorSuccessText },
    remove: { bg: token.colorErrorBg, border: token.colorErrorBorder, color: token.colorErrorText },
    header: { bg: token.colorFillTertiary, border: 'transparent', color: token.colorTextSecondary },
    context: { bg: 'transparent', border: 'transparent', color: token.colorText },
  };
  if (!diff || diff.trim() === '') {
    return (
      <div style={{ padding: 16, textAlign: 'center' }}>
        <UITypographyText type="secondary">No changes to display</UITypographyText>
      </div>
    );
  }

  const lines = diff.split('\n');

  return (
    <div
      className={className}
      style={{
        background: token.colorBgContainer,
        border: `1px solid ${token.colorBorderSecondary}`,
        borderRadius: 6,
        fontFamily: token.fontFamilyCode,
        fontSize: 13,
        lineHeight: 1.5,
        maxHeight,
        overflow: 'auto',
        ...style,
      }}
    >
      {lines.map((line, i) => {
        const type = getLineType(line);
        const s = lineStyles[type];
        const hasLeftBorder = type === 'add' || type === 'remove';

        return (
          <div
            key={i}
            style={{
              display: 'flex',
              background: s.bg,
              borderLeft: hasLeftBorder ? `3px solid ${s.border}` : 'none',
              paddingLeft: hasLeftBorder ? 8 : 11,
            }}
          >
            {showLineNumbers && (
              <span
                style={{
                  minWidth: 44,
                  textAlign: 'right',
                  paddingRight: 12,
                  userSelect: 'none',
                  color: token.colorTextSecondary,
                  fontSize: 12,
                }}
              >
                {i + 1}
              </span>
            )}
            <pre style={{ margin: 0, padding: 0, color: s.color, whiteSpace: 'pre', flex: 1 }}>
              {line}
            </pre>
          </div>
        );
      })}
    </div>
  );
}
