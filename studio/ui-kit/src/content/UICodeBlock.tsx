/**
 * UICodeBlock — standardized monospace code/log block with header, copy button,
 * and optional line-wrap toggle.
 * @demoArgs {"title":"Install","language":"bash","code":"pnpm kb plugins add @kb-labs/github"}
 */

import * as React from 'react';
import clsx from 'clsx';
import { UIButton } from '../core/UIButton';
import { UICopyButton } from '../core/UICopyButton';
import { useUIKitLocale } from '../i18n/locale-context';
import styles from './UICodeBlock.module.css';

export interface UICodeBlockProps {
  code: string;
  title?: string;
  language?: string;
  wrappable?: boolean;
  defaultWrap?: boolean;
  copyable?: boolean;
  maxHeight?: number | string;
  className?: string;
}

export function UICodeBlock({
  code,
  title,
  language,
  wrappable = true,
  defaultWrap = false,
  copyable = true,
  maxHeight,
  className,
}: UICodeBlockProps) {
  const { messages } = useUIKitLocale();
  const [wrapped, setWrapped] = React.useState(defaultWrap);
  const showHeader = Boolean(title || language || wrappable || copyable);

  return (
    <div className={clsx(styles.root, className)}>
      {showHeader && (
        <div className={styles.header}>
          <div className={styles.meta}>
            {title && <span className={styles.title}>{title}</span>}
            {language && <span className={styles.language}>{language}</span>}
          </div>
          <div className={styles.actions}>
            {wrappable && (
              <UIButton
                variant="text"
                size="small"
                onClick={() => setWrapped((prev) => !prev)}
                aria-pressed={wrapped}
              >
                <span className={styles.toggleLabelStack}>
                  <span className={wrapped ? styles.toggleLabelHidden : undefined} aria-hidden={wrapped}>
                    {messages.codeBlock.wrap}
                  </span>
                  <span className={!wrapped ? styles.toggleLabelHidden : undefined} aria-hidden={!wrapped}>
                    {messages.codeBlock.unwrap}
                  </span>
                </span>
              </UIButton>
            )}
            {copyable && <UICopyButton value={code} aria-label={messages.codeBlock.copyAria} />}
          </div>
        </div>
      )}
      <pre
        className={clsx(styles.pre, wrapped && styles.wrapped)}
        style={maxHeight !== undefined ? { maxHeight } : undefined}
      >
        <code className={styles.code}>{code}</code>
      </pre>
    </div>
  );
}
