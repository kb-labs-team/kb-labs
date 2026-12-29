import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UICheckbox,
  UIErrorState,
  UIField,
  UIInput,
  UIMessage,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UISkeletonList,
  UIStatusMark,
  UISwitch,
  formatErrorMessage,
  studioFetch,
  usePermissions,
  usePluginI18n,
  usePluginScope,
  useProjectScope,
  useShellBack,
} from '@kb-labs/sdk/studio';
import {
  QA_PLUGIN_ID,
  defaultQAConfig,
  type QAAttentionMode,
  type QACatalogDefaultScope,
  type QAGatesConfig,
  type QAReleaseProfileConfig,
} from '../../contracts/index.js';
import {
  computeProjectSettingsPatch,
  computeUserSettingsPatch,
  normalizeSettingsWireDocument,
  type NormalizedSettingsDocument,
  type QAProjectSettingsDraft,
  type QAUserSettingsDraft,
  type SettingsWirePayload,
} from '../utils/qa-presentation.js';
import styles from './SettingsView.module.css';

export interface SettingsViewProps {
  onBack: () => void;
  onSettingsSaved?: () => void;
}

const CANONICAL_PROFILES: ReadonlyArray<{
  id: string;
  fallback: QAReleaseProfileConfig;
}> = [
  { id: 'local-linux', fallback: defaultQAConfig.profiles['local-linux']! },
  { id: 'local-macos', fallback: defaultQAConfig.profiles['local-macos']! },
  { id: 'secured-linux', fallback: defaultQAConfig.profiles['secured-linux']! },
];

function extractUserDraft(effective: Record<string, unknown>): QAUserSettingsDraft {
  const rawScope = effective.defaultScope;
  const rawMode = effective.attentionMode;
  return {
    defaultScope:
      rawScope === 'release' || rawScope === 'all'
        ? rawScope
        : defaultQAConfig.defaultScope,
    attentionMode:
      rawMode === 'pending' || rawMode === 'pending_and_failures' || rawMode === 'off'
        ? rawMode
        : defaultQAConfig.attentionMode,
  };
}

function extractProjectDraft(effective: Record<string, unknown>): QAProjectSettingsDraft {
  const casesPath =
    typeof effective.casesPath === 'string' && effective.casesPath.trim()
      ? effective.casesPath
      : defaultQAConfig.casesPath;

  const rawProfiles =
    typeof effective.profiles === 'object' &&
    effective.profiles !== null &&
    !Array.isArray(effective.profiles)
      ? (effective.profiles as Record<string, Partial<QAReleaseProfileConfig>>)
      : {};

  const profiles: Record<string, QAReleaseProfileConfig> = {};
  for (const { id, fallback } of CANONICAL_PROFILES) {
    const incoming = rawProfiles[id];
    profiles[id] = {
      mode:
        incoming?.mode === 'local' || incoming?.mode === 'secured'
          ? incoming.mode
          : fallback.mode,
      os: incoming?.os === 'linux' || incoming?.os === 'macos' ? incoming.os : fallback.os,
      topology:
        incoming?.topology === 'local' || incoming?.topology === 'self-hosted'
          ? incoming.topology
          : fallback.topology,
      required:
        typeof incoming?.required === 'boolean' ? incoming.required : fallback.required,
    };
  }
  for (const [id, custom] of Object.entries(rawProfiles)) {
    if (profiles[id] || !custom) {
      continue;
    }
    if (
      (custom.mode === 'local' || custom.mode === 'secured') &&
      (custom.os === 'linux' || custom.os === 'macos') &&
      (custom.topology === 'local' || custom.topology === 'self-hosted') &&
      typeof custom.required === 'boolean'
    ) {
      profiles[id] = {
        mode: custom.mode,
        os: custom.os,
        topology: custom.topology,
        required: custom.required,
      };
    }
  }

  const rawGates =
    typeof effective.gates === 'object' &&
    effective.gates !== null &&
    !Array.isArray(effective.gates)
      ? (effective.gates as Partial<QAGatesConfig>)
      : {};

  const gates: QAGatesConfig = {
    requireCaseForNewSurfaces:
      typeof rawGates.requireCaseForNewSurfaces === 'boolean'
        ? rawGates.requireCaseForNewSurfaces
        : defaultQAConfig.gates.requireCaseForNewSurfaces,
    requireFailureProofForNewE2e:
      typeof rawGates.requireFailureProofForNewE2e === 'boolean'
        ? rawGates.requireFailureProofForNewE2e
        : defaultQAConfig.gates.requireFailureProofForNewE2e,
    autoAllowTestAdditions:
      typeof rawGates.autoAllowTestAdditions === 'boolean'
        ? rawGates.autoAllowTestAdditions
        : defaultQAConfig.gates.autoAllowTestAdditions,
  };

  return { casesPath, profiles, gates };
}

