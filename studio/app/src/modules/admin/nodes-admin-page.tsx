import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIButton,
  UICodeBlock,
  UIConfirmModal,
  UICopyButton,
  UIDrawer,
  UIEmptyState,
  UIErrorState,
  UIField,
  UIIcon,
  UIInput,
  UIMessage,
  UIMetricStrip,
  UIModal,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UISkeletonTable,
  UIStatusBadge,
  UITable,
  UITabs,
  UITag,
  UITimestamp,
  UITooltip,
  type UITableColumn,
} from '@kb-labs/studio-ui-kit';
import type { NodeGpuPassport, NodeHardwarePassport } from '@kb-labs/core-contracts';
import { authClient } from '@/auth/shared-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { useOptionalSettings } from '@/providers/settings-provider';
import { ExecutionSettings } from '@/modules/settings/components/execution-settings';
import { LocalWorkersPanel } from './local-workers-panel';
import { NodeLogsDrawer } from './node-logs-drawer';
import styles from './platform-views.module.css';

export type HostNodeStatus = 'online' | 'draining' | 'offline' | 'reconnecting';
type StatusFilter = 'all' | 'online' | 'draining' | 'offline';
type OnboardingMode = 'agent' | 'cli';
type ExecutionNodesTab = 'workers' | 'nodes' | 'policy';

export type HostGpuPassport = NodeGpuPassport;

export type HostHardwarePassport = Partial<Omit<NodeHardwarePassport, 'gpu'>> & {
  ramGb?: number;
  os?: string;
  arch?: string;
  gpu?: string | NodeGpuPassport;
};

export interface HostNodeRecord {
  hostId: string;
  name: string;
  status: HostNodeStatus;
  projectId?: string;
  projectIds?: string[];
  capabilities?: string[];
  hardware?: HostHardwarePassport;
  lastSeen?: number;
}

export interface HostOnboardingPayload {
  tokenEnvSnippet?: string;
  enrollCommand?: string;
  tokenEnvCommand?: string;
  agentPrompt?: string;
  docsUrl?: string;
}

interface HostEnrollmentTokenResponse {
  token?: string;
  namespaceId?: string;
  expiresAt?: number;
}

interface ResolvedHostOnboarding {
  tokenEnvCommand: string;
  enrollCommand: string | null;
  agentPrompt: string;
  docsUrl: string;
}

export interface NodeProjectOption {
  id: string;
  name: string;
}

export interface NodesAdminPageProps {
  /** Optional explicit project list (used by tests or embedded views). */
  projects?: NodeProjectOption[];
}

export const DEFAULT_NODE_TOKEN_ENV = 'export KB_ENROLL_TOKEN="<paste-single-use-token>"';
export const DEFAULT_NODE_TOKEN_ENV_RU = 'export KB_ENROLL_TOKEN="<вставьте-одноразовый-токен>"';
export const DEFAULT_NODE_AGENT_PROMPT = [
  'Register this machine as a KB Labs execution node using the pre-exported environment variable "$KB_ENROLL_TOKEN".',
  'Never print, echo, pass the token on the command line (argv), or commit the token value.',
  'Export KB_ENROLL_TOKEN in the environment and run the KB Labs host agent enrollment command so it reads KB_ENROLL_TOKEN from the environment, then confirm the node appears online in Administration → Nodes.',
].join('\n');
export const DEFAULT_NODE_AGENT_PROMPT_RU = [
  'Зарегистрируй эту машину как вычислительную ноду KB Labs, используя предварительно экспортированную переменную окружения "$KB_ENROLL_TOKEN".',
  'Никогда не выводи, не передавай токен в аргументах командной строки (argv) и не сохраняй его в git.',
  'Экспортируй KB_ENROLL_TOKEN в окружении и запусти регистрацию агента хоста KB Labs, чтобы он считал KB_ENROLL_TOKEN из окружения, затем убедись, что нода появилась онлайн в разделе «Администрирование → Вычислительные ноды».',
].join('\n');
export const DEFAULT_NODE_DOCS_URL = '/docs/guides/execution-nodes';

const MASKED_ENROLL_TOKEN = 'kbl_enroll_••••';
const RAW_ENROLL_TOKEN_RE = /kbl_enroll_[A-Za-z0-9_-]+/g;

function sanitizeSecretText(value: string): string {
  return value.replace(RAW_ENROLL_TOKEN_RE, '$KB_ENROLL_TOKEN');
}

