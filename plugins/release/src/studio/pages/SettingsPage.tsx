/**
 * Dedicated Release Settings page (`/p/release/settings`).
 *
 * Self-service, repo-agnostic configuration for `@kb-labs/release`:
 *   1. Repository
 *   2. Workflows & Tracks (with live Discover from GitHub)
 *   3. Channels & Approvals
 *   + Collapsed Advanced settings (Sync/Reliability thresholds, workflow overrides,
 *     read-only Checks & Flows, CLI doctor command, effective JSON preview)
 *
 * Zero credentials are ever displayed, edited, or persisted here.
 */

import * as React from 'react';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UICodeBlock,
  UIEmptyState,
  UIErrorState,
  UIField,
  UIIcon,
  UIInput,
  UIInputNumber,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UIStatusMark,
  UISwitch,
  UITag,
  UITimestamp,
  formatErrorMessage,
  useAsyncAction,
  useData,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  CfrScope,
  DiscoverWorkflowsRequest,
  DiscoverWorkflowsResponse,
  ReleaseSettings,
  ReleaseSettingsResponse,
} from '../../contracts/schema/settings.schema.js';
import type {
  ReliabilityChannel,
  ReleaseOperation,
  ReleaseTrack,
} from '../../contracts/schema/reliability.schema.js';
import {
  addRerunJobPattern,
  areSettingsDraftsEqual,
  mergeDiscoveredWorkflows,
  normalizeSettingsPayload,
  toSettingsDraft,
  validateSettingsDraft,
  type ReleaseSettingsDraft,
  type WorkflowMappingDraftRow,
} from '../components/settings-logic';
import './ReleasePage.css';

const OPERATIONS: ReleaseOperation[] = [
  'plan',
  'build',
  'verify',
  'stage',
  'publish',
  'promote',
  'smoke',
  'rollback',
  'train',
  'unknown',
];

const TRACKS: ReleaseTrack[] = [
  'npm',
  'images',
  'binaries',
  'native',
  'marketplace',
  'platform',
  'other',
];

const CHANNELS: Array<ReliabilityChannel | ''> = ['', 'stable', 'canary', 'rc', 'candidate', 'unknown'];

