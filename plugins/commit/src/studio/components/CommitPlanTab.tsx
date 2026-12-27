/**
 * CommitPlanTab — commit plan viewer with generate/apply/push/reset actions.
 */

import { useState, useEffect, useRef } from 'react';
import {
  useData, useMutateData, useNotification, usePluginI18n, useTheme, useElapsedTimer, useAsyncAction,
  UICard, UIButton, UIEmptyState, UISpin, UISkeleton, UIAlert, UITag,
  UITooltip, UIIcon, UISpace, UICheckbox, UIInput, UIDropdown,
  UIConfirmModal, UITypographyText, UIModalConfirm, UIModalError, UIFlex,
  UISkeletonText, UIShimmerText,
} from '@kb-labs/sdk/studio';
import styles from './CommitPlanTab.module.css';

const Text = UITypographyText;

interface CommitPlanTabProps {
  scope: string;
}

interface Commit {
  id: string;
  type: string;
  scope?: string;
  message: string;
  body?: string;
  files?: string[];
  breaking?: boolean;
  reasoning?: { explanation: string; confidence?: number };
}

interface PlanData {
  plan?: { commits: Commit[] };
}

interface StatusData {
  filesChanged: number;
  hasPlan: boolean;
  planStatus: string;
  branch?: string;
  gitStatus?: {
    staged: string[];
    unstaged: string[];
    untracked: string[];
  };
  planStale?: boolean;
  planStaleReason?: string;
}

// Semantic commit type → Ant Design token color name
const TYPE_COLOR_MAP: Record<string, string> = {
  feat: 'green', fix: 'red', docs: 'blue', style: 'purple',
  refactor: 'cyan', test: 'magenta', chore: 'default', perf: 'gold',
  ci: 'blue', build: 'geekblue',
};

const GENERATE_PHRASE_ENTRIES = [
  { key: 'plan.generating.analyzing', fallback: 'Analyzing changed files…' },
  { key: 'plan.generating.grouping', fallback: 'Grouping into logical commits…' },
  { key: 'plan.generating.writing', fallback: 'Writing commit messages…' },
  { key: 'plan.generating.secrets', fallback: 'Checking for secrets…' },
] as const;