function formatCompactId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 9)}…${id.slice(-4)}`;
}

function getAssignedProjects(node: HostNodeRecord): string[] {
  const out = new Set<string>();
  if (typeof node.projectId === 'string' && node.projectId.trim().length > 0) {
    out.add(node.projectId.trim());
  }
  if (Array.isArray(node.projectIds)) {
    for (const id of node.projectIds) {
      if (typeof id === 'string' && id.trim().length > 0) {
        out.add(id.trim());
      }
    }
  }
  return [...out];
}

function formatGpuPassport(gpu: string | HostGpuPassport | undefined): string | null {
  if (!gpu) return null;
  if (typeof gpu === 'string') return gpu;
  const countPrefix = gpu.count > 1 ? `${gpu.count}× ` : '';
  const vramSuffix = gpu.vramMb ? ` (${Math.round(gpu.vramMb / 1024)} GB)` : '';
  return `${countPrefix}${gpu.vendor} ${gpu.model}${vramSuffix}`;
}

interface ParsedHardwarePassport {
  primarySpecs: string[];
  gpuLabel: string | null;
  secondaryMeta: string[];
}

function parseHardwarePassport(
  node: HostNodeRecord,
  gbUnit: string,
  diskUnit: string,
): ParsedHardwarePassport {
  const hw = node.hardware;
  const primarySpecs: string[] = [];
  if (hw?.cpuCores !== undefined) {
    primarySpecs.push(`${hw.cpuCores} CPU`);
  }
  if (typeof hw?.memoryMb === 'number' && Number.isFinite(hw.memoryMb) && hw.memoryMb > 0) {
    primarySpecs.push(`${Math.round((hw.memoryMb / 1024) * 10) / 10} ${gbUnit} RAM`);
  } else if (hw?.ramGb !== undefined) {
    primarySpecs.push(`${hw.ramGb} ${gbUnit} RAM`);
  }
  if (hw?.diskGb !== undefined) {
    primarySpecs.push(`${hw.diskGb} ${gbUnit} ${diskUnit}`);
  }
  const gpuLabel = formatGpuPassport(hw?.gpu);
  const secondaryMeta: string[] = [];
  if (hw?.os || hw?.arch) {
    secondaryMeta.push([hw.os, hw.arch].filter(Boolean).join('/'));
  }
  if (hw?.runtimes && hw.runtimes.length > 0) {
    secondaryMeta.push(hw.runtimes.join(', '));
  }
  return { primarySpecs, gpuLabel, secondaryMeta };
}

function statusBadgeVariant(status: HostNodeStatus): 'success' | 'warning' | 'default' {
  if (status === 'online') return 'success';
  if (status === 'draining' || status === 'reconnecting') return 'warning';
  return 'default';
}

function matchesStatusFilter(status: HostNodeStatus, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'draining') return status === 'draining' || status === 'reconnecting';
  return status === filter;
}

export function NodesAdminPage({ projects: explicitProjects }: NodesAdminPageProps) {
  const { locale, t } = useLocale();
  const ru = locale === 'ru';
  const sources = React.useContext(DataSourcesContext);
  const optionalSettings = useOptionalSettings();
  const [searchParams, setSearchParams] = useSearchParams();

  const [nodes, setNodes] = React.useState<HostNodeRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [drainingId, setDrainingId] = React.useState<string | null>(null);
  const [drainTarget, setDrainTarget] = React.useState<HostNodeRecord | null>(null);

  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>('all');
  const urlSearch = searchParams.get('search') ?? '';
  const [searchQuery, setSearchQuery] = React.useState(urlSearch);
  const logsPanelNodeId =
    searchParams.get('panel') === 'logs' ? searchParams.get('nodeId') : null;
  const rawTab = searchParams.get('tab');
  const activeTab: ExecutionNodesTab = logsPanelNodeId
    ? 'nodes'
    : rawTab === 'workers' || rawTab === 'nodes' || rawTab === 'policy'
      ? rawTab
      : 'nodes';

  React.useEffect(() => {
    setSearchQuery(urlSearch);
  }, [urlSearch]);

  const updateSearchParams = React.useCallback(
    (patch: Record<string, string | null | undefined>) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [key, value] of Object.entries(patch)) {
            if (!value) next.delete(key);
            else next.set(key, value);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const logsTargetNode = React.useMemo(
    () => (logsPanelNodeId ? nodes.find((n) => n.hostId === logsPanelNodeId) ?? null : null),
    [logsPanelNodeId, nodes],
  );

  const openNodeLogs = React.useCallback(
    (node: HostNodeRecord) => {
      updateSearchParams({ nodeId: node.hostId, panel: 'logs' });
    },
    [updateSearchParams],
  );

  const closeNodeLogs = React.useCallback(() => {
    updateSearchParams({ nodeId: null, panel: null });
  }, [updateSearchParams]);

  const [loadedProjects, setLoadedProjects] = React.useState<NodeProjectOption[]>([]);
  const [onboardingOpen, setOnboardingOpen] = React.useState(false);
  const [onboardingMode, setOnboardingMode] = React.useState<OnboardingMode>('agent');
  const [onboarding, setOnboarding] = React.useState<ResolvedHostOnboarding>(() => ({
    tokenEnvCommand: ru ? DEFAULT_NODE_TOKEN_ENV_RU : DEFAULT_NODE_TOKEN_ENV,
    enrollCommand: null,
    agentPrompt: ru ? DEFAULT_NODE_AGENT_PROMPT_RU : DEFAULT_NODE_AGENT_PROMPT,
    docsUrl: DEFAULT_NODE_DOCS_URL,
  }));
  const [issuingToken, setIssuingToken] = React.useState(false);
  const [issuedToken, setIssuedToken] = React.useState<string | null>(null);

  const [assignTarget, setAssignTarget] = React.useState<HostNodeRecord | null>(null);
  const [draftProjectIds, setDraftProjectIds] = React.useState<string[]>([]);
  const [savingProjects, setSavingProjects] = React.useState(false);

  const statusLabel = React.useCallback((status: HostNodeStatus): string => {
    switch (status) {
      case 'online':
        return t('admin.nodes.status.online', undefined, 'Online');
      case 'draining':
        return t('admin.nodes.status.draining', undefined, 'Draining');
      case 'reconnecting':
        return t('admin.nodes.status.reconnecting', undefined, 'Reconnecting');
      case 'offline':
      default:
        return t('admin.nodes.status.offline', undefined, 'Offline');
    }
  }, [t]);

  const loadNodes = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await authClient.fetch<{ hosts?: HostNodeRecord[] } | HostNodeRecord[]>('/hosts');
      const list = Array.isArray(response) ? response : (response?.hosts ?? []);
      setNodes(list);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('admin.nodes.loadErrorTitle', undefined, 'Failed to load execution nodes'),
      );
    } finally {
      setLoading(false);
    }
  }, [t]);

  React.useEffect(() => {
    void loadNodes();
  }, [loadNodes]);

  React.useEffect(() => {
    let active = true;
    const defaultTokenEnv = ru ? DEFAULT_NODE_TOKEN_ENV_RU : DEFAULT_NODE_TOKEN_ENV;
    const defaultPrompt = ru ? DEFAULT_NODE_AGENT_PROMPT_RU : DEFAULT_NODE_AGENT_PROMPT;
    const onboardingPath = ru ? '/hosts/onboarding?locale=ru' : '/hosts/onboarding';
    void authClient
      .fetch<HostOnboardingPayload>(onboardingPath)
      .then((payload) => {
        if (!active || !payload) return;
        const rawTokenEnv = payload.tokenEnvSnippet ?? payload.tokenEnvCommand;
        const safeTokenEnv = rawTokenEnv
          ? sanitizeSecretText(rawTokenEnv)
          : defaultTokenEnv;
        const safeEnrollCommand = payload.enrollCommand
          ? sanitizeSecretText(payload.enrollCommand)
          : null;
        const safePrompt = payload.agentPrompt
          ? sanitizeSecretText(payload.agentPrompt)
          : defaultPrompt;
        setOnboarding({
          tokenEnvCommand: safeTokenEnv,
          enrollCommand: safeEnrollCommand,
          agentPrompt: safePrompt,
          docsUrl: payload.docsUrl || DEFAULT_NODE_DOCS_URL,
        });
      })
      .catch(() => {
        if (!active) return;
        setOnboarding((prev) => ({
          ...prev,
          tokenEnvCommand: defaultTokenEnv,
          agentPrompt: defaultPrompt,
        }));
      });
    return () => {
      active = false;
    };
  }, [ru]);

  React.useEffect(() => {
    if (explicitProjects || !sources?.projects) {
      return;
    }
    let active = true;
    void sources.projects
      .listProjects()
      .then((list) => {
        if (!active) return;
        setLoadedProjects(
          list.map((project) => ({
            id: project.id,
            name: project.name ?? project.id,
          })),
        );
      })
      .catch(() => {
        if (active) setLoadedProjects([]);
      });
    return () => {
      active = false;
    };
  }, [explicitProjects, sources]);

  const projects = explicitProjects ?? loadedProjects;

  const projectNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      map.set(project.id, project.name);
    }
    return map;
  }, [projects]);

  const projectOptions = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      map.set(project.id, project.name);
    }
    for (const node of nodes) {
      for (const id of getAssignedProjects(node)) {
        if (!map.has(id)) map.set(id, id);
      }
    }
    return [...map.entries()].map(([value, label]) => ({ value, label }));
  }, [projects, nodes]);

  const summary = React.useMemo(() => {
    let online = 0;
    let draining = 0;
    let offline = 0;
    for (const node of nodes) {
      if (node.status === 'online') online += 1;
      else if (node.status === 'draining' || node.status === 'reconnecting') draining += 1;
      else offline += 1;
    }
    return { total: nodes.length, online, draining, offline };
  }, [nodes]);

  const gbUnit = t('admin.nodes.gbUnit', undefined, 'GB');
  const diskUnit = t('admin.nodes.diskUnit', undefined, 'Disk');

  const filteredNodes = React.useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return nodes.filter((node) => {
      if (!matchesStatusFilter(node.status, statusFilter)) {
        return false;
      }
      if (!query) return true;
      const assigned = getAssignedProjects(node);
      const assignedNames = assigned.map((id) => `${id} ${projectNameById.get(id) ?? ''}`).join(' ');
      const hw = parseHardwarePassport(node, gbUnit, diskUnit);
      const hwText = [...hw.primarySpecs, hw.gpuLabel ?? '', ...hw.secondaryMeta].join(' ');
      return (
        node.name.toLowerCase().includes(query)
        || node.hostId.toLowerCase().includes(query)
        || assignedNames.toLowerCase().includes(query)
        || hwText.toLowerCase().includes(query)
      );
    });
  }, [nodes, statusFilter, searchQuery, projectNameById, gbUnit, diskUnit]);

  const handleDrain = async (node: HostNodeRecord) => {
    setDrainingId(node.hostId);
    try {
      await authClient.fetch(`/hosts/${encodeURIComponent(node.hostId)}/drain`, {
        method: 'POST',
      });
      setNodes((prev) =>
        prev.map((item) =>
          item.hostId === node.hostId ? { ...item, status: 'draining' } : item,
        ),
      );
      setDrainTarget(null);
      UIMessage.success(
        t('admin.nodes.drainSuccess', { name: node.name }, 'Node {name} is draining'),
      );
    } catch (err) {
      UIMessage.error(
        err instanceof Error
          ? err.message
          : t('admin.nodes.drainError', undefined, 'Failed to drain node'),
      );
    } finally {
      setDrainingId(null);
    }
  };

  const openAssignProjects = (node: HostNodeRecord) => {
    setAssignTarget(node);
    setDraftProjectIds(getAssignedProjects(node));
  };

  const handleSaveProjects = async () => {
    if (!assignTarget) return;
    setSavingProjects(true);
    try {
      await authClient.fetch(
        `/hosts/${encodeURIComponent(assignTarget.hostId)}/projects`,
        {
          method: 'PATCH',
          body: JSON.stringify({ projectIds: draftProjectIds }),
        },
      );
      setNodes((prev) =>
        prev.map((item) =>
          item.hostId === assignTarget.hostId
            ? { ...item, projectIds: [...draftProjectIds] }
            : item,
        ),
      );
      setAssignTarget(null);
      UIMessage.success(
        t('admin.nodes.assignSuccess', undefined, 'Assigned projects updated'),
      );
    } catch (err) {
      UIMessage.error(
        err instanceof Error
          ? err.message
          : t('admin.nodes.assignError', undefined, 'Failed to update assigned projects'),
      );
    } finally {
      setSavingProjects(false);
    }
  };

  const handleIssueToken = async () => {
    setIssuingToken(true);
    try {
      const response = await authClient.fetch<HostEnrollmentTokenResponse>(
        '/hosts/enrollments',
        {
          method: 'POST',
          body: JSON.stringify({}),
        },
      );
      const token = typeof response?.token === 'string' ? response.token : '';
      if (!token) {
        throw new Error(
          t(
            'admin.nodes.onboarding.tokenMissingError',
            undefined,
            'Gateway did not return an enrollment token',
          ),
        );
      }
      setIssuedToken(token);
      UIMessage.success(
        t(
          'admin.nodes.onboarding.tokenIssuedBadge',
          { masked: MASKED_ENROLL_TOKEN },
          'Issued: {masked}',
        ),
      );
    } catch (err) {
      UIMessage.error(
        err instanceof Error
          ? err.message
          : t(
              'admin.nodes.onboarding.issueTokenError',
              undefined,
              'Failed to issue single-use token',
            ),
      );
    } finally {
      setIssuingToken(false);
    }
  };

  const renderHardware = (node: HostNodeRecord) => {
    const hw = parseHardwarePassport(node, gbUnit, diskUnit);
    if (hw.primarySpecs.length === 0 && !hw.gpuLabel && hw.secondaryMeta.length === 0) {
      return (
        <span className={styles.mutedText}>
          {t('admin.nodes.noHardware', undefined, 'No hardware reported')}
        </span>
      );
    }
    return (
      <div className={styles.passportBlock}>
        {(hw.primarySpecs.length > 0 || hw.gpuLabel) && (
          <div className={styles.passportPrimary}>
            {hw.primarySpecs.map((spec, index) => (
              <React.Fragment key={spec}>
                {index > 0 && <span className={styles.dotSep} aria-hidden="true">·</span>}
                <span>{spec}</span>
              </React.Fragment>
            ))}
            {hw.gpuLabel && <UITag variant="info">{hw.gpuLabel}</UITag>}
          </div>
        )}
        {hw.secondaryMeta.length > 0 && (
          <div className={styles.passportSecondary}>
            {hw.secondaryMeta.join(' · ')}
          </div>
        )}
      </div>
    );
  };

  const renderProjects = (node: HostNodeRecord) => {
    const assigned = getAssignedProjects(node);
    if (assigned.length === 0) {
      return (
        <span className={styles.mutedText}>
          {t('admin.nodes.sharedPool', undefined, 'Shared pool')}
        </span>
      );
    }
    return (
      <div className={styles.projectsCell}>
        {assigned.map((id) => {
          const resolvedName = projectNameById.get(id);
          const hasHumanName = Boolean(resolvedName && resolvedName !== id);
          return (
            <div key={id} className={styles.projectAssignment}>
              <span className={styles.projectName}>
                {hasHumanName ? resolvedName : formatCompactId(id)}
              </span>
              {hasHumanName && (
                <div className={styles.nodeSubline}>
                  <UITooltip title={id}>
                    <code className={styles.monoId}>{formatCompactId(id)}</code>
                  </UITooltip>
                  <UICopyButton value={id} size="small" />
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const renderRowActions = (node: HostNodeRecord) => (
    <div className={styles.nodeActions}>
      <UIButton size="small" onClick={() => openNodeLogs(node)}>
        {t('admin.nodes.logsAction', undefined, 'Logs')}
      </UIButton>
      <UIButton size="small" onClick={() => openAssignProjects(node)}>
        {t('admin.nodes.assignProjects', undefined, 'Projects')}
      </UIButton>
      {node.status === 'online' ? (
        <UIButton
          size="small"
          danger
          loading={drainingId === node.hostId}
          onClick={() => setDrainTarget(node)}
        >
          {t('admin.nodes.drainAction', undefined, 'Drain')}
        </UIButton>
      ) : node.status === 'draining' ? (
        <span className={styles.drainingCaption}>
          {t('admin.nodes.drainingHint', undefined, 'Draining…')}
        </span>
      ) : null}
    </div>
  );

  const columns: UITableColumn<HostNodeRecord>[] = [
    {
      key: 'node',
      title: t('admin.nodes.col.node', undefined, 'Node'),
      render: (_, node) => (
        <div className={styles.nodeIdentity}>
          <span className={styles.nodeName}>{node.name}</span>
          <div className={styles.nodeSubline}>
            <UITooltip title={node.hostId}>
              <code className={styles.monoId}>{formatCompactId(node.hostId)}</code>
            </UITooltip>
            <UICopyButton value={node.hostId} size="small" />
            {node.lastSeen ? (
              <>
                <span className={styles.dotSep} aria-hidden="true">·</span>
                <UITimestamp value={node.lastSeen} mode="relative" />
              </>
            ) : null}
          </div>
        </div>
      ),
    },
    {
      key: 'status',
      title: t('admin.nodes.col.status', undefined, 'Status'),
      width: 150,
      render: (_, node) => (
        <UIStatusBadge
          status={node.status}
          variant={statusBadgeVariant(node.status)}
          label={statusLabel(node.status)}
        />
      ),
    },
    {
      key: 'hardware',
      title: t('admin.nodes.col.hardware', undefined, 'Hardware passport'),
      render: (_, node) => renderHardware(node),
    },
    {
      key: 'projects',
      title: t('admin.nodes.col.projects', undefined, 'Projects'),
      render: (_, node) => renderProjects(node),
    },
    {
      key: 'actions',
      title: t('admin.nodes.col.actions', undefined, 'Actions'),
      align: 'right',
      width: 245,
      render: (_, node) => renderRowActions(node),
    },
  ];

  const displayedTokenEnv = issuedToken
    ? `export KB_ENROLL_TOKEN="${MASKED_ENROLL_TOKEN}"`
    : onboarding.tokenEnvCommand;

  const statusFilterOptions = [
    { value: 'all', label: t('admin.nodes.filters.all', undefined, 'All') },
    { value: 'online', label: t('admin.nodes.filters.online', undefined, 'Online') },
    { value: 'draining', label: t('admin.nodes.filters.draining', undefined, 'Draining') },
    { value: 'offline', label: t('admin.nodes.filters.offline', undefined, 'Offline') },
  ];

  const remoteNodesContent = (
    <div className={styles.nodesStack}>
      {nodes.length > 0 && (
        <div aria-label={t('admin.nodes.poolSummaryAria', undefined, 'Node pool summary')}>
          <UIMetricStrip
            loading={loading && nodes.length === 0}
            metrics={[
              {
                key: 'total',
                label: t('admin.nodes.metrics.total', undefined, 'Total nodes'),
                value: summary.total,
                tone: summary.total > 0 ? 'default' : 'muted',
              },
              {
                key: 'online',
                label: t('admin.nodes.metrics.online', undefined, 'Online'),
                value: summary.online,
                tone: summary.online > 0 ? 'success' : 'muted',
              },
              {
                key: 'draining',
                label: t('admin.nodes.metrics.draining', undefined, 'Draining'),
                value: summary.draining,
                tone: summary.draining > 0 ? 'warning' : 'muted',
              },
              {
                key: 'offline',
                label: t('admin.nodes.metrics.offline', undefined, 'Offline'),
                value: summary.offline,
                tone: summary.offline > 0 ? 'default' : 'muted',
              },
            ]}
          />
        </div>
      )}

      {loading ? (
        <UISkeletonTable
          columns={['2fr', '110px', '120px', '120px', '90px']}
          rows={5}
          label={t('admin.nodes.loading', undefined, 'Loading execution nodes…')}
        />
      ) : error ? (
        <UIErrorState
          layout="panel"
          title={t('admin.nodes.loadErrorTitle', undefined, 'Failed to load execution nodes')}
          description={error}
          showRetry
          retryText={t('admin.nodes.retry', undefined, 'Retry')}
          onRetry={() => { void loadNodes(); }}
        />
      ) : nodes.length === 0 ? (
        <UIEmptyState
          title={t('admin.nodes.emptyTitle', undefined, 'No execution nodes connected')}
          description={t(
            'admin.nodes.emptyDescription',
            undefined,
            'Enroll a machine or container worker via outbound WSS using a single-use token.',
          )}
          action={(
            <UIButton variant="primary" onClick={() => setOnboardingOpen(true)}>
              {t('admin.nodes.connectFirstNode', undefined, 'Connect first node')}
            </UIButton>
          )}
        />
      ) : (
        <>
          <div className={styles.nodeToolbar}>
            <div className={styles.nodeToolbarLeft}>
                <UISegmented
                  value={statusFilter}
                  options={statusFilterOptions}
                  onChange={(value) => {
                    if (
                      value === 'all'
                      || value === 'online'
                      || value === 'draining'
                      || value === 'offline'
                    ) {
                      setStatusFilter(value);
                    }
                  }}
                />
                <div className={styles.nodeSearch}>
                  <UIInput
                    value={searchQuery}
                    onChange={(value) => {
                      setSearchQuery(value);
                      updateSearchParams({ search: value.trim() || null });
                    }}
                    placeholder={t(
                      'admin.nodes.searchPlaceholder',
                      undefined,
                      'Filter by node, project, or hardware…',
                    )}
                    prefix={<UIIcon name="search" size="sm" color="tertiary" />}
                  />
                </div>
              </div>
              <span className={styles.nodeCount}>
                {t(
                  'admin.nodes.resultsCount',
                  { count: filteredNodes.length },
                  '{count} nodes',
                )}
              </span>
            </div>

            {filteredNodes.length === 0 ? (
              <UIEmptyState
                title={t('admin.nodes.noFilterMatchesTitle', undefined, 'No matching nodes')}
                description={t(
                  'admin.nodes.noFilterMatchesDescription',
                  undefined,
                  'Adjust or clear the status and search filters.',
                )}
                action={(
                  <UIButton
                    onClick={() => {
                      setStatusFilter('all');
                      setSearchQuery('');
                      updateSearchParams({ search: null });
                    }}
                  >
                    {t('admin.nodes.clearFilters', undefined, 'Clear filters')}
                  </UIButton>
                )}
              />
            ) : (
              <UITable<HostNodeRecord>
                ariaLabel={t('admin.nodes.tableAria', undefined, 'Registered execution nodes')}
                columns={columns}
                dataSource={filteredNodes}
                rowKey="hostId"
                pagination={false}
                scroll={{ x: 'max-content' }}
                mobileCardRender={(node) => (
                  <div className={styles.mobileNodeItem}>
                    <div className={styles.mobileNodeTop}>
                      <div className={styles.nodeIdentity}>
                        <span className={styles.nodeName}>{node.name}</span>
                        <div className={styles.nodeSubline}>
                          <code className={styles.monoId}>{formatCompactId(node.hostId)}</code>
                          <UICopyButton value={node.hostId} size="small" />
                          {node.lastSeen ? (
                            <>
                              <span className={styles.dotSep} aria-hidden="true">·</span>
                              <UITimestamp value={node.lastSeen} mode="relative" />
                            </>
                          ) : null}
                        </div>
                      </div>
                      <UIStatusBadge
                        status={node.status}
                        variant={statusBadgeVariant(node.status)}
                        label={statusLabel(node.status)}
                      />
                    </div>
                    <div className={styles.mobileNodeMetaGrid}>
                      {renderHardware(node)}
                      {renderProjects(node)}
                    </div>
                    <div className={styles.mobileNodeActions}>
                      {renderRowActions(node)}
                    </div>
                  </div>
                )}
              />
            )}
          </>
        )}
    </div>
  );

  const policyContent = optionalSettings ? (
    <ExecutionSettings />
  ) : (
    <UIEmptyState
      title={t('admin.nodes.policyUnavailableTitle', undefined, 'Routing policy unavailable')}
      description={t(
        'admin.nodes.policyUnavailableDescription',
        undefined,
        'Execution residency settings are unavailable in this context.',
      )}
    />
  );

  return (
    <UIPage>
      <UIPageHeader
        title={t('admin.nodes.title', undefined, 'Nodes')}
        description={t(
          'admin.nodes.description',
          undefined,
          ru
            ? 'Выберите, где выполняются задачи, и управляйте локальными воркерами и удалёнными машинами.'
            : 'Choose where runs execute and manage local workers and connected remote machines.',
        )}
        actions={activeTab === 'nodes' ? (
          <>
            <UIButton
              icon={<UIIcon name="refresh" size="sm" />}
              onClick={() => { void loadNodes(); }}
            >
              {t('admin.nodes.refresh', undefined, 'Refresh')}
            </UIButton>
            {nodes.length > 0 && (
              <UIButton
                variant="primary"
                icon={<UIIcon name="plus" size="sm" />}
                onClick={() => setOnboardingOpen(true)}
              >
                {t('admin.nodes.connectNode', undefined, 'Connect node')}
              </UIButton>
            )}
          </>
        ) : undefined}
      />

      <UITabs
        activeKey={activeTab}
        onChange={(key) => {
          if (key === 'workers' || key === 'nodes' || key === 'policy') {
            updateSearchParams({ tab: key, nodeId: null, panel: null });
          }
        }}
        items={[
          {
            key: 'workers',
            label: t('admin.nodes.tabs.workers', undefined, 'Local Workers'),
            children: (
              <LocalWorkersPanel
                projects={explicitProjects ?? loadedProjects}
              />
            ),
          },
          {
            key: 'nodes',
            label: t('admin.nodes.tabs.nodes', undefined, 'Remote Nodes'),
            children: remoteNodesContent,
          },
          {
            key: 'policy',
            label: t('admin.nodes.tabs.policy', undefined, 'Routing & Policy'),
            children: policyContent,
          },
        ]}
      />

      <UIDrawer
        open={onboardingOpen}
        onClose={() => setOnboardingOpen(false)}
        title={t('admin.nodes.onboarding.title', undefined, 'Connect an execution node')}
        width={540}
        mobileBottomSheet
        snapPoints={[0.76, 0.94]}
      >
        <div className={styles.onboardingDrawerBody}>
          <p className={styles.onboardingLead}>
            {t(
              'admin.nodes.onboarding.subtitle',
              undefined,
              'Enroll a host over outbound WSS without exposing raw tokens in agent prompts or CLI argv.',
            )}
          </p>

          <section className={styles.onboardingStep}>
            <div className={styles.onboardingStepHeader}>
              <h3 className={styles.onboardingStepTitle}>
                {t('admin.nodes.onboarding.step1Title', undefined, '1. Export a single-use enrollment token')}
              </h3>
              <p className={styles.onboardingStepHint}>
                {t(
                  'admin.nodes.onboarding.step1Hint',
                  undefined,
                  "Issue a short-lived token and run the export snippet in the target machine's shell.",
                )}
              </p>
            </div>

            <div className={styles.onboardingStepActions}>
              <UIButton
                loading={issuingToken}
                onClick={() => { void handleIssueToken(); }}
              >
                {issuedToken
                  ? t('admin.nodes.onboarding.reissueToken', undefined, 'Issue new token')
                  : t('admin.nodes.onboarding.issueToken', undefined, 'Issue single-use token')}
              </UIButton>
              {issuedToken && (
                <UIStatusBadge
                  status="active"
                  variant="success"
                  label={t(
                    'admin.nodes.onboarding.tokenIssuedBadge',
                    { masked: MASKED_ENROLL_TOKEN },
                    'Issued: {masked}',
                  )}
                />
              )}
            </div>

            <div className={styles.onboardingEnvRow}>
              <UICodeBlock
                title={t('admin.nodes.onboarding.codeEnvTitle', undefined, 'Environment')}
                code={displayedTokenEnv}
                wrappable={false}
                defaultWrap
                copyable={false}
              />
              <div className={styles.onboardingStepActions}>
                <UICopyButton
                  variant="default"
                  size="middle"
                  value={issuedToken ? `export KB_ENROLL_TOKEN="${issuedToken}"` : onboarding.tokenEnvCommand}
                  label={t('admin.nodes.onboarding.copyTokenEnv', undefined, 'Copy token env')}
                />
              </div>
              {issuedToken && (
                <p className={styles.onboardingStepHint}>
                  {t(
                    'admin.nodes.onboarding.tokenIssuedHint',
                    undefined,
                    'Click “Copy token env” to copy the export command with the real token without revealing it on screen.',
                  )}
                </p>
              )}
            </div>
          </section>

          <section className={styles.onboardingStep}>
            <div className={styles.onboardingStepHeader}>
              <h3 className={styles.onboardingStepTitle}>
                {t('admin.nodes.onboarding.step2Title', undefined, '2. Run enrollment on the target host')}
              </h3>
            </div>

            <UISegmented
              value={onboardingMode}
              options={[
                {
                  value: 'agent',
                  label: t('admin.nodes.onboarding.modeAgent', undefined, 'AI Agent (recommended)'),
                },
                {
                  value: 'cli',
                  label: t('admin.nodes.onboarding.modeCli', undefined, 'Terminal / CLI'),
                },
              ]}
              onChange={(value) => {
                if (value === 'agent' || value === 'cli') {
                  setOnboardingMode(value);
                }
              }}
            />

            {onboardingMode === 'agent' ? (
              <>
                <p className={styles.onboardingStepHint}>
                  {t(
                    'admin.nodes.onboarding.agentHint',
                    undefined,
                    'Paste this prompt to your coding agent on the target host. It reads $KB_ENROLL_TOKEN from the environment.',
                  )}
                </p>
                <UICodeBlock
                  key="agent-prompt-block"
                  title={t('admin.nodes.onboarding.codePromptTitle', undefined, 'Agent prompt')}
                  code={onboarding.agentPrompt}
                  wrappable={false}
                  defaultWrap
                  copyable
                />
                <div className={styles.onboardingStepActions}>
                  <UICopyButton
                    key="agent-prompt-copy"
                    variant="primary"
                    size="middle"
                    value={onboarding.agentPrompt}
                    label={t('admin.nodes.onboarding.copyAgentPrompt', undefined, 'Copy prompt for Agent')}
                  />
                </div>
              </>
            ) : (
              <>
                <p className={styles.onboardingStepHint}>
                  {t(
                    'admin.nodes.onboarding.cliHint',
                    undefined,
                    'Run the enrollment command in the same shell session where KB_ENROLL_TOKEN is exported.',
                  )}
                </p>
                <UICodeBlock
                  key="cli-enroll-block"
                  title={t('admin.nodes.onboarding.codeCliTitle', undefined, 'Command')}
                  code={onboarding.enrollCommand ?? 'kb-host-agent enroll'}
                  wrappable={false}
                  defaultWrap
                  copyable
                />
                <div className={styles.onboardingStepActions}>
                  <UICopyButton
                    key="cli-enroll-copy"
                    variant="primary"
                    size="middle"
                    value={onboarding.enrollCommand ?? 'kb-host-agent enroll'}
                    label={t('admin.nodes.onboarding.copyEnrollCommand', undefined, 'Copy enroll command')}
                  />
                </div>
              </>
            )}
          </section>

          <div className={styles.onboardingFooter}>
            <a className={styles.docsLink} href={onboarding.docsUrl}>
              <UIIcon name="book" size="sm" />
              <span>{t('admin.nodes.onboarding.docsLink', undefined, 'Execution nodes documentation')}</span>
            </a>
          </div>
        </div>
      </UIDrawer>

      <UIModal
        open={assignTarget !== null}
        title={
          assignTarget
            ? t(
                'admin.nodes.assignModalTitle',
                { name: assignTarget.name },
                'Projects for {name}',
              )
            : ''
        }
        onCancel={() => setAssignTarget(null)}
        footer={(
          <>
            <UIButton onClick={() => setAssignTarget(null)}>
              {t('common.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton
              variant="primary"
              loading={savingProjects}
              onClick={() => { void handleSaveProjects(); }}
            >
              {t('common.save', undefined, 'Save')}
            </UIButton>
          </>
        )}
      >
        <UIField
          label={t('admin.nodes.assignFieldLabel', undefined, 'Assigned projects')}
          hint={t(
            'admin.nodes.assignFieldHint',
            undefined,
            'Leave empty to keep this node in the shared unassigned pool.',
          )}
        >
          <UISelect
            aria-label={t('admin.nodes.assignFieldLabel', undefined, 'Assigned projects')}
            mode="multiple"
            fullWidth
            value={draftProjectIds}
            options={projectOptions}
            placeholder={t('admin.nodes.assignPlaceholder', undefined, 'Select projects')}
            onChange={(value) => {
              if (Array.isArray(value)) {
                setDraftProjectIds(value.map(String));
              }
            }}
          />
        </UIField>
      </UIModal>

      <UIConfirmModal
        open={drainTarget !== null}
        danger
        loading={drainingId !== null}
        title={
          drainTarget
            ? t(
                'admin.nodes.drainConfirmTitle',
                { name: drainTarget.name },
                'Drain node {name}?',
              )
            : ''
        }
        description={t(
          'admin.nodes.drainConfirmDescription',
          undefined,
          'The node will stop accepting new runs, flush active workspace state, and hand off subsequent turns to sibling nodes.',
        )}
        confirmLabel={t('admin.nodes.drainAction', undefined, 'Drain')}
        cancelLabel={t('common.cancel', undefined, 'Cancel')}
        onCancel={() => setDrainTarget(null)}
        onConfirm={() => {
          if (drainTarget) {
            void handleDrain(drainTarget);
          }
        }}
      />

      <NodeLogsDrawer
        node={logsTargetNode}
        open={logsTargetNode !== null}
        projectNameById={projectNameById}
        onClose={closeNodeLogs}
      />
    </UIPage>
  );
}
