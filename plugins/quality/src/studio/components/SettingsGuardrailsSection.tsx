import * as React from 'react';
import {
  UIInputNumber,
  UISwitch,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { AgentGuardrailsPolicy } from '../../contracts/index.js';
import styles from './QualityStudio.module.css';

export interface SettingsGuardrailsSectionProps {
  agentGuardrails: AgentGuardrailsPolicy;
  onChangeGuardrails: (
    updater: (prev: AgentGuardrailsPolicy) => AgentGuardrailsPolicy,
  ) => void;
}

export function SettingsGuardrailsSection({
  agentGuardrails,
  onChangeGuardrails,
}: SettingsGuardrailsSectionProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/quality');

  return (
    <section className={styles.settingsSectionBlock}>
      <div className={styles.settingsSectionHeaderRow}>
        <div className={styles.settingsSectionHeadText}>
          <h2 className={styles.settingsSectionTitle}>
            {t('settings.guardrails.title', undefined, 'Agent guardrails')}
          </h2>
          <p className={styles.settingsSectionDesc}>
            {t(
              'settings.guardrails.desc',
              undefined,
              'Control pre-PR diff enforcement when coding agents edit files.',
            )}
          </p>
        </div>
      </div>

      <div className={styles.settingsCard}>
        <div className={styles.settingsRow}>
          <div className={styles.settingsRowInfo}>
            <span className={styles.settingsRowLabel}>
              {t(
                'settings.guardrails.blockGrowth',
                undefined,
                'Block net growth on files already over the hard line limit',
              )}
            </span>
            <p className={styles.settingsRowHint}>
              {t(
                'settings.guardrails.blockGrowthDesc',
                undefined,
                'Requires agents to decompose oversized hotspots instead of appending more lines.',
              )}
            </p>
          </div>
          <div className={styles.settingsRowControls}>
            <UISwitch
              checked={agentGuardrails.blockOversizedGrowth}
              aria-label={t('settings.guardrails.blockGrowth')}
              onChange={(checked) =>
                onChangeGuardrails((prev) => ({
                  ...prev,
                  blockOversizedGrowth: checked,
                }))
              }
            />
          </div>
        </div>

        {agentGuardrails.blockOversizedGrowth && (
          <div className={styles.settingsSubRow}>
            <div className={styles.settingsRowInfo}>
              <label htmlFor="quality-max-growth-lines" className={styles.settingsRowLabel}>
                {t(
                  'settings.guardrails.maxGrowthLines',
                  undefined,
                  'Allowed emergency growth tolerance (lines)',
                )}
              </label>
            </div>
            <div className={styles.settingsRowControls}>
              <UIInputNumber
                id="quality-max-growth-lines"
                aria-label={t(
                  'settings.guardrails.maxGrowthLines',
                  undefined,
                  'Allowed emergency growth tolerance (lines)',
                )}
                className={styles.budgetNumberControl}
                min={0}
                max={500}
                step={5}
                value={agentGuardrails.maxOversizedGrowthLines}
                onChange={(val) => {
                  if (typeof val === 'number') {
                    onChangeGuardrails((prev) => ({
                      ...prev,
                      maxOversizedGrowthLines: val,
                    }));
                  }
                }}
              />
            </div>
          </div>
        )}

        <div className={styles.settingsRow}>
          <div className={styles.settingsRowInfo}>
            <span className={styles.settingsRowLabel}>
              {t(
                'settings.guardrails.enforceGuards',
                undefined,
                'Enforce new-code diff guards in quality diff',
              )}
            </span>
            <p className={styles.settingsRowHint}>
              {t(
                'settings.guardrails.enforceGuardsDesc',
                undefined,
                'Blocks newly added lines matching enabled diff-guard patterns.',
              )}
            </p>
          </div>
          <div className={styles.settingsRowControls}>
            <UISwitch
              checked={agentGuardrails.enforceDiffGuards}
              aria-label={t('settings.guardrails.enforceGuards')}
              onChange={(checked) =>
                onChangeGuardrails((prev) => ({
                  ...prev,
                  enforceDiffGuards: checked,
                }))
              }
            />
          </div>
        </div>

        <div className={styles.settingsRow}>
          <div className={styles.settingsRowInfo}>
            <span className={styles.settingsRowLabel}>
              {t(
                'settings.guardrails.enforceRatchets',
                undefined,
                'Enforce scoped debt ceilings on changed files',
              )}
            </span>
            <p className={styles.settingsRowHint}>
              {t(
                'settings.guardrails.enforceRatchetsDesc',
                undefined,
                'Prevents introducing violations in clean files even if another file was fixed.',
              )}
            </p>
          </div>
          <div className={styles.settingsRowControls}>
            <UISwitch
              checked={agentGuardrails.enforceRatchets}
              aria-label={t('settings.guardrails.enforceRatchets')}
              onChange={(checked) =>
                onChangeGuardrails((prev) => ({
                  ...prev,
                  enforceRatchets: checked,
                }))
              }
            />
          </div>
        </div>
      </div>
    </section>
  );
}
