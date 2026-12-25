/**
 * UICopyButton — one-click copy with unified visual and accessible feedback.
 *
 * Supports all UIButton variants (`primary`, `default`, `dashed`, `text`, `link`)
 * as well as both labeled and icon-only modes. Shows a checkmark + "Copied" /
 * "Скопировано" after copying and automatically reverts after `resetDelayMs`.
 * @demoArgs {"value":"pnpm kb gateway status","label":"Copy command"}
 */

import * as React from 'react';
import clsx from 'clsx';
import { UIButton, type UIButtonProps } from './UIButton';
import { UIIcon } from './UIIcon';
import { UITooltip } from '../overlay/UITooltip';
import { useUIKitLocale } from '../i18n/locale-context';
import styles from './UICopyButton.module.css';

type CopyStatus = 'idle' | 'copied' | 'failed';

export interface UICopyButtonProps
  extends Omit<UIButtonProps, 'onClick' | 'icon' | 'children' | 'value'> {
  /** Text (or lazy getter) to write to clipboard. */
  value: string | (() => string);
  /** Visible button label when idle. Omit for compact icon-only mode. */
  label?: React.ReactNode;
  /** Label / tooltip shown temporarily after copying (defaults to localized "Copied" / "Скопировано"). */
  copiedLabel?: React.ReactNode;
  /** Label / tooltip shown temporarily if copying fails. */
  failedLabel?: React.ReactNode;
  /** Show hover tooltip on icon-only buttons (default: true when `label` is omitted). */
  tooltip?: boolean | React.ReactNode;
  /** Milliseconds before reverting back to idle state (default: 1800). */
  resetDelayMs?: number;
  /** Optional callback fired after clipboard write succeeds. */
  onCopied?: (copiedValue: string) => void;
  /** Optional callback fired if clipboard write fails. */
  onCopyError?: (error: unknown) => void;
}

function fallbackCopyText(text: string): void {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
  document.body.removeChild(textarea);
  if (!ok) {
    throw new Error('Copy command failed');
  }
}

export function UICopyButton({
  value,
  variant = 'text',
  size = 'small',
  label,
  copiedLabel,
  failedLabel,
  tooltip,
  resetDelayMs = 1800,
  onCopied,
  onCopyError,
  className,
  style,
  'aria-label': ariaLabel,
  ...rest
}: UICopyButtonProps) {
  const { messages } = useUIKitLocale();
  const [status, setStatus] = React.useState<CopyStatus>('idle');
  const timerRef = React.useRef<number | undefined>(undefined);

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const scheduleReset = React.useCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setStatus('idle');
      timerRef.current = undefined;
    }, resetDelayMs);
  }, [resetDelayMs]);

  const handleCopy = (e: React.MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    const text = typeof value === 'function' ? value() : value;

    const finishSuccess = () => {
      setStatus('copied');
      scheduleReset();
      onCopied?.(text);
    };

    const finishError = (error: unknown) => {
      setStatus('failed');
      scheduleReset();
      onCopyError?.(error);
    };

    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      void navigator.clipboard.writeText(text).then(finishSuccess, (err) => {
        try {
          fallbackCopyText(text);
          finishSuccess();
        } catch {
          finishError(err);
        }
      });
      return;
    }

    try {
      fallbackCopyText(text);
      finishSuccess();
    } catch (err) {
      finishError(err);
    }
  };

  const hasLabel = label !== undefined && label !== null && label !== '';
  const resolvedCopiedText = copiedLabel ?? messages.copy.copied;
  const resolvedFailedText = failedLabel ?? messages.copy.failed;

  const visibleLabel = hasLabel
    ? (status === 'copied' ? resolvedCopiedText : status === 'failed' ? resolvedFailedText : label)
    : undefined;

  const iconClassName = clsx(
    styles.icon,
    status === 'copied' && (variant === 'primary' ? styles.copiedInverse : styles.copied),
    status === 'failed' && styles.failed,
  );

  const iconName = status === 'copied'
    ? 'CheckOutlined'
    : status === 'failed'
      ? 'CloseOutlined'
      : 'CopyOutlined';

  const isOutlined = variant === 'default' || variant === 'dashed';
  const buttonClassName = clsx(
    isOutlined && status === 'copied' && styles.buttonCopied,
    isOutlined && status === 'failed' && styles.buttonFailed,
    className,
  );

  const computedAriaLabel = hasLabel && !ariaLabel
    ? undefined
    : status === 'copied'
      ? (typeof resolvedCopiedText === 'string' ? resolvedCopiedText : messages.copy.copied)
      : status === 'failed'
        ? (typeof resolvedFailedText === 'string' ? resolvedFailedText : messages.copy.failed)
        : (ariaLabel ?? (typeof tooltip === 'string' ? tooltip : messages.copy.label));

  const button = (
    <UIButton
      variant={variant}
      size={size}
      className={buttonClassName || undefined}
      aria-label={computedAriaLabel}
      data-copy-state={status}
      icon={(
        <span key={status} className={iconClassName}>
          <UIIcon name={iconName} />
        </span>
      )}
      onClick={handleCopy}
      style={style}
      {...rest}
    >
      {visibleLabel}
    </UIButton>
  );

  const showTooltip = tooltip !== false && (!hasLabel || Boolean(tooltip));
  if (!showTooltip) {
    return button;
  }

  const idleTooltip = typeof tooltip === 'string' || React.isValidElement(tooltip)
    ? tooltip
    : (ariaLabel ?? messages.copy.label);
  const tooltipTitle = status === 'copied'
    ? resolvedCopiedText
    : status === 'failed'
      ? resolvedFailedText
      : idleTooltip;

  return (
    <UITooltip title={tooltipTitle}>
      {button}
    </UITooltip>
  );
}
