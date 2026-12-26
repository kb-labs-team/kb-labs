import * as React from 'react';
import { Link } from 'react-router-dom';
import { FlaskConical, Pause, Play, Plus, RefreshCw, RotateCcw, Sparkles, Zap } from 'lucide-react';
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
  status?: string;
  createdAt?: string | number;
}

interface ConnectionOption {
  connectionId: string;
  provider: string;
}

interface DryRunResult {
  matched: boolean;
  inputs: Record<string, unknown>;
  runsCreated?: number;
}

interface StarterRecipe {
  id: string;
  titleEn: string;
  titleRu: string;
  descEn: string;
  descRu: string;
  source: string;
  event: string;
  workflowRef: string;
  match?: Record<string, unknown>;
  inputMap: Record<string, string>;
  permissionsEn: string[];
  permissionsRu: string[];
  isSchedule?: boolean;
}

const STARTER_RECIPES: readonly StarterRecipe[] = [
  {
    id: 'github-ci-fix',
    titleEn: 'GitHub CI failure → Auto-fix PR',
    titleRu: 'Сбой CI в GitHub → Автоисправление PR',
    descEn: 'Diagnose failed checks and open a targeted fix pull request.',
    descRu: 'Разбирает упавшие проверки и готовит pull request с исправлением.',
    source: 'conn:github',
    event: 'workflow_run.completed',
    workflowRef: 'ci-auto-fix',
    match: { conclusion: 'failure' },
    inputMap: { repository: '{{event.data.repository.full_name}}', branch: '{{event.data.head_branch}}', sha: '{{event.data.head_sha}}' },
    permissionsEn: ['Read repository metadata and checks', 'Run sandboxed test and lint commands', 'Open draft pull requests'],
    permissionsRu: ['Чтение метаданных репозитория и проверок', 'Запуск тестов и линтера в песочнице', 'Создание черновиков pull request'],
  },
  {
    id: 'argocd-triage',
    titleEn: 'ArgoCD sync failed → Incident triage',
    titleRu: 'Сбой синхронизации ArgoCD → Разбор инцидента',
    descEn: 'Collect diff and pod status whenever a rollout stalls.',
    descRu: 'Собирает diff и состояние подов при сбое выкладки.',
    source: 'conn:argocd',
    event: 'argocd.sync.failed',
    workflowRef: 'incident-triage',
    match: { health: 'Degraded' },
    inputMap: { app: '{{event.data.app}}', revision: '{{event.data.revision}}' },
    permissionsEn: ['Read deployment events and diagnostics', 'Access incident summary notes'],
    permissionsRu: ['Чтение событий выкладки и диагностики', 'Доступ к сводкам инцидентов'],
  },
  {
    id: 'sentry-repro',
    titleEn: 'Sentry error spike → Repro PR',
    titleRu: 'Всплеск ошибок Sentry → PR с воспроизведением',
    descEn: 'Reproduce production errors with a failing regression test first.',
    descRu: 'Сначала воспроизводит ошибку регрессионным тестом.',
    source: 'conn:sentry',
    event: 'issue.created',
    workflowRef: 'repro-first-bugfix',
    match: { level: 'error' },
    inputMap: { issueId: '{{event.data.id}}', title: '{{event.data.title}}' },
    permissionsEn: ['Read issue stack traces', 'Run tests in isolated sandbox', 'Create draft pull requests'],
    permissionsRu: ['Чтение стектрейсов ошибок', 'Запуск тестов в изолированной песочнице', 'Создание черновиков pull request'],
  },
  {
    id: 'marketplace-review',
    titleEn: 'Marketplace candidate → Review & promote',
    titleRu: 'Кандидат Marketplace → Проверка и публикация',
    descEn: 'Validate newly published plugin candidates before promotion.',
    descRu: 'Проверяет новые кандидаты плагинов перед продвижением.',
    source: 'marketplace',
    event: 'marketplace.package.published',
    workflowRef: 'marketplace-review',
    match: { channel: 'candidate' },
    inputMap: { packageId: '{{event.data.packageId}}', version: '{{event.data.version}}' },
    permissionsEn: ['Inspect package manifest and signature', 'Run smoke verification in sandbox'],
    permissionsRu: ['Проверка манифеста и подписи пакета', 'Запуск дымовой проверки в песочнице'],
  },
  {
    id: 'weekly-cve',
    titleEn: 'Weekly CVE reachability scan',
    titleRu: 'Еженедельная проверка достижимости CVE',
    descEn: 'Run a scheduled dependency audit every Monday morning.',
    descRu: 'Запускает проверку зависимостей каждый понедельник утром.',
    source: 'schedule',
    event: 'schedule.weekly',
    workflowRef: 'cve-reachability-scan',
    inputMap: { schedule: '0 8 * * 1' },
    permissionsEn: ['Read dependency manifests', 'Generate security summary report'],
    permissionsRu: ['Чтение манифестов зависимостей', 'Формирование отчёта по безопасности'],
    isSchedule: true,
  },
];

