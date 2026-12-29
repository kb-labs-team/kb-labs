import * as React from 'react';
import {
  UIButton,
  UIEmptyState,
  UIErrorState,
  UIIcon,
  UIPageHeader,
  UISegmented,
  UISkeletonList,
  UITag,
  formatErrorMessage,
  studioFetch,
  useAsyncAction,
  useData,
  useMutateData,
  usePluginI18n,
  usePluginScope,
  useProjectScope,
} from '@kb-labs/sdk/studio';
import {
  QUALITY_BASE_PATH,
  QUALITY_ROUTES,
  type QualityPolicy,
  type SettingsPreviewRequest,
  type SettingsPreviewResponse,
  type SettingsResponse,
  type UpdateSettingsRequest,
  type UpdateSettingsResponse,
} from '../../contracts/index.js';
import {
  SettingsBudgetsSection,
  type CeilingTransitionChoice,
} from './SettingsBudgetsSection';
import { SettingsClassificationSection } from './SettingsClassificationSection';
import { SettingsGuardrailsSection } from './SettingsGuardrailsSection';
import { SettingsProvidersAndGuardsSection } from './SettingsProvidersAndGuardsSection';
import styles from './QualityStudio.module.css';

export type SettingsSectionFilter = 'all' | 'budgets' | 'guards' | 'classification';

export interface SettingsViewProps {
  canManage: boolean;
  initialSection?: SettingsSectionFilter;
  onViewStandards: () => void;
  onSaved?: () => void;
}

interface HostPluginSettingsDoc {
  pluginId: string;
  configSection: string;
  projectId: string;
  scope: 'project' | 'user';
  expectedRevision: string;
  registrationId?: string;
}

const HOST_PLUGIN_SETTINGS_PATH = '/api/v1/plugins/settings';

function serializeEditablePolicy(policy: QualityPolicy | null): string {
  if (!policy) {
    return '';
  }
  return JSON.stringify({
    budgets: policy.budgets,
    classification: policy.classification,
    zones: policy.zones,
    diffGuards: policy.diffGuards,
    externalRatchets: policy.externalRatchets,
    agentGuardrails: policy.agentGuardrails,
  });
}

