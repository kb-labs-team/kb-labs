import * as React from 'react';
import { theme, Tooltip } from 'antd';
import { UIText } from '../primitives/UIText';
import { UIFlex } from '../primitives/UIFlex';
import { UICard } from '../core/UICard';
import type { UICompatibleSize } from '../core/UISize';

const { useToken } = theme;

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
  const iconColor = {
    default: token.colorTextSecondary, info: token.colorInfo, success: token.colorSuccess,
    warning: token.colorWarning, error: token.colorError,
  }[status];
  const trendIcon = trend === 'up' ? '↑' : trend === 'down' ? '↓' : '';

  return (
    <UICard size={size} loading={loading} style={{ height: '100%' }}>
      <UIFlex align="center" gap={2}>
        {icon && <span style={{ display: 'inline-flex', color: iconColor }}>{icon}</span>}
        <UIText size="xs" color="secondary" as="div">{label}</UIText>
      </UIFlex>
      <Tooltip title={String(value)} mouseEnterDelay={0.6}>
        <UIFlex align="baseline" gap={2} style={{ marginTop: 4, overflow: 'hidden' }}>
          <UIText size="xl" weight="medium" as="div"
            style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, fontVariantNumeric: 'tabular-nums' }}>
            {value}
          </UIText>
          {unit && <UIText size="base" color="secondary" style={{ flexShrink: 0 }}>{unit}</UIText>}
        </UIFlex>
      </Tooltip>
      {showDelta && delta !== undefined && (
        <UIFlex align="center" gap={1} style={{ marginTop: token.marginXS }}>
          <UIText size="xs" style={{ color: delta >= 0 ? token.colorSuccess : token.colorError }}>
            {trendIcon} {Math.abs(delta)}%
          </UIText>
        </UIFlex>
      )}
    </UICard>
  );
}
