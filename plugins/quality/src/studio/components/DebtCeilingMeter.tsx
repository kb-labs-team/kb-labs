import * as React from 'react';
import { formatNumber, type SupportedStudioLocale } from '@kb-labs/sdk/studio';
import type { TranslateFn } from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface DebtCeilingMeterProps {
  currentCount: number;
  ceilingCount: number;
  initialCount?: number | null;
  canLockStrict?: boolean;
  locale: SupportedStudioLocale;
  t: TranslateFn;
  compact?: boolean;
}

export function DebtCeilingMeter({
  currentCount,
  ceilingCount,
  initialCount,
  canLockStrict = true,
  locale,
  t,
  compact = false,
}: DebtCeilingMeterProps) {
  const isShrinkOnlyBurnlist =
    currentCount > 0 &&
    currentCount === ceilingCount &&
    typeof initialCount === 'number' &&
    initialCount > ceilingCount;

  const effectiveTarget =
    ceilingCount > 0
      ? ceilingCount
      : typeof initialCount === 'number' && initialCount > 0
        ? initialCount
        : 0;

  const denominator = isShrinkOnlyBurnlist ? initialCount : Math.max(effectiveTarget, 1);
  const ratio =
    currentCount <= 0 ? 0 : Math.min(100, Math.round((currentCount / denominator) * 100));

  let stateClass = styles.meterBurning;
  let captionClass = styles.meterCaptionNeutral;
  let captionText: string;

  const formattedCurrent = formatNumber(currentCount, undefined, locale);
  const formattedCeiling = formatNumber(ceilingCount, undefined, locale);
  const formattedTarget = formatNumber(effectiveTarget, undefined, locale);

  if (currentCount <= 0) {
    stateClass = styles.meterZero;
    if (canLockStrict) {
      captionClass = styles.meterCaptionSuccess;
      captionText = t(
        'meter.readyStrict',
        { ceiling: formattedTarget },
        `0 of ${formattedTarget} · Ready to lock strict`,
      );
    } else {
      captionClass = styles.meterCaptionNeutral;
      captionText =
        effectiveTarget > 0
          ? t(
              'meter.burnedDownInitial',
              { initial: formattedTarget },
              `0 of ${formattedTarget} initial · Clean`,
            )
          : t('meter.burnedDownZero', undefined, '0 remaining · Clean');
    }
  } else if (currentCount > ceilingCount) {
    stateClass = styles.meterBreached;
    captionClass = styles.meterCaptionError;
    captionText = t(
      'meter.breached',
      { current: formattedCurrent, ceiling: formattedCeiling },
      `${formattedCurrent} of ${formattedCeiling} · Breached`,
    );
  } else if (isShrinkOnlyBurnlist) {
    const formattedInitial = formatNumber(initialCount, undefined, locale);
    stateClass = styles.meterBurning;
    captionClass = styles.meterCaptionNeutral;
    captionText = t(
      'meter.initialBaseline',
      { current: formattedCurrent, initial: formattedInitial },
      `${formattedCurrent} of ${formattedInitial} initial`,
    );
  } else if (currentCount === ceilingCount) {
    stateClass = styles.meterAtCeiling;
    captionClass = styles.meterCaptionWarning;
    captionText = t(
      'meter.atCeiling',
      { current: formattedCurrent, ceiling: formattedCeiling },
      `${formattedCurrent} of ${formattedCeiling} · At ceiling`,
    );
  } else {
    stateClass = styles.meterBurning;
    captionClass = styles.meterCaptionNeutral;
    captionText = t(
      'meter.burningDown',
      { current: formattedCurrent, ceiling: formattedCeiling },
      `${formattedCurrent} of ${formattedCeiling} under ceiling`,
    );
  }

  const fillWidth = currentCount <= 0 ? 0 : Math.max(6, ratio);
  const fillVars = { '--meter-fill': `${fillWidth}%` } as React.CSSProperties;

  return (
    <div
      className={[styles.meterWrap, compact && styles.meterWrapCompact].filter(Boolean).join(' ')}
      role="meter"
      aria-valuemin={0}
      aria-valuemax={Math.max(denominator, currentCount, 1)}
      aria-valuenow={currentCount}
      aria-label={t(
        'meter.aria',
        { current: formattedCurrent, ceiling: formattedTarget },
        `Debt ceiling ${formattedCurrent} of ${formattedTarget}`,
      )}
    >
      <div className={styles.meterCaptionRow}>
        <span className={[styles.meterCaption, captionClass].filter(Boolean).join(' ')}>
          {captionText}
        </span>
      </div>
      <div className={styles.meterTrack}>
        <div
          className={[styles.meterFill, stateClass].filter(Boolean).join(' ')}
          style={fillVars}
        />
      </div>
    </div>
  );
}