function SettingsPage() {
  const { t } = usePluginI18n('@kb-labs/release');

  const {
    data,
    isLoading,
    error,
    refetch,
  } = useData<ReleaseSettingsResponse>('/v1/plugins/release/settings');

  const { mutateAsync: saveSettings } = useMutateData<ReleaseSettings, ReleaseSettingsResponse>(
    '/v1/plugins/release/settings',
    'PUT',
  );

  const { mutateAsync: discoverWorkflows } = useMutateData<
    DiscoverWorkflowsRequest,
    DiscoverWorkflowsResponse
  >('/v1/plugins/release/settings/discover-workflows', 'POST');

  const [baseline, setBaseline] = React.useState<ReleaseSettingsDraft | null>(null);
  const [draft, setDraft] = React.useState<ReleaseSettingsDraft | null>(null);
  const [newRerunJob, setNewRerunJob] = React.useState('');
  const [discoverNotice, setDiscoverNotice] = React.useState<string | null>(null);
  const [hiddenDiscovered, setHiddenDiscovered] = React.useState<DiscoverWorkflowsResponse['workflows']>([]);

  const initialDraft = React.useMemo(
    () => (data?.settings ? toSettingsDraft(data.settings) : null),
    [data?.settings],
  );

  React.useEffect(() => {
    if (initialDraft && !baseline) {
      setBaseline(initialDraft);
      setDraft(initialDraft);
    }
  }, [initialDraft, baseline]);

  const activeBaseline = baseline ?? initialDraft;
  const activeDraft = draft ?? initialDraft;

  const isDirty = React.useMemo(
    () => Boolean(activeDraft && activeBaseline && !areSettingsDraftsEqual(activeDraft, activeBaseline)),
    [activeDraft, activeBaseline],
  );

  const validationErrors = React.useMemo(
    () => (activeDraft ? validateSettingsDraft(activeDraft) : {}),
    [activeDraft],
  );

  const hasValidationErrors = Object.keys(validationErrors).length > 0;

  const saveAction = useAsyncAction(
    async () => {
      if (!activeDraft) {
        throw new Error('Settings not loaded');
      }
      const payload = normalizeSettingsPayload(activeDraft);
      const updated = await saveSettings(payload);
      const nextDraft = toSettingsDraft(updated.settings);
      setBaseline(nextDraft);
      setDraft(nextDraft);
      await refetch();
      return updated;
    },
    {
      errorMode: 'inline',
      successMessage: () => t('settings.saveSuccess', undefined, 'Release settings saved'),
    },
  );

  const discoverAction = useAsyncAction(
    async () => {
      const targetRepo = draft?.repository.trim() || data?.detectedRepo || undefined;
      const res = await discoverWorkflows(targetRepo ? { repo: targetRepo } : {});
      setDraft((prev) => {
        if (!prev) {
          return prev;
        }
        const merged = mergeDiscoveredWorkflows(prev.workflowMappings, res.workflows, { releaseOnly: true });
        const addedCount = merged.length - prev.workflowMappings.length;
        const addedSet = new Set(merged.map((row) => row.workflow.trim().toLowerCase()));
        const remaining = res.workflows.filter((wf) => {
          const fileName = (wf.path.split('/').pop() ?? wf.path).toLowerCase();
          return !addedSet.has(fileName) && !addedSet.has(wf.name.trim().toLowerCase());
        });
        setHiddenDiscovered(remaining);
        setDiscoverNotice(
          t(
            'settings.workflows.discoverSuccess',
            { count: addedCount, total: res.workflows.length, repo: res.repo },
            `Added ${addedCount} release workflow(s) from ${res.repo} (${res.workflows.length} total found)`,
          ),
        );
        return {
          ...prev,
          repository: prev.repository.trim() ? prev.repository : res.repo,
          workflowMappings: merged,
        };
      });
      return res;
    },
    {
      errorMode: 'inline',
    },
  );

  const handleReset = () => {
    if (baseline) {
      setDraft(baseline);
      setDiscoverNotice(null);
      setHiddenDiscovered([]);
    }
  };

  const updateField = <K extends keyof ReleaseSettingsDraft>(
    key: K,
    value: ReleaseSettingsDraft[K],
  ) => {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const updateMappingRow = (
    id: string,
    patch: Partial<WorkflowMappingDraftRow>,
  ) => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            workflowMappings: prev.workflowMappings.map((row) =>
              row.id === id ? { ...row, ...patch } : row,
            ),
          }
        : prev,
    );
  };

  const addMappingRow = () => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            workflowMappings: [
              ...prev.workflowMappings,
              {
                id: `custom-${Date.now()}-${prev.workflowMappings.length}`,
                workflow: '',
                operation: 'publish',
                track: 'npm',
                channel: '',
              },
            ],
          }
        : prev,
    );
  };

  const removeMappingRow = (id: string) => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            workflowMappings: prev.workflowMappings.filter((row) => row.id !== id),
          }
        : prev,
    );
  };

  const handleAddRerunJob = () => {
    if (!draft) {
      return;
    }
    const next = addRerunJobPattern(draft.eligibleRerunJobs, newRerunJob);
    if (next.length !== draft.eligibleRerunJobs.length) {
      updateField('eligibleRerunJobs', next);
    }
    setNewRerunJob('');
  };

  const handleRemoveRerunJob = (pattern: string) => {
    if (!draft) {
      return;
    }
    updateField(
      'eligibleRerunJobs',
      draft.eligibleRerunJobs.filter((item) => item !== pattern),
    );
  };

  const operationLabel = (op: ReleaseOperation) => {
    const fallbacks: Record<ReleaseOperation, string> = {
      plan: 'Plan',
      build: 'Build',
      verify: 'Verify',
      stage: 'Stage',
      publish: 'Publish',
      promote: 'Promote',
      smoke: 'Smoke',
      rollback: 'Rollback',
      train: 'Train',
      unknown: 'Other',
    };
    return t(`reliability.operation.${op}`, undefined, fallbacks[op]);
  };

  const trackLabel = (tr: ReleaseTrack) => {
    const fallbacks: Record<ReleaseTrack, string> = {
      npm: 'npm',
      images: 'Containers',
      binaries: 'Binaries',
      native: 'Native',
      marketplace: 'Marketplace',
      platform: 'Platform',
      other: 'Other',
    };
    return t(`reliability.track.${tr}`, undefined, fallbacks[tr]);
  };

  const channelLabel = (ch: ReliabilityChannel | '') => {
    if (!ch) {
      return t('settings.workflows.channelAuto', undefined, 'Auto');
    }
    const fallbacks: Record<ReliabilityChannel, string> = {
      stable: 'Stable',
      canary: 'Canary',
      rc: 'RC',
      candidate: 'Candidate',
      unknown: 'Other',
    };
    return t(`settings.channel.${ch}`, undefined, fallbacks[ch]);
  };

  const headerActions = (
    <div className="kb-rel-header-actions">
      <UIButton disabled={!isDirty || saveAction.isPending} onClick={handleReset}>
        {t('settings.action.reset', undefined, 'Reset')}
      </UIButton>
      <UIButton
        variant="primary"
        disabled={!isDirty || hasValidationErrors}
        loading={saveAction.isPending}
        onClick={() => void saveAction.run()}
      >
        {t('settings.action.save', undefined, 'Save changes')}
      </UIButton>
    </div>
  );

  if (isLoading && !data) {
    return (
      <UIPage width="wide">
        <UIPageHeader
          title={t('page.settings.title', undefined, 'Settings')}
          description={t(
            'page.settings.description',
            undefined,
            'Repository, workflow mappings, channel rules, and reliability policy',
          )}
          actions={headerActions}
        />
        <div
          className="kb-rel-stack"
          data-ui="skeleton"
          aria-busy="true"
          aria-label={t('common.loading', undefined, 'Loading')}
        >
          <section className="kb-rel-surface">
            <div className="kb-rel-surface-header">
              <span className="kb-rel-skel" style={{ width: 104, height: 16 }} />
              <div className="kb-rel-skel-group" style={{ gap: 12 }}>
                <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 88, height: 16 }} />
                <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 112, height: 16 }} />
              </div>
            </div>
            <div className="kb-rel-settings-body">
              <div className="kb-rel-skel-field" style={{ maxWidth: 420 }}>
                <span className="kb-rel-skel" style={{ width: 82, height: 12 }} />
                <span className="kb-rel-skel kb-rel-skel--input" style={{ width: '100%' }} />
                <span className="kb-rel-skel" style={{ width: 196, height: 11 }} />
              </div>
            </div>
          </section>

          <section className="kb-rel-surface">
            <div className="kb-rel-surface-header">
              <span className="kb-rel-skel" style={{ width: 152, height: 16 }} />
              <div className="kb-rel-skel-group" style={{ gap: 8 }}>
                <span className="kb-rel-skel" style={{ width: 84, height: 30 }} />
                <span className="kb-rel-skel" style={{ width: 156, height: 30 }} />
              </div>
            </div>
            <div className="kb-rel-settings-body" style={{ gap: 10 }}>
              {[0, 1, 2].map((row) => (
                <div key={row} className="kb-rel-mapping-row">
                  <span className="kb-rel-skel kb-rel-skel--input" />
                  <span className="kb-rel-skel kb-rel-skel--input" />
                  <span className="kb-rel-skel kb-rel-skel--input" />
                  <span className="kb-rel-skel kb-rel-skel--input" />
                  <span className="kb-rel-skel" style={{ width: 24, height: 24 }} />
                </div>
              ))}
            </div>
          </section>

          <section className="kb-rel-surface">
            <div className="kb-rel-surface-header">
              <span className="kb-rel-skel" style={{ width: 168, height: 16 }} />
            </div>
            <div className="kb-rel-settings-body">
              <div className="kb-rel-settings-grid-2">
                {[0, 1].map((col) => (
                  <div key={col} className="kb-rel-skel-field">
                    <span className="kb-rel-skel" style={{ width: 96, height: 12 }} />
                    <span className="kb-rel-skel kb-rel-skel--input" style={{ width: '100%' }} />
                  </div>
                ))}
              </div>
              <div className="kb-rel-toggle-row">
                <div className="kb-rel-skel-group">
                  <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 38, height: 22 }} />
                  <span className="kb-rel-skel" style={{ width: 264, height: 14 }} />
                </div>
                <div className="kb-rel-skel-group">
                  <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 38, height: 22 }} />
                  <span className="kb-rel-skel" style={{ width: 292, height: 14 }} />
                </div>
              </div>
            </div>
          </section>

          <div className="kb-rel-disclosure">
            <div className="kb-rel-skel-row">
              <span className="kb-rel-skel" style={{ width: 136, height: 15 }} />
              <span className="kb-rel-skel" style={{ width: 14, height: 14 }} />
            </div>
          </div>
        </div>
      </UIPage>
    );
  }

  if (error && !data) {
    return (
      <UIPage width="wide">
        <UIPageHeader
          title={t('page.settings.title', undefined, 'Settings')}
          description={t(
            'page.settings.description',
            undefined,
            'Repository, workflow mappings, channel rules, and reliability policy',
          )}
        />
        <UIErrorState
          layout="panel"
          title={t('settings.loadError', undefined, 'Could not load release settings')}
          description={formatErrorMessage(error)}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() => void refetch()}
        />
      </UIPage>
    );
  }

  if (!activeDraft || !data) {
    return null;
  }

  const effectivePreview = JSON.stringify(normalizeSettingsPayload(activeDraft), null, 2);

  return (
    <UIPage width="wide">
      <UIPageHeader
        title={t('page.settings.title', undefined, 'Settings')}
        description={t(
          'page.settings.description',
          undefined,
          'Repository, workflow mappings, channel rules, and reliability policy',
        )}
        actions={headerActions}
      />

      <div className="kb-rel-stack">
        {saveAction.error && (
          <UIAlert variant="error" showIcon message={formatErrorMessage(saveAction.error)} />
        )}

        {data.updatedAt && (
          <div className="kb-rel-inline-meta kb-rel-approval-desc">
            <span>
              {t('settings.lastSaved', undefined, 'Last saved')}{' '}
              <UITimestamp value={data.updatedAt} mode="relative" />
            </span>
          </div>
        )}

        {/* Section 1: Repository */}
        <section className="kb-rel-surface">
          <div className="kb-rel-surface-header">
            <div className="kb-rel-surface-title-group">
              <h2 className="kb-rel-surface-title">
                {t('settings.section.repoSimple.title', undefined, 'Repository')}
              </h2>
            </div>
            <div className="kb-rel-readiness-row">
              <UIStatusMark
                tone={data.readiness.githubAuthAvailable ? 'success' : 'warning'}
                label={t('settings.readiness.githubAuth', undefined, 'GitHub auth')}
              />
              <UIStatusMark
                tone={data.readiness.documentDatabaseAvailable ? 'success' : 'warning'}
                label={t('settings.readiness.database', undefined, 'Database storage')}
              />
            </div>
          </div>

          <div className="kb-rel-settings-body">
            <UIField
              label={t('settings.repo.label', undefined, 'Repository')}
              htmlFor="release-settings-repo"
              error={
                validationErrors.repository
                  ? t(validationErrors.repository, undefined, 'Use owner/repo format')
                  : undefined
              }
              hint={
                data.detectedRepo
                  ? t(
                      'settings.repo.detectedHint',
                      { repo: data.detectedRepo },
                      `Detected remote: ${data.detectedRepo}`,
                    )
                  : t('settings.repo.hint', undefined, 'GitHub repository slug in owner/repo format.')
              }
            >
              <UIInput
                id="release-settings-repo"
                value={activeDraft.repository}
                placeholder={data.detectedRepo ?? 'owner/repo'}
                onChange={(val) => updateField('repository', val)}
              />
            </UIField>
          </div>
        </section>

        {/* Section 2: Workflows & Tracks Mapping */}
        <section className="kb-rel-surface">
          <div className="kb-rel-surface-header">
            <div className="kb-rel-surface-title-group">
              <h2 className="kb-rel-surface-title">
                {t('settings.section.workflows.title', undefined, 'Workflows & Tracks')}
              </h2>
              <span className="kb-rel-surface-count">{activeDraft.workflowMappings.length}</span>
            </div>
            <div className="kb-rel-header-actions">
              <UIButton onClick={addMappingRow}>
                {t('settings.workflows.addRow', undefined, 'Add row')}
              </UIButton>
              <UIButton
                loading={discoverAction.isPending}
                onClick={() => void discoverAction.run()}
                icon={<UIIcon name="CloudDownloadOutlined" />}
              >
                {t('settings.workflows.discover', undefined, 'Discover from GitHub')}
              </UIButton>
            </div>
          </div>

          <div className="kb-rel-settings-body">
            {discoverAction.error && (
              <UIAlert variant="error" showIcon message={formatErrorMessage(discoverAction.error)} />
            )}
            {discoverNotice && (
              <UIAlert
                variant="info"
                showIcon
                message={discoverNotice}
                action={
                  hiddenDiscovered.length > 0 ? (
                    <UIButton
                      size="small"
                      onClick={() => {
                        setDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                workflowMappings: mergeDiscoveredWorkflows(
                                  prev.workflowMappings,
                                  hiddenDiscovered,
                                  { releaseOnly: false },
                                ),
                              }
                            : prev,
                        );
                        setHiddenDiscovered([]);
                      }}
                    >
                      {t(
                        'settings.workflows.includeAllCi',
                        { count: hiddenDiscovered.length },
                        `Include all ${hiddenDiscovered.length} CI workflows`,
                      )}
                    </UIButton>
                  ) : undefined
                }
              />
            )}

            {activeDraft.workflowMappings.length === 0 ? (
              <UIEmptyState
                description={t(
                  'settings.workflows.empty',
                  undefined,
                  'No workflow mappings configured yet. Discover workflows from GitHub or add a row manually.',
                )}
              />
            ) : (
              <div className="kb-rel-mapping-list">
                <div className="kb-rel-mapping-head">
                  <span>{t('settings.workflows.colWorkflow', undefined, 'Workflow file or name')}</span>
                  <span>{t('reliability.col.operation', undefined, 'Operation')}</span>
                  <span>{t('reliability.col.track', undefined, 'Track')}</span>
                  <span>{t('reliability.filter.channel', undefined, 'Channel')}</span>
                  <span aria-hidden="true" />
                </div>

                {activeDraft.workflowMappings.map((row) => (
                  <div key={row.id} className="kb-rel-mapping-row">
                    <UIInput
                      value={row.workflow}
                      placeholder={t('settings.workflows.placeholder', undefined, 'release.yml')}
                      onChange={(val) => updateMappingRow(row.id, { workflow: val })}
                    />
                    <UISelect
                      style={{ width: '100%' }}
                      value={row.operation}
                      onChange={(val) => updateMappingRow(row.id, { operation: val as ReleaseOperation })}
                      options={OPERATIONS.map((op) => ({ label: operationLabel(op), value: op }))}
                    />
                    <UISelect
                      style={{ width: '100%' }}
                      value={row.track}
                      onChange={(val) => updateMappingRow(row.id, { track: val as ReleaseTrack })}
                      options={TRACKS.map((tr) => ({ label: trackLabel(tr), value: tr }))}
                    />
                    <UISelect
                      style={{ width: '100%' }}
                      value={row.channel}
                      onChange={(val) => updateMappingRow(row.id, { channel: (val as ReliabilityChannel | '') ?? '' })}
                      options={CHANNELS.map((ch) => ({ label: channelLabel(ch), value: ch }))}
                    />
                    <UIButton
                      variant="text"
                      size="small"
                      aria-label={t('settings.workflows.removeRow', undefined, 'Remove workflow mapping')}
                      icon={<UIIcon name="DeleteOutlined" />}
                      onClick={() => removeMappingRow(row.id)}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Section 3: Channels & Approvals */}
        <section className="kb-rel-surface">
          <div className="kb-rel-surface-header">
            <h2 className="kb-rel-surface-title">
              {t('settings.section.channelsSimple.title', undefined, 'Channels & Approvals')}
            </h2>
          </div>

          <div className="kb-rel-settings-body">
            <div className="kb-rel-settings-grid-2">
              <UIField
                label={t('settings.channels.stableTag', undefined, 'Stable dist-tag')}
                htmlFor="release-settings-stable-tag"
                error={
                  validationErrors.stableTag
                    ? t(validationErrors.stableTag, undefined, 'Required')
                    : undefined
                }
              >
                <UIInput
                  id="release-settings-stable-tag"
                  value={activeDraft.stableTag}
                  placeholder="latest"
                  onChange={(val) => updateField('stableTag', val)}
                />
              </UIField>

              <UIField
                label={t('settings.channels.canaryTag', undefined, 'Canary dist-tag')}
                htmlFor="release-settings-canary-tag"
                error={
                  validationErrors.canaryTag
                    ? t(validationErrors.canaryTag, undefined, 'Required')
                    : undefined
                }
              >
                <UIInput
                  id="release-settings-canary-tag"
                  value={activeDraft.canaryTag}
                  placeholder="canary"
                  onChange={(val) => updateField('canaryTag', val)}
                />
              </UIField>
            </div>

            <div className="kb-rel-toggle-row">
              <UISwitch
                checked={activeDraft.requireApproval}
                onChange={(checked) => updateField('requireApproval', checked)}
                label={t('settings.channels.requireApproval', undefined, 'Require explicit approval before production promotion')}
              />
              <UISwitch
                checked={activeDraft.requireSmokeBeforePromote}
                onChange={(checked) => updateField('requireSmokeBeforePromote', checked)}
                label={t('settings.channels.requireSmoke', undefined, 'Require passing smoke check before promoting to Stable')}
              />
            </div>
          </div>
        </section>

        {/* Collapsed Advanced settings */}
        <div className="kb-rel-disclosure">
          <UIAccordion
            ghost
            size="small"
            items={[
              {
                key: 'advanced-settings',
                label: t('settings.advanced.title', undefined, 'Advanced settings'),
                children: (
                  <div className="kb-rel-stack">
                    {/* Sync & Reliability thresholds */}
                    <div className="kb-rel-settings-body">
                      <h3 className="kb-rel-changelog-heading">
                        {t('settings.section.reliability.title', undefined, 'Reliability & Retry Policy')}
                      </h3>
                      <div className="kb-rel-settings-grid">
                        <UIField
                          label={t('settings.sync.maxRunsLabel', undefined, 'Max sync runs')}
                          htmlFor="release-settings-max-runs"
                          error={
                            validationErrors.maxSyncRuns
                              ? t(validationErrors.maxSyncRuns, undefined, 'Enter a value between 5 and 100')
                              : undefined
                          }
                          hint={t('settings.sync.maxRunsHint', undefined, 'Recent workflow runs fetched per sync (5–100).')}
                        >
                          <UIInputNumber
                            id="release-settings-max-runs"
                            min={5}
                            max={100}
                            style={{ width: '100%' }}
                            value={activeDraft.maxSyncRuns}
                            onChange={(val) => updateField('maxSyncRuns', typeof val === 'number' ? val : 60)}
                          />
                        </UIField>

                        <UIField
                          label={t('settings.sync.maxJobsLabel', undefined, 'Max job detail fetches')}
                          htmlFor="release-settings-max-jobs"
                          error={
                            validationErrors.maxJobDetailFetches
                              ? t(validationErrors.maxJobDetailFetches, undefined, 'Enter a value between 0 and 100')
                              : undefined
                          }
                          hint={t('settings.sync.maxJobsHint', undefined, 'Failed runs inspected for root-cause classification (0–100).')}
                        >
                          <UIInputNumber
                            id="release-settings-max-jobs"
                            min={0}
                            max={100}
                            style={{ width: '100%' }}
                            value={activeDraft.maxJobDetailFetches}
                            onChange={(val) => updateField('maxJobDetailFetches', typeof val === 'number' ? val : 15)}
                          />
                        </UIField>

                        <UIField
                          label={t('settings.reliability.minSampleSize', undefined, 'Minimum sample size')}
                          htmlFor="release-settings-min-sample"
                          error={
                            validationErrors.minSampleSize
                              ? t(validationErrors.minSampleSize, undefined, 'Enter a value between 1 and 100')
                              : undefined
                          }
                          hint={t('settings.reliability.minSampleSizeHint', undefined, 'Below this count, health shows Insufficient data.')}
                        >
                          <UIInputNumber
                            id="release-settings-min-sample"
                            min={1}
                            max={100}
                            style={{ width: '100%' }}
                            value={activeDraft.minSampleSize}
                            onChange={(val) => updateField('minSampleSize', typeof val === 'number' ? val : 5)}
                          />
                        </UIField>

                        <UIField
                          label={t('settings.reliability.staleAfterHours', undefined, 'Stale after (hours)')}
                          htmlFor="release-settings-stale-hours"
                          error={
                            validationErrors.staleAfterHours
                              ? t(validationErrors.staleAfterHours, undefined, 'Enter a value between 1 and 720')
                              : undefined
                          }
                          hint={t('settings.reliability.staleAfterHoursHint', undefined, 'Warn when last sync is older than this threshold.')}
                        >
                          <UIInputNumber
                            id="release-settings-stale-hours"
                            min={1}
                            max={720}
                            style={{ width: '100%' }}
                            value={activeDraft.staleAfterHours}
                            onChange={(val) => updateField('staleAfterHours', typeof val === 'number' ? val : 24)}
                          />
                        </UIField>

                        <UIField
                          label={t('settings.reliability.cfrScopeLabel', undefined, 'Change failure scope')}
                          hint={t(
                            'settings.reliability.cfrScopeHint',
                            undefined,
                            'Count only production releases or all completed runs in Change Failure Rate.',
                          )}
                        >
                          <UISegmented
                            value={activeDraft.cfrScope}
                            onChange={(val) => updateField('cfrScope', val as CfrScope)}
                            options={[
                              {
                                label: t('reliability.cfrScope.production', undefined, 'Production only'),
                                value: 'production',
                              },
                              {
                                label: t('reliability.cfrScope.all', undefined, 'All runs'),
                                value: 'all',
                              },
                            ]}
                          />
                        </UIField>
                      </div>

                      <UIField
                        label={t('settings.reliability.eligibleRerunJobs', undefined, 'Eligible rerun job patterns')}
                        htmlFor="release-settings-rerun-job"
                        hint={t(
                          'settings.reliability.eligibleRerunJobsHint',
                          undefined,
                          'Job names safe to retry automatically on transient failures.',
                        )}
                      >
                        <div className="kb-rel-tag-editor">
                          <div className="kb-rel-header-actions">
                            <UIInput
                              id="release-settings-rerun-job"
                              value={newRerunJob}
                              placeholder={t('settings.reliability.rerunPlaceholder', undefined, 'e.g. smoke-test')}
                              onChange={setNewRerunJob}
                              onPressEnter={handleAddRerunJob}
                            />
                            <UIButton onClick={handleAddRerunJob} disabled={!newRerunJob.trim()}>
                              {t('settings.reliability.addPattern', undefined, 'Add')}
                            </UIButton>
                          </div>

                          {activeDraft.eligibleRerunJobs.length > 0 && (
                            <div className="kb-rel-tag-list">
                              {activeDraft.eligibleRerunJobs.map((pattern) => (
                                <UITag
                                  key={pattern}
                                  closable
                                  onClose={() => handleRemoveRerunJob(pattern)}
                                >
                                  <span className="kb-rel-mono">{pattern}</span>
                                </UITag>
                              ))}
                            </div>
                          )}
                        </div>
                      </UIField>
                    </div>

                    {/* Workflow Overrides */}
                    <div className="kb-rel-settings-body">
                      <h3 className="kb-rel-changelog-heading">
                        {t('settings.section.overrides.title', undefined, 'Workflow Overrides')}
                      </h3>
                      <div className="kb-rel-settings-grid">
                        <UIField
                          label={t('settings.channels.platformPackage', undefined, 'Platform package')}
                          htmlFor="release-settings-platform-pkg"
                          hint={t('settings.channels.platformPackageHint', undefined, 'Optional primary npm package tracked for versions.')}
                        >
                          <UIInput
                            id="release-settings-platform-pkg"
                            value={activeDraft.platformPackage}
                            placeholder="@scope/platform"
                            onChange={(val) => updateField('platformPackage', val)}
                          />
                        </UIField>

                        <UIField
                          label={t('settings.channels.candidateWorkflow', undefined, 'Candidate build workflow')}
                          htmlFor="release-settings-candidate-wf"
                          hint={t('settings.channels.candidateWorkflowHint', undefined, 'Used to prefill candidate run IDs when promoting.')}
                        >
                          <UIInput
                            id="release-settings-candidate-wf"
                            value={activeDraft.candidateWorkflow}
                            placeholder="build-candidate.yml"
                            onChange={(val) => updateField('candidateWorkflow', val)}
                          />
                        </UIField>

                        <UIField
                          label={t('settings.channels.promoteWorkflow', undefined, 'Promote workflow')}
                          htmlFor="release-settings-promote-wf"
                        >
                          <UIInput
                            id="release-settings-promote-wf"
                            value={activeDraft.promoteWorkflow}
                            placeholder="promote.yml"
                            onChange={(val) => updateField('promoteWorkflow', val)}
                          />
                        </UIField>

                        <UIField
                          label={t('settings.channels.smokeWorkflow', undefined, 'Smoke workflow')}
                          htmlFor="release-settings-smoke-wf"
                        >
                          <UIInput
                            id="release-settings-smoke-wf"
                            value={activeDraft.smokeWorkflow}
                            placeholder="smoke.yml"
                            onChange={(val) => updateField('smokeWorkflow', val)}
                          />
                        </UIField>
                      </div>
                    </div>

                    {/* Read-only Checks & Flows + doctor + effective JSON */}
                    <div className="kb-rel-settings-body">
                      <div className="kb-rel-surface-header">
                        <h3 className="kb-rel-changelog-heading">
                          {t('settings.section.checksFlows.title', undefined, 'Checks & Flows')}
                        </h3>
                        <UITag variant="default">
                          {t('settings.readOnly', undefined, 'Read-only')}
                        </UITag>
                      </div>

                      <div className="kb-rel-settings-grid-2">
                        <div className="kb-rel-readonly-block">
                          <span className="kb-rel-changelog-heading">
                            {t('settings.checks.heading', undefined, 'Configured checks')} ({data.checksSummary.length})
                          </span>
                          {data.checksSummary.length === 0 ? (
                            <span className="kb-rel-approval-desc">
                              {t('settings.checks.empty', undefined, 'No checks configured in kb.config.')}
                            </span>
                          ) : (
                            <ul className="kb-rel-summary-list">
                              {data.checksSummary.map((check) => (
                                <li key={check.id} className="kb-rel-summary-item">
                                  <span className="kb-rel-mono">{check.id}</span>
                                  <span className="kb-rel-approval-desc">{check.name}</span>
                                  {check.disabled && (
                                    <UITag variant="default">
                                      {t('settings.checks.disabled', undefined, 'Disabled')}
                                    </UITag>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>

                        <div className="kb-rel-readonly-block">
                          <span className="kb-rel-changelog-heading">
                            {t('settings.flows.heading', undefined, 'Named flows')} ({data.flowsSummary.length})
                          </span>
                          {data.flowsSummary.length === 0 ? (
                            <span className="kb-rel-approval-desc">
                              {t('settings.flows.empty', undefined, 'No named flows configured in kb.config.')}
                            </span>
                          ) : (
                            <ul className="kb-rel-summary-list">
                              {data.flowsSummary.map((flow) => (
                                <li key={flow.id} className="kb-rel-summary-item">
                                  <span className="kb-rel-mono">{flow.id}</span>
                                  {flow.tagPattern && (
                                    <span className="kb-rel-approval-desc kb-rel-mono">{flow.tagPattern}</span>
                                  )}
                                  <UITag variant="default">
                                    {t(
                                      'settings.flows.checksCount',
                                      { count: flow.checksCount },
                                      `${flow.checksCount} checks`,
                                    )}
                                  </UITag>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </div>

                      <UICodeBlock
                        title={t('settings.doctorCommand', undefined, 'Verify environment via CLI')}
                        language="bash"
                        code="kb release doctor"
                      />

                      <div className="kb-rel-disclosure">
                        <UIAccordion
                          ghost
                          size="small"
                          items={[
                            {
                              key: 'effective-json',
                              label: t('settings.effectiveJson', undefined, 'Effective configuration (JSON)'),
                              children: (
                                <UICodeBlock language="json" code={effectivePreview} />
                              ),
                            },
                          ]}
                        />
                      </div>
                    </div>
                  </div>
                ),
              },
            ]}
          />
        </div>
      </div>
    </UIPage>
  );
}

export default SettingsPage;
