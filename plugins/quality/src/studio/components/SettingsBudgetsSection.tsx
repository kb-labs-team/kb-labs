import * as React from 'react';
import {
  UIButton,
  UICheckbox,
  UIField,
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
    <section className={styles.settingsSection}>
      <div className={styles.settingsSectionHead}>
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

      <div className={styles.budgetGrid}>
        <UIField
          label={t('settings.budgets.prodWarn', undefined, 'Production warning threshold (lines)')}
          htmlFor="quality-prod-warn"
          hint={t(
            'settings.budgets.prodWarnHint',
            undefined,
            'Flags growing production files early in Hotspots and agent briefs.',
          )}
          error={
            prodOrderInvalid
              ? t(
                  'settings.budgets.validationOrder',
                  undefined,
                  'Warning threshold must be lower than the hard limit.',
                )
              : undefined
          }
        >
          <UIInputNumber
            id="quality-prod-warn"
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
        </UIField>

        <UIField
          label={t('settings.budgets.prodError', undefined, 'Production hard limit (lines)')}
          htmlFor="quality-prod-error"
          hint={t(
            'settings.budgets.prodErrorHint',
            undefined,
            'Blocks new unratcheted oversized production files.',
          )}
        >
          <UIInputNumber
            id="quality-prod-error"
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
        </UIField>
      </div>

      <div className={styles.presetRow}>
        <span>{t('settings.budgets.prodPresets', undefined, 'Production presets:')}</span>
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

      <div className={styles.budgetGrid}>
        <UIField
          label={t('settings.budgets.testWarn', undefined, 'Test warning threshold (lines)')}
          htmlFor="quality-test-warn"
          hint={t(
            'settings.budgets.testWarnHint',
            undefined,
            'Flags large test suites before fixtures become hard to maintain.',
          )}
          error={
            testOrderInvalid
              ? t(
                  'settings.budgets.validationOrder',
                  undefined,
                  'Warning threshold must be lower than the hard limit.',
                )
              : undefined
          }
        >
          <UIInputNumber
            id="quality-test-warn"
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
        </UIField>

        <UIField
          label={t('settings.budgets.testError', undefined, 'Test hard limit (lines)')}
          htmlFor="quality-test-error"
          hint={t(
            'settings.budgets.testErrorHint',
            undefined,
            'Maximum lines per test or spec file.',
          )}
        >
          <UIInputNumber
            id="quality-test-error"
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
        </UIField>
      </div>

      <div className={styles.presetRow}>
        <span>{t('settings.budgets.testPresets', undefined, 'Test presets:')}</span>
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

      <UIField
        label={t('settings.budgets.maxNesting', undefined, 'Maximum indentation nesting (levels)')}
        htmlFor="quality-max-nesting"
        hint={t(
          'settings.budgets.maxNestingHint',
          undefined,
          'Highlights deep control-flow nesting (recommended: 5–7 levels).',
        )}
      >
        <UIInputNumber
          id="quality-max-nesting"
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
      </UIField>

      {preview && (
        <div className={styles.previewBanner}>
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
    </section>
  );
}
