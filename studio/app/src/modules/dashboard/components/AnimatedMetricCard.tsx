import React, { useEffect, useState } from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { UICard, UIIcon, UIStatistic } from '@kb-labs/studio-ui-kit';
import './AnimatedMetricCard.css';
import styles from './AnimatedMetricCard.module.css';

export interface AnimatedMetricCardProps {
  title: string;
  value: number;
  previousValue?: number;
  suffix?: string;
  prefix?: string;
  precision?: number;
  icon?: React.ReactNode;
  color?: string;
  animationDuration?: number; // ms
  loading?: boolean;
}

export function AnimatedMetricCard({
  title,
  value,
  previousValue,
  suffix,
  prefix,
  precision = 0,
  icon,
  color = 'var(--info)',
  animationDuration = 1000,
  loading = false,
}: AnimatedMetricCardProps) {
  const { t } = useLocale();
  const [displayValue, setDisplayValue] = useState(previousValue ?? value);
  const [isAnimating, setIsAnimating] = useState(false);

  useEffect(() => {
    if (value === displayValue) {return;}

    setIsAnimating(true);
    const startValue = displayValue;
    const endValue = value;
    const startTime = Date.now();
    const duration = animationDuration;

    const animate = () => {
      const now = Date.now();
      const elapsed = now - startTime;
      const progress = Math.min(elapsed / duration, 1);

      // Easing function (easeOutCubic)
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = startValue + (endValue - startValue) * eased;

      setDisplayValue(current);

      if (progress < 1) {
        requestAnimationFrame(animate);
      } else {
        setIsAnimating(false);
      }
    };

    requestAnimationFrame(animate);
  }, [value, animationDuration, displayValue]);

  const hasChange = previousValue !== undefined && previousValue !== value;
  const changePercent = hasChange ? ((value - previousValue!) / previousValue!) * 100 : 0;
  const isIncrease = changePercent > 0;

  return (
    <UICard
      variant="borderless"
      className={`animated-metric-card ${isAnimating ? 'animating' : ''}`}
      style={{
        borderLeft: `4px solid ${color}`,
        transition: 'all var(--motion-slow) var(--ease-out)',
      }}
      loading={loading}
    >
      <div className={styles.row}>
        <div className={styles.body}>
          <UIStatistic
            title={title}
            value={displayValue}
            precision={precision}
            suffix={suffix}
            prefix={prefix}
            valueStyle={{
              fontSize: 32,
              fontWeight: 600,
              color,
              transition: 'color var(--motion-slow) var(--ease-out)',
            }}
          />
          {hasChange && (
            <div className={`${styles.delta} ${isIncrease ? styles.deltaUp : styles.deltaDown}`}>
              <UIIcon name={isIncrease ? 'arrow-up' : 'arrow-down'} size="xs" />
              <span className={styles.srOnly}>
                {isIncrease
                  ? t('dashboard.metricCard.increased', undefined, 'increased by')
                  : t('dashboard.metricCard.decreased', undefined, 'decreased by')}{' '}
              </span>
              <span>{Math.abs(changePercent).toFixed(1)}%</span>
              <span className={styles.deltaLabel}>{t('dashboard.metricCard.fromPrevious', undefined, 'from previous')}</span>
            </div>
          )}
        </div>
        {icon && (
          <div style={{ color }} className={`metric-icon ${styles.icon}`}>
            {icon}
          </div>
        )}
      </div>
    </UICard>
  );
}