export function SettingsView({
  canManage,
  initialSection = 'all',
  onViewStandards,
  onSaved,
}: SettingsViewProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/quality');
  const projectScopeId = useProjectScope();
  const pluginScope = usePluginScope();
  const activeProjectId = projectScopeId ?? pluginScope?.projectId ?? null;

  const [sectionFilter, setSectionFilter] = React.useState<SettingsSectionFilter>(initialSection);

  React.useEffect(() => {
    setSectionFilter(initialSection);
  }, [initialSection]);

  const { data, isLoading, isError, error, refetch } = useData<SettingsResponse>(
    `${QUALITY_BASE_PATH}${QUALITY_ROUTES.SETTINGS}`,
    { enabled: canManage },
  );

  const previewMutation = useMutateData<
    SettingsPreviewRequest,
    SettingsPreviewResponse
  >(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.SETTINGS_PREVIEW}`, 'POST');

  const saveMutation = useMutateData<
    UpdateSettingsRequest,
    UpdateSettingsResponse
  >(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.SETTINGS}`, 'PUT');

  const loadedPolicyJson = serializeEditablePolicy(data?.policy ?? null);
  const [syncedPolicyJson, setSyncedPolicyJson] = React.useState<string>(loadedPolicyJson);
  const [draftPolicy, setDraftPolicy] = React.useState<QualityPolicy | null>(() =>
    data?.policy ? structuredClone(data.policy) : null,
  );
  const [preview, setPreview] = React.useState<SettingsPreviewResponse | null>(null);
  const [applyTransition, setApplyTransition] = React.useState<CeilingTransitionChoice>('none');

  if (data?.policy && loadedPolicyJson !== syncedPolicyJson) {
    setSyncedPolicyJson(loadedPolicyJson);
    setDraftPolicy(structuredClone(data.policy));
  }

  const draftBudgetsKey = draftPolicy ? JSON.stringify(draftPolicy.budgets) : '';
  const draftClassKey = draftPolicy ? JSON.stringify(draftPolicy.classification) : '';
  const baseBudgetsKey = data?.policy ? JSON.stringify(data.policy.budgets) : '';
  const baseClassKey = data?.policy ? JSON.stringify(data.policy.classification) : '';
  const previewMutateRef = React.useRef(previewMutation.mutateAsync);
  previewMutateRef.current = previewMutation.mutateAsync;

  // Debounced 250ms dry-run preview whenever budgets or classification change
  React.useEffect(() => {
    if (!canManage || !draftBudgetsKey || !draftClassKey || !baseBudgetsKey || !baseClassKey) {
      return;
    }
    if (draftBudgetsKey === baseBudgetsKey && draftClassKey === baseClassKey) {
      setPreview(null);
      setApplyTransition('none');
      return;
    }

    let cancelled = false;
    const budgetsPayload = JSON.parse(draftBudgetsKey) as QualityPolicy['budgets'];
    const classificationPayload = JSON.parse(draftClassKey) as QualityPolicy['classification'];
    const timer = globalThis.setTimeout(() => {
      void previewMutateRef
        .current({
          budgets: budgetsPayload,
          classification: classificationPayload,
        })
        .then((res) => {
          if (cancelled) {
            return;
          }
          setPreview(res);
          if (res.transition.kind === 'offer-freeze') {
            setApplyTransition('freeze');
          } else if (res.transition.kind === 'offer-tighten') {
            setApplyTransition('tighten');
          } else if (res.transition.kind === 'offer-lock-strict') {
            setApplyTransition('lock-strict');
          } else {
            setApplyTransition('none');
          }
        })
        .catch(() => {
          // Non-fatal dry-run preview error
        });
    }, 250);

    return () => {
      cancelled = true;
      globalThis.clearTimeout(timer);
    };
  }, [baseBudgetsKey, baseClassKey, canManage, draftBudgetsKey, draftClassKey]);

  const saveAction = useAsyncAction(
    async () => {
      if (!draftPolicy) {
        return undefined;
      }

      let persistedViaHostConfig = false;
      if (activeProjectId) {
        const query = new URLSearchParams({
          projectId: activeProjectId,
          pluginId: '@kb-labs/quality',
          scope: 'project',
        });
        const hostDoc = await studioFetch<HostPluginSettingsDoc>(
          `${HOST_PLUGIN_SETTINGS_PATH}?${query.toString()}`,
        );
        if (hostDoc && typeof hostDoc.expectedRevision === 'string') {
          await studioFetch(HOST_PLUGIN_SETTINGS_PATH, {
            method: 'PATCH',
            body: JSON.stringify({
              projectId: activeProjectId,
              pluginId: '@kb-labs/quality',
              scope: 'project',
              expectedRevision: hostDoc.expectedRevision,
              ...(hostDoc.registrationId ? { registrationId: hostDoc.registrationId } : {}),
              set: {
                budgets: draftPolicy.budgets,
                classification: draftPolicy.classification,
                zones: draftPolicy.zones,
                diffGuards: draftPolicy.diffGuards,
                externalRatchets: draftPolicy.externalRatchets,
                agentGuardrails: draftPolicy.agentGuardrails,
              },
            }),
          });
          persistedViaHostConfig = true;
        }
      }

      const res = await saveMutation.mutateAsync({
        policy: draftPolicy,
        applyCeilingTransition: applyTransition,
        reconcileRatchets: !persistedViaHostConfig,
      });
      await refetch();
      setPreview(null);
      setApplyTransition('none');
      onSaved?.();
      return res;
    },
    {
      successMessage: t(
        'settings.saveBar.savedToast',
        undefined,
        'Saved quality settings to kb.config.jsonc (plugins.quality)',
      ),
    },
  );

  // RBAC Gate: Non-admins see a calm read-only empty state
  if (!canManage) {
    return (
      <div className={styles.settingsPageWrap}>
        <UIPageHeader
          title={t('settings.title', undefined, 'Quality settings')}
          description={t(
            'settings.description',
            undefined,
            'Configure modularity budgets, codebase classification, new-code guards, and agent guardrails.',
          )}
        />
        <div className={styles.settingsStack}>
          <section className={styles.panelSurface}>
            <UIEmptyState
              icon={<UIIcon name="lock" />}
              title={t(
                'settings.readonly.title',
                undefined,
                'Quality policies are managed by project admins',
              )}
              description={t(
                'settings.readonly.description',
                undefined,
                'You can inspect active budgets, tighten debt ceilings downward as violations are fixed, and copy agent refactoring briefs from the Standards and Hotspots tabs.',
              )}
              action={
                <UIButton variant="default" onClick={onViewStandards}>
                  {t('settings.readonly.viewStandards', undefined, 'View active standards')}
                </UIButton>
              }
            />
          </section>
        </div>
      </div>
    );
  }

  if (isLoading && !data) {
    return (
      <div className={styles.settingsPageWrap}>
        <UIPageHeader
          title={t('settings.title', undefined, 'Quality settings')}
          description={t(
            'settings.description',
            undefined,
            'Configure modularity budgets, codebase classification, new-code guards, and agent guardrails.',
          )}
        />
        <div className={styles.settingsStack}>
          <UISkeletonList rows={4} sections={3} />
        </div>
      </div>
    );
  }

  if (isError && !data) {
    return (
      <div className={styles.settingsPageWrap}>
        <UIPageHeader
          title={t('settings.title', undefined, 'Quality settings')}
          description={t(
            'settings.description',
            undefined,
            'Configure modularity budgets, codebase classification, new-code guards, and agent guardrails.',
          )}
        />
        <div className={styles.settingsStack}>
          <UIErrorState
            layout="panel"
            title={t('settings.loadErrorTitle', undefined, 'Could not load quality settings')}
            description={formatErrorMessage(
              error,
              t(
                'settings.loadErrorDesc',
                undefined,
                'The quality settings endpoint did not respond.',
              ),
            )}
            showRetry
            retryText={t('common.retry', undefined, 'Retry')}
            onRetry={() => void refetch()}
          />
        </div>
      </div>
    );
  }

  if (!data || !draftPolicy) {
    return <UISkeletonList rows={4} sections={3} />;
  }

  const isDirty = serializeEditablePolicy(draftPolicy) !== loadedPolicyJson;
  const prodOrderInvalid =
    draftPolicy.budgets.prodFileLines.warn >= draftPolicy.budgets.prodFileLines.error;
  const testOrderInvalid =
    draftPolicy.budgets.testFileLines.warn >= draftPolicy.budgets.testFileLines.error;
  const hasValidationError = prodOrderInvalid || testOrderInvalid;
  const devkitActive = data.providers.some((p) => p.id === 'devkit' && p.available);

  const showBudgetsAndAgents = sectionFilter === 'all' || sectionFilter === 'budgets';
  const showGuardsAndProviders = sectionFilter === 'all' || sectionFilter === 'guards';
  const showClassification = sectionFilter === 'all' || sectionFilter === 'classification';

  return (
    <div className={styles.settingsPageWrap}>
      <UIPageHeader
        title={t('settings.title', undefined, 'Quality settings')}
        description={
          <span className={styles.pageHeaderDesc}>
            {t(
              'settings.description',
              undefined,
              'Configure modularity budgets, codebase classification, new-code guards, and agent guardrails.',
            )}
          </span>
        }
        actions={
          <UIButton variant="text" size="small" onClick={onViewStandards}>
            {t('overview.ceilings.viewAll', undefined, 'View all standards →')}
          </UIButton>
        }
      />

      <div className={styles.settingsStack}>
        <div className={styles.settingsTopBar}>
          <div className={styles.settingsProvenanceBar}>
            <div className={styles.settingsProvenanceText}>
              <span className={styles.settingsProvenanceLabel}>
                {t(
                  'settings.provenance.title',
                  undefined,
                  'Plugin configuration (kb.config.jsonc → plugins.quality)',
                )}
              </span>
              <span className={styles.settingsProvenanceTiming}>
                {t(
                  'settings.provenance.inlineTiming',
                  { section: data.configSection },
                  'Stored in the plugins section of kb.config.jsonc and applied immediately without restarting Studio.',
                )}
              </span>
            </div>
            <div className={styles.zonePills}>
              {!data.hasCustomConfig && (
                <UITag variant="neutral">
                  {t('settings.provenance.defaultsTag', undefined, 'Defaults')}
                </UITag>
              )}
            </div>
          </div>

          <div className={styles.settingsFilterRow}>
            <UISegmented
              size="small"
              value={sectionFilter}
              options={[
                { label: t('settings.nav.all', undefined, 'All sections'), value: 'all' },
                {
                  label: t('settings.nav.budgets', undefined, 'Budgets & agents'),
                  value: 'budgets',
                },
                {
                  label: t('settings.nav.guards', undefined, 'Code guards & engines'),
                  value: 'guards',
                },
                {
                  label: t('settings.nav.classification', undefined, 'Files & zones'),
                  value: 'classification',
                },
              ]}
              onChange={(val) => setSectionFilter(String(val) as SettingsSectionFilter)}
            />
          </div>
        </div>

        {showBudgetsAndAgents && (
          <>
            <SettingsBudgetsSection
              budgets={draftPolicy.budgets}
              prodOrderInvalid={prodOrderInvalid}
              testOrderInvalid={testOrderInvalid}
              preview={preview}
              applyTransition={applyTransition}
              onChangeBudgets={(updater) =>
                setDraftPolicy((prev) =>
                  prev ? { ...prev, budgets: updater(prev.budgets) } : prev,
                )
              }
              onChangeTransition={setApplyTransition}
            />

            <SettingsGuardrailsSection
              agentGuardrails={draftPolicy.agentGuardrails}
              onChangeGuardrails={(updater) =>
                setDraftPolicy((prev) =>
                  prev ? { ...prev, agentGuardrails: updater(prev.agentGuardrails) } : prev,
                )
              }
            />
          </>
        )}

        {showGuardsAndProviders && (
          <SettingsProvidersAndGuardsSection
            providers={data.providers}
            diffGuards={draftPolicy.diffGuards}
            onChangeDiffGuards={(updater) =>
              setDraftPolicy((prev) =>
                prev ? { ...prev, diffGuards: updater(prev.diffGuards) } : prev,
              )
            }
          />
        )}

        {showClassification && (
          <SettingsClassificationSection
            classification={draftPolicy.classification}
            zones={draftPolicy.zones}
            devkitActive={devkitActive}
            onChangeClassification={(updater) =>
              setDraftPolicy((prev) =>
                prev ? { ...prev, classification: updater(prev.classification) } : prev,
              )
            }
            onChangeZones={(updater) =>
              setDraftPolicy((prev) =>
                prev ? { ...prev, zones: updater(prev.zones) } : prev,
              )
            }
          />
        )}

        {isDirty && (
          <div className={styles.stickySaveBar} role="region">
            <span className={styles.stickySaveLabel}>
              {t(
                'settings.saveBar.unsaved',
                { section: data.configSection },
                `Unsaved changes for ${data.configSection}`,
              )}
            </span>
            <div className={styles.stickySaveActions}>
              <UIButton
                variant="default"
                disabled={saveAction.isPending}
                onClick={() => {
                  setDraftPolicy(structuredClone(data.policy));
                  setPreview(null);
                  setApplyTransition('none');
                }}
              >
                {t('settings.saveBar.discard', undefined, 'Discard')}
              </UIButton>

              <UIButton
                variant="primary"
                disabled={hasValidationError}
                loading={saveAction.isPending}
                onClick={() => void saveAction.run()}
              >
                {t('settings.saveBar.save', undefined, 'Save settings')}
              </UIButton>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