const INTERNAL_SOURCE_OPTIONS = [
  { value: 'ops', event: 'ops.incident.opened', labelEn: 'Operations · Incident opened', labelRu: 'Операции · Открыт инцидент' },
  { value: 'marketplace', event: 'marketplace.package.published', labelEn: 'Marketplace · Package published', labelRu: 'Marketplace · Опубликован пакет' },
  { value: 'workflow', event: 'workflow.run.failed', labelEn: 'Workflows · Run failed', labelRu: 'Процессы · Сбой запуска' },
  { value: 'workflow', event: 'workflow.run.completed', labelEn: 'Workflows · Run completed', labelRu: 'Процессы · Запуск завершён' },
  { value: 'workflow', event: 'workflow.approval.requested', labelEn: 'Workflows · Approval requested', labelRu: 'Процессы · Запрос одобрения' },
  { value: 'metering', event: 'metering.budget.threshold_reached', labelEn: 'Budget · Threshold reached', labelRu: 'Бюджет · Достигнут лимит' },
];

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

function readApiError(err: unknown, fallback: string): string {
  const body = (err as { body?: { error?: string | { message?: string } } } | undefined)?.body;
  if (typeof body?.error === 'string' && body.error.trim()) {
    return body.error;
  }
  if (body?.error && typeof body.error === 'object' && typeof body.error.message === 'string' && body.error.message.trim()) {
    return body.error.message;
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  return fallback;
}

function derivePermissions(workflowRef: string, source: string, event: string, ru: boolean): string[] {
  const recipe = STARTER_RECIPES.find((item) => item.workflowRef === workflowRef);
  if (recipe) {
    return ru ? recipe.permissionsRu : recipe.permissionsEn;
  }
  const perms: string[] = [
    ru ? `Запускать рабочий процесс «${workflowRef || 'выбранный'}»` : `Start workflow “${workflowRef || 'selected'}”`,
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
  if (workflowRef.includes('fix') || workflowRef.includes('repro') || workflowRef.includes('pr')) {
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
      reason: ru ? 'Не удалось запустить процесс. Можно повторить вручную.' : 'Could not start the workflow. You can replay it manually.',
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

  const [activeTab, setActiveTab] = React.useState<'events' | 'schedules' | 'proposals' | 'deliveries'>('events');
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
        setError(readApiError(triggersRes.reason, ru ? 'Не удалось загрузить триггеры.' : 'Could not load triggers.'));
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
        setActiveTab('schedules');
        return;
      }
      setNameInput(ru ? recipe.titleRu : recipe.titleEn);
      setSourceInput(recipe.source);
      setEventInput(recipe.event);
      setWorkflowRefInput(recipe.workflowRef);
      setFilterInput(recipe.match ? JSON.stringify(recipe.match, null, 2) : '');
      setInputMapState(recipe.inputMap);
    } else {
      setNameInput('');
      setSourceInput(sourceOptions[0]?.value ?? 'ops');
      setEventInput('ops.incident.opened');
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
      setDrawerError(ru ? 'Укажите источник, событие и целевой процесс.' : 'Source, event, and target workflow are required.');
      return;
    }

    setSaving(true);
    setDrawerError(null);
    try {
      const permissions = derivePermissions(workflowRefInput.trim(), sourceInput.trim(), eventInput.trim(), false);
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
          allowedPermissions: permissions,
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
      setDrawerError(readApiError(err, ru ? 'Не удалось сохранить триггер.' : 'Could not save trigger.'));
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
      setError(readApiError(err, ru ? 'Не удалось обновить статус триггера.' : 'Could not update trigger status.'));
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
      setError(readApiError(err, ru ? 'Не удалось повторить доставку.' : 'Could not replay delivery.'));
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
      setDryRunError(readApiError(err, ru ? 'Не удалось выполнить пробный запуск.' : 'Could not run test event.'));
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
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UIEmptyState
              icon={<Zap size={24} />}
              title={ru ? 'Автоматизаций пока нет' : 'No triggers yet'}
              description={
                ru
                  ? 'Выберите готовый сценарий ниже, чтобы запустить первый рабочий процесс по событию.'
                  : 'Pick a starter recipe below to launch your first event-driven workflow in one click.'
              }
            />
            <section className={styles.recipeSection} aria-label={ru ? 'Готовые рецепты' : 'Starter recipes'}>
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
          </div>
        </div>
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
            {crons.map((cron) => (
              <li key={cron.id} className={styles.row}>
                <div className={styles.rowMain}>
                  <div className={styles.rowTitleLine}>
                    <span className={styles.rowName}>{cron.id}</span>
                    <UIStatusMark
                      tone={cron.enabled ? 'success' : 'default'}
                      label={cron.enabled ? (ru ? 'Активно' : 'Active') : (ru ? 'На паузе' : 'Paused')}
                    />
                  </div>
                  <div className={styles.rowMeta}>
                    <span>{describeSchedule(cron.schedule, t)}</span>
                    <span className={styles.mono}>{cron.schedule}</span>
                    <span>
                      {'workflow' in cron.target ? cron.target.workflow : cron.target.handler}
                    </span>
                  </div>
                </div>
                <div className={styles.rowActions}>
                  <Link to="/p/workflows/crons" className={styles.scheduleLink}>
                    {ru ? 'Управлять' : 'Manage'}
                  </Link>
                </div>
              </li>
            ))}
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
                {proposal.requestedPermissions && proposal.requestedPermissions.length > 0 && (
                  <div className={styles.previewBox}>
                    <div className={styles.previewTitle}>
                      {ru ? 'Запрошенные права' : 'Permissions required'}
                    </div>
                    <ul className={styles.bulletList}>
                      {proposal.requestedPermissions.map((perm) => (
                        <li key={perm}>{perm}</li>
                      ))}
                    </ul>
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
      <UIPageHeader
        title={ru ? 'Триггеры' : 'Triggers'}
        description={
          ru
            ? 'Запуск рабочих процессов по событиям, расписаниям и одобренным предложениям.'
            : 'Event triggers, schedules, proposed automations, and recent deliveries.'
        }
        actions={
          <div className={styles.rowActions}>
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

      <UITabs
        activeKey={activeTab}
        onChange={(key) => {
          if (key === 'events' || key === 'schedules' || key === 'proposals' || key === 'deliveries') {
            setActiveTab(key);
          }
        }}
        items={[
          { key: 'events', label: ru ? 'События' : 'Events', children: eventsTab },
          { key: 'schedules', label: ru ? 'Расписания' : 'Schedules', children: schedulesTab },
          { key: 'proposals', label: proposalsLabel, children: proposalsTab },
          { key: 'deliveries', label: ru ? 'Доставки' : 'Deliveries', children: deliveriesTab },
        ]}
      />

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
      >
        <form className={styles.formStack} onSubmit={(event) => void handleSaveTrigger(event)}>
          {drawerError && <UIAlert variant="error" showIcon message={drawerError} />}

          <UIField label={ru ? 'Название' : 'Name'}>
            <UIInput
              value={nameInput}
              placeholder={ru ? 'например, Автоисправление CI' : 'e.g. CI auto-fix'}
              onChange={setNameInput}
            />
          </UIField>

          <UIField label={ru ? 'Источник' : 'Source'} required>
            <UISelect
              fullWidth
              aria-label={ru ? 'Источник' : 'Source'}
              value={sourceInput}
              options={sourceOptions}
              onChange={(value) => {
                const next = String(value);
                setSourceInput(next);
                const internal = INTERNAL_SOURCE_OPTIONS.find((item) => item.value === next);
                if (internal) {
                  setEventInput(internal.event);
                }
              }}
            />
          </UIField>

          <UIField label={ru ? 'Событие' : 'Event name'} required>
            <UIInput
              value={eventInput}
              placeholder="workflow_run.completed"
              onChange={setEventInput}
            />
          </UIField>

          <UIField label={ru ? 'Целевой процесс' : 'Target workflow'} required>
            <UIInput
              value={workflowRefInput}
              placeholder="ci-auto-fix"
              onChange={setWorkflowRefInput}
            />
          </UIField>

          <UIField
            label={ru ? 'Фильтр (JSON, необязательно)' : 'Filter (JSON, optional)'}
            hint={
              ru
                ? 'Например: {"conclusion": "failure"}'
                : 'Example: {"conclusion": "failure"}'
            }
          >
            <UIInputTextArea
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
                <li key={perm}>{perm}</li>
              ))}
            </ul>
          </div>

          <div className={styles.drawerFooter}>
            <UIButton onClick={() => setDrawerOpen(false)}>{ru ? 'Отмена' : 'Cancel'}</UIButton>
            <UIButton variant="primary" htmlType="submit" loading={saving}>
              {ru ? 'Включить триггер' : 'Enable trigger'}
            </UIButton>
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
                message={ru ? 'Запуск процесса не создавался.' : 'No workflow run was created.'}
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
              {Object.keys(dryRunResult.inputs ?? {}).length > 0 && (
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
