import * as React from 'react';
import {
  UIButton,
  UICheckbox,
  UIInputNumber,
  formatNumber,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  ModularityBudgets,
  SettingsPreviewResponse,
} from '../../contracts/index.js';
import styles from './QualityStudio.module.css';

export type CeilingTransitionChoice = 'freeze' | 'tighten' | 'lock-strict' | 'none';

export interface SettingsBudgetsSectionProps {
  budgets: ModularityBudgets;
  prodOrderInvalid: boolean;
  testOrderInvalid: boolean;
  preview: SettingsPreviewResponse | null;
  applyTransition: CeilingTransitionChoice;
  onChangeBudgets: (updater: (prev: ModularityBudgets) => ModularityBudgets) => void;
  onChangeTransition: (next: CeilingTransitionChoice) => void;
}

const PROD_PRESETS: ReadonlyArray<{ warn: number; error: number }> = [
  { warn: 400, error: 600 },
  { warn: 600, error: 900 },
  { warn: 800, error: 1200 },
];

const TEST_PRESETS: ReadonlyArray<{ warn: number; error: number }> = [
  { warn: 600, error: 1000 },
  { warn: 900, error: 1400 },
  { warn: 1200, error: 1800 },
];

export function SettingsBudgetsSection({
  budgets,
  prodOrderInvalid,
  testOrderInvalid,
  preview,
  applyTransition,
  onChangeBudgets,
  onChangeTransition,
}: SettingsBudgetsSectionProps): React.ReactElement {
  const { t, locale } = usePluginI18n('@kb-labs/quality');

  return (
    <section className={styles.settingsSectionBlock}>
      <div className={styles.settingsSectionHeaderRow}>
        <div className={styles.settingsSectionHeadText}>
          <h2 className={styles.settingsSectionTitle}>
            {t('settings.budgets.title', undefined, 'Modularity budgets')}
          </h2>
          <p className={styles.settingsSectionDesc}>
            {t(
              'settings.budgets.desc',
              undefined,
              'Set warning and hard line limits for source files and indentation depth.',
            )}
          </p>
        </div>
      </div>

      <div className={styles.settingsCard}>
        {/* Row 1: Production files (Warn + Hard Limit + Inline Presets) */}
        <div className={styles.settingsRow}>
          <div className={styles.settingsRowInfo}>
            <span className={styles.settingsRowLabel}>
              {t('settings.budgets.prodRowTitle', undefined, 'Production files')}
            </span>
            <p className={styles.settingsRowHint}>
              {t(
                'settings.budgets.prodRowDesc',
                undefined,
                'Early warning threshold in Hotspots and hard line ceiling for production modules.',
              )}
            </p>
            <div className={styles.presetRow}>
              <span>{t('settings.budgets.presetsShort', undefined, 'Presets:')}</span>
              {PROD_PRESETS.map((preset) => {
                const isActive =
                  budgets.prodFileLines.warn === preset.warn &&
                  budgets.prodFileLines.error === preset.error;
                return (
                  <UIButton
                    key={`prod-${preset.warn}-${preset.error}`}
                    variant="default"
                    size="small"
                    aria-pressed={isActive}
                    className={isActive ? styles.presetBtnActive : undefined}
                    onClick={() =>
                      onChangeBudgets((prev) => ({
                        ...prev,
                        prodFileLines: { warn: preset.warn, error: preset.error },
                      }))
                    }
                  >
                    {`${preset.warn} / ${preset.error}`}
                  </UIButton>
                );
              })}
            </div>
            {prodOrderInvalid && (
              <p className={styles.settingsInlineError} role="alert">
                {t(
                  'settings.budgets.validationOrder',
                  undefined,
                  'Warning threshold must be lower than the hard limit.',
                )}
              </p>
            )}
          </div>

          <div className={styles.budgetDualInputs}>
            <div className={styles.budgetInputGroup}>
              <label htmlFor="quality-prod-warn" className={styles.budgetInputCaption}>
                {t('settings.budgets.warnShort', undefined, 'Warn')}
              </label>
              <UIInputNumber
                id="quality-prod-warn"
                aria-label={t(
                  'settings.budgets.prodWarn',
                  undefined,
                  'Production warning threshold (lines)',
                )}
                className={styles.budgetNumberControl}
                min={100}
                max={5000}
                step={50}
                value={budgets.prodFileLines.warn}
                onChange={(val) => {
                  if (typeof val === 'number') {
                    onChangeBudgets((prev) => ({
                      ...prev,
                      prodFileLines: { ...prev.prodFileLines, warn: val },
                    }));
                  }
                }}
              />
            </div>

            <div className={styles.budgetInputGroup}>
              <label htmlFor="quality-prod-error" className={styles.budgetInputCaption}>
                {t('settings.budgets.limitShort', undefined, 'Limit')}
              </label>
              <UIInputNumber
                id="quality-prod-error"
                aria-label={t(
                  'settings.budgets.prodError',
                  undefined,
                  'Production hard limit (lines)',
                )}
                className={styles.budgetNumberControl}
                min={100}
                max={5000}
                step={50}
                value={budgets.prodFileLines.error}
                onChange={(val) => {
                  if (typeof val === 'number') {
                    onChangeBudgets((prev) => ({
                      ...prev,
                      prodFileLines: { ...prev.prodFileLines, error: val },
                    }));
                  }
                }}
              />
            </div>
          </div>
        </div>

        {/* Row 2: Test suites (Warn + Hard Limit + Inline Presets) */}
        <div className={styles.settingsRow}>
          <div className={styles.settingsRowInfo}>
            <span className={styles.settingsRowLabel}>
              {t('settings.budgets.testRowTitle', undefined, 'Test suites')}
            </span>
            <p className={styles.settingsRowHint}>
              {t(
                'settings.budgets.testRowDesc',
                undefined,
                'Warning threshold and hard line limit per test or spec file.',
              )}
            </p>
            <div className={styles.presetRow}>
              <span>{t('settings.budgets.presetsShort', undefined, 'Presets:')}</span>
              {TEST_PRESETS.map((preset) => {
                const isActive =
                  budgets.testFileLines.warn === preset.warn &&
                  budgets.testFileLines.error === preset.error;
                return (
                  <UIButton
                    key={`test-${preset.warn}-${preset.error}`}
                    variant="default"
                    size="small"
                    aria-pressed={isActive}
                    className={isActive ? styles.presetBtnActive : undefined}
                    onClick={() =>
                      onChangeBudgets((prev) => ({
                        ...prev,
                        testFileLines: { warn: preset.warn, error: preset.error },
                      }))
                    }
                  >
                    {`${preset.warn} / ${preset.error}`}
                  </UIButton>
                );
              })}
            </div>
            {testOrderInvalid && (
              <p className={styles.settingsInlineError} role="alert">
                {t(
                  'settings.budgets.validationOrder',
                  undefined,
                  'Warning threshold must be lower than the hard limit.',
                )}
              </p>
            )}
          </div>

          <div className={styles.budgetDualInputs}>
            <div className={styles.budgetInputGroup}>
              <label htmlFor="quality-test-warn" className={styles.budgetInputCaption}>
                {t('settings.budgets.warnShort', undefined, 'Warn')}
              </label>
              <UIInputNumber
                id="quality-test-warn"
                aria-label={t(
                  'settings.budgets.testWarn',
                  undefined,
                  'Test warning threshold (lines)',
                )}
                className={styles.budgetNumberControl}
                min={100}
                max={5000}
                step={50}
                value={budgets.testFileLines.warn}
                onChange={(val) => {
                  if (typeof val === 'number') {
                    onChangeBudgets((prev) => ({
                      ...prev,
                      testFileLines: { ...prev.testFileLines, warn: val },
                    }));
                  }
                }}
              />
            </div>

            <div className={styles.budgetInputGroup}>
              <label htmlFor="quality-test-error" className={styles.budgetInputCaption}>
                {t('settings.budgets.limitShort', undefined, 'Limit')}
              </label>
              <UIInputNumber
                id="quality-test-error"
                aria-label={t(
                  'settings.budgets.testError',
                  undefined,
                  'Test hard limit (lines)',
                )}
                className={styles.budgetNumberControl}
                min={100}
                max={5000}
                step={50}
                value={budgets.testFileLines.error}
                onChange={(val) => {
                  if (typeof val === 'number') {
                    onChangeBudgets((prev) => ({
                      ...prev,
                      testFileLines: { ...prev.testFileLines, error: val },
                    }));
                  }
                }}
              />
            </div>
          </div>
        </div>

        {/* Row 3: Maximum Indentation Nesting */}
        <div className={styles.settingsRow}>
          <div className={styles.settingsRowInfo}>
            <label htmlFor="quality-max-nesting" className={styles.settingsRowLabel}>
              {t('settings.budgets.maxNesting', undefined, 'Maximum indentation nesting (levels)')}
            </label>
            <p className={styles.settingsRowHint}>
              {t(
                'settings.budgets.maxNestingHint',
                undefined,
                'Highlights deep control-flow nesting (recommended: 5–7 levels).',
              )}
            </p>
          </div>

          <div className={styles.budgetDualInputs}>
            <div className={styles.budgetInputGroup}>
              <span className={styles.budgetInputCaption} aria-hidden="true">
                {t('settings.budgets.levelsShort', undefined, 'Levels')}
              </span>
              <UIInputNumber
                id="quality-max-nesting"
                aria-label={t(
                  'settings.budgets.maxNesting',
                  undefined,
                  'Maximum indentation nesting (levels)',
                )}
                className={styles.budgetNumberControl}
                min={2}
                max={16}
                step={1}
                value={budgets.maxNestingWarn}
                onChange={(val) => {
                  if (typeof val === 'number') {
                    onChangeBudgets((prev) => ({
                      ...prev,
                      maxNestingWarn: val,
                    }));
                  }
                }}
              />
            </div>
          </div>
        </div>

        {/* Live Dry-Run Impact Preview Footer (L2 well inside L1 card) */}
        {preview && (
          <div className={styles.settingsCardFooter}>
            <p className={styles.previewSummaryText}>
              {t('settings.preview.summary', {
                prodErrors: formatNumber(preview.prodErrorCount, undefined, locale),
                totalProd: formatNumber(preview.totalProdFiles, undefined, locale),
                prodWarns: formatNumber(preview.prodWarnCount, undefined, locale),
                testErrors: formatNumber(preview.testErrorCount, undefined, locale),
                totalTest: formatNumber(preview.totalTestFiles, undefined, locale),
              })}
            </p>

            {preview.transition.kind === 'offer-freeze' && (
              <UICheckbox
                checked={applyTransition === 'freeze'}
                onChange={(checked) => onChangeTransition(checked ? 'freeze' : 'none')}
              >
                {t('settings.preview.offerFreeze', {
                  ceiling: preview.transition.recommendedCeiling,
                })}
              </UICheckbox>
            )}

            {preview.transition.kind === 'offer-tighten' && (
              <UICheckbox
                checked={applyTransition === 'tighten'}
                onChange={(checked) => onChangeTransition(checked ? 'tighten' : 'none')}
              >
                {t('settings.preview.offerTighten', {
                  existing: preview.existingProdCeiling ?? preview.currentProdErrorCount,
                  recommended: preview.transition.recommendedCeiling,
                })}
              </UICheckbox>
            )}

            {preview.transition.kind === 'offer-lock-strict' && (
              <UICheckbox
                checked={applyTransition === 'lock-strict'}
                onChange={(checked) => onChangeTransition(checked ? 'lock-strict' : 'none')}
              >
                {t(
                  'settings.preview.offerLockStrict',
                  undefined,
                  'Zero files exceed this limit — remove the legacy debt ceiling and lock strict (0)',
                )}
              </UICheckbox>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