export function CommitPlanTab({ scope }: CommitPlanTabProps) {
  const { t } = usePluginI18n('@kb-labs/commit');
  const { antdToken: token } = useTheme();
  const { semantic } = useTheme();
  const notify = useNotification();

  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editMsg, setEditMsg] = useState('');
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const [allowSecrets, setAllowSecrets] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [genStartedAt, setGenStartedAt] = useState<string | undefined>(undefined);
  const [phraseIdx, setPhraseIdx] = useState(0);
  const [llmAdapterMissing, setLlmAdapterMissing] = useState(false);
  const pendingSecretConfirm = useRef<ReturnType<typeof UIModalConfirm> | null>(null);

  useEffect(() => () => {
    pendingSecretConfirm.current?.destroy();
    pendingSecretConfirm.current = null;
  }, []);

  const { data: statusData, isLoading: statusLoading, refetch: refetchStatus } = useData<StatusData>(
    '/v1/plugins/commit/status', { params: { scope }, enabled: !!scope },
  );
  const { data: planData, refetch: refetchPlan } = useData<PlanData>(
    '/v1/plugins/commit/plan', { params: { scope }, enabled: !!scope },
  );

  const refetchAll = () => { void refetchStatus(); void refetchPlan(); };

  const generate = useMutateData<{ scope: string; allowSecrets: boolean; autoConfirm: boolean }, any>('/v1/plugins/commit/generate');
  const apply = useMutateData<{ scope: string; commitIds?: string[] }, any>('/v1/plugins/commit/apply');
  const push = useMutateData<{ scope: string }, any>('/v1/plugins/commit/push');
  const reset = useMutateData<{ scope: string }, any>('/v1/plugins/commit/plan', 'DELETE');
  const patch = useMutateData<{ scope: string; commitId: string; message: string }, any>('/v1/plugins/commit/plan', 'PATCH');
  const regenerate = useMutateData<{ scope: string; commitId: string }, any>('/v1/plugins/commit/regenerate-commit');

  const isGenerating = generate.isLoading;
  const elapsed = useElapsedTimer(genStartedAt);

  useEffect(() => {
    if (!isGenerating) {
      setGenStartedAt(undefined);
      return;
    }
    setGenStartedAt((prev) => prev ?? new Date().toISOString());
    setPhraseIdx(0);
    const id = setInterval(() => setPhraseIdx((i) => (i + 1) % GENERATE_PHRASE_ENTRIES.length), 3800);
    return () => clearInterval(id);
  }, [isGenerating]);

  const filesChanged = statusData?.filesChanged ?? 0;
  const commits = planData?.plan?.commits ?? [];
  const hasPlan = commits.length > 0;
  const planStatus = hasPlan ? (statusData?.planStatus ?? 'ready') : 'idle';
  const isAnyLoading = generate.isLoading || apply.isLoading || push.isLoading || reset.isLoading;

  const handleGenerate = () => {
    setLlmAdapterMissing(false);
    if (allowSecrets) {
      pendingSecretConfirm.current?.destroy();
      pendingSecretConfirm.current = UIModalConfirm({
        title: t('plan.allowSecretsTitle', undefined, 'Allow Secrets?'),
        icon: <UIIcon name="ExclamationCircleOutlined" />,
        content: t('plan.allowSecretsContent', undefined, 'Files may contain secrets. This bypasses security checks.'),
        okText: t('plan.allowSecretsProceed', undefined, 'Proceed'),
        okType: 'danger',
        onOk: () => {
          pendingSecretConfirm.current = null;
          generate.mutate({ scope, allowSecrets: true, autoConfirm: true }, { onSuccess: refetchAll });
        },
        onCancel: () => { pendingSecretConfirm.current = null; },
      });
    } else {
      generate.mutate({ scope, allowSecrets: false, autoConfirm: false }, {
        onSuccess: (data: any) => {
          refetchAll();
          if (data.secretsDetected && data.secrets) {
            UIModalError({
              title: t('plan.secretsDetectedTitle', undefined, 'Secrets Detected'),
              width: 600,
              content: (
                <div>
                  <UIAlert message={data.message} variant="error" showIcon className={styles.secretsAlert} />
                  <Text strong>
                    {t(
                      'plan.secretsDetectedCount',
                      { count: data.secrets.length },
                      '{count, plural, one {# potential secret found.} other {# potential secrets found.}}',
                    )}
                  </Text>
                  <div className={styles.secretsList}>
                    {data.secrets.map((s: any, i: number) => (
                      <UICard key={i} size="small" className={styles.secretCard}>
                        <Text className={styles.secretPath}>{s.file}:{s.line}</Text>
                        <br />
                        <Text type="secondary">{s.type}: {s.matched}</Text>
                      </UICard>
                    ))}
                  </div>
                </div>
              ),
            });
          }
        },
        onError: (error: Error) => {
          if (/(llm|adapter)/i.test(error.message) && /(not configured|required|unavailable)/i.test(error.message)) {
            setLlmAdapterMissing(true);
            return;
          }
          notify.error(t('plan.generateError', { error: error.message }, 'Plan generation failed: {error}'));
        },
      });
    }
  };

  const handleApply = (commitIds?: string[]) => {
    apply.mutate({ scope, commitIds }, {
      onSuccess: (data: any) => {
        refetchAll();
        const result = data.result;
        const applied = result?.appliedCommits?.length ?? 0;
        const errors: string[] = result?.errors ?? [];
        if (result?.success) {
          notify.success(
            t('plan.applySuccess', { count: applied }, '{count, plural, one {# commit applied} other {# commits applied}}'),
          );
          setSelected(new Set());
        } else if (applied > 0 && errors.length > 0) {
          notify.warning(
            t(
              'plan.applyPartial',
              { applied, failed: errors.length, error: errors[0] ?? '' },
              '{applied, plural, one {# commit applied} other {# commits applied}}, {failed, plural, one {# failed} other {# failed}}: {error}',
            ),
          );
          setSelected(new Set());
        } else {
          notify.error(errors[0] ?? t('plan.applyFailed', undefined, 'Apply failed'));
        }
      },
      onError: (e: Error) => notify.error(t('plan.applyError', { error: e.message }, 'Apply failed: {error}')),
    });
  };

  const handlePush = () => {
    push.mutate({ scope }, {
      onSuccess: (data: any) => {
        refetchAll();
        if (data.result?.success) {
          notify.success(
            t(
              'plan.pushSuccess',
              { count: data.result.commitsPushed, remote: data.result.remote, branch: data.result.branch },
              '{count, plural, one {Pushed # commit to {remote}/{branch}} other {Pushed # commits to {remote}/{branch}}}',
            ),
          );
          setSelected(new Set());
          setExpanded(new Set());
        } else {
          notify.error(data.result?.error ?? t('plan.pushFailed', undefined, 'Push failed'));
        }
      },
      onError: (e: Error) => notify.error(t('plan.pushError', { error: e.message }, 'Push failed: {error}')),
    });
  };

  const resetAction = useAsyncAction(
    async () => {
      await reset.mutateAsync({ scope });
    },
    {
      successMessage: t('plan.resetSuccess', undefined, 'Plan reset'),
      errorMessage: (e) =>
        t(
          'plan.resetError',
          { error: e instanceof Error ? e.message : t('plan.unknownError', undefined, 'Unknown error') },
          'Reset failed: {error}',
        ),
      onSuccess: () => {
        setResetConfirmOpen(false);
        refetchAll();
        setSelected(new Set());
        setExpanded(new Set());
      },
    },
  );

  const handleReset = () => {
    void resetAction.run();
  };

  const handleSaveEdit = (commitId: string) => {
    patch.mutate({ scope, commitId, message: editMsg }, {
      onSuccess: () => {
        refetchPlan();
        setEditingId(null);
        notify.success(t('plan.updateSuccess', undefined, 'Message updated'));
      },
      onError: (e: Error) => notify.error(t('plan.updateError', { error: e.message }, 'Update failed: {error}')),
    });
  };

  const handleRegenerate = (commitId: string) => {
    setRegeneratingId(commitId);
    regenerate.mutate({ scope, commitId }, {
      onSuccess: () => {
        refetchPlan();
        setRegeneratingId(null);
        notify.success(t('plan.regenerateSuccess', undefined, 'Commit regenerated'));
      },
      onError: (e: Error) => {
        setRegeneratingId(null);
        notify.error(t('plan.regenerateError', { error: e.message }, 'Regenerate failed: {error}'));
      },
    });
  };

  const toggle = (set: Set<string>, id: string) => {
    const next = new Set(set);
    if (next.has(id)) { next.delete(id); } else { next.add(id); }
    return next;
  };

  if (!scope) {
    return <UIEmptyState description={t('plan.selectRepo', undefined, 'Select a repository to continue')} />;
  }
  if (statusLoading) {
    return <UISkeleton active lines={6} />;
  }

  const statusDot: Record<string, string> = {
    idle: semantic.disabled,
    ready: semantic.info,
    applied: semantic.success,
    pushed: semantic.success,
  };
  const statusLabel: Record<string, string> = {
    idle: t('plan.status.idle', undefined, 'No plan'),
    ready: t('plan.status.ready', undefined, 'Ready to apply'),
    applied: t('plan.status.applied', undefined, 'Applied'),
    pushed: t('plan.status.pushed', undefined, 'Pushed'),
  };

  const isStale = hasPlan && !!statusData?.planStale;
  const pillColor = isStale ? semantic.warning : (statusDot[planStatus] ?? semantic.disabled);
  const pillLabel = isStale ? t('plan.status.outdated', undefined, 'Outdated') : (statusLabel[planStatus] ?? statusLabel.idle);
  const pill = (
    <span
      className={styles.statusPill}
      style={{
        background: `${pillColor}1F`,
        color: pillColor,
      }}
    >
      <span className={styles.statusDot} />
      {pillLabel}
    </span>
  );

  const currentPhrase = GENERATE_PHRASE_ENTRIES[phraseIdx] ?? GENERATE_PHRASE_ENTRIES[0];

  return (
    <div className={styles.root} style={{ gap: token.marginSM }}>
      {/* Toolbar */}
      <UICard size="small" styles={{ body: { padding: '10px 14px' } }}>
        <div className={styles.toolbarRow}>
          <div className={styles.toolbarMeta}>
            {isStale ? (
              <UITooltip title={statusData?.planStaleReason ?? t('plan.staleReasonFallback', undefined, 'Plan no longer matches the current changes')}>
                {pill}
              </UITooltip>
            ) : pill}
            {hasPlan && (
              <Text type="secondary" className={styles.countText}>
                {t('plan.commitsCount', { count: commits.length }, '{count, plural, one {# commit} other {# commits}}')}
              </Text>
            )}
            <Text type="secondary" className={styles.countText}>
              {t('plan.filesChangedCount', { count: filesChanged }, '{count, plural, one {# file changed} other {# files changed}}')}
            </Text>
            {statusData?.gitStatus && (statusData.gitStatus.staged.length > 0 || statusData.gitStatus.unstaged.length > 0 || statusData.gitStatus.untracked.length > 0) && (
              <div className={styles.gitStatusBadges}>
                {statusData.gitStatus.staged.length > 0 && (
                  <UITag color="green" className={styles.tabularTag}>
                    {t('plan.badge.staged', { count: statusData.gitStatus.staged.length }, 'Staged: {count}')}
                  </UITag>
                )}
                {statusData.gitStatus.unstaged.length > 0 && (
                  <UITag color="orange" className={styles.tabularTag}>
                    {t('plan.badge.unstaged', { count: statusData.gitStatus.unstaged.length }, 'Unstaged: {count}')}
                  </UITag>
                )}
                {statusData.gitStatus.untracked.length > 0 && (
                  <UITag className={styles.tabularTag}>
                    {t('plan.badge.untracked', { count: statusData.gitStatus.untracked.length }, 'Untracked: {count}')}
                  </UITag>
                )}
              </div>
            )}
            {statusData?.branch && (
              <UITooltip title={statusData.branch}>
                <span
                  className={styles.branchBadge}
                  style={{ color: semantic.textSecondary }}
                >
                  <UIIcon name="BranchesOutlined" className={styles.branchIcon} />
                  <span className={styles.branchText}>{statusData.branch}</span>
                </span>
              </UITooltip>
            )}
          </div>

          <UISpace size={8} wrap className={styles.toolbarActions}>
            {!hasPlan && (
              <>
                <UICheckbox checked={allowSecrets} onChange={(v) => setAllowSecrets(v)}>
                  <Text type="secondary" className={styles.allowSecretsLabel}>{t('plan.allowSecrets', undefined, 'Allow secrets')}</Text>
                </UICheckbox>
                <UIButton variant="primary" size="small" icon={<UIIcon name="ThunderboltOutlined" />} onClick={handleGenerate} loading={generate.isLoading} disabled={filesChanged === 0}>
                  {t('plan.generate', undefined, 'Generate plan')}
                </UIButton>
              </>
            )}
            {hasPlan && planStatus === 'ready' && (
              selected.size > 0 ? (
                <UIButton variant="primary" size="small" onClick={() => handleApply([...selected])} loading={apply.isLoading} disabled={isAnyLoading}>
                  {t('plan.applySelected', { count: selected.size }, 'Apply Selected ({count})')}
                </UIButton>
              ) : (
                <UIButton variant="primary" size="small" onClick={() => handleApply()} loading={apply.isLoading} disabled={isAnyLoading}>
                  {t('plan.applyAll', undefined, 'Apply All')}
                </UIButton>
              )
            )}
            {hasPlan && (planStatus === 'applied' || planStatus === 'pushed') && (
              <UIButton size="small" icon={<UIIcon name="CloudUploadOutlined" />} onClick={handlePush} loading={push.isLoading} disabled={isAnyLoading}>
                {t('plan.push', undefined, 'Push')}
              </UIButton>
            )}
            {hasPlan && (
              <>
                <UIButton variant={isStale ? 'primary' : undefined} size="small" icon={<UIIcon name="ReloadOutlined" />} onClick={handleGenerate} loading={generate.isLoading} disabled={isAnyLoading}>
                  {t('plan.regenerate', undefined, 'Regenerate')}
                </UIButton>
                <UIButton
                  size="small"
                  danger
                  icon={<UIIcon name="DeleteOutlined" />}
                  loading={reset.isLoading || resetAction.isPending}
                  disabled={isAnyLoading}
                  onClick={() => setResetConfirmOpen(true)}
                >
                  {t('plan.reset', undefined, 'Reset')}
                </UIButton>
                <UIConfirmModal
                  open={resetConfirmOpen}
                  danger
                  title={t('plan.resetConfirmTitle', undefined, 'Reset commit plan?')}
                  description={t('plan.resetConfirmDescription', undefined, 'This deletes the current plan.')}
                  confirmLabel={t('plan.reset', undefined, 'Reset')}
                  loading={reset.isLoading || resetAction.isPending}
                  onConfirm={() => void resetAction.run()}
                  onCancel={() => setResetConfirmOpen(false)}
                />
              </>
            )}
          </UISpace>
        </div>
      </UICard>

      {/* Generating — skeleton with a rotating status line on top of it */}
      {llmAdapterMissing && (
        <UIAlert
          variant="error"
          showIcon
          message={t('plan.llmRequiredTitle', undefined, 'LLM adapter required')}
          description={t(
            'plan.llmRequiredDescription',
            undefined,
            'Commit plan generation needs an LLM adapter. Install and bind one with: kb marketplace install @kb-labs/adapters-openai --scope platform; kb marketplace bind llm @kb-labs/adapters-openai',
          )}
        />
      )}
      {generate.isLoading && (
        <UICard className={styles.generatingCard}>
          <UISkeletonText width={['100%', '85%', '65%']} height="16px" gap={12} />
          <div className={styles.generatingStatus}>
            <UIShimmerText duration="1.8s">{t(currentPhrase.key, undefined, currentPhrase.fallback)}</UIShimmerText>
            {elapsed && (
              <div className={styles.generatingElapsed} style={{ color: token.colorTextTertiary }}>
                {t('plan.generating.elapsed', { elapsed }, '{elapsed} elapsed')}
              </div>
            )}
          </div>
        </UICard>
      )}

      {/* Empty state — quiet placeholder, actions already live in the toolbar */}
      {!hasPlan && commits.length === 0 && !generate.isLoading && (
        <div className={styles.emptyPlaceholder} style={{ color: token.colorTextTertiary }}>
          {filesChanged > 0
            ? t('plan.emptyWithChanges', undefined, 'No commit plan yet — generate one from the toolbar above.')
            : t('plan.emptyNoChanges', undefined, 'No changes to commit.')}
        </div>
      )}

      {/* Commit list */}
      {!generate.isLoading && commits.length > 0 && commits.map((commit) => {
        const isExpanded = expanded.has(commit.id);
        const isEditing = editingId === commit.id;
        const isRegenerating = regeneratingId === commit.id;
        const isSelected = selected.has(commit.id);
        const typeColor = TYPE_COLOR_MAP[commit.type] ?? 'default';

        return (
          <UICard key={commit.id} size="small" style={{ opacity: isRegenerating ? 0.6 : 1 }}>
            <UIFlex align="center" gap={8} style={{ marginBottom: isExpanded ? token.marginSM : 0 }}>
              {planStatus === 'ready' && (
                <span onClick={(e) => e.stopPropagation()}>
                  <UICheckbox checked={isSelected} onChange={() => setSelected(toggle(selected, commit.id))} />
                </span>
              )}

              <UIIcon
                name="RightOutlined"
                className={styles.expandIcon}
                style={{ color: token.colorTextTertiary, transform: isExpanded ? 'rotate(90deg)' : undefined }}
                onClick={() => setExpanded(toggle(expanded, commit.id))}
              />

              <UITag color={typeColor} className={styles.zeroMargin}>{commit.type}</UITag>

              <div className={styles.commitTitleArea} onClick={() => setExpanded(toggle(expanded, commit.id))}>
                {isEditing ? (
                  <div className={styles.editRow} onClick={(e) => e.stopPropagation()}>
                    <UIInput size="small" value={editMsg} onChange={(v) => setEditMsg(v)} onPressEnter={() => handleSaveEdit(commit.id)} autoFocus className={styles.editInput} />
                    <UIButton
                      size="small"
                      variant="text"
                      aria-label={t('plan.saveMessageAria', undefined, 'Save commit message')}
                      title={t('plan.saveMessageAria', undefined, 'Save commit message')}
                      icon={<UIIcon name="CheckOutlined" />}
                      onClick={() => handleSaveEdit(commit.id)}
                      loading={patch.isLoading}
                    />
                    <UIButton
                      size="small"
                      variant="text"
                      aria-label={t('plan.cancelEditAria', undefined, 'Cancel editing')}
                      title={t('plan.cancelEditAria', undefined, 'Cancel editing')}
                      icon={<UIIcon name="CloseOutlined" />}
                      onClick={() => setEditingId(null)}
                    />
                  </div>
                ) : (
                  <Text ellipsis>
                    {commit.scope && <Text type="secondary">({commit.scope}){' '}</Text>}
                    {commit.message}
                  </Text>
                )}
              </div>

              {commit.breaking && <UITag variant="error" className={styles.zeroMargin}>BREAKING</UITag>}

              <UITooltip title={t('plan.filesCount', { count: commit.files?.length ?? 0 }, '{count, plural, one {# file} other {# files}}')}>
                <Text type="secondary" className={styles.metaText}>
                  {t('plan.filesCount', { count: commit.files?.length ?? 0 }, '{count, plural, one {# file} other {# files}}')}
                </Text>
              </UITooltip>

              {commit.reasoning?.confidence !== undefined && (
                <UITooltip title={t('plan.aiConfidence', undefined, 'AI confidence')}>
                  <Text type="secondary" className={styles.confidenceText}>{(commit.reasoning.confidence * 100).toFixed(0)}%</Text>
                </UITooltip>
              )}

              {planStatus === 'ready' && !isEditing && (
                <UIDropdown trigger={['click']} menu={{
                  items: [
                    { key: 'edit', label: t('plan.editMessage', undefined, 'Edit message'), icon: <UIIcon name="EditOutlined" />, onClick: () => { setEditingId(commit.id); setEditMsg(commit.message); } },
                    { key: 'regen', label: t('plan.regenerate', undefined, 'Regenerate'), icon: <UIIcon name="ReloadOutlined" />, onClick: () => handleRegenerate(commit.id) },
                  ],
                }}>
                  <UIButton
                    variant="text"
                    size="small"
                    aria-label={t('plan.commitActionsAria', undefined, 'Commit actions')}
                    title={t('plan.commitActionsAria', undefined, 'Commit actions')}
                    icon={<UIIcon name="MoreOutlined" />}
                    onClick={(e) => e.stopPropagation()}
                  />
                </UIDropdown>
              )}
            </UIFlex>

            {isExpanded && (
              <div className={styles.expandedBody} style={{ paddingTop: token.paddingSM }}>
                {isRegenerating && (
                  <UIFlex justify="center" style={{ padding: token.paddingSM }}>
                    <UISpin size="small" />
                    <Text type="secondary" className={styles.regeneratingText}>{t('plan.regenerating', undefined, 'Regenerating...')}</Text>
                  </UIFlex>
                )}
                {commit.body && (
                  <Text type="secondary" className={styles.commitBody}>
                    {commit.body}
                  </Text>
                )}
                {commit.files && commit.files.length > 0 && (
                  <div className={styles.filesSection}>
                    <Text type="secondary" className={styles.filesLabel}>
                      {t('plan.filesCount', { count: commit.files.length }, '{count, plural, one {# file} other {# files}}')}
                    </Text>
                    <div className={styles.filesList} style={{ background: token.colorFillAlter, borderRadius: token.borderRadiusSM }}>
                      {commit.files.map((file, i) => (
                        <div key={i} className={styles.fileItem}>{file}</div>
                      ))}
                    </div>
                  </div>
                )}
                {commit.reasoning && (
                  <div className={styles.reasoningBox} style={{ borderLeft: `2px solid ${semantic.info}` }}>
                    <Text type="secondary" className={styles.reasoningText}>
                      {commit.reasoning.explanation}
                      {commit.reasoning.confidence !== undefined && (
                        <> &middot; {t('plan.reasoningConfidence', { pct: (commit.reasoning.confidence * 100).toFixed(0) }, '{pct}% confidence')}</>
                      )}
                    </Text>
                  </div>
                )}
              </div>
            )}
          </UICard>
        );
      })}
    </div>
  );
}
