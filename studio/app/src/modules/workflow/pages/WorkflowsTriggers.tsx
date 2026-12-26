import * as React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Check, FlaskConical, Pause, Play, Plus, RefreshCw, RotateCcw, Sparkles, Zap } from 'lucide-react';
import {
  UIAlert,
  UIButton,
  UIDrawer,
  UIEmptyState,
  UIField,
  UIInput,
  UIInputTextArea,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeleton,
  UIStatusMark,
  UITabs,
  UITag,
} from '@kb-labs/studio-ui-kit';
import { useData, useFormatters, useLocale } from '@kb-labs/studio-hooks';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { authClient } from '@/auth/shared-client';
import { useProjectContext } from '@/providers/project-context-provider';
import { describeSchedule, type CronInfo } from './WorkflowsCrons';
import styles from './WorkflowsTriggers.module.css';

export interface TriggerItem {
  subscriptionId: string;
  name?: string;
  description?: string;
  enabled: boolean;
  source: string;
  event: string;
  match?: Record<string, unknown>;
  workflowRef: string;
  inputMap?: Record<string, string>;
  inputs?: Record<string, string>;
  admissionPausedBy?: 'finops' | 'operator' | null;
  permissionsUpdated?: boolean;
  revision?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface TriggerDeliveryItem {
  deliveryId: string;
  eventId: string;
  subscriptionId: string;
  status: string;
  reason?: string;
  lastError?: string;
  runId?: string;
  createdAt: number;
  updatedAt?: number;
}

export interface TriggerProposalItem {
  proposalId: string;
  title?: string;
  name?: string;
  source: string;
  event: string;
  workflowRef: string;
  reason: string;
  requestedPermissions?: string[];
  requiredPermissions?: string[];
  derivedPermissions?: string[];
  status?: string;
  createdAt?: string | number;
}

function collectProposalPermissions(proposal: {
  requiredPermissions?: string[];
  derivedPermissions?: string[];
  requestedPermissions?: string[];
}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [
    proposal.requiredPermissions,
    proposal.derivedPermissions,
    proposal.requestedPermissions,
  ]) {
    if (!list) {
      continue;
    }
    for (const perm of list) {
      const trimmed = perm.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

interface ConnectionOption {
  connectionId: string;
  provider: string;
  enabled?: boolean;
}

interface DryRunResult {
  matched: boolean;
  inputs: Record<string, unknown>;
  runsCreated?: number;
}

type TriggerTabKey = 'events' | 'schedules' | 'proposals' | 'deliveries';

function isTriggerTabKey(value: string | null): value is TriggerTabKey {
  return value === 'events' || value === 'schedules' || value === 'proposals' || value === 'deliveries';
}

interface StarterRecipe {
  id: string;
  titleEn: string;
  titleRu: string;
  descEn: string;
  descRu: string;
  provider?: 'github' | 'argocd' | 'sentry';
  source: string;
  event: string;
  workflowRef: string;
  match?: Record<string, unknown>;
  inputMap: Record<string, string>;
  allowedPermissions: string[];
  permissionLabels: {
    en: string[];
    ru: string[];
  };
  isSchedule?: boolean;
}

const DEFAULT_ALLOWED_PERMISSIONS: readonly string[] = [
  PERMISSIONS.WORKFLOWS_READ,
  PERMISSIONS.WORKFLOWS_WRITE,
  PERMISSIONS.PROJECTS_READ,
];

const STARTER_RECIPES: readonly StarterRecipe[] = [
  {
    id: 'github-ci-fix',
    titleEn: 'GitHub CI failure → Auto-fix PR',
    titleRu: 'Сбой CI в GitHub → Автоисправление PR',
    descEn: 'Diagnose failed checks and open a targeted fix pull request.',
    descRu: 'Разбирает упавшие проверки и готовит pull request с исправлением.',
    provider: 'github',
    source: 'conn:github',
    event: 'workflow_run.completed',
    workflowRef: 'ci-failure-auto-fix',
    match: { conclusion: 'failure' },
    inputMap: { repository: '{{event.data.repository.full_name}}', branch: '{{event.data.head_branch}}', sha: '{{event.data.head_sha}}' },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECTS_READ],
    permissionLabels: {
      en: ['Read repository metadata and checks', 'Run sandboxed test and lint commands', 'Open draft pull requests'],
      ru: ['Чтение метаданных репозитория и проверок', 'Запуск тестов и линтера в песочнице', 'Создание черновиков pull request'],
    },
  },
  {
    id: 'argocd-triage',
    titleEn: 'ArgoCD sync failed → Incident triage',
    titleRu: 'Сбой синхронизации ArgoCD → Разбор инцидента',
    descEn: 'Collect diff and pod status whenever a rollout stalls.',
    descRu: 'Собирает diff и состояние подов при сбое выкладки.',
    provider: 'argocd',
    source: 'conn:argocd',
    event: 'argocd.sync.failed',
    workflowRef: 'pr-evidence-verification',
    match: { health: 'Degraded' },
    inputMap: { app: '{{event.data.app}}', revision: '{{event.data.revision}}' },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECTS_READ],
    permissionLabels: {
      en: ['Read deployment events and diagnostics', 'Access incident summary notes'],
      ru: ['Чтение событий выкладки и диагностики', 'Доступ к сводкам инцидентов'],
    },
  },
  {
    id: 'sentry-repro',
    titleEn: 'Sentry error spike → Repro PR',
    titleRu: 'Всплеск ошибок Sentry → PR с воспроизведением',
    descEn: 'Reproduce production errors with a failing regression test first.',
    descRu: 'Сначала воспроизводит ошибку регрессионным тестом.',
    provider: 'sentry',
    source: 'conn:sentry',
    event: 'issue.created',
    workflowRef: 'repro-first-bug-triage',
    match: { level: 'error' },
    inputMap: { issueId: '{{event.data.id}}', title: '{{event.data.title}}' },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECTS_READ],
    permissionLabels: {
      en: ['Read issue stack traces', 'Run tests in isolated sandbox', 'Create draft pull requests'],
      ru: ['Чтение стектрейсов ошибок', 'Запуск тестов в изолированной песочнице', 'Создание черновиков pull request'],
    },
  },
  {
    id: 'marketplace-review',
    titleEn: 'Marketplace candidate → Review & promote',
    titleRu: 'Кандидат Marketplace → Проверка и публикация',
    descEn: 'Validate newly published plugin candidates before promotion.',
    descRu: 'Проверяет новые кандидаты плагинов перед продвижением.',
    source: 'marketplace',
    event: 'marketplace.package.published',
    workflowRef: 'marketplace-candidate-review',
    match: { channel: 'candidate' },
    inputMap: { packageId: '{{event.data.packageId}}', version: '{{event.data.version}}' },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PLUGINS_READ],
    permissionLabels: {
      en: ['Inspect package manifest and signature', 'Run smoke verification in sandbox'],
      ru: ['Проверка манифеста и подписи пакета', 'Запуск дымовой проверки в песочнице'],
    },
  },
  {
    id: 'weekly-cve',
    titleEn: 'Weekly CVE reachability scan',
    titleRu: 'Еженедельная проверка достижимости CVE',
    descEn: 'Run a scheduled dependency audit every Monday morning.',
    descRu: 'Запускает проверку зависимостей каждый понедельник утром.',
    source: 'schedule',
    event: 'schedule.weekly',
    workflowRef: 'cve-reachability-remediation',
    inputMap: { schedule: '0 8 * * 1' },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECTS_READ],
    permissionLabels: {
      en: ['Read dependency manifests', 'Generate security summary report'],
      ru: ['Чтение манифестов зависимостей', 'Формирование отчёта по безопасности'],
    },
    isSchedule: true,
  },
];

