import { useWorkflowStudioI18n } from '../i18n/messages';
/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-definitions-page
 * Workflow definitions catalog.
 */

import * as React from 'react';
import { useData, useMutateData } from '@kb-labs/sdk/studio';
import { Link, useNavigate } from 'react-router-dom';
import {
  UIAlert, UIEmptyState, UITable, UITypographyText, UIButton, UIIcon, UIInput, UISegmented,
  UIPage, UIPageHeader, UIStatusMark, useUIMessage } from '@kb-labs/sdk/studio';
import type { WorkflowInfo } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { RunWorkflowModal } from '../components/RunWorkflowModal';
import { presentWorkflowIdentity } from '../components/shared/workflow-presentation';
import { useProjectScope } from '@kb-labs/sdk/studio';
import styles from './workflow-collections.module.css';

const STATUS_LABEL_KEYS: Record<string, string> = {
  active: 'workflow.status.active',
  inactive: 'workflow.status.inactive',
  pending: 'workflow.status.pending' };

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1).toLowerCase() : value;
}

type DefinitionScope = 'all' | 'standalone' | 'plugin';

export default function WorkflowsDefinitions() {
  const { t } = useWorkflowStudioI18n();
  const navigate = useNavigate();
  const [messageApi, contextHolder] = useUIMessage();
  const translateStatus = (status: string) => {
    const key = STATUS_LABEL_KEYS[status];
    const fallback = capitalize(status);
    return key ? t(key, undefined, fallback) : fallback;
  };
  const [runModalWorkflow, setRunModalWorkflow] = React.useState<WorkflowInfo | null>(null);
  const [query, setQuery] = React.useState('');
  const [scope, setScope] = React.useState<DefinitionScope>('all');
  const selectedProjectId = useProjectScope();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);
  const { data: workflowsData, isLoading, error, refetch } = useData<{ workflows: WorkflowInfo[] }>(projectWorkflowEndpoint(projectId, 'workflows'), {
    params: { limit: 100 }, enabled: hasProjects });
  const runWorkflowMutation = useMutateData<{ workflowId: string; input: Record<string, unknown> }, { runId?: string } | undefined>(
    (params) => projectWorkflowEndpoint(projectId, `workflows/${encodeURIComponent(params.workflowId)}/runs`),
    { mapBody: (params) => ({ inputs: params.input }) },
  );
  const workflows = workflowsData?.workflows ?? [];
  const normalizedQuery = query.trim().toLowerCase();
  const visibleWorkflows = workflows.filter((workflow) => {
    const isPlugin = workflow.source === 'manifest' || workflow.source === 'plugin';
    if (scope === 'standalone' && isPlugin) { return false; }
    if (scope === 'plugin' && !isPlugin) { return false; }
    return `${workflow.name} ${workflow.id} ${workflow.description ?? ''} ${workflow.pluginId ?? ''}`.toLowerCase().includes(normalizedQuery);
  });

  const columns = [
    {
      title: t('workflow.definitions.columns.workflow', undefined, 'Workflow'), dataIndex: 'name', key: 'name',
      render: (_name: string, workflow: WorkflowInfo) => {
        const identity = presentWorkflowIdentity({
          id: workflow.id,
          name: workflow.name,
          description: workflow.description,
          source: workflow.source,
          pluginId: workflow.pluginId,
        });
        return (
          <div style={{ minWidth: 0 }}>
            <Link
              className={styles.workflowNameLink}
              to={`/p/workflows/definitions/${encodeURIComponent(workflow.id)}`}
              onClick={(event) => event.stopPropagation()}
            >
              {identity.title}
            </Link>
            {identity.subtitle && <div className={styles.cellSecondary}>{identity.subtitle}</div>}
          </div>
        );
      } },
    {
      title: t('workflow.definitions.columns.source', undefined, 'Source'), dataIndex: 'source', key: 'source', width: 190,
      render: (source: WorkflowInfo['source'], workflow: WorkflowInfo) => {
        const identity = presentWorkflowIdentity({
          id: workflow.id,
          name: workflow.name,
          source,
          pluginId: workflow.pluginId,
        });
        const kind = source === 'manifest' || source === 'plugin'
          ? (identity.sourceBadge ?? t('workflow.source.plugin', undefined, 'Plugin'))
          : t('workflow.source.standalone', undefined, 'Standalone');
        return (
          <div className={styles.cellInlineMeta}>
            <span>{kind}</span>
            {workflow.version && <span className={styles.cellMuted}>· v{workflow.version}</span>}
          </div>
        );
      } },
    {
      title: t('workflow.definitions.columns.status', undefined, 'Status'), dataIndex: 'status', key: 'status', width: 112,
      render: (status?: WorkflowInfo['status']) => status ? (
        <UIStatusMark
          tone={String(status) === 'pending' ? 'warning' : 'default'}
          label={translateStatus(String(status))}
        />
      ) : null },
    {
      title: '', key: 'actions', width: 210, align: 'right' as const,
      render: (_: unknown, workflow: WorkflowInfo) => {
        const isStandalone = workflow.source !== 'manifest' && workflow.source !== 'plugin';
        return (
          <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center', justifyContent: 'flex-end' }}>
            {isStandalone && (
              <UIButton
                variant="default"
                size="small"
                onClick={(event) => {
                  event.stopPropagation();
                  navigate(`/p/workflows/studio/${encodeURIComponent(workflow.id)}`);
                }}
              >
                {t('workflow.actions.openInStudio', undefined, 'Edit')}
              </UIButton>
            )}
            <UIButton
              variant="default"
              size="small"
              icon={<UIIcon name="PlayCircleOutlined" size="sm" />}
              onClick={(event) => {
                event.stopPropagation();
                setRunModalWorkflow(workflow);
              }}
            >
              {t('workflow.actions.run', undefined, 'Run')}
            </UIButton>
          </div>
        );
      } },
  ];

  return (
    <UIPage>
      {contextHolder}
      <UIPageHeader
        title={t('workflow.definitions.title', undefined, 'Workflow Definitions')}
        description={t('workflow.definitions.description', undefined, 'Find a workflow, inspect its inputs and run it in this project.')}
        actions={
          <UIButton variant="primary" icon={<UIIcon name="PlusOutlined" />} onClick={() => navigate('/p/workflows/studio')}>
            {t('workflow.actions.newWorkflow', undefined, 'New workflow')}
          </UIButton>
        }
      />
      <div className={styles.toolbar}>
        <UISegmented
          value={scope}
          onChange={(val) => setScope(val as DefinitionScope)}
          options={[
            { label: t('workflow.scope.all', undefined, 'All'), value: 'all' },
            { label: t('workflow.scope.user', undefined, 'My workflows'), value: 'standalone' },
            { label: t('workflow.scope.plugins', undefined, 'Plugins'), value: 'plugin' },
          ]}
        />
        <UIInput aria-label={t('workflow.definitions.searchLabel', undefined, 'Search workflows')} placeholder={t('workflow.definitions.searchPlaceholder', undefined, 'Search workflows')} value={query} onChange={(value) => setQuery(value)} style={{ flex: '1 1 200px', maxWidth: 320, minWidth: 0 }} allowClear />
        <UITypographyText className="typo-caption text-tertiary" style={{ marginLeft: 'auto', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', flexShrink: 0 }}>
          {t(
            'workflow.definitions.count',
            { count: visibleWorkflows.length },
            `${visibleWorkflows.length} ${visibleWorkflows.length === 1 ? 'workflow' : 'workflows'}`,
          )}
        </UITypographyText>
      </div>
      {!hasProjects && (
        <UIEmptyState
          description={t('workflow.definitions.descriptionEmpty', undefined, 'Select a project to view workflow definitions')}
        />
      )}
      {hasProjects && error && (
        <UIAlert
          variant="error"
          message={t('workflow.definitions.loadError', undefined, 'Failed to load workflow definitions')}
          description={error.message}
          showIcon
          style={workflowsData ? { marginBottom: 'var(--spacing-3, 12px)' } : undefined}
          action={
            <UIButton size="small" onClick={() => void refetch()}>
              {t('workflow.actions.retry', undefined, 'Retry')}
            </UIButton>
          }
        />
      )}
      {hasProjects && !(error && !workflowsData) && (
        <UITable dataSource={visibleWorkflows} columns={columns} loading={isLoading} rowKey="id" pagination={false}
          mobileCardRender={(workflow: WorkflowInfo) => {
            const identity = presentWorkflowIdentity({
              id: workflow.id,
              name: workflow.name,
              description: workflow.description,
              source: workflow.source,
              pluginId: workflow.pluginId,
            });
            return (
              <div
                className={`${styles.mobileCard} ${styles.mobileCardClickable}`}
                onClick={() => navigate(`/p/workflows/definitions/${encodeURIComponent(workflow.id)}`)}
              >
                <div className={styles.mobileCardHeader}>
                  <Link
                    className={styles.workflowNameLink}
                    to={`/p/workflows/definitions/${encodeURIComponent(workflow.id)}`}
                    onClick={(event) => event.stopPropagation()}
                  >
                    {identity.title}
                  </Link>
                  <UIButton
                    size="small"
                    variant="primary"
                    icon={<UIIcon name="PlayCircleOutlined" size="sm" />}
                    onClick={(event) => {
                      event.stopPropagation();
                      setRunModalWorkflow(workflow);
                    }}
                  >
                    {t('workflow.actions.run', undefined, 'Run')}
                  </UIButton>
                </div>
                {identity.subtitle && <div className={styles.mobileCardDesc}>{identity.subtitle}</div>}
                <div className={styles.mobileCardMeta}>
                  <span>{identity.sourceBadge ?? t('workflow.source.standalone', undefined, 'Standalone')}</span>
                  {workflow.version && <span>· v{workflow.version}</span>}
                  {workflow.status && <span>· {translateStatus(String(workflow.status))}</span>}
                </div>
              </div>
            );
          }}
          onRow={(workflow: WorkflowInfo) => ({ onClick: () => navigate(`/p/workflows/definitions/${encodeURIComponent(workflow.id)}`) })} />
      )}
      <RunWorkflowModal open={!!runModalWorkflow} workflow={runModalWorkflow}
        onClose={() => setRunModalWorkflow(null)} onRun={async (workflowId, input) => {
          const result = await runWorkflowMutation.mutateAsync({ workflowId, input });
          if (!result || typeof result.runId !== 'string' || result.runId.trim().length === 0) {
            const msg = t(
              'workflow.definitions.detail.missingRunId',
              undefined,
              'Workflow started, but no run ID was returned.',
            );
            messageApi.error(msg);
            throw new Error(msg);
          }
          navigate(`/p/workflows/runs/${encodeURIComponent(result.runId.trim())}`, { state: { workflowName: runModalWorkflow?.name ?? workflowId } });
        }} />
    </UIPage>
  );
}