export function SettingsView({ onBack, onSettingsSaved }: SettingsViewProps) {
  const { t } = usePluginI18n('@kb-labs/qa');
  const { hasPermission, permissions } = usePermissions();
  const projectScope = useProjectScope();
  const pluginScope = usePluginScope();
  const projectId = projectScope ?? pluginScope?.projectId ?? null;

  const canManageProjectSettings =
    permissions.includes('*') || hasPermission('plugins:write');

  useShellBack({
    onBack,
    label: t('settings.backToQa', undefined, 'Back to QA'),
  });

  const [isLoading, setIsLoading] = React.useState(() => Boolean(projectId));
  const [loadError, setLoadError] = React.useState<Error | null>(null);

  const [userDoc, setUserDoc] = React.useState<NormalizedSettingsDocument | null>(null);
  const [projectDoc, setProjectDoc] = React.useState<NormalizedSettingsDocument | null>(null);

  const [baseUser, setBaseUser] = React.useState<QAUserSettingsDraft>(() =>
    extractUserDraft({}),
  );
  const [draftUser, setDraftUser] = React.useState<QAUserSettingsDraft>(() =>
    extractUserDraft({}),
  );

  const [baseProject, setBaseProject] = React.useState<QAProjectSettingsDraft>(() =>
    extractProjectDraft({}),
  );
  const [draftProject, setDraftProject] = React.useState<QAProjectSettingsDraft>(() =>
    extractProjectDraft({}),
  );

  const [isSaving, setIsSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);

  const loadSettings = React.useCallback(async () => {
    if (!projectId) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setLoadError(null);
    setSaveError(null);
    try {
      const userUrl = `/api/v1/plugins/settings?projectId=${encodeURIComponent(projectId)}&pluginId=${encodeURIComponent(QA_PLUGIN_ID)}&scope=user`;
      if (canManageProjectSettings) {
        const projectUrl = `/api/v1/plugins/settings?projectId=${encodeURIComponent(projectId)}&pluginId=${encodeURIComponent(QA_PLUGIN_ID)}&scope=project`;
        const [rawUser, rawProject] = await Promise.all([
          studioFetch<SettingsWirePayload>(userUrl),
          studioFetch<SettingsWirePayload>(projectUrl),
        ]);
        const normUser = normalizeSettingsWireDocument(rawUser);
        const normProject = normalizeSettingsWireDocument(rawProject);
        const nextUser = extractUserDraft(normUser.effectiveValues);
        const nextProject = extractProjectDraft(normProject.effectiveValues);

        setUserDoc(normUser);
        setProjectDoc(normProject);
        setBaseUser(nextUser);
        setDraftUser(nextUser);
        setBaseProject(nextProject);
        setDraftProject(nextProject);
      } else {
        const rawUser = await studioFetch<SettingsWirePayload>(userUrl);
        const normUser = normalizeSettingsWireDocument(rawUser);
        const nextUser = extractUserDraft(normUser.effectiveValues);

        setUserDoc(normUser);
        setProjectDoc(null);
        setBaseUser(nextUser);
        setDraftUser(nextUser);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setIsLoading(false);
    }
  }, [projectId, canManageProjectSettings]);

  React.useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const userPatch = React.useMemo(
    () => computeUserSettingsPatch(baseUser, draftUser),
    [baseUser, draftUser],
  );
  const projectPatch = React.useMemo(
    () =>
      canManageProjectSettings ? computeProjectSettingsPatch(baseProject, draftProject) : {},
    [canManageProjectSettings, baseProject, draftProject],
  );

  const isUserDirty = Object.keys(userPatch).length > 0;
  const isProjectDirty = canManageProjectSettings && Object.keys(projectPatch).length > 0;
  const isDirty = isUserDirty || isProjectDirty;

  const casesPathInvalid =
    canManageProjectSettings && draftProject.casesPath.trim().length === 0;

  const handleDiscard = () => {
    setDraftUser(baseUser);
    setDraftProject(baseProject);
    setSaveError(null);
  };

  const handleSave = async () => {
    if (!projectId || !isDirty || isSaving || casesPathInvalid) {
      return;
    }
    setIsSaving(true);
    setSaveError(null);
    try {
      if (isProjectDirty && projectDoc) {
        const rawUpdatedProject = await studioFetch<SettingsWirePayload>(
          '/api/v1/plugins/settings',
          {
            method: 'PATCH',
            body: JSON.stringify({
              projectId,
              pluginId: QA_PLUGIN_ID,
              scope: 'project',
              expectedRevision: projectDoc.expectedRevision,
              ...(projectDoc.registrationId
                ? { registrationId: projectDoc.registrationId }
                : {}),
              set: projectPatch,
            }),
          },
        );
        const normProject = normalizeSettingsWireDocument(rawUpdatedProject);
        const nextProject = extractProjectDraft(normProject.effectiveValues);
        setProjectDoc(normProject);
        setBaseProject(nextProject);
        setDraftProject(nextProject);
      }

      if (isUserDirty && userDoc) {
        const rawUpdatedUser = await studioFetch<SettingsWirePayload>(
          '/api/v1/plugins/settings',
          {
            method: 'PATCH',
            body: JSON.stringify({
              projectId,
              pluginId: QA_PLUGIN_ID,
              scope: 'user',
              expectedRevision: userDoc.expectedRevision,
              ...(userDoc.registrationId ? { registrationId: userDoc.registrationId } : {}),
              set: userPatch,
            }),
          },
        );
        const normUser = normalizeSettingsWireDocument(rawUpdatedUser);
        const nextUser = extractUserDraft(normUser.effectiveValues);
        setUserDoc(normUser);
        setBaseUser(nextUser);
        setDraftUser(nextUser);
      }

      void UIMessage.success(t('settings.savedToast', undefined, 'QA settings saved.'));
      onSettingsSaved?.();
    } catch (err) {
      setSaveError(
        formatErrorMessage(
          err,
          t('settings.saveError', undefined, 'Could not save QA settings.'),
        ),
      );
    } finally {
      setIsSaving(false);
    }
  };

  const resolveProfileTitle = (profileId: string): string => {
    switch (profileId) {
      case 'local-linux':
        return t('settings.profiles.localLinuxTitle', undefined, 'Local Linux (local-linux)');
      case 'local-macos':
        return t('settings.profiles.localMacosTitle', undefined, 'Local macOS (local-macos)');
      case 'secured-linux':
        return t(
          'settings.profiles.securedLinuxTitle',
          undefined,
          'Secured self-hosted Linux (secured-linux)',
        );
      default:
        return profileId;
    }
  };

  const resolveProfileDescription = (
    profileId: string,
    cfg: QAReleaseProfileConfig,
  ): string => {
    switch (profileId) {
      case 'local-linux':
        return t(
          'settings.profiles.localLinuxDesc',
          undefined,
          'Require passing local-mode evidence on Linux before marking release cases verified.',
        );
      case 'local-macos':
        return t(
          'settings.profiles.localMacosDesc',
          undefined,
          'Require passing local-mode evidence on macOS for developer workstation parity.',
        );
      case 'secured-linux':
        return t(
          'settings.profiles.securedLinuxDesc',
          undefined,
          'Require passing authenticated secured-mode evidence on self-hosted Linux.',
        );
      default:
        return `${cfg.mode} · ${cfg.os} · ${cfg.topology}`;
    }
  };

  return (
    <UIPage width="narrow" variant="default">
      <UIPageHeader
        title={t('settings.title', undefined, 'QA settings')}
        description={t(
          'settings.subtitle',
          undefined,
          'Release verification profiles, protection gates, and personal workspace preferences',
        )}
      />

      {isLoading ? (
        <UISkeletonList rows={3} sections={2} />
      ) : loadError ? (
        <UIErrorState
          layout="panel"
          title={t('settings.error.title', undefined, 'Could not load QA settings')}
          description={formatErrorMessage(loadError)}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() => void loadSettings()}
        />
      ) : (
        <div className={styles.stack}>
          {canManageProjectSettings ? (
            <>
              <UICard
                title={t('settings.profiles.title', undefined, 'Release profiles')}
                subtitle={t(
                  'settings.profiles.subtitle',
                  undefined,
                  'Profiles required for release readiness across deployment topologies',
                )}
                extra={<span className={styles.provenance}>kb.config.jsonc (plugins.qa)</span>}
              >
                <div className={styles.settingRows}>
                  {Object.entries(draftProject.profiles).map(([profileId, profileCfg]) => (
                    <div key={profileId} className={styles.settingRow}>
                      <UICheckbox
                        checked={profileCfg.required}
                        description={resolveProfileDescription(profileId, profileCfg)}
                        onChange={(checked) => {
                          setSaveError(null);
                          setDraftProject((prev) => ({
                            ...prev,
                            profiles: {
                              ...prev.profiles,
                              [profileId]: {
                                ...profileCfg,
                                required: checked,
                              },
                            },
                          }));
                        }}
                      >
                        {resolveProfileTitle(profileId)}
                      </UICheckbox>
                    </div>
                  ))}
                </div>

                <div className={styles.invariantRow}>
                  <UIStatusMark
                    tone="info"
                    label={t(
                      'settings.profiles.failOnSkippedNote',
                      undefined,
                      'Skipped checks on required profiles always block release verification (failOnSkipped: true).',
                    )}
                  />
                </div>
              </UICard>

              <UICard
                title={t('settings.gates.title', undefined, 'Verification gates')}
                subtitle={t(
                  'settings.gates.subtitle',
                  undefined,
                  'Fail-closed contract rules enforced during kb qa verify run',
                )}
                extra={<span className={styles.provenance}>kb.config.jsonc (plugins.qa)</span>}
              >
                <div className={styles.settingRows}>
                  <div className={styles.settingRow}>
                    <div className={styles.settingCopy}>
                      <span className={styles.settingTitle}>
                        {t(
                          'settings.gates.requireCaseTitle',
                          undefined,
                          'Require product case for new public surfaces',
                        )}
                      </span>
                      <span className={styles.settingDesc}>
                        {t(
                          'settings.gates.requireCaseDesc',
                          undefined,
                          'Block verification when a new CLI command, REST route, plugin, or adapter has no governing case.',
                        )}
                      </span>
                    </div>
                    <div className={styles.settingControl}>
                      <UISwitch
                        checked={draftProject.gates.requireCaseForNewSurfaces}
                        aria-label={t(
                          'settings.gates.requireCaseTitle',
                          undefined,
                          'Require product case for new public surfaces',
                        )}
                        onChange={(checked) => {
                          setSaveError(null);
                          setDraftProject((prev) => ({
                            ...prev,
                            gates: {
                              ...prev.gates,
                              requireCaseForNewSurfaces: checked,
                            },
                          }));
                        }}
                      />
                    </div>
                  </div>

                  <div className={styles.settingRow}>
                    <div className={styles.settingCopy}>
                      <span className={styles.settingTitle}>
                        {t(
                          'settings.gates.requireFailureProofTitle',
                          undefined,
                          'Require failure proof for new E2E tests',
                        )}
                      </span>
                      <span className={styles.settingDesc}>
                        {t(
                          'settings.gates.requireFailureProofDesc',
                          undefined,
                          'Ensure new E2E and Journey specs demonstrate failure sensitivity before protecting release steps.',
                        )}
                      </span>
                    </div>
                    <div className={styles.settingControl}>
                      <UISwitch
                        checked={draftProject.gates.requireFailureProofForNewE2e}
                        aria-label={t(
                          'settings.gates.requireFailureProofTitle',
                          undefined,
                          'Require failure proof for new E2E tests',
                        )}
                        onChange={(checked) => {
                          setSaveError(null);
                          setDraftProject((prev) => ({
                            ...prev,
                            gates: {
                              ...prev.gates,
                              requireFailureProofForNewE2e: checked,
                            },
                          }));
                        }}
                      />
                    </div>
                  </div>

                  <div className={styles.settingRow}>
                    <div className={styles.settingCopy}>
                      <span className={styles.settingTitle}>
                        {t(
                          'settings.gates.autoAllowAdditionsTitle',
                          undefined,
                          'Allow protective test additions automatically',
                        )}
                      </span>
                      <span className={styles.settingDesc}>
                        {t(
                          'settings.gates.autoAllowAdditionsDesc',
                          undefined,
                          'Pass verification without human review when protected obligations only grow and existing expectations stay intact.',
                        )}
                      </span>
                    </div>
                    <div className={styles.settingControl}>
                      <UISwitch
                        checked={draftProject.gates.autoAllowTestAdditions}
                        aria-label={t(
                          'settings.gates.autoAllowAdditionsTitle',
                          undefined,
                          'Allow protective test additions automatically',
                        )}
                        onChange={(checked) => {
                          setSaveError(null);
                          setDraftProject((prev) => ({
                            ...prev,
                            gates: {
                              ...prev.gates,
                              autoAllowTestAdditions: checked,
                            },
                          }));
                        }}
                      />
                    </div>
                  </div>
                </div>
              </UICard>

              <UICard
                title={t('settings.catalog.title', undefined, 'Catalog')}
                subtitle={t(
                  'settings.catalog.subtitle',
                  undefined,
                  'Repository directory containing Markdown product scenarios',
                )}
                extra={<span className={styles.provenance}>kb.config.jsonc (plugins.qa)</span>}
              >
                <UIField
                  label={t('settings.catalog.casesPathLabel', undefined, 'Scenario catalog path')}
                  htmlFor="qa-settings-cases-path"
                  hint={t(
                    'settings.catalog.casesPathHint',
                    undefined,
                    'Relative to the project root (for example, docs/qa/scenarios).',
                  )}
                  error={
                    casesPathInvalid
                      ? t(
                          'settings.catalog.casesPathRequired',
                          undefined,
                          'Catalog path cannot be empty.',
                        )
                      : undefined
                  }
                  required
                >
                  <UIInput
                    id="qa-settings-cases-path"
                    spellCheck={false}
                    value={draftProject.casesPath}
                    onChange={(val) => {
                      setSaveError(null);
                      setDraftProject((prev) => ({ ...prev, casesPath: val }));
                    }}
                  />
                </UIField>
                <div className={styles.effectNote}>
                  {t(
                    'settings.effectTimingNote',
                    undefined,
                    'Changes apply on the next verification or catalog refresh — no host restart required.',
                  )}
                </div>
              </UICard>
            </>
          ) : (
            <UICard
              title={t('settings.projectReadOnly.title', undefined, 'Project verification policy')}
              extra={<span className={styles.provenance}>kb.config.jsonc (plugins.qa)</span>}
            >
              <p className={styles.readOnlyText}>
                {t(
                  'settings.projectReadOnly.description',
                  undefined,
                  'Release profiles, verification gates, and the scenario catalog path are managed by project administrators in kb.config.jsonc. Skipped checks on required profiles always block release readiness.',
                )}
              </p>
            </UICard>
          )}

          <UICard
            title={t('settings.personal.title', undefined, 'Personal preferences')}
            subtitle={t(
              'settings.personal.subtitle',
              undefined,
              'Saved for your account in this project without altering shared release policy',
            )}
            extra={
              <span className={styles.provenance}>
                {t('settings.personal.scopeNote', undefined, 'Personal override')}
              </span>
            }
          >
            <div className={styles.settingRows}>
              <div className={styles.settingRow}>
                <div className={styles.settingCopy}>
                  <span className={styles.settingTitle}>
                    {t('settings.personal.defaultScopeTitle', undefined, 'Default catalog scope')}
                  </span>
                  <span className={styles.settingDesc}>
                    {t(
                      'settings.personal.defaultScopeDesc',
                      undefined,
                      'Initial scope selected when opening Overview and Cases.',
                    )}
                  </span>
                </div>
                <div className={styles.settingControl}>
                  <UISegmented
                    size="sm"
                    value={draftUser.defaultScope}
                    onChange={(val) => {
                      setSaveError(null);
                      setDraftUser((prev) => ({
                        ...prev,
                        defaultScope: val as QACatalogDefaultScope,
                      }));
                    }}
                    options={[
                      { label: t('header.scopeRelease', undefined, 'Release'), value: 'release' },
                      { label: t('header.scopeAll', undefined, 'All cases'), value: 'all' },
                    ]}
                  />
                </div>
              </div>

              <div className={styles.settingRow}>
                <div className={styles.settingCopy}>
                  <span className={styles.settingTitle}>
                    {t(
                      'settings.personal.attentionTitle',
                      undefined,
                      'Navigation attention indicator',
                    )}
                  </span>
                  <span className={styles.settingDesc}>
                    {t(
                      'settings.personal.attentionDesc',
                      undefined,
                      'Choose which events highlight QA in the Studio navigation rail.',
                    )}
                  </span>
                </div>
                <div className={styles.settingControl}>
                  <UISelect
                    className={styles.attentionSelect}
                    value={draftUser.attentionMode}
                    onChange={(val) => {
                      setSaveError(null);
                      setDraftUser((prev) => ({
                        ...prev,
                        attentionMode: val as QAAttentionMode,
                      }));
                    }}
                    aria-label={t(
                      'settings.personal.attentionTitle',
                      undefined,
                      'Navigation attention indicator',
                    )}
                    options={[
                      {
                        label: t(
                          'settings.personal.attentionPending',
                          undefined,
                          'Pending reviews only',
                        ),
                        value: 'pending',
                      },
                      {
                        label: t(
                          'settings.personal.attentionPendingAndFailures',
                          undefined,
                          'Pending reviews & failed runs',
                        ),
                        value: 'pending_and_failures',
                      },
                      {
                        label: t('settings.personal.attentionOff', undefined, 'Off'),
                        value: 'off',
                      },
                    ]}
                  />
                </div>
              </div>
            </div>
          </UICard>

          {saveError && (
            <UIAlert
              variant="error"
              showIcon
              message={saveError}
            />
          )}

          {isDirty && (
            <div className={styles.saveBar} role="region" aria-label={t('settings.unsavedAria', undefined, 'Unsaved changes')}>
              <span className={styles.saveBarLabel}>
                {t('settings.unsavedLabel', undefined, 'Unsaved changes')}
              </span>
              <div className={styles.saveBarActions}>
                <UIButton
                  variant="default"
                  disabled={isSaving}
                  onClick={handleDiscard}
                >
                  {t('settings.discard', undefined, 'Discard')}
                </UIButton>
                <UIButton
                  variant="primary"
                  loading={isSaving}
                  disabled={!projectId || casesPathInvalid}
                  onClick={() => void handleSave()}
                >
                  {t('settings.saveChanges', undefined, 'Save changes')}
                </UIButton>
              </div>
            </div>
          )}
        </div>
      )}
    </UIPage>
  );
}