const INTERNAL_SOURCE_OPTIONS = [
  { value: 'ops', event: 'ops.incident.opened', labelEn: 'Operations · Incident opened', labelRu: 'Операции · Открыт инцидент' },
  { value: 'marketplace', event: 'marketplace.package.published', labelEn: 'Marketplace · Package published', labelRu: 'Marketplace · Опубликован пакет' },
  { value: 'workflow', event: 'workflow.run.failed', labelEn: 'Workflows · Run failed', labelRu: 'Сценарии · Сбой запуска' },
  { value: 'workflow', event: 'workflow.run.completed', labelEn: 'Workflows · Run completed', labelRu: 'Сценарии · Запуск завершён' },
  { value: 'workflow', event: 'workflow.approval.requested', labelEn: 'Workflows · Approval requested', labelRu: 'Сценарии · Запрос одобрения' },
  { value: 'metering', event: 'metering.budget.threshold_reached', labelEn: 'Budget · Threshold reached', labelRu: 'Бюджет · Достигнут лимит' },
];

const PROVIDER_DEFAULT_EVENTS: Record<string, string> = {
  github: 'workflow_run.completed',
  argocd: 'argocd.sync.failed',
  sentry: 'issue.created',
};

function defaultEventForSource(source: string, connections: readonly ConnectionOption[]): string {
  if (source.startsWith('conn:')) {
    const connId = source.slice('conn:'.length);
    const match = connections.find((item) => item.connectionId === connId);
    const provider = match?.provider ?? connId;
    return PROVIDER_DEFAULT_EVENTS[provider] ?? 'webhook.received';
  }
  const internal = INTERNAL_SOURCE_OPTIONS.find((item) => item.value === source);
  return internal?.event ?? 'ops.incident.opened';
}

function resolveRecipeSource(
  recipe: StarterRecipe,
  connections: readonly ConnectionOption[],
): { source: string; missingProvider: string | null } {
  if (!recipe.provider) {
    return { source: recipe.source, missingProvider: null };
  }
  const match =
    connections.find((conn) => conn.provider === recipe.provider && conn.enabled !== false) ??
    connections.find((conn) => conn.provider === recipe.provider);
  if (match) {
    return { source: `conn:${match.connectionId}`, missingProvider: null };
  }
  return { source: recipe.source, missingProvider: recipe.provider };
}

const SAMPLE_PAYLOADS: Record<string, { label: string; json: Record<string, unknown> }> = {
  github: {
    label: 'GitHub CI failure',
    json: {
      conclusion: 'failure',
      head_branch: 'main',
      head_sha: 'abc123def',
      repository: { full_name: 'acme/web-app' },
    },
  },
  argocd: {
    label: 'ArgoCD degraded',
    json: {
      app: 'billing-api',
      health: 'Degraded',
      revision: 'v2.4.1',
    },
  },
  sentry: {
    label: 'Sentry error spike',
    json: {
      id: 'SENTRY-42',
      level: 'error',
      title: 'TypeError in checkout summary',
    },
  },
  marketplace: {
    label: 'Marketplace candidate',
    json: {
      packageId: '@acme/plugin-lint',
      version: '1.2.0-rc.1',
      channel: 'candidate',
    },
  },
};

function sanitizeErrorMessage(raw: string, ru: boolean): string {
  if (/AutomationGrant/i.test(raw)) {
    return ru
      ? 'Некорректные настройки прав триггера. Проверьте выбранные права и повторите попытку.'
      : 'Invalid trigger permission configuration. Please review the selected permissions and try again.';
  }
  return raw;
}

function readApiError(err: unknown, fallback: string, ru = false): string {
  const body = (err as { body?: { error?: string | { message?: string } } } | undefined)?.body;
  if (typeof body?.error === 'string' && body.error.trim()) {
    return sanitizeErrorMessage(body.error, ru);
  }
  if (body?.error && typeof body.error === 'object' && typeof body.error.message === 'string' && body.error.message.trim()) {
    return sanitizeErrorMessage(body.error.message, ru);
  }
  if (err instanceof Error && err.message.trim()) {
    return sanitizeErrorMessage(err.message, ru);
  }
  return fallback;
}

function deriveAllowedPermissions(workflowRef: string, event: string): string[] {
  const recipe = STARTER_RECIPES.find((item) => item.workflowRef === workflowRef);
  if (recipe) {
    return [...recipe.allowedPermissions];
  }
  const perms = new Set<string>(DEFAULT_ALLOWED_PERMISSIONS);
  if (event.includes('marketplace')) {
    perms.add(PERMISSIONS.PLUGINS_READ);
  }
  if (event.includes('failed') || event.includes('incident')) {
    perms.add(PERMISSIONS.ACTIVITY_READ);
  }
  return [...perms];
}

