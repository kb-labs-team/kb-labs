/** @module @kb-labs/studio-app/components/widget-error-boundary */

import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIButton, UICopyButton, UIIcon, UITypographyText, UITag } from '@kb-labs/studio-ui-kit';
import { normalizeStudioFailure, recordStudioFailure, type StudioFailure } from '@kb-labs/studio-federation';
import { trackWidgetEvent } from '../utils/analytics';
import styles from './widget-error-boundary.module.css';

export interface WidgetErrorBoundaryProps {
  widgetId?: string;
  pluginId?: string;
  children: React.ReactNode;
}

interface State {
  hasError: boolean;
  failure: StudioFailure | null;
}

function WidgetErrorFallback({
  pluginId,
  widgetId,
  failure,
  onRetry,
}: {
  pluginId?: string;
  widgetId?: string;
  failure: StudioFailure;
  onRetry: () => void;
}) {
  const { t } = useLocale();
  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <UIIcon name="alert-triangle" size="sm" color="error" className={styles.icon} />
        <UITypographyText strong className={styles.title}>
          {t('error.widgetFailed', undefined, 'Widget failed')}
        </UITypographyText>
      </div>
      {(pluginId || widgetId) && (
        <UITypographyText type="secondary" className={styles.location}>
          {[pluginId, widgetId].filter(Boolean).join(' › ')}
        </UITypographyText>
      )}
      <UITypographyText type="secondary" className={styles.message}>{failure.message}</UITypographyText>
      <UITypographyText type="secondary" className={styles.hint}>{failure.hint}</UITypographyText>
      <div className={styles.actions}>
        <UIButton size="small" icon={<UIIcon name="rotate-ccw" size="xs" />} onClick={onRetry}>
          {t('common.retry', undefined, 'Retry')}
        </UIButton>
        <UICopyButton
          variant="default"
          size="small"
          value={`${failure.code}\n${failure.correlationId}`}
          label={t('common.copyDiagnostics', undefined, 'Copy diagnostics')}
        />
      </div>
      <div className={styles.metaRow}>
        <UITag variant="error" className={styles.codeTag}>{failure.code}</UITag>
        <UITypographyText type="secondary" className={styles.correlation}>
          {t('error.correlationId', undefined, 'Correlation ID')}: {failure.correlationId}
        </UITypographyText>
      </div>
    </div>
  );
}

export class WidgetErrorBoundary extends React.Component<WidgetErrorBoundaryProps, State> {
  constructor(props: WidgetErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, failure: null };
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, failure: normalizeStudioFailure(error) };
  }

  override componentDidCatch(_error: Error, _errorInfo: React.ErrorInfo): void {
    const { failure } = this.state;
    if (!failure) {
      return;
    }
    if (this.props.widgetId && this.props.pluginId) {
      trackWidgetEvent('error', {
        widgetId: this.props.widgetId,
        pluginId: this.props.pluginId,
        code: failure.code,
      });
    }
    recordStudioFailure('Studio widget failed', failure);
  }

  resetError = (): void => {
    this.setState({ hasError: false, failure: null });
  };

  override render(): React.ReactNode {
    const { hasError, failure } = this.state;
    if (!hasError || !failure) {
      return this.props.children;
    }

    return (
      <WidgetErrorFallback
        pluginId={this.props.pluginId}
        widgetId={this.props.widgetId}
        failure={failure}
        onRetry={this.resetError}
      />
    );
  }
}
