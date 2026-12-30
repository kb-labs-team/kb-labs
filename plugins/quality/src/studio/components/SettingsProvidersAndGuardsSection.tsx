import * as React from 'react';
import {
  UIButton,
  UIDrawer,
  UIField,
  UIInput,
  UIStatusMark,
  UISwitch,
  UITag,
  UITimestamp,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  DiffGuardRule,
  ProviderHealthSummary,
} from '../../contracts/index.js';
import {
  getLocalizedProviderReason,
  getLocalizedStandardRationale,
  getLocalizedStandardTitle,
} from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface SettingsProvidersAndGuardsSectionProps {
  providers: ProviderHealthSummary[];
  diffGuards: DiffGuardRule[];
  onChangeDiffGuards: (updater: (prev: DiffGuardRule[]) => DiffGuardRule[]) => void;
}

export function SettingsProvidersAndGuardsSection({
  providers,
  diffGuards,
  onChangeDiffGuards,
}: SettingsProvidersAndGuardsSectionProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/quality');

  const [guardDrawerOpen, setGuardDrawerOpen] = React.useState(false);
  const [guardIdInput, setGuardIdInput] = React.useState('');
  const [guardTitleInput, setGuardTitleInput] = React.useState('');
  const [guardGlobInput, setGuardGlobInput] = React.useState('**/*.{ts,tsx}');
  const [guardPatternInput, setGuardPatternInput] = React.useState('');
  const [guardIsRegexInput, setGuardIsRegexInput] = React.useState(false);
  const [guardHintInput, setGuardHintInput] = React.useState('');

  const detectedExternalProviders = providers.filter(
    (p) => p.id === 'devkit' || p.id === 'knip',
  );

  const handleCreateGuard = () => {
    const id = guardIdInput.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const title = guardTitleInput.trim();
    const glob = guardGlobInput.trim() || '**/*';
    const pattern = guardPatternInput.trim();
    const hint = guardHintInput.trim();
    if (!id || !title || !pattern) {
      return;
    }

    const nextRule: DiffGuardRule = {
      id,
      title,
      glob,
      pattern,
      ...(guardIsRegexInput ? { isRegex: true } : {}),
      hint: hint || title,
      enabled: true,
    };

    onChangeDiffGuards((prev) => [...prev.filter((g) => g.id !== id), nextRule]);
    setGuardIdInput('');
    setGuardTitleInput('');
    setGuardPatternInput('');
    setGuardIsRegexInput(false);
    setGuardHintInput('');
    setGuardDrawerOpen(false);
  };

  return (
    <React.Fragment>
      {detectedExternalProviders.length > 0 && (
        <section className={styles.settingsSectionBlock}>
          <div className={styles.settingsSectionHeaderRow}>
            <div className={styles.settingsSectionHeadText}>
              <h2 className={styles.settingsSectionTitle}>
                {t('settings.providers.detectedHeading', undefined, 'Detected check providers')}
              </h2>
              <p className={styles.settingsSectionDesc}>
                {t(
                  'settings.providers.desc',
                  undefined,
                  'Review auto-detected workspace engines and configure diff-time pattern guards on newly added lines.',
                )}
              </p>
            </div>
          </div>

          <div className={styles.settingsCard}>
            {detectedExternalProviders.map((prov) => {
              const localizedReason = getLocalizedProviderReason(prov, t);
              return (
                <div key={prov.id} className={styles.settingsRow}>
                  <div className={styles.settingsRowInfo}>
                    <span className={styles.settingsRowLabel}>{prov.displayName}</span>
                    <span className={styles.proseSecondaryWrap}>
                      {prov.available
                        ? t('settings.providers.activeChecks', {
                            count: prov.activeCheckCount,
                          })
                        : localizedReason ??
                          t('standards.status.unavailable', undefined, 'Provider unavailable')}
                    </span>
                  </div>
                  <div className={styles.providerHeaderMeta}>
                    {prov.lastCheckedAt && (
                      <UITimestamp value={prov.lastCheckedAt} mode="relative" />
                    )}
                    <UIStatusMark
                      tone={
                        prov.status === 'ready'
                          ? 'success'
                          : prov.status === 'error'
                            ? 'error'
                            : prov.status === 'unavailable'
                              ? 'warning'
                              : 'default'
                      }
                      muted={prov.status === 'not-scanned'}
                      label={
                        prov.status === 'ready'
                          ? t('settings.providers.statusReady', undefined, 'Ready')
                          : prov.status === 'error'
                            ? t('standards.status.error', undefined, 'Check error')
                            : prov.status === 'not-scanned'
                              ? t('standards.status.notScanned', undefined, 'Not scanned yet')
                              : t('standards.status.unavailable', undefined, 'Provider unavailable')
                      }
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className={styles.settingsSectionBlock}>
        <div className={styles.settingsSectionHeaderRow}>
          <div className={styles.settingsSectionHeadText}>
            <h2 className={styles.settingsSectionTitle}>
              {t('settings.providers.guardsHeading', undefined, 'New-code diff guards')}
            </h2>
            {detectedExternalProviders.length === 0 && (
              <p className={styles.settingsSectionDesc}>
                {t(
                  'settings.providers.desc',
                  undefined,
                  'Review auto-detected workspace engines and configure diff-time pattern guards on newly added lines.',
                )}
              </p>
            )}
          </div>
          <UIButton
            variant="default"
            size="small"
            onClick={() => setGuardDrawerOpen(true)}
          >
            {t('settings.providers.addGuard', undefined, 'Add guard rule')}
          </UIButton>
        </div>

        <div className={styles.settingsCard}>
          {diffGuards.length === 0 ? (
            <div className={styles.settingsEmptyRow}>
              <span>
                {t(
                  'settings.providers.guardsEmpty',
                  undefined,
                  'No new-code diff guards configured.',
                )}
              </span>
            </div>
          ) : (
            diffGuards.map((rule) => {
              const standardKey = `diff-guard:${rule.id}`;
              const localizedTitle = getLocalizedStandardTitle(
                { id: standardKey, title: rule.title },
                t,
              );
              const rawExplanation = rule.rationale ?? rule.hint;
              const localizedExplanation = rawExplanation
                ? getLocalizedStandardRationale(
                    { id: standardKey, rationale: rawExplanation },
                    t,
                  )
                : '';

              return (
                <div key={rule.id} className={styles.settingsRow}>
                  <div className={styles.settingsRowInfo}>
                    <div className={styles.settingsRowTitleLine}>
                      <span className={styles.settingsRowLabel}>{localizedTitle}</span>
                      {rule.isRegex && (
                        <UITag variant="neutral">
                          {t('settings.providers.regexBadge', undefined, 'Regex')}
                        </UITag>
                      )}
                    </div>
                    {localizedExplanation && localizedExplanation !== localizedTitle && (
                      <p className={styles.settingsRowHint}>{localizedExplanation}</p>
                    )}
                    <span className={styles.settingsRowMetaMono}>
                      {`${rule.glob} · ${rule.pattern}`}
                    </span>
                  </div>
                  <div className={styles.settingsRowControls}>
                    <UISwitch
                      size="small"
                      checked={rule.enabled}
                      aria-label={localizedTitle}
                      onChange={(checked) =>
                        onChangeDiffGuards((prev) =>
                          prev.map((g) => (g.id === rule.id ? { ...g, enabled: checked } : g)),
                        )
                      }
                    />
                    <UIButton
                      variant="text"
                      size="small"
                      className={styles.mutedRemoveBtn}
                      onClick={() =>
                        onChangeDiffGuards((prev) => prev.filter((g) => g.id !== rule.id))
                      }
                    >
                      {t('common.remove', undefined, 'Remove')}
                    </UIButton>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      <UIDrawer
        open={guardDrawerOpen}
        width={420}
        mobileBottomSheet
        onClose={() => setGuardDrawerOpen(false)}
        title={t('settings.providers.guardDrawerTitle', undefined, 'Add new-code diff guard')}
        footer={
          <div className={styles.drawerFooterBar}>
            <UIButton variant="default" onClick={() => setGuardDrawerOpen(false)}>
              {t('common.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton
              variant="primary"
              disabled={
                !guardIdInput.trim() || !guardTitleInput.trim() || !guardPatternInput.trim()
              }
              onClick={handleCreateGuard}
            >
              {t('common.add', undefined, 'Add')}
            </UIButton>
          </div>
        }
      >
        <div className={styles.drawerStack}>
          <UIField
            label={t('settings.providers.guardId', undefined, 'Rule ID')}
            htmlFor="guard-id-input"
            required
          >
            <UIInput
              id="guard-id-input"
              value={guardIdInput}
              onChange={setGuardIdInput}
              spellCheck={false}
              placeholder="no-console-log"
            />
          </UIField>
          <UIField
            label={t('settings.providers.guardTitle', undefined, 'Outcome title')}
            htmlFor="guard-title-input"
            required
          >
            <UIInput
              id="guard-title-input"
              value={guardTitleInput}
              onChange={setGuardTitleInput}
              placeholder={t(
                'settings.providers.guardTitlePlaceholder',
                undefined,
                'No new console.log calls',
              )}
            />
          </UIField>
          <UIField
            label={t('settings.providers.guardGlob', undefined, 'Target file glob')}
            htmlFor="guard-glob-input"
          >
            <UIInput
              id="guard-glob-input"
              value={guardGlobInput}
              onChange={setGuardGlobInput}
              spellCheck={false}
            />
          </UIField>
          <UIField
            label={t(
              'settings.providers.guardPattern',
              undefined,
              'Forbidden pattern on added lines',
            )}
            htmlFor="guard-pattern-input"
            required
          >
            <UIInput
              id="guard-pattern-input"
              value={guardPatternInput}
              onChange={setGuardPatternInput}
              spellCheck={false}
              placeholder="console.log("
            />
          </UIField>
          <UISwitch
            checked={guardIsRegexInput}
            onChange={setGuardIsRegexInput}
            label={t(
              'settings.providers.guardIsRegex',
              undefined,
              'Interpret pattern as regular expression',
            )}
          />
          <UIField
            label={t(
              'settings.providers.guardHint',
              undefined,
              'Remediation hint shown to developers and agents',
            )}
            htmlFor="guard-hint-input"
          >
            <UIInput
              id="guard-hint-input"
              value={guardHintInput}
              onChange={setGuardHintInput}
              placeholder={t(
                'settings.providers.guardHintPlaceholder',
                undefined,
                'Use ILogger from @kb-labs/core-platform instead.',
              )}
            />
          </UIField>
        </div>
      </UIDrawer>
    </React.Fragment>
  );
}