function derivePermissions(workflowRef: string, source: string, event: string, ru: boolean): string[] {
  const recipe = STARTER_RECIPES.find((item) => item.workflowRef === workflowRef);
  if (recipe) {
    return ru ? recipe.permissionLabels.ru : recipe.permissionLabels.en;
  }
  const trimmedRef = workflowRef.trim();
  const perms: string[] = [
    trimmedRef
      ? ru
        ? `Запускать сценарий «${trimmedRef}»`
        : `Start workflow “${trimmedRef}”`
      : ru
        ? 'Запустить выбранный сценарий'
        : 'Start the selected workflow',
  ];
  if (source.startsWith('conn:')) {
    perms.push(ru ? 'Получать проверенные входящие события от подключения' : 'Receive verified events from the selected connection');
  }
  if (event.includes('failed') || event.includes('incident')) {
    perms.push(ru ? 'Читать диагностику и детали сбоя' : 'Read diagnostics and failure details');
  }
  if (event.includes('budget')) {
    perms.push(ru ? 'Ставить на паузу запуск триггера при превышении бюджета' : 'Pause trigger admission when a budget limit is reached');
  }
  if (trimmedRef.includes('fix') || trimmedRef.includes('repro') || trimmedRef.includes('pr')) {
    perms.push(ru ? 'Запускать проверки в песочнице и открывать черновик PR' : 'Run checks in sandbox and open a draft pull request');
  }
  return perms;
}

function triggerStatusDisplay(
  trigger: TriggerItem,
  ru: boolean,
): { tone: 'success' | 'warning' | 'error' | 'info' | 'default'; label: string } {
  if (trigger.permissionsUpdated) {
    return { tone: 'warning', label: ru ? 'Права обновлены' : 'Permissions updated' };
  }
  if (trigger.admissionPausedBy === 'finops') {
    return { tone: 'warning', label: ru ? 'На паузе (лимит бюджета)' : 'Paused by budget guard' };
  }
  if (!trigger.enabled) {
    return { tone: 'default', label: ru ? 'На паузе' : 'Paused' };
  }
  return { tone: 'success', label: ru ? 'Активен' : 'Active' };
}

function formatDeliveryReason(
  delivery: TriggerDeliveryItem,
  ru: boolean,
): { variant: 'success' | 'warning' | 'error' | 'info' | 'default'; label: string; reason: string } {
  const status = delivery.status.toLowerCase();
  const reason = (delivery.reason ?? delivery.lastError ?? '').toLowerCase();

  if (reason.includes('loop') || reason.includes('causation')) {
    return {
      variant: 'warning',
      label: ru ? 'Остановлено' : 'Stopped',
      reason: ru ? 'Остановлено для предотвращения цикла триггеров.' : 'Stopped to prevent a trigger loop.',
    };
  }
  if (reason.includes('finops') || reason.includes('budget')) {
    return {
      variant: 'warning',
      label: ru ? 'Пауза по бюджету' : 'Paused by budget',
      reason: ru ? 'Приостановлено защитой бюджета.' : 'Held while paused by budget guard.',
    };
  }
  if (reason.includes('paused') || reason.includes('disabled')) {
    return {
      variant: 'default',
      label: ru ? 'Пропущено' : 'Skipped',
      reason: ru ? 'Пропущено, пока триггер был на паузе.' : 'Skipped while the trigger was paused.',
    };
  }
  if (reason.includes('cooldown') || reason.includes('rate')) {
    return {
      variant: 'default',
      label: ru ? 'Пропущено' : 'Skipped',
      reason: ru ? 'Пропущено из-за паузы между запусками.' : 'Skipped during the cooldown window.',
    };
  }
  if (reason.includes('filter') || reason.includes('mismatch')) {
    return {
      variant: 'default',
      label: ru ? 'Отфильтровано' : 'Filtered',
      reason: ru ? 'Событие не подошло под фильтр триггера.' : 'Event did not match the trigger filter.',
    };
  }
  if (status === 'admitted' || status === 'delivered') {
    return {
      variant: 'success',
      label: ru ? 'Запущено' : 'Delivered',
      reason: ru ? 'Запуск успешно поставлен в очередь.' : 'Run queued successfully.',
    };
  }
  if (status === 'suppressed') {
    return {
      variant: 'default',
      label: ru ? 'Отфильтровано' : 'Filtered',
      reason: ru ? 'Событие пропущено по правилам триггера.' : 'Event was skipped by trigger rules.',
    };
  }
  if (status === 'rejected') {
    return {
      variant: 'error',
      label: ru ? 'Отклонено' : 'Rejected',
      reason: ru ? 'Проверка безопасности или формата события не пройдена.' : 'Security or payload validation failed.',
    };
  }
  if (status === 'retry') {
    return {
      variant: 'warning',
      label: ru ? 'Повтор' : 'Retrying',
      reason: ru ? 'Повторная попытка запуска запланирована автоматически.' : 'An automatic retry is scheduled.',
    };
  }
  if (status === 'dead_letter' || status === 'expired') {
    return {
      variant: 'error',
      label: ru ? 'Ошибка' : 'Failed',
      reason: ru ? 'Не удалось запустить сценарий. Можно повторить вручную.' : 'Could not start the workflow. You can replay it manually.',
    };
  }
  return {
    variant: 'info',
    label: ru ? 'В очереди' : 'Queued',
    reason: ru ? 'Ожидает обработки.' : 'Waiting to run.',
  };
}

