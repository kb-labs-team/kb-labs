import * as React from 'react';
import { theme } from 'antd';
import { UIText } from '../primitives/UIText';
import { UIFlex } from '../primitives/UIFlex';
import { UICard } from '../core/UICard';
import { UIIcon } from '../core/UIIcon';
import type { UICompatibleSize } from '../core/UISize';
import { UITooltip } from '../overlay/UITooltip';
import { useUIKitLocale } from '../i18n/locale-context';

const { useToken } = theme;

const SR_ONLY_STYLE: React.CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
};

export interface UIMetricCardProps {
  label: string;
  value: string | number;
  icon?: React.ReactNode;
  status?: 'default' | 'info' | 'success' | 'warning' | 'error';
  trend?: 'up' | 'down' | 'neutral';
  delta?: number;
  unit?: string;
  size?: UICompatibleSize;
  showDelta?: boolean;
  loading?: boolean;
}

export function UIMetricCard({
  label, value, icon, status = 'default', trend = 'neutral', delta, unit,
  size = 'default', showDelta = true, loading = false,
}: UIMetricCardProps) {
  const { token } = useToken();
  const { messages } = useUIKitLocale();
  const iconColor = {
    default: token.colorTextSecondary, info: token.colorInfo, success: token.colorSuccess,
    warning: token.colorWarning, error: token.colorError,
  }[status];
  const trendIcon = trend === 'up'
    ? <UIIcon name="arrow-up" size="xs" />
    : trend === 'down'
      ? <UIIcon name="arrow-down" size="xs" />
      : null;
  const trendLabel = trend === 'up'
    ? messages.metricCard.trendUp
    : trend === 'down'
      ? messages.metricCard.trendDown
      : delta !== undefined && delta >= 0
        ? messages.metricCard.trendUp
        : messages.metricCard.trendDown;

  return (
    <UICard size={size} loading={loading} style={{ height: '100%' }}>
      <UIFlex align="center" gap={2}>
        {icon && <span style={{ display: 'inline-flex', color: iconColor }}>{icon}</span>}
        <UIText size="xs" color="secondary" as="div">{label}</UIText>
      </UIFlex>
      <UIFlex align="baseline" gap={2} style={{ marginTop: 4, overflow: 'hidden' }}>
        <UITooltip title={String(value)} onlyWhenTruncated mouseEnterDelay={0.6}>
          <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
            <UIText size="xl" weight="medium" as="span" style={{ fontVariantNumeric: 'tabular-nums' }}>
              {value}
            </UIText>
          </div>
        </UITooltip>
        {unit && <UIText size="base" color="secondary" style={{ flexShrink: 0 }}>{unit}</UIText>}
      </UIFlex>
      {showDelta && delta !== undefined && (
        <UIFlex align="center" gap={1} style={{ marginTop: token.marginXS }}>
          <UIText size="xs" style={{ color: delta >= 0 ? token.colorSuccess : token.colorError }}>
            {trendIcon}{' '}
            <span style={SR_ONLY_STYLE}>{trendLabel} </span>
            {Math.abs(delta)}%
          </UIText>
        </UIFlex>
      )}
    </UICard>
  );
}
