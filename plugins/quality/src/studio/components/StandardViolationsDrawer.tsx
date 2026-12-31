import * as React from 'react';
import {
  UIButton,
  UICodeBlock,
  UICopyButton,
  UIDrawer,
  UIStatusMark,
  UITag,
  formatNumber,
  usePluginI18n,
  type SupportedStudioLocale,
  type UIStatusMarkTone,
} from '@kb-labs/sdk/studio';
import type { QualityStandardEntry } from '../../contracts/index.js';
import { DebtCeilingMeter } from './DebtCeilingMeter';
import {
  getLocalizedStandardRationale,
  getLocalizedStandardTitle,
  getLocalizedViolationHint,
  getLocalizedViolationMessage,
  getProviderLabel,
  type TranslateFn,
} from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface StandardViolationsDrawerProps {
  standard: QualityStandardEntry | null;
  canTighten?: boolean;
  onClose: () => void;
}

function resolveDrawerStatusMark(
  standard: QualityStandardEntry,
  t: TranslateFn,
): { tone: UIStatusMarkTone; label: string } {
  const tone: UIStatusMarkTone =
    standard.status === 'met'
      ? 'success'
      : standard.status === 'breached' || standard.status === 'error'
        ? 'error'
        : standard.status === 'unavailable'
          ? 'warning'
          : 'info';

  if (standard.status === 'met') {
    return { tone, label: t('standards.status.met', undefined, 'Enforced · 0 violations') };
  }
  if (standard.status === 'breached') {
    return {
      tone,
      label: t('standards.status.breachedCount', { count: standard.currentCount }),
    };
  }
  if (standard.status === 'diff-only') {
    return {
      tone,
      label: t('standards.status.diffOnly', undefined, 'Enforced on changed lines'),
    };
  }
  if (standard.status === 'not-scanned') {
    return { tone, label: t('standards.status.notScanned', undefined, 'Not scanned yet') };
  }
  if (standard.status === 'error') {
    return {
      tone,
      label: standard.errorMessage
        ? `${t('standards.status.error', undefined, 'Check error')} · ${standard.errorMessage}`
        : t('standards.status.error', undefined, 'Check error'),
    };
  }
  return { tone, label: t('standards.status.unavailable', undefined, 'Provider unavailable') };
}

function renderViolationItem(
  item: QualityStandardEntry['violations'][number],
  locale: SupportedStudioLocale,
  t: TranslateFn,
) {
  const localizedMsg = getLocalizedViolationMessage(item.message, locale, t);
  const localizedHint = getLocalizedViolationHint(item.hint, locale, t);

  return (
    <div key={item.key} className={styles.violationItem}>
      <div className={styles.violationTopRow}>
        <span className={styles.violationPath}>
          {item.line ? `${item.path}:${item.line}` : item.path}
        </span>
        <span className={styles.violationTagWrap}>
          <UITag variant={item.underCeiling ? 'warning' : 'error'}>
            {item.underCeiling
              ? t('standards.drawer.tagUnderCeiling', undefined, 'Under ceiling')
              : t('standards.drawer.tagBreach', undefined, 'Active breach')}
          </UITag>
        </span>
      </div>
      {(item.symbol || item.dependency || item.workspace) && (
        <div className={styles.drawerTagsRow}>
          {item.symbol && (
            <UITag variant="neutral">
              {t('standards.drawer.symbolLabel', { symbol: item.symbol })}
            </UITag>
          )}
          {item.dependency && (
            <UITag variant="neutral">
              {t('standards.drawer.dependencyLabel', {
                dependency: item.dependency,
              })}
            </UITag>
          )}
          {item.workspace && <UITag variant="neutral">{item.workspace}</UITag>}
        </div>
      )}
      <p className={styles.violationMessage}>{localizedMsg}</p>
      {localizedHint && <p className={styles.violationHint}>{localizedHint}</p>}
    </div>
  );
}

export function StandardViolationsDrawer({
  standard,
  canTighten,
  onClose,
}: StandardViolationsDrawerProps) {
  const { t, locale } = usePluginI18n('@kb-labs/quality');

  if (!standard) {
    return (
      <UIDrawer
        open={false}
        width={500}
        mobileBottomSheet
        onClose={onClose}
        title={t('tabs.standards', undefined, 'Standards')}
      >
        {null}
      </UIDrawer>
    );
  }

  const localizedTitle = getLocalizedStandardTitle(standard, t);
  const localizedRationale = getLocalizedStandardRationale(standard, t);

  return (
    <UIDrawer
      open={Boolean(standard)}
      width={500}
      mobileBottomSheet
      onClose={onClose}
      title={localizedTitle}
      footer={
        <div className={styles.drawerFooterBar}>
          <UIButton variant="default" onClick={onClose}>
            {t('common.close', undefined, 'Close')}
          </UIButton>
          <UICopyButton
            variant="primary"
            size="middle"
            value={standard.agentBrief}
            label={t('common.copyAgentBrief', undefined, 'Copy agent brief')}
          />
        </div>
      }
    >
      <div className={styles.drawerStack}>
        <div className={styles.drawerPathHeader}>
          <p className={styles.standardRationale}>{localizedRationale}</p>
          <div className={styles.drawerTagsRow}>
            <UITag variant="neutral">{getProviderLabel(standard.provider, t)}</UITag>
            <UITag variant="neutral">{standard.id}</UITag>
          </div>
        </div>

        {standard.enforcement === 'ceiling' && standard.ceilingCount !== null ? (
          <DebtCeilingMeter
            currentCount={standard.currentCount}
            ceilingCount={standard.ceilingCount}
            initialCount={standard.initialCount}
            canLockStrict={standard.canLockStrict && Boolean(canTighten)}
            locale={locale}
            t={t}
          />
        ) : (
          <UIStatusMark {...resolveDrawerStatusMark(standard, t)} />
        )}

        <section className={styles.drawerSection}>
          <h3 className={styles.drawerSectionTitle}>
            {t('standards.drawer.violationsTitle', {
              count: standard.violations.length,
            })}
          </h3>
          {standard.violations.length === 0 ? (
            <span className={styles.cellSecondary}>
              {t(
                'standards.drawer.noViolations',
                undefined,
                'Zero offending items currently recorded for this standard.',
              )}
            </span>
          ) : (
            <div className={styles.violationList}>
              {standard.violations
                .slice(0, 50)
                .map((item) => renderViolationItem(item, locale, t))}
              {standard.violations.length > 50 && (
                <div className={styles.violationListFooter}>
                  {t(
                    'overview.preview.showingCount',
                    {
                      shown: formatNumber(50, undefined, locale),
                      total: formatNumber(standard.violations.length, undefined, locale),
                    },
                    `Showing 50 of ${standard.violations.length}`,
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        <section className={styles.drawerSection}>
          <h3 className={styles.drawerSectionTitle}>
            {t('drawer.agentBriefTitle', undefined, 'Agent refactoring brief')}
          </h3>
          <UICodeBlock
            code={standard.agentBrief}
            title={standard.id}
            language="markdown"
            copyable
            wrappable
            defaultWrap
            maxHeight={260}
          />
        </section>
      </div>
    </UIDrawer>
  );
}