export default function WorkflowsTriggers() {
  const { locale, t } = useLocale();
  const ru = locale === 'ru';
  const { formatDate } = useFormatters();
  const { projectId: selectedProjectId } = useProjectContext();
  const projectId = selectedProjectId ?? '';
  const hasProject = Boolean(projectId);

  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
  const [activeTab, setActiveTab] = React.useState<TriggerTabKey>(() =>
    isTriggerTabKey(requestedTab) ? requestedTab : 'events',
  );
  React.useEffect(() => {
    if (isTriggerTabKey(requestedTab) && requestedTab !== activeTab) {
      setActiveTab(requestedTab);
    }
  }, [requestedTab, activeTab]);
  const selectTab = React.useCallback((next: TriggerTabKey) => {
    setActiveTab(next);
    setSearchParams((prev) => {
      const updated = new URLSearchParams(prev);
      if (next === 'events') {
        updated.delete('tab');
      } else {
        updated.set('tab', next);
      }
      return updated;
    }, { replace: true });
  }, [setSearchParams]);
  const [triggers, setTriggers] = React.useState<TriggerItem[]>([]);
  const [deliveries, setDeliveries] = React.useState<TriggerDeliveryItem[]>([]);
  const [proposals, setProposals] = React.useState<TriggerProposalItem[]>([]);
  const [connections, setConnections] = React.useState<ConnectionOption[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);

  // Create / Edit drawer state
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [nameInput, setNameInput] = React.useState('');
  const [sourceInput, setSourceInput] = React.useState('ops');
  const [missingProvider, setMissingProvider] = React.useState<string | null>(null);
  const [eventInput, setEventInput] = React.useState('ops.incident.opened');
  const [filterInput, setFilterInput] = React.useState('');
  const [workflowRefInput, setWorkflowRefInput] = React.useState('');
  const [inputMapState, setInputMapState] = React.useState<Record<string, string>>({});
  const [saving, setSaving] = React.useState(false);
  const [drawerError, setDrawerError] = React.useState<string | null>(null);

  // Dry-run drawer state
  const [dryRunTrigger, setDryRunTrigger] = React.useState<TriggerItem | null>(null);
  const [sampleJson, setSampleJson] = React.useState(JSON.stringify(SAMPLE_PAYLOADS.github!.json, null, 2));
  const [dryRunLoading, setDryRunLoading] = React.useState(false);
  const [dryRunError, setDryRunError] = React.useState<string | null>(null);
  const [dryRunResult, setDryRunResult] = React.useState<DryRunResult | null>(null);

  const cronsQuery = useData<{ crons: CronInfo[] }>(projectWorkflowEndpoint(projectId, 'crons'), {
    enabled: hasProject,
  });
  const crons = cronsQuery.data?.crons ?? [];

  const loadAll = React.useCallback(async () => {
    if (!projectId) {
      setTriggers([]);
      setDeliveries([]);
      setProposals([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [triggersRes, deliveriesRes, proposalsRes, connectionsRes] = await Promise.allSettled([
        authClient.fetch<{ triggers?: TriggerItem[] }>(`/v1/projects/${encodeURIComponent(projectId)}/triggers`),
        authClient.fetch<{ deliveries?: TriggerDeliveryItem[] }>(`/v1/projects/${encodeURIComponent(projectId)}/deliveries?limit=50`),
        authClient.fetch<{ proposals?: TriggerProposalItem[] }>(`/v1/projects/${encodeURIComponent(projectId)}/trigger-proposals`),
        authClient.fetch<{ connections?: ConnectionOption[] }>('/v1/connections'),
      ]);

      if (triggersRes.status === 'fulfilled') {
        setTriggers(triggersRes.value.triggers ?? []);
      } else {
        setError(readApiError(triggersRes.reason, ru ? 'Не удалось загрузить триггеры.' : 'Could not load triggers.', ru));
      }
      if (deliveriesRes.status === 'fulfilled') {
        setDeliveries(deliveriesRes.value.deliveries ?? []);
      }
      if (proposalsRes.status === 'fulfilled') {
        setProposals((proposalsRes.value.proposals ?? []).filter((p) => !p.status || p.status === 'pending'));
      } else {
        setProposals([]);
      }
      if (connectionsRes.status === 'fulfilled') {
        setConnections(connectionsRes.value.connections ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, [projectId, ru]);

  React.useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const sourceOptions = React.useMemo(() => {
    const connOpts = connections.map((conn) => ({
      value: `conn:${conn.connectionId}`,
      label: ru ? `Подключение · ${conn.provider} (${conn.connectionId})` : `Connection · ${conn.provider} (${conn.connectionId})`,
    }));
    const seen = new Set<string>();
    const internalOpts = INTERNAL_SOURCE_OPTIONS.filter((opt) => {
      if (seen.has(opt.value)) {
        return false;
      }
      seen.add(opt.value);
      return true;
    }).map((opt) => ({
      value: opt.value,
      label: ru ? opt.labelRu : opt.labelEn,
    }));
    const defaults = connOpts.length > 0 ? connOpts : [
      { value: 'conn:github', label: ru ? 'Подключение · GitHub' : 'Connection · GitHub' },
      { value: 'conn:argocd', label: ru ? 'Подключение · ArgoCD' : 'Connection · ArgoCD' },
      { value: 'conn:sentry', label: ru ? 'Подключение · Sentry' : 'Connection · Sentry' },
    ];
    return [...defaults, ...internalOpts];
  }, [connections, ru]);

  const openCreateDrawer = (recipe?: StarterRecipe) => {
    setEditingId(null);
    setDrawerError(null);
    if (recipe) {
      if (recipe.isSchedule) {
        selectTab('schedules');
        return;
      }
      const resolved = resolveRecipeSource(recipe, connections);
      setNameInput(ru ? recipe.titleRu : recipe.titleEn);
      setSourceInput(resolved.source);
      setMissingProvider(resolved.missingProvider);
      setEventInput(recipe.event);
      setWorkflowRefInput(recipe.workflowRef);
      setFilterInput(recipe.match ? JSON.stringify(recipe.match, null, 2) : '');
      setInputMapState(recipe.inputMap);
    } else {
      const initialSource = sourceOptions[0]?.value ?? 'ops';
      setNameInput('');
      setSourceInput(initialSource);
      setMissingProvider(null);
      setEventInput(defaultEventForSource(initialSource, connections));
      setWorkflowRefInput('');
      setFilterInput('');
      setInputMapState({ eventId: '{{event.id}}', source: '{{event.source}}' });
    }
    setDrawerOpen(true);
  };

  const openEditDrawer = (trigger: TriggerItem) => {
    setEditingId(trigger.subscriptionId);
    setNameInput(trigger.name ?? '');
    setSourceInput(trigger.source);
    setMissingProvider(null);
    setEventInput(trigger.event);
    setWorkflowRefInput(trigger.workflowRef);
    setFilterInput(trigger.match ? JSON.stringify(trigger.match, null, 2) : '');
    setInputMapState(trigger.inputMap ?? trigger.inputs ?? {});
    setDrawerError(null);
    setDrawerOpen(true);
  };

  const handleSaveTrigger = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!projectId) {
      return;
    }
    let parsedMatch: Record<string, unknown> | undefined;
    if (filterInput.trim()) {
      try {
        const value = JSON.parse(filterInput);
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          setDrawerError(ru ? 'Фильтр должен быть JSON-объектом.' : 'Filter must be a JSON object.');
          return;
        }
        parsedMatch = value as Record<string, unknown>;
      } catch {
        setDrawerError(ru ? 'Проверьте синтаксис JSON в фильтре.' : 'Invalid JSON in filter field.');
        return;
      }
    }
    if (!workflowRefInput.trim() || !eventInput.trim() || !sourceInput.trim()) {
      setDrawerError(ru ? 'Укажите источник, событие и целевой сценарий.' : 'Source, event, and target workflow are required.');
      return;
    }

    setSaving(true);
    setDrawerError(null);
    try {
      const allowedPermissions = deriveAllowedPermissions(workflowRefInput.trim(), eventInput.trim());
      const body = {
        name: nameInput.trim() || workflowRefInput.trim(),
        source: sourceInput.trim(),
        event: eventInput.trim(),
        workflowRef: workflowRefInput.trim(),
        enabled: true,
        ...(parsedMatch ? { match: parsedMatch } : {}),
        ...(Object.keys(inputMapState).length > 0 ? { inputMap: inputMapState } : {}),
        derivedGrant: {
          allowedPluginIds: [],
          allowedPermissions,
        },
      };
      if (editingId) {
        await authClient.fetch(`/v1/projects/${encodeURIComponent(projectId)}/triggers/${encodeURIComponent(editingId)}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        });
      } else {
        await authClient.fetch(`/v1/projects/${encodeURIComponent(projectId)}/triggers`, {
          method: 'POST',
          body: JSON.stringify(body),
        });
      }
      setDrawerOpen(false);
      setNotice(ru ? 'Триггер сохранён и включён.' : 'Trigger saved and enabled.');
      await loadAll();
    } catch (err) {
      setDrawerError(readApiError(err, ru ? 'Не удалось сохранить триггер.' : 'Could not save trigger.', ru));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleTrigger = async (trigger: TriggerItem) => {
    setBusyId(trigger.subscriptionId);
    setError(null);
    setNotice(null);
    const action = trigger.enabled ? 'disable' : 'enable';
    try {
      await authClient.fetch(
        `/v1/projects/${encodeURIComponent(projectId)}/triggers/${encodeURIComponent(trigger.subscriptionId)}/${action}`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setTriggers((prev) =>
        prev.map((item) =>
          item.subscriptionId === trigger.subscriptionId
            ? { ...item, enabled: !trigger.enabled, admissionPausedBy: null }
            : item,
        ),
      );
      setNotice(
        trigger.enabled
          ? ru
            ? 'Триггер поставлен на паузу. Пропущенные события не запускаются автоматически; при необходимости повторите их во вкладке «Доставки».'
            : 'Trigger paused. Missed events while paused are skipped; replay individually if needed.'
          : ru
            ? 'Триггер возобновлён.'
            : 'Trigger resumed.',
      );
    } catch (err) {
      setError(readApiError(err, ru ? 'Не удалось обновить статус триггера.' : 'Could not update trigger status.', ru));
    } finally {
      setBusyId(null);
    }
  };

  const handleReplayDelivery = async (delivery: TriggerDeliveryItem) => {
    setBusyId(delivery.deliveryId);
    setError(null);
    setNotice(null);
    try {
      await authClient.fetch(
        `/v1/projects/${encodeURIComponent(projectId)}/deliveries/${encodeURIComponent(delivery.deliveryId)}/replay`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setNotice(ru ? 'Повторный запуск поставлен в очередь.' : 'Replay queued.');
      await loadAll();
    } catch (err) {
      setError(readApiError(err, ru ? 'Не удалось повторить доставку.' : 'Could not replay delivery.', ru));
    } finally {
      setBusyId(null);
    }
  };

  const handleProposalDecision = async (proposal: TriggerProposalItem, decision: 'approve' | 'reject') => {
    setBusyId(proposal.proposalId);
    setError(null);
    setNotice(null);
    try {
      await authClient.fetch(
        `/v1/projects/${encodeURIComponent(projectId)}/trigger-proposals/${encodeURIComponent(proposal.proposalId)}/${decision}`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setProposals((prev) => prev.filter((item) => item.proposalId !== proposal.proposalId));
      setNotice(
        decision === 'approve'
          ? ru
            ? 'Предложение одобрено, триггер включён.'
            : 'Proposal approved and trigger enabled.'
          : ru
            ? 'Предложение отклонено.'
            : 'Proposal rejected.',
      );
      if (decision === 'approve') {
        await loadAll();
      }
    } catch (err) {
      setError(
        readApiError(
          err,
          ru ? 'Не удалось обработать предложение.' : 'Could not process proposal.',
          ru,
        ),
      );
    } finally {
      setBusyId(null);
    }
  };

  const openDryRun = (trigger: TriggerItem) => {
    setDryRunTrigger(trigger);
    setDryRunResult(null);
    setDryRunError(null);
    const defaultKey = trigger.source.includes('argocd')
      ? 'argocd'
      : trigger.source.includes('sentry')
        ? 'sentry'
        : trigger.source.includes('marketplace')
          ? 'marketplace'
          : 'github';
    setSampleJson(JSON.stringify(SAMPLE_PAYLOADS[defaultKey]!.json, null, 2));
  };

  const handleRunDryRun = async () => {
    if (!dryRunTrigger || !projectId) {
      return;
    }
    let parsedPayload: Record<string, unknown>;
    try {
      const value = JSON.parse(sampleJson);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        setDryRunError(ru ? 'Тестовое событие должно быть JSON-объектом.' : 'Sample payload must be a JSON object.');
        return;
      }
      parsedPayload = value as Record<string, unknown>;
    } catch {
      setDryRunError(ru ? 'Проверьте синтаксис JSON.' : 'Invalid JSON syntax.');
      return;
    }
    setDryRunLoading(true);
    setDryRunError(null);
    try {
      const response = await authClient.fetch<DryRunResult>(
        `/v1/projects/${encodeURIComponent(projectId)}/triggers/${encodeURIComponent(dryRunTrigger.subscriptionId)}/test`,
        {
          method: 'POST',
          body: JSON.stringify({
            dryRun: true,
            payload: parsedPayload,
            event: {
              type: dryRunTrigger.event,
              source: dryRunTrigger.source,
              data: parsedPayload,
            },
          }),
        },
      );
      setDryRunResult(response);
    } catch (err) {
      setDryRunError(readApiError(err, ru ? 'Не удалось выполнить пробный запуск.' : 'Could not run test event.', ru));
    } finally {
      setDryRunLoading(false);
    }
  };

  const formatTs = (value?: number) => {
    if (!value) {
      return '—';
    }
    return formatDate(new Date(value).toISOString(), { dateStyle: 'short', timeStyle: 'short' });
  };

  const derivedPermissions = derivePermissions(workflowRefInput.trim(), sourceInput, eventInput, ru);

  const eventsTab = (
    <div className={styles.tabBody}>
      <p className={styles.pauseNote}>
        {ru
          ? 'Пропущенные во время паузы события не запускаются задним числом — их можно повторить по одному во вкладке «Доставки».'
          : 'Missed events while paused are skipped; replay individually if needed.'}
      </p>

      {loading ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UISkeleton active lines={3} />
          </div>
        </div>
      ) : triggers.length === 0 ? (
        <>
          <div className={styles.emptyIntro}>
            <UIEmptyState
              icon={<Zap size={24} />}
              title={ru ? 'Автоматизаций пока нет' : 'No triggers yet'}
              description={
                ru
                  ? 'Выберите готовый сценарий ниже, чтобы запустить первый сценарий по событию.'
                  : 'Pick a starter recipe below to launch your first event-driven workflow in one click.'
              }
            />
          </div>
          <section className={styles.recipeSection} aria-label={ru ? 'Готовые сценарии' : 'Starter recipes'}>
            <h2 className={styles.sectionHeading}>{ru ? 'Готовые сценарии' : 'Starter recipes'}</h2>
            <div className={styles.recipeGrid}>
              {STARTER_RECIPES.map((recipe) => (
                <button
                  key={recipe.id}
                  type="button"
                  className={styles.recipeCard}
                  onClick={() => openCreateDrawer(recipe)}
                >
                  <span className={styles.recipeTitle}>{ru ? recipe.titleRu : recipe.titleEn}</span>
                  <span className={styles.recipeDesc}>{ru ? recipe.descRu : recipe.descEn}</span>
                  <span className={styles.recipeMeta}>
                    {recipe.isSchedule ? (ru ? 'Расписание' : 'Schedule') : recipe.event}
                  </span>
                </button>
              ))}
            </div>
          </section>
        </>
      ) : (
        <div className={styles.panel}>
          <ul className={styles.list}>
            {triggers.map((trigger) => {
              const status = triggerStatusDisplay(trigger, ru);
              const isBusy = busyId === trigger.subscriptionId;
              return (
                <li key={trigger.subscriptionId} className={styles.row}>
                  <div className={styles.rowMain}>
                    <div className={styles.rowTitleLine}>
                      <span className={styles.rowName}>{trigger.name || trigger.workflowRef}</span>
                      <UIStatusMark tone={status.tone} label={status.label} />
                      <UITag variant="neutral">{trigger.event}</UITag>
                    </div>
                    <div className={styles.rowMeta}>
                      <span>{trigger.source}</span>
                      <span>→ {trigger.workflowRef}</span>
                    </div>
                  </div>
                  <div className={styles.rowActions}>
                    <UIButton
                      size="small"
                      icon={<FlaskConical size={14} />}
                      onClick={() => openDryRun(trigger)}
                    >
                      {ru ? 'Тестовое событие' : 'Test event'}
                    </UIButton>
                    <UIButton
                      size="small"
                      disabled={isBusy}
                      icon={trigger.enabled ? <Pause size={14} /> : <Play size={14} />}
                      onClick={() => void handleToggleTrigger(trigger)}
                    >
                      {trigger.enabled ? (ru ? 'Пауза' : 'Pause') : (ru ? 'Возобновить' : 'Resume')}
                    </UIButton>
                    <UIButton size="small" variant="text" onClick={() => openEditDrawer(trigger)}>
                      {ru ? 'Изменить' : 'Edit'}
                    </UIButton>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );

  const schedulesTab = (
    <div className={styles.tabBody}>
      {cronsQuery.isLoading ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UISkeleton active lines={3} />
          </div>
        </div>
      ) : crons.length === 0 ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UIEmptyState
              title={ru ? 'Расписаний пока нет' : 'No schedules yet'}
              description={
                ru
                  ? 'Запланированные запуски проекта появятся здесь и на странице Crons.'
                  : 'Project schedules appear here and on the Crons page.'
              }
              action={
                <Link to="/p/workflows/crons" className={styles.scheduleLink}>
                  {ru ? 'Открыть Crons →' : 'Open Crons →'}
                </Link>
              }
            />
          </div>
        </div>
      ) : (
        <div className={styles.panel}>
          <ul className={styles.list}>
            {crons.map((cron) => {
              const lastFailed = cron.lastRun?.status?.toLowerCase() === 'failed';
              const statusTone = !cron.enabled
                ? 'default'
                : lastFailed
                  ? 'error'
                  : 'success';
              const statusLabel = !cron.enabled
                ? ru
                  ? 'На паузе'
                  : 'Paused'
                : lastFailed
                  ? ru
                    ? 'Сбой последнего запуска'
                    : 'Last run failed'
                  : ru
                    ? 'Активно'
                    : 'Active';
              const tz = cron.timezone || 'UTC';
              const isPluginOwned = cron.source === 'plugin';
              return (
                <li key={cron.id} className={styles.row}>
                  <div className={styles.rowMain}>
                    <div className={styles.rowTitleLine}>
                      <span className={styles.rowName}>{cron.id}</span>
                      <UIStatusMark tone={statusTone} label={statusLabel} />
                      <UITag variant="neutral">{tz}</UITag>
                    </div>
                    <div className={styles.rowMeta}>
                      <span>{describeSchedule(cron.schedule, t)}</span>
                      <span className={styles.mono}>{cron.schedule}</span>
                      <span>
                        {'workflow' in cron.target ? cron.target.workflow : cron.target.handler}
                      </span>
                      {cron.lastRun ? (
                        <span className={lastFailed ? styles.lastRunFailed : undefined}>
                          {ru
                            ? `Последний: ${cron.lastRun.status.toLowerCase()}`
                            : `Last: ${cron.lastRun.status.toLowerCase()}`}
                        </span>
                      ) : (
                        <span>{ru ? 'Запусков ещё не было' : 'No run yet'}</span>
                      )}
                    </div>
                  </div>
                  <div className={styles.rowActions}>
                    <Link to="/p/workflows/crons" className={styles.scheduleLink}>
                      {isPluginOwned
                        ? ru
                          ? 'Открыть расписание'
                          : 'View schedule'
                        : ru
                          ? 'Управлять'
                          : 'Manage'}
                    </Link>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );

  const proposalsTab = (
    <div className={styles.tabBody}>
      {proposals.length === 0 ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UIEmptyState
              icon={<Sparkles size={24} />}
              title={ru ? 'Новых предложений нет' : 'No pending proposals'}
              description={
                ru
                  ? 'Когда агент предложит новый триггер, он появится здесь для вашего подтверждения.'
                  : 'When an agent proposes a new trigger, it will appear here for your approval.'
              }
            />
          </div>
        </div>
      ) : (
        <div className={styles.panel}>
          {proposals.map((proposal) => {
            const isBusy = busyId === proposal.proposalId;
            const permissions = collectProposalPermissions(proposal);
            return (
              <article key={proposal.proposalId} className={styles.proposalCard}>
                <div className={styles.rowTitleLine}>
                  <span className={styles.rowName}>{proposal.title || proposal.name || proposal.workflowRef}</span>
                  <UITag variant="info">{proposal.event}</UITag>
                </div>
                <p className={styles.proposalReason}>{proposal.reason}</p>
                <div className={styles.rowMeta}>
                  <span>{proposal.source}</span>
                  <span>→ {proposal.workflowRef}</span>
                </div>
                {permissions.length > 0 && (
                  <div className={styles.permissionRow}>
                    <span className={styles.permissionLabel}>
                      {ru ? 'Права:' : 'Permissions:'}
                    </span>
                    <div className={styles.permissionChips}>
                      {permissions.map((perm) => (
                        <UITag key={perm} variant="neutral">
                          <span className={styles.mono}>{perm}</span>
                        </UITag>
                      ))}
                    </div>
                  </div>
                )}
                <div className={styles.proposalActions}>
                  <UIButton
                    variant="primary"
                    loading={isBusy}
                    onClick={() => void handleProposalDecision(proposal, 'approve')}
                  >
                    {ru ? 'Одобрить и включить' : 'Approve & enable'}
                  </UIButton>
                  <UIButton
                    disabled={isBusy}
                    onClick={() => void handleProposalDecision(proposal, 'reject')}
                  >
                    {ru ? 'Отклонить' : 'Reject'}
                  </UIButton>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );

  const deliveriesTab = (
    <div className={styles.tabBody}>
      {deliveries.length === 0 ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UIEmptyState
              title={ru ? 'Доставок пока нет' : 'No deliveries yet'}
              description={
                ru
                  ? 'Здесь отображаются запущенные, отфильтрованные и пропущенные события.'
                  : 'Delivered, filtered, and skipped trigger events will appear here.'
              }
            />
          </div>
        </div>
      ) : (
        <div className={styles.panel}>
          <ul className={styles.list}>
            {deliveries.map((delivery) => {
              const info = formatDeliveryReason(delivery, ru);
              const isBusy = busyId === delivery.deliveryId;
              return (
                <li key={delivery.deliveryId} className={styles.row}>
                  <div className={styles.rowMain}>
                    <div className={styles.rowTitleLine}>
                      <UITag variant={info.variant}>{info.label}</UITag>
                      <span className={styles.rowName}>{info.reason}</span>
                    </div>
                    <div className={styles.rowMeta}>
                      <span>{formatTs(delivery.createdAt)}</span>
                      <span className={styles.mono}>{delivery.subscriptionId}</span>
                      {delivery.runId && (
                        <Link to={`/p/workflows/runs/${encodeURIComponent(delivery.runId)}`} className={styles.scheduleLink}>
                          {ru ? 'Открыть запуск' : 'View run'}
                        </Link>
                      )}
                    </div>
                  </div>
                  <div className={styles.rowActions}>
                    <UIButton
                      size="small"
                      loading={isBusy}
                      icon={<RotateCcw size={14} />}
                      onClick={() => void handleReplayDelivery(delivery)}
                    >
                      {ru ? 'Повторить' : 'Replay'}
                    </UIButton>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );

  const proposalsLabel = proposals.length > 0
    ? `${ru ? 'Предложения' : 'Proposals'} (${proposals.length})`
    : ru
      ? 'Предложения'
      : 'Proposals';

  return (
    <UIPage>
      <div className={styles.pageHeader}>
        <UIPageHeader
          title={ru ? 'Триггеры' : 'Triggers'}
          description={
            ru
              ? 'Запуск сценариев по событиям, расписаниям и одобренным предложениям.'
              : 'Event triggers, schedules, proposed automations, and recent deliveries.'
          }
          actions={
            <div className={styles.headerActions}>
              <UIButton
                aria-label={ru ? 'Обновить' : 'Refresh'}
                icon={<RefreshCw size={15} />}
                onClick={() => void loadAll()}
              />
              <UIButton variant="primary" icon={<Plus size={16} />} onClick={() => openCreateDrawer()}>
                {ru ? 'Новый триггер' : 'New trigger'}
              </UIButton>
            </div>
          }
        />
      </div>

      {error && (
        <div className={styles.notice}>
          <UIAlert variant="error" showIcon closable onClose={() => setError(null)} message={error} />
        </div>
      )}

      {notice && (
        <div className={styles.notice}>
          <UIAlert variant="info" showIcon closable onClose={() => setNotice(null)} message={notice} />
        </div>
      )}

      <div className={styles.tabsWrap}>
        <UITabs
          activeKey={activeTab}
          onChange={(key) => {
            if (isTriggerTabKey(key)) {
              selectTab(key);
            }
          }}
          items={[
            { key: 'events', label: ru ? 'События' : 'Events', children: eventsTab },
            { key: 'schedules', label: ru ? 'Расписания' : 'Schedules', children: schedulesTab },
            { key: 'proposals', label: proposalsLabel, children: proposalsTab },
            { key: 'deliveries', label: ru ? 'Доставки' : 'Deliveries', children: deliveriesTab },
          ]}
        />
      </div>

      <UIDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={
          editingId
            ? ru
              ? 'Настроить триггер'
              : 'Edit trigger'
            : ru
              ? 'Новый триггер'
              : 'Create trigger'
        }
        width={480}
        mobileBottomSheet
        footer={
          <div className={styles.drawerFooter}>
            <UIButton onClick={() => setDrawerOpen(false)}>{ru ? 'Отмена' : 'Cancel'}</UIButton>
            <UIButton variant="primary" htmlType="submit" form="trigger-editor-form" loading={saving}>
              {ru ? 'Включить триггер' : 'Enable trigger'}
            </UIButton>
          </div>
        }
      >
        <form id="trigger-editor-form" className={styles.formStack} onSubmit={(event) => void handleSaveTrigger(event)}>
          {drawerError && <UIAlert variant="error" showIcon message={drawerError} />}

          {missingProvider && (
            <UIAlert
              variant="warning"
              showIcon
              message={
                <span>
                  {ru
                    ? `Подключение для ${missingProvider} не найдено. `
                    : `No ${missingProvider} connection found yet. `}
                  <Link to="/admin/platform/connections" className={styles.scheduleLink}>
                    {ru ? 'Настроить подключения →' : 'Configure connections →'}
                  </Link>
                </span>
              }
            />
          )}

          <UIField label={ru ? 'Название' : 'Name'} htmlFor="trigger-name-input">
            <UIInput
              id="trigger-name-input"
              value={nameInput}
              placeholder={ru ? 'например, Автоисправление CI' : 'e.g. CI auto-fix'}
              onChange={setNameInput}
            />
          </UIField>

          <UIField label={ru ? 'Источник' : 'Source'} htmlFor="trigger-source-select" required>
            <UISelect
              id="trigger-source-select"
              fullWidth
              value={sourceInput}
              options={sourceOptions}
              onChange={(value) => {
                const next = String(value);
                setSourceInput(next);
                setMissingProvider(null);
                setEventInput(defaultEventForSource(next, connections));
              }}
            />
          </UIField>

          <UIField label={ru ? 'Событие' : 'Event name'} htmlFor="trigger-event-input" required>
            <UIInput
              id="trigger-event-input"
              value={eventInput}
              placeholder="workflow_run.completed"
              onChange={setEventInput}
            />
          </UIField>

          <UIField label={ru ? 'Целевой сценарий' : 'Target workflow'} htmlFor="trigger-workflow-input" required>
            <UIInput
              id="trigger-workflow-input"
              value={workflowRefInput}
              placeholder="ci-failure-auto-fix"
              onChange={setWorkflowRefInput}
            />
          </UIField>

          <UIField
            label={ru ? 'Фильтр (JSON, необязательно)' : 'Filter (JSON, optional)'}
            htmlFor="trigger-filter-input"
            hint={
              ru
                ? 'Например: {"conclusion": "failure"}'
                : 'Example: {"conclusion": "failure"}'
            }
          >
            <UIInputTextArea
              id="trigger-filter-input"
              className={styles.monoTextArea}
              rows={3}
              value={filterInput}
              onChange={(e) => setFilterInput(e.target.value)}
            />
          </UIField>

          {Object.keys(inputMapState).length > 0 && (
            <div className={styles.previewBox}>
              <div className={styles.previewTitle}>
                {ru ? 'Автоподстановка параметров' : 'Auto-mapped inputs'}
              </div>
              <dl className={styles.kvList}>
                {Object.entries(inputMapState).map(([key, value]) => (
                  <React.Fragment key={key}>
                    <dt>{key}</dt>
                    <dd>{value}</dd>
                  </React.Fragment>
                ))}
              </dl>
            </div>
          )}

          <div className={styles.previewBox}>
            <div className={styles.previewTitle}>
              {ru ? 'Требуемые права' : 'Permissions required'}
            </div>
            <ul className={styles.bulletList}>
              {derivedPermissions.map((perm) => (
                <li key={perm}>
                  <Check size={13} className={styles.bulletIcon} aria-hidden="true" />
                  <span>{perm}</span>
                </li>
              ))}
            </ul>
          </div>
        </form>
      </UIDrawer>

      <UIDrawer
        open={Boolean(dryRunTrigger)}
        onClose={() => setDryRunTrigger(null)}
        title={ru ? 'Пробный запуск события' : 'Test event (Dry run)'}
        width={480}
        mobileBottomSheet
      >
        <div className={styles.formStack}>
          <div className={styles.sampleButtons}>
            {Object.entries(SAMPLE_PAYLOADS).map(([key, sample]) => (
              <UIButton
                key={key}
                size="small"
                onClick={() => setSampleJson(JSON.stringify(sample.json, null, 2))}
              >
                {sample.label}
              </UIButton>
            ))}
          </div>

          <UIField label={ru ? 'Данные события (JSON)' : 'Sample payload (JSON)'}>
            <UIInputTextArea
              className={styles.monoTextArea}
              rows={7}
              value={sampleJson}
              onChange={(e) => setSampleJson(e.target.value)}
            />
          </UIField>

          {dryRunError && <UIAlert variant="error" showIcon message={dryRunError} />}

          <UIButton variant="primary" loading={dryRunLoading} onClick={() => void handleRunDryRun()}>
            {ru ? 'Отправить тестовое событие' : 'Send test event'}
          </UIButton>

          {dryRunResult && (
            <div className={styles.dryRunResult} data-testid="dry-run-result">
              <UIAlert
                variant="info"
                showIcon
                title={ru ? 'Пробная проверка завершена' : 'Dry run complete'}
                message={ru ? 'Запуск сценария не создавался.' : 'No workflow run was created.'}
              />
              <div className={styles.rowTitleLine}>
                <UITag variant={dryRunResult.matched ? 'success' : 'default'}>
                  {dryRunResult.matched
                    ? ru
                      ? 'Совпадает'
                      : 'Matched'
                    : ru
                      ? 'Пропущено'
                      : 'Ignored'}
                </UITag>
              </div>
              {dryRunResult.matched && Object.keys(dryRunResult.inputs ?? {}).length > 0 && (
                <div className={styles.previewBox}>
                  <div className={styles.previewTitle}>
                    {ru ? 'Подставленные параметры' : 'Resolved inputs'}
                  </div>
                  <dl className={styles.kvList}>
                    {Object.entries(dryRunResult.inputs).map(([key, value]) => (
                      <React.Fragment key={key}>
                        <dt>{key}</dt>
                        <dd>{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
                      </React.Fragment>
                    ))}
                  </dl>
                </div>
              )}
            </div>
          )}
        </div>
      </UIDrawer>
    </UIPage>
  );
}
