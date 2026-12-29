import * as React from 'react';
import {
  UIAccordion,
  UIButton,
  UICodeBlock,
  UICopyButton,
  UIEmptyState,
  UIErrorState,
  UIIcon,
  UIPageHeader,
  UISkeletonList,
  UITag,
  formatErrorMessage,
  useAsyncAction,
  useData,
  useMutateData,
  usePluginI18n,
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

export interface SettingsViewProps {
  canManage: boolean;
  onViewStandards: () => void;
  onSaved?: () => void;
}

function serializePolicy(policy: QualityPolicy | null): string {
  return policy ? JSON.stringify(policy) : '';
}

export function SettingsView({
  canManage,
  onViewStandards,
  onSaved,
}: SettingsViewProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/quality');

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

  const loadedPolicyJson = serializePolicy(data?.policy ?? null);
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
      const res = await saveMutation.mutateAsync({
        policy: draftPolicy,
        applyCeilingTransition: applyTransition,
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
        'Saved quality policy to .kb/quality.json',
      ),
    },
  );

  // RBAC Gate: Non-admins see a calm read-only empty state
  if (!canManage) {
    return (
      <div className={styles.settingsStack}>
        <UIPageHeader
          title={t('settings.title', undefined, 'Quality settings')}
          description={t(
            'settings.description',
            undefined,
            'Configure modularity budgets, codebase classification, new-code guards, and agent guardrails.',
          )}
        />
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
    );
  }

  if (isLoading && !data) {
    return (
      <div className={styles.settingsStack}>
        <UIPageHeader
          title={t('settings.title', undefined, 'Quality settings')}
          description={t(
            'settings.description',
            undefined,
            'Configure modularity budgets, codebase classification, new-code guards, and agent guardrails.',
          )}
        />
        <UISkeletonList rows={4} sections={3} />
      </div>
    );
  }

  if (isError && !data) {
    return (
      <div className={styles.settingsStack}>
        <UIPageHeader
          title={t('settings.title', undefined, 'Quality settings')}
          description={t(
            'settings.description',
            undefined,
            'Configure modularity budgets, codebase classification, new-code guards, and agent guardrails.',
          )}
        />
        <UIErrorState
          layout="panel"
          title={t('settings.loadErrorTitle', undefined, 'Could not load quality policy')}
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
    );
  }

  if (!data || !draftPolicy) {
    return <UISkeletonList rows={4} sections={3} />;
  }

  const isDirty = serializePolicy(draftPolicy) !== loadedPolicyJson;
  const prodOrderInvalid =
    draftPolicy.budgets.prodFileLines.warn >= draftPolicy.budgets.prodFileLines.error;
  const testOrderInvalid =
    draftPolicy.budgets.testFileLines.warn >= draftPolicy.budgets.testFileLines.error;
  const hasValidationError = prodOrderInvalid || testOrderInvalid;
  const isWritable = data.meta.isWorkspaceWritable;
  const generatedPatchJson = JSON.stringify(draftPolicy, null, 2);

  return (
    <div className={styles.settingsStack}>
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
      />

      {/* Provenance & Effect Timing Banner */}
      <section className={styles.calloutBanner}>
        <div className={styles.calloutTopRow}>
          <div className={styles.calloutTextGroup}>
            <span className={styles.calloutTitle}>
              {t('settings.provenance.title', undefined, 'Repository policy (.kb/quality.json)')}
            </span>
            <p className={styles.calloutDesc}>
              {t('settings.provenance.timing', { path: data.policyPath })}
            </p>
          </div>
          <div className={styles.zonePills}>
            {data.meta.isPolicyDirty && (
              <UITag variant="warning">
                {t('settings.provenance.dirtyTag', undefined, 'Uncommitted changes')}
              </UITag>
            )}
            {!data.policyFileExists && (
              <UITag variant="neutral">
                {t('settings.provenance.newFileTag', undefined, 'Using defaults until saved')}
              </UITag>
            )}
          </div>
        </div>
      </section>

      {/* Read-only Container Fallback */}
      {!isWritable && (
        <section className={styles.calloutBanner}>
          <div className={styles.calloutTopRow}>
            <div className={styles.calloutTextGroup}>
              <span className={styles.calloutTitle}>
                {t('settings.readonlyFs.title', undefined, 'Read-only workspace filesystem')}
              </span>
              <p className={styles.calloutDesc}>
                {t('settings.readonlyFs.desc', { path: data.policyPath })}
              </p>
            </div>
            <UICopyButton
              variant="primary"
              size="small"
              value={generatedPatchJson}
              label={t('settings.readonlyFs.copyPatch', undefined, 'Copy .kb/quality.json patch')}
            />
          </div>
          <UIAccordion
            ghost
            size="small"
            items={[
              {
                key: 'readonly-json',
                label: t(
                  'settings.readonlyFs.showJson',
                  undefined,
                  'Preview generated .kb/quality.json',
                ),
                children: (
                  <UICodeBlock
                    code={generatedPatchJson}
                    language="json"
                    copyable
                    wrappable
                    maxHeight={240}
                  />
                ),
              },
            ]}
          />
        </section>
      )}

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

      <SettingsClassificationSection
        classification={draftPolicy.classification}
        zones={draftPolicy.zones}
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

      <SettingsProvidersAndGuardsSection
        providers={data.providers}
        diffGuards={draftPolicy.diffGuards}
        onChangeDiffGuards={(updater) =>
          setDraftPolicy((prev) =>
            prev ? { ...prev, diffGuards: updater(prev.diffGuards) } : prev,
          )
        }
      />

      <SettingsGuardrailsSection
        agentGuardrails={draftPolicy.agentGuardrails}
        onChangeGuardrails={(updater) =>
          setDraftPolicy((prev) =>
            prev ? { ...prev, agentGuardrails: updater(prev.agentGuardrails) } : prev,
          )
        }
      />

      {/* Sticky bottom dirty Save / Discard bar (0 primary CTAs when clean) */}
      {isDirty && (
        <div className={styles.stickySaveBar} role="region">
          <span className={styles.stickySaveLabel}>
            {t('settings.saveBar.unsaved', { path: data.policyPath })}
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

            {isWritable ? (
              <UIButton
                variant="primary"
                disabled={hasValidationError}
                loading={saveAction.isPending}
                onClick={() => void saveAction.run()}
              >
                {t('settings.saveBar.save', undefined, 'Save policy')}
              </UIButton>
            ) : (
              <UICopyButton
                variant="primary"
                size="middle"
                value={generatedPatchJson}
                label={t(
                  'settings.readonlyFs.copyPatch',
                  undefined,
                  'Copy .kb/quality.json patch',
                )}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
