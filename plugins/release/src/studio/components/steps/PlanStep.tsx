/**
 * Step 1: Generate and review release plan
 */

import * as React from 'react';
import {
  UIButton,
  UICard,
  UIEmptyState,
  UISkeletonDetail,
  UITable,
  UITypographyText,
  UISpace,
  UITag,
  UICheckbox,
  UIAccordion,
  UITimeline,
  UIIcon,
  UIAlert,
  useAsyncAction,
  useData,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  StatusResponse,
  PlanResponse,
  GitTimelineResponse,
  GeneratePlanRequest,
  GeneratePlanResponse,
} from '../../../contracts/index.js';
import styles from './PlanStep.module.css';

interface PlanStepProps {
  selectedScope: string;
  selectedScopePath?: string;
  onPlanReady: (ready: boolean) => void;
}

const INITIAL_COMMITS_COUNT = 5;

export function PlanStep({ selectedScope, selectedScopePath, onPlanReady }: PlanStepProps) {
  const { t } = usePluginI18n('@kb-labs/release');
  const [useLLM, setUseLLM] = React.useState(true);
  const [showAllCommits, setShowAllCommits] = React.useState(false);

  const statusUrl = selectedScope ? `/v1/plugins/release/status?scope=${encodeURIComponent(selectedScope)}` : '';
  const planUrl = selectedScope ? `/v1/plugins/release/plan?scope=${encodeURIComponent(selectedScope)}` : '';
  const timelineUrl = selectedScope ? `/v1/plugins/release/git-timeline?scope=${encodeURIComponent(selectedScope)}` : '';

  const { data: statusData, isLoading: statusLoading, refetch: refetchStatus } = useData<StatusResponse>(statusUrl, { enabled: Boolean(statusUrl) });
  const { data: planData, isLoading: planLoading, refetch: refetchPlan } = useData<PlanResponse>(planUrl, { enabled: Boolean(planUrl) });
  const { data: gitTimelineData } = useData<GitTimelineResponse>(timelineUrl, { enabled: Boolean(timelineUrl) });

  const { mutateAsync: generatePlan, isLoading: generateLoading } = useMutateData<GeneratePlanRequest, GeneratePlanResponse>(
    '/v1/plugins/release/generate',
    'POST',
  );

  React.useEffect(() => {
    const hasPlan = !!(planData?.plan && planData.plan.packages.length > 0);
    onPlanReady(hasPlan);
  }, [planData, onPlanReady]);

  const generatePlanAction = useAsyncAction(
    async () => generatePlan({ scope: selectedScope, scopePath: selectedScopePath, useLLM }),
    {
      successMessage: (result) => {
        const confidencePercent = result.confidence ? Math.round(result.confidence * 100) : 0;
        const method = useLLM
          ? t('plan.method.ai', undefined, 'AI-powered')
          : t('plan.method.simple', undefined, 'Simple');
        if (result.tokensUsed) {
          return t(
            'plan.generatedSuccessWithTokens',
            { method, confidence: confidencePercent, tokens: result.tokensUsed },
            '{method} plan generated ({confidence}% confidence, {tokens, plural, one {# token} other {# tokens}})',
          );
        }
        return t(
          'plan.generatedSuccess',
          { method, confidence: confidencePercent },
          '{method} plan generated ({confidence}% confidence)',
        );
      },
      errorMessage: (error) => t(
        'plan.generatedError',
        { error: error instanceof Error ? error.message : t('common.unknownError', undefined, 'Unknown error') },
        'Failed to generate plan: {error}',
      ),
      onSuccess: () => {
        void refetchStatus();
        void refetchPlan();
      },
    },
  );

  const handleGenerate = async () => {
    await generatePlanAction.run();
  };

  if (statusLoading) {
    return <UICard><UISkeletonDetail variant="document" /></UICard>;
  }

  if (!statusData?.hasPlan && !planData?.plan) {
    const noChanges = gitTimelineData !== undefined && !gitTimelineData.hasUnreleasedChanges;
    if (noChanges) {
      return (
        <UICard>
          <UIEmptyState
            description={t(
              'plan.noUnreleasedSince',
              { tag: gitTimelineData?.lastTag ?? t('plan.lastReleaseTag', undefined, 'last release') },
              'No unreleased changes since {tag}',
            )}
            compact
            icon={<UIIcon name="package" size="base" />}
          />
        </UICard>
      );
    }
    return (
      <UICard>
        <UIEmptyState
          description={t('plan.empty', undefined, 'No release plan generated yet')}
          compact
          icon={<UIIcon name="package" size="base" />}
        >
          <UISpace direction="vertical" size="middle" style={{ display: 'flex', alignItems: 'center' }}>
            <UICheckbox checked={useLLM} onChange={(checked) => setUseLLM(checked)}>
              {t('plan.useAiLong', undefined, 'Use AI-powered analysis (requires LLM)')}
            </UICheckbox>
            <UIButton
              variant="primary"
              icon={<UIIcon name="ThunderboltOutlined" />}
              onClick={() => void handleGenerate()}
              loading={generateLoading}
              size="large"
            >
              {t('plan.generate', undefined, 'Generate Release Plan')}
            </UIButton>
            <UITypographyText type="secondary" className={styles.hintText}>
              {useLLM
                ? t('plan.hint.ai', undefined, 'AI will analyze git history and provide intelligent reasoning for version bumps')
                : t('plan.hint.simple', undefined, 'Generate plan using conventional commits analysis')}
            </UITypographyText>
          </UISpace>
        </UIEmptyState>
      </UICard>
    );
  }

  if (planLoading || !planData?.plan) {
    return <UICard><UISkeletonDetail variant="document" /></UICard>;
  }

  const { plan } = planData;

  if (plan.packages.length === 0) {
    return (
      <UICard>
        <UIEmptyState
          description={t('plan.emptyPackages', undefined, 'Plan exists but contains no packages')}
          compact
          icon={<UIIcon name="package" size="base" />}
        >
          <UISpace direction="vertical" size="middle" style={{ display: 'flex', alignItems: 'center' }}>
            <UITypographyText type="secondary" className={styles.hintText}>
              {t('plan.emptyPackagesHint', undefined, 'This may happen if there are no changes to release or the scope has no packages.')}
            </UITypographyText>
            <UICheckbox checked={useLLM} onChange={(checked) => setUseLLM(checked)}>
              {t('plan.useAiShort', undefined, 'Use AI-powered analysis')}
            </UICheckbox>
            <UIButton
              variant="primary"
              icon={<UIIcon name="ThunderboltOutlined" />}
              onClick={() => void handleGenerate()}
              loading={generateLoading}
            >
              {t('plan.regeneratePlan', undefined, 'Regenerate Plan')}
            </UIButton>
          </UISpace>
        </UIEmptyState>
      </UICard>
    );
  }

  const columns = [
    {
      title: t('common.package', undefined, 'Package'),
      dataIndex: 'name',
      key: 'name',
      width: 280,
      ellipsis: true,
      render: (name: string) => (
        <UITypographyText strong ellipsis={{ tooltip: name }}>{name}</UITypographyText>
      ),
    },
    {
      title: t('common.current', undefined, 'Current'),
      dataIndex: 'currentVersion',
      key: 'currentVersion',
      width: 180,
      ellipsis: true,
      render: (version: string) => version ? (
        <UITag variant="info" title={version} style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {version}
        </UITag>
      ) : '-',
    },
    {
      title: t('common.next', undefined, 'Next'),
      dataIndex: 'nextVersion',
      key: 'nextVersion',
      width: 180,
      ellipsis: true,
      render: (version: string) => version ? (
        <UITag variant="success" title={version} style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {version}
        </UITag>
      ) : '-',
    },
    {
      title: t('common.bump', undefined, 'Bump'),
      dataIndex: 'bump',
      key: 'bump',
      width: 80,
      render: (bump: string) => {
        if (!bump) { return '-'; }
        const variantMap: Record<string, 'error' | 'warning' | 'info' | 'default'> = {
          major: 'error',
          minor: 'warning',
          patch: 'info',
        };
        return <UITag variant={variantMap[bump] || 'default'}>{bump}</UITag>;
      },
    },
    {
      title: t('common.reason', undefined, 'Reason'),
      dataIndex: 'reason',
      key: 'reason',
      ellipsis: true,
      render: (reason: string) => (
        <UITypographyText type="secondary" className={styles.reasonText}>{reason || '-'}</UITypographyText>
      ),
    },
  ];

  return (
    <UICard
      title={
        <UISpace>
          <span>{t('plan.readyTitle', undefined, 'Release Plan Ready')}</span>
          <UITag variant="info">{t('plan.packageCount', { count: plan.packages.length }, '{count, plural, =0 {0 packages} one {# package} other {# packages}}')}</UITag>
        </UISpace>
      }
      extra={
        <UISpace>
          <UICheckbox checked={useLLM} onChange={(checked) => setUseLLM(checked)}>{t('common.useAi', undefined, 'Use AI')}</UICheckbox>
          <UIButton
            icon={<UIIcon name="ThunderboltOutlined" />}
            onClick={() => void handleGenerate()}
            loading={generateLoading}
            size="small"
          >
            {t('common.regenerate', undefined, 'Regenerate')}
          </UIButton>
        </UISpace>
      }
    >
      {gitTimelineData?.hasUnreleasedChanges && (
        <UIAccordion
          size="small"
          className={styles.timelineAccordion}
          defaultActiveKey={['timeline']}
          items={[
            {
              key: 'timeline',
              label: t('plan.gitTimeline', undefined, 'Git Timeline'),
              extra: <UISpace><UITag>{t('plan.commitsCount', { count: gitTimelineData.unreleased }, '{count, plural, =0 {0 commits} one {# commit} other {# commits}}')}</UITag></UISpace>,
              children: (
                <>
                  {gitTimelineData.suggestedVersion && (
                    <UIAlert
                      variant="info"
                      className={styles.suggestedAlert}
                      message={
                        <UISpace wrap>
                          <UITypographyText type="secondary" className={styles.hintText}>
                            {t(
                              'plan.suggestedFromGit',
                              undefined,
                              'Git suggestion (saved plan below may differ):',
                            )}
                          </UITypographyText>
                          <UITypographyText strong>
                            {gitTimelineData.currentVersion || '0.0.0'} → {gitTimelineData.suggestedVersion}
                          </UITypographyText>
                          <UITag variant={
                            gitTimelineData.suggestedBump === 'major' ? 'error' :
                            gitTimelineData.suggestedBump === 'minor' ? 'warning' : 'info'
                          }>
                            {gitTimelineData.suggestedBump}
                          </UITag>
                        </UISpace>
                      }
                    />
                  )}
                  <UITimeline
                    mode="left"
                    items={(gitTimelineData.commits ?? [])
                      .slice(0, showAllCommits ? undefined : INITIAL_COMMITS_COUNT)
                      .map((commit: { type: string; shortSha: string; message: string }) => ({
                        color: commit.type === 'feat' ? 'green' : commit.type === 'fix' ? 'red' : commit.type === 'BREAKING' ? 'volcano' : 'gray',
                        children: (
                          <div>
                            <UISpace size="small">
                              <UITag variant={commit.type === 'feat' ? 'success' : commit.type === 'fix' ? 'error' : commit.type === 'BREAKING' ? 'warning' : 'default'} className={styles.commitTypeTag}>
                                {commit.type}
                              </UITag>
                              <UITypographyText code className={styles.commitSha}>{commit.shortSha}</UITypographyText>
                            </UISpace>
                            <div className={styles.commitMessageWrap}>
                              <UITypographyText className={styles.commitMessage}>{commit.message}</UITypographyText>
                            </div>
                          </div>
                        ),
                      }))}
                  />
                  {(gitTimelineData.commits?.length ?? 0) > INITIAL_COMMITS_COUNT && (
                    <UIButton
                      variant="link"
                      size="small"
                      icon={showAllCommits ? <UIIcon name="UpOutlined" /> : <UIIcon name="DownOutlined" />}
                      onClick={() => setShowAllCommits(!showAllCommits)}
                      style={{ padding: 0 }}
                    >
                      {showAllCommits
                        ? t('plan.showLess', undefined, 'Show less')
                        : t('plan.showMore', { count: (gitTimelineData.commits?.length ?? 0) - INITIAL_COMMITS_COUNT }, 'Show {count} more')}
                    </UIButton>
                  )}
                </>
              ),
            },
          ]}
        />
      )}
      <UITable
        columns={columns}
        dataSource={plan.packages}
        rowKey="name"
        pagination={false}
        size="small"
        scroll={{ x: 'max-content' }}
      />
    </UICard>
  );
}
