/**
 * UIErrorState component - Error state display
 *
 * Supports both centered full-region errors and flat diagnostic panels
 * carrying structured ADR-0049 error fields (`code`, `hint`, `correlationId`).
 * NO hardcoded colors, uses Studio CSS tokens and Ant Design theme.
 * @demoArgs {"title":"Could not load services","description":"The service endpoint did not respond.","details":"Request timed out after 10 seconds.","showRetry":true,"retryText":"Try again"}
 */

import * as React from 'react';
import { theme } from 'antd';
import { UIBox } from '../primitives/UIBox';
import { UIText } from '../primitives/UIText';
import { UIFlex } from '../primitives/UIFlex';
import { UIButton } from '../core/UIButton';
import { spacing } from '@kb-labs/studio-ui-core';
import { useUIKitLocale } from '../i18n/locale-context';
import styles from './UIErrorState.module.css';

const { useToken } = theme;

export type UIErrorStateLayout = 'centered' | 'panel';

export interface UIErrorStateProps {
  /** Layout presentation: centered placeholder or left-aligned diagnostic panel */
  layout?: UIErrorStateLayout;
  /** Error icon */
  icon?: React.ReactNode;
  /** Error title */
  title?: string;
  /** Error description */
  description?: string;
  /** Actionable recovery hint */
  hint?: string;
  /** Typed ADR-0049 error code */
  code?: string;
  /** Correlation identifier for diagnostics */
  correlationId?: string;
  /** Error details (technical message) */
  details?: string;
  /** Show retry button */
  showRetry?: boolean;
  /** Retry button text */
  retryText?: string;
  /** Retry handler */
  onRetry?: () => void;
  /** Custom primary action (instead of retry) */
  action?: React.ReactNode;
  /** Optional secondary action rendered alongside retry/action in panel layout */
  secondaryAction?: React.ReactNode;
  /** Additional CSS class */
  className?: string;
  /** Additional styles */
  style?: React.CSSProperties;
}

export function UIErrorState({
  layout = 'centered',
  icon,
  title,
  description,
  hint,
  code,
  correlationId,
  details,
  showRetry = false,
  retryText,
  onRetry,
  action,
  secondaryAction,
  className,
  style: customStyle,
}: UIErrorStateProps) {
  const { token } = useToken();
  const { messages } = useUIKitLocale();
  const resolvedTitle = title ?? messages.errorState.title;
  const resolvedRetry = retryText ?? messages.errorState.retry;

  if (layout === 'panel') {
    const primaryAction = action || (showRetry ? (
      <UIButton variant="primary" onClick={onRetry}>
        {resolvedRetry}
      </UIButton>
    ) : null);

    return (
      <section
        className={[styles.panel, className].filter(Boolean).join(' ')}
        style={customStyle}
        role="alert"
      >
        <div className={styles.panelHead}>
          {icon && <span className={styles.panelIcon} aria-hidden="true">{icon}</span>}
          <h2 className={styles.panelTitle}>{resolvedTitle}</h2>
        </div>
        {description && <p className={styles.panelMessage}>{description}</p>}
        {hint && <p className={styles.panelHint}>{hint}</p>}
        {details && <pre className={styles.panelDetails}>{details}</pre>}
        {(code || correlationId) && (
          <div className={styles.panelMeta}>
            {code && <span>{`${messages.errorState.codeLabel}: ${code}`}</span>}
            {correlationId && <span>{`${messages.errorState.correlationIdLabel}: ${correlationId}`}</span>}
          </div>
        )}
        {(primaryAction || secondaryAction) && (
          <div className={styles.panelActions}>
            {primaryAction}
            {secondaryAction}
          </div>
        )}
      </section>
    );
  }

  const style: React.CSSProperties = {
    padding: spacing[8],
    textAlign: 'center',
    ...customStyle,
  };

  return (
    <UIBox className={className} style={style}>
      <UIFlex direction="column" align="center" gap={3}>
        {icon && (
          <UIBox style={{ fontSize: '48px', color: token.colorError }}>
            {icon}
          </UIBox>
        )}

        <UIText size="lg" weight="semibold" color="error">
          {resolvedTitle}
        </UIText>

        {description && (
          <UIText size="base" color="secondary">
            {description}
          </UIText>
        )}

        {hint && (
          <UIText size="sm" color="secondary">
            {hint}
          </UIText>
        )}

        {details && (
          <UIBox
            p={3}
            style={{
              backgroundColor: token.colorErrorBg,
              borderRadius: token.borderRadius,
              maxWidth: '600px',
              width: '100%',
            }}
          >
            <UIText size="sm" as="pre" style={{ margin: 0, textAlign: 'left', whiteSpace: 'pre-wrap' }}>
              {details}
            </UIText>
          </UIBox>
        )}

        {(code || correlationId) && (
          <div className={styles.panelMeta}>
            {code && <span>{`${messages.errorState.codeLabel}: ${code}`}</span>}
            {correlationId && <span>{`${messages.errorState.correlationIdLabel}: ${correlationId}`}</span>}
          </div>
        )}

        {(showRetry || action || secondaryAction) && (
          <UIBox mt={2}>
            <div className={styles.panelActions}>
              {action || (showRetry && (
                <UIButton variant="primary" onClick={onRetry}>
                  {resolvedRetry}
                </UIButton>
              ))}
              {secondaryAction}
            </div>
          </UIBox>
        )}
      </UIFlex>
    </UIBox>
  );
}
