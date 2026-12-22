/**
 * UICopyButton — one-click copy with built-in visual feedback.
 *
 * Shows a checkmark for 1.5s after copying, no toast required.
 * Accepts `value` to copy and optional `label` for accessibility.
 * @demoArgs {"value":"pnpm kb gateway status","label":"Copy command"}
 */

import * as React from 'react';
import clsx from 'clsx';
import { UIButton } from './UIButton';
import { UIIcon } from './UIIcon';
import type { UIButtonProps } from './UIButton';
import { useUIKitLocale } from '../i18n/locale-context';
import styles from './UICopyButton.module.css';

export interface UICopyButtonProps
  extends Omit<UIButtonProps, 'onClick' | 'icon' | 'children' | 'variant'> {
  /** Text to copy */
  value: string;
  /** Show label next to icon */
  label?: string;
}

export function UICopyButton({ value, size = 'small', label, style, 'aria-label': ariaLabel, ...rest }: UICopyButtonProps) {
  const { messages } = useUIKitLocale();
  const [copied, setCopied] = React.useState(false);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <UIButton
      variant="text"
      size={size}
      aria-label={ariaLabel ?? (copied ? messages.copy.copied : (label || messages.copy.label))}
      icon={
        <span key={copied ? 'check' : 'copy'} className={clsx(styles.icon, copied && styles.copied)}>
          <UIIcon name={copied ? 'CheckOutlined' : 'CopyOutlined'} />
        </span>
      }
      onClick={handleCopy}
      style={style}
      {...rest}
    >
      {label}
    </UIButton>
  );
}
