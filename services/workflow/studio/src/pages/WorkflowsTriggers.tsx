import { useWorkflowStudioI18n, type TranslateFn } from '../i18n/messages';
import * as React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UICard,
  UICheckbox,
  UIConfirmModal,
  UIDrawer,
  UIEmptyState,
  UIField,
  UIIcon,
  UIInput,
  UIInputTextArea,
  UIKeyValueList,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UISkeleton,
  UIStatusMark,
  UITabs,
  UITag } from '@kb-labs/sdk/studio';
import { studioFetch, useData, useFormatters } from '@kb-labs/sdk/studio';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { useProjectScope } from '@kb-labs/sdk/studio';
import { describeSchedule, type CronInfo } from './WorkflowsCrons';
import { presentWorkflowIdentity, translateWorkflowStatus } from '../components/shared/workflow-presentation';
import {
  buildAutoInputMapFromSchema,
  computeAutoMapSummary,
  extractPluginIdFromSource,
  formatDeliveryPlainReason,
  formatInputPillLabel,
  groupCatalogEvents,
  humanizeFieldName,
  marketplacePluginUrl,
  normalizeEventCatalogResponse,
  normalizeSchemaDiff,
  pluginSourceLabel,
  type EventCatalogEntry,
  type TriggerSchemaDiff,
} from './trigger-event-helpers';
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
  concurrencyPolicy?: 'skip' | 'queue' | 'cancel-in-progress';
  concurrencyGroupTemplate?: string;
  idempotencyKeyTemplate?: string;
  cooldownMs?: number;
  maxRunsPerWindow?: number;
  windowMs?: number;
  shell?: { runtime: 'sandbox'; allow: string[] };
  admissionPausedBy?: 'finops' | 'operator' | null;
  permissionsUpdated?: boolean;
  schemaReviewRequired?: boolean;
  schemaDiff?: TriggerSchemaDiff | Record<string, unknown>;
  schemaDiffSummary?: TriggerSchemaDiff | Record<string, unknown>;
  sourceUnavailable?: boolean;
  sourcePluginId?: string;
  newPermissions?: string[];
  requestedPermissions?: string[];
  projectName?: string;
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
  titleKey: string;
  titleFallback: string;
  descKey: string;
  descFallback: string;
  provider?: 'github' | 'argocd' | 'sentry';
  source: string;
  event: string;
  workflowRef: string;
  match?: Record<string, unknown>;
  inputMap: Record<string, string>;
  concurrencyPolicy?: 'skip' | 'queue' | 'cancel-in-progress';
  concurrencyGroupTemplate?: string;
  idempotencyKeyTemplate?: string;
  cooldownMs?: number;
  maxRunsPerWindow?: number;
  windowMs?: number;
  shell?: { runtime: 'sandbox'; allow: string[] };
  allowedPermissions: string[];
  permissionLabels: ReadonlyArray<{ key: string; fallback: string }>;
  sourceLabelKey?: string;
  sourceLabelFallback?: string;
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
    titleKey: 'workflow.triggers.recipes.githubCiFix.title',
    titleFallback: 'GitHub CI failure → Auto-fix PR',
    descKey: 'workflow.triggers.recipes.githubCiFix.desc',
    descFallback: 'Diagnose failed checks and open a targeted fix pull request.',
    provider: 'github',
    source: 'conn:github',
    event: 'workflow_run.completed',
    workflowRef: 'ci-failure-auto-fix',
    match: Object.fromEntries([
      ['workflow_run.conclusion', 'failure'],
      ['workflow_run.event', 'pull_request'],
      ['workflow_run.name', 'CI (PR)'],
    ]),
    inputMap: {
      owner: '{{event.data.repository.owner.login}}',
      repo: '{{event.data.repository.name}}',
      branch: '{{event.data.workflow_run.head_branch}}',
      failedSha: '{{event.data.workflow_run.head_sha}}',
      workflowRunId: '{{event.data.workflow_run.id}}',
      runAttempt: '{{event.data.workflow_run.run_attempt}}',
      headRepoId: '{{event.data.workflow_run.head_repository.id}}',
      baseRepoId: '{{event.data.repository.id}}',
      prNumber: '{{event.data.workflow_run.pull_requests.0.number}}',
      publishMode: 'pr',
    },
    idempotencyKeyTemplate: 'ci-fix:{{event.data.repository.id}}:{{event.data.workflow_run.id}}:{{event.data.workflow_run.run_attempt}}',
    concurrencyGroupTemplate: 'ci-fix:{{event.data.repository.id}}:{{event.data.workflow_run.head_branch}}',
    concurrencyPolicy: 'skip',
    cooldownMs: 300000,
    maxRunsPerWindow: 3,
    windowMs: 3600000,
    shell: {
      runtime: 'sandbox',
      allow: [
        'node .kb/workflows/scripts/ci-auto-fix-diagnose.mjs',
        'node .kb/workflows/scripts/ci-auto-fix-patch.mjs',
        'node .kb/workflows/scripts/ci-auto-fix-verify.mjs',
        'node .kb/workflows/scripts/ci-auto-fix-push.mjs',
        'node .kb/workflows/scripts/ci-auto-fix-finalize.mjs',
      ],
    },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECTS_READ],
    permissionLabels: [
      { key: 'workflow.triggers.recipes.githubCiFix.perm1', fallback: 'Read repository metadata and checks' },
      { key: 'workflow.triggers.recipes.githubCiFix.perm2', fallback: 'Run sandboxed test and lint commands' },
      { key: 'workflow.triggers.recipes.githubCiFix.perm3', fallback: 'Open draft pull requests' },
    ] },
  {
    id: 'argocd-triage',
    titleKey: 'workflow.triggers.recipes.argocdTriage.title',
    titleFallback: 'ArgoCD sync failed → Incident triage',
    descKey: 'workflow.triggers.recipes.argocdTriage.desc',
    descFallback: 'Collect diff and pod status whenever a rollout stalls.',
    provider: 'argocd',
    source: 'conn:argocd',
    event: 'argocd.sync.failed',
    workflowRef: 'pr-evidence-verification',
    match: { health: 'Degraded' },
    inputMap: { app: '{{event.data.app}}', revision: '{{event.data.revision}}' },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECTS_READ],
    permissionLabels: [
      { key: 'workflow.triggers.recipes.argocdTriage.perm1', fallback: 'Read deployment events and diagnostics' },
      { key: 'workflow.triggers.recipes.argocdTriage.perm2', fallback: 'Access incident summary notes' },
    ] },
  {
    id: 'sentry-repro',
    titleKey: 'workflow.triggers.recipes.sentryRepro.title',
    titleFallback: 'Sentry error spike → Repro PR',
    descKey: 'workflow.triggers.recipes.sentryRepro.desc',
    descFallback: 'Reproduce production errors with a failing regression test first.',
    provider: 'sentry',
    source: 'conn:sentry',
    event: 'issue.created',
    workflowRef: 'repro-first-bug-triage',
    match: { level: 'error' },
    inputMap: { issueId: '{{event.data.id}}', title: '{{event.data.title}}' },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECTS_READ],
    permissionLabels: [
      { key: 'workflow.triggers.recipes.sentryRepro.perm1', fallback: 'Read issue stack traces' },
      { key: 'workflow.triggers.recipes.sentryRepro.perm2', fallback: 'Run tests in isolated sandbox' },
      { key: 'workflow.triggers.recipes.sentryRepro.perm3', fallback: 'Create draft pull requests' },
    ] },
  {
    id: 'marketplace-review',
    titleKey: 'workflow.triggers.recipes.marketplaceReview.title',
    titleFallback: 'Marketplace candidate → Review & promote',
    descKey: 'workflow.triggers.recipes.marketplaceReview.desc',
    descFallback: 'Validate newly published plugin candidates before promotion.',
    source: 'marketplace',
    event: 'marketplace.package.published',
    workflowRef: 'marketplace-candidate-review',
    match: { channel: 'candidate' },
    inputMap: { packageId: '{{event.data.packageId}}', version: '{{event.data.version}}' },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PLUGINS_READ],
    permissionLabels: [
      { key: 'workflow.triggers.recipes.marketplaceReview.perm1', fallback: 'Inspect package manifest and signature' },
      { key: 'workflow.triggers.recipes.marketplaceReview.perm2', fallback: 'Run smoke verification in sandbox' },
    ] },
  {
    id: 'weekly-cve',
    titleKey: 'workflow.triggers.recipes.weeklyCve.title',
    titleFallback: 'Weekly CVE reachability scan',
    descKey: 'workflow.triggers.recipes.weeklyCve.desc',
    descFallback: 'Run a scheduled dependency audit every Monday morning.',
    source: 'schedule',
    event: 'schedule.weekly',
    workflowRef: 'cve-reachability-remediation',
    inputMap: { schedule: '0 8 * * 1' },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECTS_READ],
    permissionLabels: [
      { key: 'workflow.triggers.recipes.weeklyCve.perm1', fallback: 'Read dependency manifests' },
      { key: 'workflow.triggers.recipes.weeklyCve.perm2', fallback: 'Generate security summary report' },
    ],
    sourceLabelKey: 'workflow.triggers.recipes.weeklyCve.source',
    sourceLabelFallback: 'Weekly schedule',
    isSchedule: true },
  {
    id: 'github-pr-verify',
    titleKey: 'workflow.triggers.recipes.githubPrVerify.title',
    titleFallback: 'Pull request ready → Evidence check',
    descKey: 'workflow.triggers.recipes.githubPrVerify.desc',
    descFallback: 'Verify checks, build artifacts, and attach summary evidence to ready PRs.',
    provider: 'github',
    source: 'conn:github',
    event: 'pull_request.ready_for_review',
    workflowRef: 'pr-evidence-verification',
    match: { draft: false },
    inputMap: { repository: '{{event.data.repository.full_name}}', prNumber: '{{event.data.number}}' },
    allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECTS_READ],
    permissionLabels: [
      { key: 'workflow.triggers.recipes.githubPrVerify.perm1', fallback: 'Read pull request metadata' },
      { key: 'workflow.triggers.recipes.githubPrVerify.perm2', fallback: 'Run checks in sandbox' },
      { key: 'workflow.triggers.recipes.githubPrVerify.perm3', fallback: 'Post verification summary comment' },
    ],
    sourceLabelKey: 'workflow.triggers.recipes.githubPrVerify.source',
    sourceLabelFallback: 'GitHub PR' },
];

const INTERNAL_SOURCE_OPTIONS = [
  { value: 'ops', event: 'ops.incident.opened', labelKey: 'workflow.triggers.source.opsIncident', labelFallback: 'Operations · Incident opened' },
  { value: 'marketplace', event: 'marketplace.package.published', labelKey: 'workflow.triggers.source.marketplacePublished', labelFallback: 'Marketplace · Package published' },
  { value: 'workflow', event: 'workflow.run.failed', labelKey: 'workflow.triggers.source.workflowFailed', labelFallback: 'Workflows · Run failed' },
  { value: 'workflow', event: 'workflow.run.completed', labelKey: 'workflow.triggers.source.workflowCompleted', labelFallback: 'Workflows · Run completed' },
  { value: 'workflow', event: 'workflow.approval.requested', labelKey: 'workflow.triggers.source.workflowApproval', labelFallback: 'Workflows · Approval requested' },
  { value: 'metering', event: 'metering.budget.threshold_reached', labelKey: 'workflow.triggers.source.budgetThreshold', labelFallback: 'Budget · Threshold reached' },
];

const PROVIDER_DEFAULT_EVENTS: Record<string, string> = {
  github: 'workflow_run.completed',
  argocd: 'argocd.sync.failed',
  sentry: 'issue.created' };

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
  return { source: '', missingProvider: recipe.provider };
}

const SAMPLE_PAYLOADS: Record<string, { label: string; json: Record<string, unknown> }> = {
  github: {
    label: 'GitHub CI failure',
    json: {
      conclusion: 'failure',
      head_branch: 'main',
      head_sha: 'abc123def',
      repository: { full_name: 'acme/web-app' } } },
  argocd: {
    label: 'ArgoCD degraded',
    json: {
      app: 'billing-api',
      health: 'Degraded',
      revision: 'v2.4.1' } },
  sentry: {
    label: 'Sentry error spike',
    json: {
      id: 'SENTRY-42',
      level: 'error',
      title: 'TypeError in checkout summary' } },
  marketplace: {
    label: 'Marketplace candidate',
    json: {
      packageId: '@acme/plugin-lint',
      version: '1.2.0-rc.1',
      channel: 'candidate' } } };

function recipeSourceLabel(recipe: StarterRecipe, t: TranslateFn): string {
  if (recipe.sourceLabelKey && recipe.sourceLabelFallback) {
    return t(recipe.sourceLabelKey, undefined, recipe.sourceLabelFallback);
  }
  if (recipe.provider === 'github') { return 'GitHub CI'; }
  if (recipe.provider === 'argocd') { return 'ArgoCD'; }
  if (recipe.provider === 'sentry') { return 'Sentry'; }
  if (recipe.source === 'marketplace') { return 'Marketplace'; }
  if (recipe.isSchedule) { return t('workflow.triggers.recipes.sourceSchedule', undefined, 'Schedule'); }
  return recipe.event;
}

function parseJsonConditions(raw: string): Array<{ field: string; value: string }> | null {
  if (!raw.trim()) { return []; }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return null; }
    return Object.entries(parsed as Record<string, unknown>).map(([field, val]) => ({
      field,
      value: typeof val === 'string' ? val : JSON.stringify(val),
    }));
  } catch {
    return null;
  }
}

function serializeConditions(rows: Array<{ field: string; value: string }>): string {
  const obj: Record<string, unknown> = {};
  for (const row of rows) {
    const key = row.field.trim();
    if (!key) { continue; }
    const v = row.value.trim();
    if (v === 'true') { obj[key] = true; }
    else if (v === 'false') { obj[key] = false; }
    else if (v !== '' && !Number.isNaN(Number(v)) && /^-?\d+(\.\d+)?$/.test(v)) { obj[key] = Number(v); }
    else { obj[key] = row.value; }
  }
  return Object.keys(obj).length > 0 ? JSON.stringify(obj, null, 2) : '';
}

function sanitizeErrorMessage(raw: string, t: TranslateFn): string {
  if (/AutomationGrant/i.test(raw)) {
    return t(
      'workflow.triggers.errors.invalidPermissions',
      undefined,
      'Invalid trigger permission configuration. Please review the selected permissions and try again.',
    );
  }
  return raw;
}

function readApiError(err: unknown, fallback: string, t: TranslateFn): string {
  const body = (err as { body?: { error?: string | { message?: string } } } | undefined)?.body;
  if (typeof body?.error === 'string' && body.error.trim()) {
    return sanitizeErrorMessage(body.error, t);
  }
  if (body?.error && typeof body.error === 'object' && typeof body.error.message === 'string' && body.error.message.trim()) {
    return sanitizeErrorMessage(body.error.message, t);
  }
  if (err instanceof Error && err.message.trim()) {
    return sanitizeErrorMessage(err.message, t);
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

function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') ||
    (typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError')
  );
}

type ResourceKey = 'triggers' | 'deliveries' | 'proposals' | 'connections' | 'eventCatalog';

function derivePermissions(workflowRef: string, source: string, event: string, t: TranslateFn): string[] {
  const recipe = STARTER_RECIPES.find((item) => item.workflowRef === workflowRef);
  if (recipe) {
    return recipe.permissionLabels.map((entry) => t(entry.key, undefined, entry.fallback));
  }
  const trimmedRef = workflowRef.trim();
  const perms: string[] = [
    trimmedRef
      ? t('workflow.triggers.permissions.startNamed', { workflowRef: trimmedRef }, `Start workflow “${trimmedRef}”`)
      : t('workflow.triggers.permissions.startSelected', undefined, 'Start the selected workflow'),
  ];
  if (source.startsWith('conn:')) {
    perms.push(t('workflow.triggers.permissions.receiveEvents', undefined, 'Receive verified events from the selected connection'));
  }
  if (event.includes('failed') || event.includes('incident')) {
    perms.push(t('workflow.triggers.permissions.readDiagnostics', undefined, 'Read diagnostics and failure details'));
  }
  if (event.includes('budget')) {
    perms.push(t('workflow.triggers.permissions.pauseOnBudget', undefined, 'Pause trigger admission when a budget limit is reached'));
  }
  if (trimmedRef.includes('fix') || trimmedRef.includes('repro') || trimmedRef.includes('pr')) {
    perms.push(t('workflow.triggers.permissions.sandboxAndDraftPr', undefined, 'Run checks in sandbox and open a draft pull request'));
  }
  return perms;
}

function triggerStatusDisplay(
  trigger: TriggerItem,
  t: TranslateFn,
): { tone: 'success' | 'warning' | 'error' | 'info' | 'default'; label: string } {
  if (trigger.sourceUnavailable) {
    return { tone: 'error', label: t('workflow.triggers.status.sourceUnavailable', undefined, 'Source unavailable') };
  }
  if (trigger.schemaReviewRequired || trigger.permissionsUpdated) {
    return { tone: 'warning', label: t('workflow.triggers.status.needsReview', undefined, 'Needs review') };
  }
  if (trigger.admissionPausedBy === 'finops') {
    return { tone: 'warning', label: t('workflow.triggers.status.pausedByBudget', undefined, 'Paused by budget guard') };
  }
  if (!trigger.enabled) {
    return { tone: 'default', label: t('workflow.triggers.status.paused', undefined, 'Paused') };
  }
  return { tone: 'success', label: t('workflow.triggers.status.active', undefined, 'Active') };
}

function formatDeliveryReason(
  delivery: TriggerDeliveryItem,
  t: TranslateFn,
): { variant: 'success' | 'warning' | 'error' | 'info' | 'default'; label: string; reason: string } {
  return formatDeliveryPlainReason(delivery.status, delivery.reason ?? delivery.lastError, t);
}

const OPAQUE_DRAWER_STYLES = {
  body: { background: 'var(--bg-secondary)' },
  header: { background: 'var(--bg-secondary)' },
  footer: { background: 'var(--bg-secondary)' },
  wrapper: { background: 'var(--bg-secondary)' },
};

function readErrorStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'status' in err && typeof (err as { status?: unknown }).status === 'number') {
    return (err as { status: number }).status;
  }
  return undefined;
}

export default function WorkflowsTriggers() {
  const { t, locale } = useWorkflowStudioI18n();
  const tRef = React.useRef(t);
  tRef.current = t;
  const localeRef = React.useRef(locale);
  localeRef.current = locale;
  const { formatDate } = useFormatters();
  const selectedProjectId = useProjectScope();
  const projectId = selectedProjectId ?? '';
  const hasProject = Boolean(projectId);

  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
  const requestedSource = searchParams.get('source')?.trim() ?? '';
  const requestedCreate = searchParams.get('create') === '1';
  const activeTab: TriggerTabKey = isTriggerTabKey(requestedTab) ? requestedTab : 'events';
  const selectTab = React.useCallback((next: TriggerTabKey) => {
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
  const [eventCatalog, setEventCatalog] = React.useState<EventCatalogEntry[]>([]);
  const [loadingByResource, setLoadingByResource] = React.useState<Record<ResourceKey, boolean>>({
    triggers: true,
    deliveries: true,
    proposals: true,
    connections: true,
    eventCatalog: true,
  });
  const [triggersError, setTriggersError] = React.useState<string | null>(null);
  const [deliveriesError, setDeliveriesError] = React.useState<string | null>(null);
  const [proposalsError, setProposalsError] = React.useState<string | null>(null);
  const [connectionsError, setConnectionsError] = React.useState<string | null>(null);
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
  const [safetyConfig, setSafetyConfig] = React.useState<{
    concurrencyPolicy?: 'skip' | 'queue' | 'cancel-in-progress';
    concurrencyGroupTemplate?: string;
    idempotencyKeyTemplate?: string;
    cooldownMs?: number;
    maxRunsPerWindow?: number;
    windowMs?: number;
    shell?: { runtime: 'sandbox'; allow: string[] };
  }>({});
  const [mappingExpanded, setMappingExpanded] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [drawerError, setDrawerError] = React.useState<string | null>(null);
  const autoOpenedSourceRef = React.useRef<string | null>(null);

  // Dry-run drawer state
  const [dryRunTrigger, setDryRunTrigger] = React.useState<TriggerItem | null>(null);
  const [selectedVariantId, setSelectedVariantId] = React.useState<string | null>(null);
  const [sampleJson, setSampleJson] = React.useState(JSON.stringify(SAMPLE_PAYLOADS.github!.json, null, 2));
  const [dryRunLoading, setDryRunLoading] = React.useState(false);
  const [dryRunError, setDryRunError] = React.useState<string | null>(null);
  const [dryRunResult, setDryRunResult] = React.useState<DryRunResult | null>(null);

  // Replay confirmation state (sibling-safe)
  const [replayTarget, setReplayTarget] = React.useState<TriggerDeliveryItem | null>(null);
  const [replaySubmitting, setReplaySubmitting] = React.useState(false);

  // Remove trigger confirmation state (source unavailable recovery)
  const [removeTarget, setRemoveTarget] = React.useState<TriggerItem | null>(null);
  const [removeSubmitting, setRemoveSubmitting] = React.useState(false);

  // Unified Needs review drawer state (2 independent gates)
  const [reviewTrigger, setReviewTrigger] = React.useState<TriggerItem | null>(null);
  const [reviewInputMap, setReviewInputMap] = React.useState<Record<string, string>>({});
  const [schemaAck, setSchemaAck] = React.useState(false);
  const [permissionsAck, setPermissionsAck] = React.useState(false);
  const [reviewSubmitting, setReviewSubmitting] = React.useState(false);
  const [reviewError, setReviewError] = React.useState<string | null>(null);

  const cronsQuery = useData<{ crons: CronInfo[] }>(projectWorkflowEndpoint(projectId, 'crons'), {
    enabled: hasProject });
  const crons = cronsQuery.data?.crons ?? [];
  const cronsError = cronsQuery.isError
    ? readApiError(
        cronsQuery.error,
        t('workflow.triggers.errors.loadSchedules', undefined, 'Could not load schedules.'),
        t,
      )
    : null;

  const applyTriggersResult = React.useCallback(
    (result: PromiseSettledResult<{ triggers?: TriggerItem[] }>) => {
      if (result.status === 'fulfilled') {
        setTriggers(result.value.triggers ?? []);
        setTriggersError(null);
      } else {
        setTriggersError(
          readApiError(
            result.reason,
            tRef.current('workflow.triggers.errors.loadTriggers', undefined, 'Could not load triggers.'),
            tRef.current,
          ),
        );
      }
    },
    [],
  );

  const applyDeliveriesResult = React.useCallback(
    (result: PromiseSettledResult<{ deliveries?: TriggerDeliveryItem[] }>) => {
      if (result.status === 'fulfilled') {
        setDeliveries(result.value.deliveries ?? []);
        setDeliveriesError(null);
      } else {
        setDeliveriesError(
          readApiError(
            result.reason,
            tRef.current('workflow.triggers.errors.loadDeliveries', undefined, 'Could not load deliveries.'),
            tRef.current,
          ),
        );
      }
    },
    [],
  );

  const applyProposalsResult = React.useCallback(
    (result: PromiseSettledResult<{ proposals?: TriggerProposalItem[] }>) => {
      if (result.status === 'fulfilled') {
        setProposals((result.value.proposals ?? []).filter((p) => !p.status || p.status === 'pending'));
        setProposalsError(null);
      } else {
        setProposalsError(
          readApiError(
            result.reason,
            tRef.current('workflow.triggers.errors.loadProposals', undefined, 'Could not load proposals.'),
            tRef.current,
          ),
        );
      }
    },
    [],
  );

  const applyConnectionsResult = React.useCallback(
    (result: PromiseSettledResult<{ connections?: ConnectionOption[] }>) => {
      if (result.status === 'fulfilled') {
        setConnections(result.value.connections ?? []);
        setConnectionsError(null);
      } else {
        setConnectionsError(
          readApiError(
            result.reason,
            tRef.current('workflow.triggers.errors.loadConnections', undefined, 'Could not load connections.'),
            tRef.current,
          ),
        );
      }
    },
    [],
  );

  const resourceSeqRef = React.useRef<Record<ResourceKey, number>>({
    triggers: 0,
    deliveries: 0,
    proposals: 0,
    connections: 0,
    eventCatalog: 0,
  });
  const resourceControllersRef = React.useRef<Record<ResourceKey, AbortController | null>>({
    triggers: null,
    deliveries: null,
    proposals: null,
    connections: null,
    eventCatalog: null,
  });
  const activeProjectIdRef = React.useRef(projectId);
  const projectEpochRef = React.useRef(0);
  if (activeProjectIdRef.current !== projectId) {
    activeProjectIdRef.current = projectId;
    projectEpochRef.current += 1;
  }

  const isCurrentProject = React.useCallback(
    (expectedProjectId: string, expectedEpoch: number): boolean =>
      activeProjectIdRef.current === expectedProjectId &&
      projectEpochRef.current === expectedEpoch,
    [],
  );

  const abortAllResources = React.useCallback(() => {
    (Object.keys(resourceControllersRef.current) as ResourceKey[]).forEach((key) => {
      resourceSeqRef.current[key] += 1;
      resourceControllersRef.current[key]?.abort();
      resourceControllersRef.current[key] = null;
    });
  }, []);

  React.useEffect(() => {
    return () => {
      abortAllResources();
    };
  }, [abortAllResources]);

  const startResourceFetch = React.useCallback(
    (resource: ResourceKey): { seq: number; signal: AbortSignal } => {
      resourceControllersRef.current[resource]?.abort();
      const controller = new AbortController();
      resourceControllersRef.current[resource] = controller;
      const seq = ++resourceSeqRef.current[resource];
      return { seq, signal: controller.signal };
    },
    [],
  );

  const isCurrentResource = React.useCallback(
    (
      resource: ResourceKey,
      seq: number,
      requestProjectId: string,
      requestEpoch: number,
      signal: AbortSignal,
    ): boolean => {
      return (
        !signal.aborted &&
        resourceSeqRef.current[resource] === seq &&
        isCurrentProject(requestProjectId, requestEpoch)
      );
    },
    [isCurrentProject],
  );

  const retryResource = React.useCallback(
    async (resource: ResourceKey) => {
      const requestProjectId = projectId;
      const requestEpoch = projectEpochRef.current;
      if (!requestProjectId || !isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      const { seq, signal } = startResourceFetch(resource);
      setLoadingByResource((prev) => ({ ...prev, [resource]: true }));
      try {
        if (resource === 'triggers') {
          const res = await studioFetch<{ triggers?: TriggerItem[] }>(
            `/v1/projects/${encodeURIComponent(requestProjectId)}/triggers`,
            { signal },
          );
          if (!isCurrentResource(resource, seq, requestProjectId, requestEpoch, signal)) { return; }
          applyTriggersResult({ status: 'fulfilled', value: res });
        } else if (resource === 'deliveries') {
          const res = await studioFetch<{ deliveries?: TriggerDeliveryItem[] }>(
            `/v1/projects/${encodeURIComponent(requestProjectId)}/deliveries?limit=50`,
            { signal },
          );
          if (!isCurrentResource(resource, seq, requestProjectId, requestEpoch, signal)) { return; }
          applyDeliveriesResult({ status: 'fulfilled', value: res });
        } else if (resource === 'proposals') {
          const res = await studioFetch<{ proposals?: TriggerProposalItem[] }>(
            `/v1/projects/${encodeURIComponent(requestProjectId)}/trigger-proposals`,
            { signal },
          );
          if (!isCurrentResource(resource, seq, requestProjectId, requestEpoch, signal)) { return; }
          applyProposalsResult({ status: 'fulfilled', value: res });
        } else if (resource === 'eventCatalog') {
          const res = await studioFetch<unknown>(
            `/api/v1/projects/${encodeURIComponent(requestProjectId)}/event-catalog?locale=${encodeURIComponent(localeRef.current)}`,
            { signal },
          );
          if (!isCurrentResource(resource, seq, requestProjectId, requestEpoch, signal)) { return; }
          setEventCatalog(normalizeEventCatalogResponse(res));
        } else {
          const res = await studioFetch<{ connections?: ConnectionOption[] }>('/v1/connections', { signal });
          if (!isCurrentResource(resource, seq, requestProjectId, requestEpoch, signal)) { return; }
          applyConnectionsResult({ status: 'fulfilled', value: res });
        }
      } catch (err) {
        if (isAbortError(err) || !isCurrentResource(resource, seq, requestProjectId, requestEpoch, signal)) { return; }
        if (resource === 'triggers') {
          applyTriggersResult({ status: 'rejected', reason: err });
        } else if (resource === 'deliveries') {
          applyDeliveriesResult({ status: 'rejected', reason: err });
        } else if (resource === 'proposals') {
          applyProposalsResult({ status: 'rejected', reason: err });
        } else if (resource === 'eventCatalog') {
          // Graceful fallback to INTERNAL_SOURCE_OPTIONS on older hosts returning 404 or empty.
          setEventCatalog([]);
        } else {
          applyConnectionsResult({ status: 'rejected', reason: err });
        }
      } finally {
        if (resourceSeqRef.current[resource] === seq) {
          resourceControllersRef.current[resource] = null;
          if (isCurrentProject(requestProjectId, requestEpoch)) {
            setLoadingByResource((prev) => ({ ...prev, [resource]: false }));
          }
        }
      }
    },
    [projectId, isCurrentProject, startResourceFetch, isCurrentResource, applyTriggersResult, applyDeliveriesResult, applyProposalsResult, applyConnectionsResult],
  );

  const loadAll = React.useCallback(async (expectedEpoch?: number) => {
    const requestProjectId = projectId;
    const requestEpoch = expectedEpoch ?? projectEpochRef.current;
    if (!isCurrentProject(requestProjectId, requestEpoch)) {
      return;
    }
    abortAllResources();
    if (!requestProjectId) {
      setTriggers([]);
      setDeliveries([]);
      setProposals([]);
      setConnections([]);
      setEventCatalog([]);
      setTriggersError(null);
      setDeliveriesError(null);
      setProposalsError(null);
      setConnectionsError(null);
      setLoadingByResource({ triggers: false, deliveries: false, proposals: false, connections: false, eventCatalog: false });
      return;
    }
    setLoadingByResource({ triggers: true, deliveries: true, proposals: true, connections: true, eventCatalog: true });
    await Promise.allSettled([
      retryResource('triggers'),
      retryResource('deliveries'),
      retryResource('proposals'),
      retryResource('connections'),
      retryResource('eventCatalog'),
    ]);
  }, [projectId, isCurrentProject, abortAllResources, retryResource]);

  React.useEffect(() => {
    setTriggers([]);
    setDeliveries([]);
    setProposals([]);
    setConnections([]);
    setEventCatalog([]);
    setTriggersError(null);
    setDeliveriesError(null);
    setProposalsError(null);
    setConnectionsError(null);
    setError(null);
    setNotice(null);
    setBusyId(null);
    setSaving(false);
    setDrawerError(null);
    setDrawerOpen(false);
    setDryRunTrigger(null);
    setSelectedVariantId(null);
    setDryRunLoading(false);
    setDryRunError(null);
    setDryRunResult(null);
    setReplayTarget(null);
    setRemoveTarget(null);
    setReviewTrigger(null);
    setReviewError(null);
    setSchemaAck(false);
    setPermissionsAck(false);
    void loadAll();
  }, [projectId, loadAll]);

  const usableConnections = connectionsError ? [] : connections;

  const [resolvedProjectName, setResolvedProjectName] = React.useState<string | null>(null);

  React.useEffect(() => {
    setResolvedProjectName(null);
    if (!projectId) {
      return;
    }
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await studioFetch<unknown>('/v1/projects', { signal: controller.signal });
        if (controller.signal.aborted) {
          return;
        }
        const list = Array.isArray(res)
          ? res
          : res && typeof res === 'object' && Array.isArray((res as { projects?: unknown[] }).projects)
            ? (res as { projects: unknown[] }).projects
            : [];
        const match = list.find(
          (item): item is { id?: string; name?: string } =>
            Boolean(item) &&
            typeof item === 'object' &&
            (item as { id?: unknown }).id === projectId &&
            typeof (item as { name?: unknown }).name === 'string',
        );
        if (match?.name?.trim()) {
          setResolvedProjectName(match.name.trim());
        }
      } catch {
        // Best-effort project display name lookup; ignore aborts and older hosts.
      }
    })();
    return () => controller.abort();
  }, [projectId]);

  const projectDisplayName = React.useMemo(() => {
    const withName = triggers.find((item) => item.projectName && item.projectName.trim());
    return withName?.projectName?.trim() || resolvedProjectName || projectId;
  }, [triggers, resolvedProjectName, projectId]);

  const sourceOptions = React.useMemo(() => {
    const connOpts = usableConnections.map((conn) => ({
      value: `conn:${conn.connectionId}`,
      label: t(
        'workflow.triggers.source.connectionOption',
        { provider: conn.provider, id: conn.connectionId },
        `Connection · ${conn.provider} (${conn.connectionId})`,
      ),
    }));
    const seen = new Set<string>();
    const pluginOpts: Array<{ value: string; label: string }> = [];
    for (const entry of eventCatalog) {
      if (entry.source.startsWith('plugin:') && !seen.has(entry.source)) {
        seen.add(entry.source);
        pluginOpts.push({
          value: entry.source,
          label: `${pluginSourceLabel(entry.source)} (${entry.source})`,
        });
      }
    }
    if (requestedSource.startsWith('plugin:') && !seen.has(requestedSource)) {
      seen.add(requestedSource);
      pluginOpts.unshift({
        value: requestedSource,
        label: `${pluginSourceLabel(requestedSource)} (${requestedSource})`,
      });
    }
    const internalOpts = INTERNAL_SOURCE_OPTIONS.filter((opt) => {
      if (seen.has(opt.value)) {
        return false;
      }
      seen.add(opt.value);
      return true;
    }).map((opt) => ({
      value: opt.value,
      label: t(opt.labelKey, undefined, opt.labelFallback) }));
    return [...pluginOpts, ...connOpts, ...internalOpts];
  }, [usableConnections, eventCatalog, requestedSource, t]);

  const catalogEventsForSource = React.useMemo(
    () => eventCatalog.filter((entry) => entry.source === sourceInput),
    [eventCatalog, sourceInput],
  );

  const groupedCatalogEvents = React.useMemo(
    () => groupCatalogEvents(catalogEventsForSource),
    [catalogEventsForSource],
  );

  const selectedCatalogEvent = React.useMemo(
    () =>
      eventCatalog.find((entry) => entry.source === sourceInput && entry.event === eventInput) ??
      eventCatalog.find((entry) => entry.event === eventInput) ??
      null,
    [eventCatalog, sourceInput, eventInput],
  );

  const applyCatalogEventSelection = React.useCallback((entry: EventCatalogEntry) => {
    setEventInput(entry.event);
    const autoMap = buildAutoInputMapFromSchema(entry.schema);
    if (Object.keys(autoMap).length > 0) {
      setInputMapState(autoMap);
      const summary = computeAutoMapSummary(autoMap, entry.schema);
      setMappingExpanded(summary.missingRequired.length > 0);
    } else {
      setInputMapState({ eventId: '{{event.id}}', source: '{{event.source}}' });
      setMappingExpanded(false);
    }
  }, []);

  React.useEffect(() => {
    if (!requestedCreate || !requestedSource) {
      return;
    }
    const key = `${projectId}:${requestedSource}`;
    if (autoOpenedSourceRef.current === key) {
      return;
    }
    autoOpenedSourceRef.current = key;
    setEditingId(null);
    setDrawerError(null);
    setMissingProvider(null);
    setNameInput('');
    setSourceInput(requestedSource);
    setWorkflowRefInput('');
    setFilterInput('');
    const matching = eventCatalog.filter((entry) => entry.source === requestedSource);
    const grouped = groupCatalogEvents(matching);
    const firstEvent = grouped.primary[0] ?? grouped.detailed[0];
    if (firstEvent) {
      applyCatalogEventSelection(firstEvent);
    } else {
      setEventInput(requestedSource.startsWith('plugin:') ? '' : defaultEventForSource(requestedSource, usableConnections));
      setInputMapState({ eventId: '{{event.id}}', source: '{{event.source}}' });
      setMappingExpanded(false);
    }
    setDrawerOpen(true);
  }, [requestedCreate, requestedSource, projectId, eventCatalog, usableConnections, applyCatalogEventSelection]);

  // If ?create=1&source=plugin:... opened before event-catalog resolved, auto-bind its primary event once loaded.
  React.useEffect(() => {
    if (!drawerOpen || editingId || !sourceInput.startsWith('plugin:') || eventInput.trim()) {
      return;
    }
    const grouped = groupCatalogEvents(eventCatalog.filter((entry) => entry.source === sourceInput));
    const firstEvent = grouped.primary[0] ?? grouped.detailed[0];
    if (firstEvent) {
      applyCatalogEventSelection(firstEvent);
    }
  }, [drawerOpen, editingId, sourceInput, eventInput, eventCatalog, applyCatalogEventSelection]);

  const openCreateDrawer = (recipe?: StarterRecipe) => {
    setEditingId(null);
    setDrawerError(null);
    if (recipe) {
      if (recipe.isSchedule) {
        selectTab('schedules');
        return;
      }
      const resolved = resolveRecipeSource(recipe, usableConnections);
      setNameInput(t(recipe.titleKey, undefined, recipe.titleFallback));
      setSourceInput(resolved.source);
      setMissingProvider(resolved.missingProvider);
      setEventInput(recipe.event);
      setWorkflowRefInput(recipe.workflowRef);
      setFilterInput(recipe.match ? JSON.stringify(recipe.match, null, 2) : '');
      setInputMapState(recipe.inputMap);
      setSafetyConfig({
        ...(recipe.concurrencyPolicy ? { concurrencyPolicy: recipe.concurrencyPolicy } : {}),
        ...(recipe.concurrencyGroupTemplate ? { concurrencyGroupTemplate: recipe.concurrencyGroupTemplate } : {}),
        ...(recipe.idempotencyKeyTemplate ? { idempotencyKeyTemplate: recipe.idempotencyKeyTemplate } : {}),
        ...(recipe.cooldownMs !== undefined ? { cooldownMs: recipe.cooldownMs } : {}),
        ...(recipe.maxRunsPerWindow !== undefined ? { maxRunsPerWindow: recipe.maxRunsPerWindow } : {}),
        ...(recipe.windowMs !== undefined ? { windowMs: recipe.windowMs } : {}),
        ...(recipe.shell ? { shell: recipe.shell } : {}),
      });
      setMappingExpanded(false);
    } else {
      const initialSource = sourceOptions[0]?.value ?? 'ops';
      setNameInput('');
      setSourceInput(initialSource);
      setMissingProvider(null);
      setWorkflowRefInput('');
      setFilterInput('');
      const initialGrouped = groupCatalogEvents(eventCatalog.filter((entry) => entry.source === initialSource));
      const firstCatalogEvent = initialGrouped.primary[0] ?? initialGrouped.detailed[0];
      if (firstCatalogEvent) {
        applyCatalogEventSelection(firstCatalogEvent);
      } else {
        setEventInput(defaultEventForSource(initialSource, usableConnections));
        setInputMapState({ eventId: '{{event.id}}', source: '{{event.source}}' });
        setMappingExpanded(false);
      }
      setSafetyConfig({});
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
    setSafetyConfig({
      ...(trigger.concurrencyPolicy ? { concurrencyPolicy: trigger.concurrencyPolicy } : {}),
      ...(trigger.concurrencyGroupTemplate ? { concurrencyGroupTemplate: trigger.concurrencyGroupTemplate } : {}),
      ...(trigger.idempotencyKeyTemplate ? { idempotencyKeyTemplate: trigger.idempotencyKeyTemplate } : {}),
      ...(trigger.cooldownMs !== undefined ? { cooldownMs: trigger.cooldownMs } : {}),
      ...(trigger.maxRunsPerWindow !== undefined ? { maxRunsPerWindow: trigger.maxRunsPerWindow } : {}),
      ...(trigger.windowMs !== undefined ? { windowMs: trigger.windowMs } : {}),
      ...(trigger.shell ? { shell: trigger.shell } : {}),
    });
    setMappingExpanded(false);
    setDrawerError(null);
    setDrawerOpen(true);
  };

  const handleSaveTrigger = async (event: React.FormEvent) => {
    event.preventDefault();
    const requestProjectId = projectId;
    const requestEpoch = projectEpochRef.current;
    if (!requestProjectId) {
      return;
    }
    let parsedMatch: Record<string, unknown> | undefined;
    if (filterInput.trim()) {
      try {
        const value = JSON.parse(filterInput);
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          setDrawerError(t('workflow.triggers.validation.filterObject', undefined, 'Filter must be a JSON object.'));
          return;
        }
        parsedMatch = value as Record<string, unknown>;
      } catch {
        setDrawerError(t('workflow.triggers.validation.filterJson', undefined, 'Invalid JSON in filter field.'));
        return;
      }
    }
    if (!workflowRefInput.trim() || !eventInput.trim() || !sourceInput.trim()) {
      setDrawerError(t('workflow.triggers.validation.requiredFields', undefined, 'Source, event, and target workflow are required.'));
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
        ...(safetyConfig.concurrencyPolicy ? { concurrencyPolicy: safetyConfig.concurrencyPolicy } : {}),
        ...(safetyConfig.concurrencyGroupTemplate ? { concurrencyGroupTemplate: safetyConfig.concurrencyGroupTemplate } : {}),
        ...(safetyConfig.idempotencyKeyTemplate ? { idempotencyKeyTemplate: safetyConfig.idempotencyKeyTemplate } : {}),
        ...(safetyConfig.cooldownMs !== undefined ? { cooldownMs: safetyConfig.cooldownMs } : {}),
        ...(safetyConfig.maxRunsPerWindow !== undefined ? { maxRunsPerWindow: safetyConfig.maxRunsPerWindow } : {}),
        ...(safetyConfig.windowMs !== undefined ? { windowMs: safetyConfig.windowMs } : {}),
        derivedGrant: {
          allowedPluginIds: [],
          allowedPermissions,
          ...(safetyConfig.shell ? { shell: safetyConfig.shell } : {}),
        } };
      if (editingId) {
        await studioFetch(`/v1/projects/${encodeURIComponent(requestProjectId)}/triggers/${encodeURIComponent(editingId)}`, {
          method: 'PATCH',
          body: JSON.stringify(body) });
      } else {
        await studioFetch(`/v1/projects/${encodeURIComponent(requestProjectId)}/triggers`, {
          method: 'POST',
          body: JSON.stringify(body) });
      }
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setDrawerOpen(false);
      setNotice(t('workflow.triggers.notice.saved', undefined, 'Trigger saved and enabled.'));
      await loadAll(requestEpoch);
    } catch (err) {
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setDrawerError(readApiError(err, t('workflow.triggers.errors.saveTrigger', undefined, 'Could not save trigger.'), t));
    } finally {
      if (isCurrentProject(requestProjectId, requestEpoch)) {
        setSaving(false);
      }
    }
  };

  const handleToggleTrigger = async (trigger: TriggerItem) => {
    const requestProjectId = projectId;
    const requestEpoch = projectEpochRef.current;
    if (!requestProjectId) {
      return;
    }
    setBusyId(trigger.subscriptionId);
    setError(null);
    setNotice(null);
    const action = trigger.enabled ? 'disable' : 'enable';
    try {
      await studioFetch(
        `/v1/projects/${encodeURIComponent(requestProjectId)}/triggers/${encodeURIComponent(trigger.subscriptionId)}/${action}`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setTriggers((prev) =>
        prev.map((item) =>
          item.subscriptionId === trigger.subscriptionId
            ? { ...item, enabled: !trigger.enabled, admissionPausedBy: null }
            : item,
        ),
      );
      setNotice(
        trigger.enabled
          ? t('workflow.triggers.notice.paused', undefined, 'Trigger paused. Missed events while paused are skipped; replay individually if needed.')
          : t('workflow.triggers.notice.resumed', undefined, 'Trigger resumed.'),
      );
    } catch (err) {
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setError(readApiError(err, t('workflow.triggers.errors.updateStatus', undefined, 'Could not update trigger status.'), t));
    } finally {
      if (isCurrentProject(requestProjectId, requestEpoch)) {
        setBusyId(null);
      }
    }
  };

  const handleReplayDelivery = async (delivery: TriggerDeliveryItem) => {
    const requestProjectId = projectId;
    const requestEpoch = projectEpochRef.current;
    if (!requestProjectId) {
      return;
    }
    setReplaySubmitting(true);
    setBusyId(delivery.deliveryId);
    setError(null);
    setNotice(null);
    try {
      await studioFetch(
        `/v1/projects/${encodeURIComponent(requestProjectId)}/deliveries/${encodeURIComponent(delivery.deliveryId)}/replay`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setReplayTarget(null);
      setNotice(t('workflow.triggers.notice.replayQueued', undefined, 'Replay queued.'));
      await loadAll(requestEpoch);
    } catch (err) {
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setError(readApiError(err, t('workflow.triggers.errors.replayDelivery', undefined, 'Could not replay delivery.'), t));
    } finally {
      if (isCurrentProject(requestProjectId, requestEpoch)) {
        setBusyId(null);
        setReplaySubmitting(false);
      }
    }
  };

  const handleRemoveTrigger = async (trigger: TriggerItem) => {
    const requestProjectId = projectId;
    const requestEpoch = projectEpochRef.current;
    if (!requestProjectId) {
      return;
    }
    setRemoveSubmitting(true);
    setBusyId(trigger.subscriptionId);
    setError(null);
    setNotice(null);
    try {
      await studioFetch(
        `/v1/projects/${encodeURIComponent(requestProjectId)}/triggers/${encodeURIComponent(trigger.subscriptionId)}`,
        { method: 'DELETE' },
      );
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setTriggers((prev) => prev.filter((item) => item.subscriptionId !== trigger.subscriptionId));
      setRemoveTarget(null);
      setNotice(t('workflow.triggers.notice.removed', undefined, 'Trigger removed.'));
    } catch (err) {
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setError(readApiError(err, t('workflow.triggers.errors.removeTrigger', undefined, 'Could not remove trigger.'), t));
    } finally {
      if (isCurrentProject(requestProjectId, requestEpoch)) {
        setBusyId(null);
        setRemoveSubmitting(false);
      }
    }
  };

  const openReviewDrawer = (trigger: TriggerItem) => {
    setReviewTrigger(trigger);
    setReviewInputMap({ ...(trigger.inputMap ?? trigger.inputs ?? {}) });
    setSchemaAck(false);
    setPermissionsAck(false);
    setReviewError(null);
  };

  const handleConfirmReview = async () => {
    const requestProjectId = projectId;
    const requestEpoch = projectEpochRef.current;
    if (!reviewTrigger || !requestProjectId) {
      return;
    }
    setReviewSubmitting(true);
    setReviewError(null);
    try {
      await studioFetch(
        `/v1/projects/${encodeURIComponent(requestProjectId)}/triggers/${encodeURIComponent(reviewTrigger.subscriptionId)}/review`,
        {
          method: 'POST',
          body: JSON.stringify({
            ...(typeof reviewTrigger.revision === 'number' ? { expectedRevision: reviewTrigger.revision, revision: reviewTrigger.revision } : {}),
            acknowledgeSchema: Boolean(reviewTrigger.schemaReviewRequired && schemaAck),
            acknowledgePermissions: Boolean(reviewTrigger.permissionsUpdated && permissionsAck),
            ...(Object.keys(reviewInputMap).length > 0 ? { inputMap: reviewInputMap } : {}),
          }),
        },
      );
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setReviewTrigger(null);
      setNotice(t('workflow.triggers.review.savedNotice', undefined, 'Changes confirmed and trigger resumed.'));
      await loadAll(requestEpoch);
    } catch (err) {
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      if (readErrorStatus(err) === 409) {
        setReviewError(
          t(
            'workflow.triggers.review.conflict',
            undefined,
            'This trigger changed elsewhere. Refresh the page and review the latest version.',
          ),
        );
      } else {
        setReviewError(
          readApiError(err, t('workflow.triggers.errors.reviewTrigger', undefined, 'Could not confirm trigger review.'), t),
        );
      }
    } finally {
      if (isCurrentProject(requestProjectId, requestEpoch)) {
        setReviewSubmitting(false);
      }
    }
  };

  const handleProposalDecision = async (proposal: TriggerProposalItem, decision: 'approve' | 'reject') => {
    const requestProjectId = projectId;
    const requestEpoch = projectEpochRef.current;
    if (!requestProjectId) {
      return;
    }
    setBusyId(proposal.proposalId);
    setError(null);
    setNotice(null);
    try {
      await studioFetch(
        `/v1/projects/${encodeURIComponent(requestProjectId)}/trigger-proposals/${encodeURIComponent(proposal.proposalId)}/${decision}`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setProposals((prev) => prev.filter((item) => item.proposalId !== proposal.proposalId));
      setNotice(
        decision === 'approve'
          ? t('workflow.triggers.notice.proposalApproved', undefined, 'Proposal approved and trigger enabled.')
          : t('workflow.triggers.notice.proposalRejected', undefined, 'Proposal rejected.'),
      );
      if (decision === 'approve') {
        await loadAll(requestEpoch);
      }
    } catch (err) {
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setError(
        readApiError(
          err,
          t('workflow.triggers.errors.processProposal', undefined, 'Could not process proposal.'),
          t,
        ),
      );
    } finally {
      if (isCurrentProject(requestProjectId, requestEpoch)) {
        setBusyId(null);
      }
    }
  };

  const openDryRun = (trigger: TriggerItem) => {
    setDryRunTrigger(trigger);
    setDryRunResult(null);
    setDryRunError(null);
    const catalogMatch =
      eventCatalog.find((entry) => entry.source === trigger.source && entry.event === trigger.event) ??
      eventCatalog.find((entry) => entry.event === trigger.event);
    const variants = catalogMatch?.sampleVariants ?? [];
    if (variants.length > 0) {
      setSelectedVariantId(variants[0]!.id);
      setSampleJson(JSON.stringify(variants[0]!.payload, null, 2));
      return;
    }
    setSelectedVariantId(null);
    if (catalogMatch?.sample) {
      setSampleJson(JSON.stringify(catalogMatch.sample, null, 2));
      return;
    }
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
    const requestProjectId = projectId;
    const requestEpoch = projectEpochRef.current;
    if (!dryRunTrigger || !requestProjectId) {
      return;
    }
    let parsedPayload: Record<string, unknown>;
    try {
      const value = JSON.parse(sampleJson);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        setDryRunError(t('workflow.triggers.validation.sampleObject', undefined, 'Sample payload must be a JSON object.'));
        return;
      }
      parsedPayload = value as Record<string, unknown>;
    } catch {
      setDryRunError(t('workflow.triggers.validation.invalidJson', undefined, 'Invalid JSON syntax.'));
      return;
    }
    setDryRunLoading(true);
    setDryRunError(null);
    try {
      const response = await studioFetch<DryRunResult>(
        `/v1/projects/${encodeURIComponent(requestProjectId)}/triggers/${encodeURIComponent(dryRunTrigger.subscriptionId)}/test`,
        {
          method: 'POST',
          body: JSON.stringify({
            dryRun: true,
            payload: parsedPayload,
            event: {
              type: dryRunTrigger.event,
              source: dryRunTrigger.source,
              data: parsedPayload } }) },
      );
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setDryRunResult(response);
    } catch (err) {
      if (!isCurrentProject(requestProjectId, requestEpoch)) {
        return;
      }
      setDryRunError(readApiError(err, t('workflow.triggers.errors.dryRun', undefined, 'Could not run test event.'), t));
    } finally {
      if (isCurrentProject(requestProjectId, requestEpoch)) {
        setDryRunLoading(false);
      }
    }
  };

  const formatTs = (value?: number) => {
    if (!value) {
      return '—';
    }
    return formatDate(new Date(value).toISOString(), { dateStyle: 'short', timeStyle: 'short' });
  };

  const derivedPermissions = derivePermissions(workflowRefInput.trim(), sourceInput, eventInput, t);

  const eventsTab = (
    <div className={styles.tabBody}>
      <p className={styles.pauseNote}>
        {t(
          'workflow.triggers.events.pauseNote',
          undefined,
          'Missed events while paused are skipped; replay individually if needed.',
        )}
      </p>

      {triggersError && (
        <div className={styles.notice}>
          <UIAlert
            variant="error"
            showIcon
            message={triggersError}
            action={
              <UIButton size="small" onClick={() => void retryResource('triggers')}>
                {t('workflow.triggers.actions.retry', undefined, 'Retry')}
              </UIButton>
            }
          />
        </div>
      )}

      {connectionsError && (
        <div className={styles.notice}>
          <UIAlert
            variant="error"
            showIcon
            message={connectionsError}
            action={
              <UIButton size="small" onClick={() => void retryResource('connections')}>
                {t('workflow.triggers.actions.retry', undefined, 'Retry')}
              </UIButton>
            }
          />
        </div>
      )}

      {loadingByResource.triggers ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UISkeleton active lines={3} />
          </div>
        </div>
      ) : triggers.length === 0 ? (
        triggersError ? null : (
        <>
          <div className={styles.emptyIntro}>
            <UIEmptyState
              icon={<UIIcon name="zap" size="xl" />}
              title={t('workflow.triggers.events.emptyTitle', undefined, 'No triggers yet')}
              description={t(
                'workflow.triggers.events.emptyDescription',
                undefined,
                'Pick a starter recipe below to launch your first event-driven workflow in one click.',
              )}
            />
          </div>
          <section
            className={styles.recipeSection}
            aria-label={t('workflow.triggers.recipes.heading', undefined, 'Starter recipes')}
          >
            <h2 className={styles.sectionHeading}>
              {t('workflow.triggers.recipes.heading', undefined, 'Starter recipes')}
            </h2>
            <div className={styles.recipeGrid}>
              {STARTER_RECIPES.map((recipe) => (
                <UICard
                  key={recipe.id}
                  hoverable
                  size="sm"
                  role="button"
                  tabIndex={0}
                  className={styles.recipeCard}
                  onClick={() => openCreateDrawer(recipe)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      openCreateDrawer(recipe);
                    }
                  }}
                >
                  <span className={styles.recipeTitle}>{t(recipe.titleKey, undefined, recipe.titleFallback)}</span>
                  <span className={styles.recipeDesc}>{t(recipe.descKey, undefined, recipe.descFallback)}</span>
                  <span className={styles.recipeMeta}>
                    {recipeSourceLabel(recipe, t)}
                  </span>
                </UICard>
              ))}
            </div>
          </section>
        </>
        )
      ) : (
        <div className={styles.panel}>
          <ul className={styles.list}>
            {triggers.map((trigger) => {
              const status = triggerStatusDisplay(trigger, t);
              const isBusy = busyId === trigger.subscriptionId;
              const needsReview = Boolean(trigger.schemaReviewRequired || trigger.permissionsUpdated);
              const unavailablePluginId = trigger.sourcePluginId || extractPluginIdFromSource(trigger.source);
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
                    {trigger.sourceUnavailable ? (
                      <>
                        {unavailablePluginId ? (
                          <Link
                            to={marketplacePluginUrl(unavailablePluginId)}
                            className={styles.sourceUnavailableLink}
                          >
                            {t('workflow.triggers.actions.reinstallPlugin', undefined, 'Open in Marketplace')}
                          </Link>
                        ) : (
                          <Link to="/marketplace" className={styles.sourceUnavailableLink}>
                            {t('workflow.triggers.actions.reinstallPlugin', undefined, 'Open in Marketplace')}
                          </Link>
                        )}
                        <UIButton
                          size="small"
                          disabled={isBusy}
                          onClick={() => setRemoveTarget(trigger)}
                        >
                          {t('workflow.triggers.actions.removeTrigger', undefined, 'Remove trigger')}
                        </UIButton>
                      </>
                    ) : (
                      <>
                        {needsReview && (
                          <UIButton
                            size="small"
                            variant="primary"
                            onClick={() => openReviewDrawer(trigger)}
                          >
                            {t('workflow.triggers.actions.review', undefined, 'Review')}
                          </UIButton>
                        )}
                        <UIButton
                          size="small"
                          icon={<UIIcon name="flask" size="sm" />}
                          onClick={() => openDryRun(trigger)}
                        >
                          {t('workflow.triggers.actions.testEvent', undefined, 'Test event')}
                        </UIButton>
                        <UIButton
                          size="small"
                          disabled={isBusy}
                          icon={<UIIcon name={trigger.enabled ? 'pause' : 'play'} size="sm" />}
                          onClick={() => void handleToggleTrigger(trigger)}
                        >
                          {trigger.enabled
                            ? t('workflow.triggers.actions.pause', undefined, 'Pause')
                            : t('workflow.triggers.actions.resume', undefined, 'Resume')}
                        </UIButton>
                        <UIButton size="small" variant="text" onClick={() => openEditDrawer(trigger)}>
                          {t('workflow.triggers.actions.edit', undefined, 'Edit')}
                        </UIButton>
                      </>
                    )}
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
      {cronsError && (
        <div className={styles.notice}>
          <UIAlert
            variant="error"
            showIcon
            message={cronsError}
            action={
              <UIButton size="small" onClick={() => void cronsQuery.refetch()}>
                {t('workflow.triggers.actions.retry', undefined, 'Retry')}
              </UIButton>
            }
          />
        </div>
      )}

      {cronsQuery.isLoading ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UISkeleton active lines={3} />
          </div>
        </div>
      ) : crons.length === 0 ? (
        cronsError ? null : (
          <div className={styles.panel}>
            <div className={styles.emptyWrap}>
              <UIEmptyState
                title={t('workflow.triggers.schedules.emptyTitle', undefined, 'No schedules yet')}
                description={t(
                  'workflow.triggers.schedules.emptyDescription',
                  undefined,
                  'Project schedules will appear here automatically once registered.',
                )}
              />
            </div>
          </div>
        )
      ) : (
        <div className={styles.panel}>
          <ul className={styles.list}>
            {crons.map((cron) => {
              const lastStatus = cron.lastRun?.status?.toLowerCase();
              const lastFailed = lastStatus === 'failed' || lastStatus === 'dlq';
              const statusTone = !cron.enabled
                ? 'default'
                : lastFailed
                  ? 'error'
                  : 'success';
              const statusLabel = !cron.enabled
                ? t('workflow.triggers.status.paused', undefined, 'Paused')
                : lastFailed
                  ? t('workflow.triggers.schedules.lastRunFailed', undefined, 'Last run failed')
                  : t('workflow.triggers.status.active', undefined, 'Active');
              const tz = cron.timezone || 'UTC';
              const targetRaw = 'workflow' in cron.target ? cron.target.workflow : cron.target.handler;
              const identity = presentWorkflowIdentity({ name: cron.id, id: targetRaw });
              const lastStatusLabel = lastStatus ? translateWorkflowStatus(lastStatus, t) : null;
              return (
                <li key={cron.id} className={styles.row}>
                  <div className={styles.rowMain}>
                    <div className={styles.rowTitleLine}>
                      <span className={styles.rowName}>{identity.title}</span>
                      <UIStatusMark tone={statusTone} label={statusLabel} />
                      {identity.sourceBadge && <UITag variant="neutral">{identity.sourceBadge}</UITag>}
                    </div>
                    <div className={styles.rowMeta}>
                      <span>{describeSchedule(cron.schedule, t)}</span>
                      <span className={styles.mono}>{cron.schedule} {tz}</span>
                      {cron.lastRun && lastStatusLabel ? (
                        <Link
                          to={`/p/workflows/runs/${encodeURIComponent(cron.lastRun.id)}`}
                          className={lastFailed ? styles.lastRunFailed : styles.scheduleLink}
                        >
                          {t(
                            'workflow.triggers.schedules.lastRun',
                            { status: lastStatusLabel },
                            `Last: ${lastStatusLabel}`,
                          )}
                        </Link>
                      ) : (
                        <span>{t('workflow.triggers.schedules.noRunYet', undefined, 'No run yet')}</span>
                      )}
                    </div>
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
      {proposalsError && (
        <div className={styles.notice}>
          <UIAlert
            variant="error"
            showIcon
            message={proposalsError}
            action={
              <UIButton size="small" onClick={() => void retryResource('proposals')}>
                {t('workflow.triggers.actions.retry', undefined, 'Retry')}
              </UIButton>
            }
          />
        </div>
      )}

      {loadingByResource.proposals ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UISkeleton active lines={3} />
          </div>
        </div>
      ) : proposals.length === 0 ? (
        proposalsError ? null : (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UIEmptyState
              icon={<UIIcon name="sparkles" size="xl" />}
              title={t('workflow.triggers.proposals.emptyTitle', undefined, 'No pending proposals')}
              description={t(
                'workflow.triggers.proposals.emptyDescription',
                undefined,
                'When an agent proposes a new trigger, it will appear here for your approval.',
              )}
            />
          </div>
        </div>
        )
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
                  <span className={styles.projectBadge}>
                    {t('workflow.triggers.projectBadge', { project: projectDisplayName }, `Project: ${projectDisplayName}`)}
                  </span>
                </div>
                <p className={styles.proposalReason}>{proposal.reason}</p>
                <div className={styles.rowMeta}>
                  <span>{proposal.source}</span>
                  <span>→ {proposal.workflowRef}</span>
                </div>
                {permissions.length > 0 && (
                  <div className={styles.permissionRow}>
                    <span className={styles.permissionLabel}>
                      {t('workflow.triggers.proposals.permissionsLabel', undefined, 'Permissions:')}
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
                    {t('workflow.triggers.proposals.approve', undefined, 'Approve & enable')}
                  </UIButton>
                  <UIButton
                    disabled={isBusy}
                    onClick={() => void handleProposalDecision(proposal, 'reject')}
                  >
                    {t('workflow.triggers.proposals.reject', undefined, 'Reject')}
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
      {deliveriesError && (
        <div className={styles.notice}>
          <UIAlert
            variant="error"
            showIcon
            message={deliveriesError}
            action={
              <UIButton size="small" onClick={() => void retryResource('deliveries')}>
                {t('workflow.triggers.actions.retry', undefined, 'Retry')}
              </UIButton>
            }
          />
        </div>
      )}

      {loadingByResource.deliveries ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UISkeleton active lines={3} />
          </div>
        </div>
      ) : deliveries.length === 0 ? (
        deliveriesError ? null : (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UIEmptyState
              title={t('workflow.triggers.deliveries.emptyTitle', undefined, 'No deliveries yet')}
              description={t(
                'workflow.triggers.deliveries.emptyDescription',
                undefined,
                'Delivered, filtered, and skipped trigger events will appear here.',
              )}
            />
          </div>
        </div>
        )
      ) : (
        <div className={styles.panel}>
          <ul className={styles.list}>
            {deliveries.map((delivery) => {
              const info = formatDeliveryReason(delivery, t);
              const isBusy = busyId === delivery.deliveryId;
              const matchedTrigger = triggers.find((item) => item.subscriptionId === delivery.subscriptionId);
              const rawCode = delivery.reason ?? delivery.lastError;
              return (
                <li key={delivery.deliveryId} className={styles.row}>
                  <div className={styles.rowMain}>
                    <div className={styles.rowTitleLine}>
                      <UITag variant={info.variant}>{info.label}</UITag>
                      <span className={styles.rowName}>{info.reason}</span>
                    </div>
                    <div className={styles.rowMeta}>
                      <span>{formatTs(delivery.createdAt)}</span>
                      {matchedTrigger?.name && <span>{matchedTrigger.name}</span>}
                      {delivery.runId && (
                        <Link to={`/p/workflows/runs/${encodeURIComponent(delivery.runId)}`} className={styles.scheduleLink}>
                          {t('workflow.triggers.deliveries.viewRun', undefined, 'View run')}
                        </Link>
                      )}
                    </div>
                    <UIAccordion
                      className={styles.deliveryDetails}
                      ghost
                      bordered={false}
                      size="small"
                      items={[
                        {
                          key: 'details',
                          label: t('workflow.triggers.delivery.details', undefined, 'Details'),
                          children: (
                            <div className={styles.deliveryDetailsBody}>
                              {rawCode && (
                                <span className={styles.mono}>
                                  {t('workflow.triggers.delivery.detailCode', undefined, 'Reason code')}: {rawCode}
                                </span>
                              )}
                              <span className={styles.mono}>
                                {t('workflow.triggers.delivery.detailSubscription', undefined, 'Trigger ID')}: {delivery.subscriptionId}
                              </span>
                              <span className={styles.mono}>
                                {t('workflow.triggers.delivery.detailEventId', undefined, 'Event ID')}: {delivery.eventId}
                              </span>
                              <span className={styles.mono}>
                                {t('workflow.triggers.delivery.detailDeliveryId', undefined, 'Delivery ID')}: {delivery.deliveryId}
                              </span>
                            </div>
                          ),
                        },
                      ]}
                    />
                  </div>
                  <div className={styles.rowActions}>
                    <UIButton
                      size="small"
                      loading={isBusy}
                      icon={<UIIcon name="rotate-ccw" size="sm" />}
                      onClick={() => setReplayTarget(delivery)}
                    >
                      {t('workflow.triggers.actions.replay', undefined, 'Replay')}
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
    ? t('workflow.triggers.tabs.proposalsCount', { count: proposals.length }, `Proposals (${proposals.length})`)
    : t('workflow.triggers.tabs.proposals', undefined, 'Proposals');

  return (
    <UIPage>
      <div className={styles.pageHeader}>
        <UIPageHeader
          title={t('workflow.triggers.page.title', undefined, 'Triggers')}
          description={t(
            'workflow.triggers.page.description',
            undefined,
            'Event triggers, schedules, proposed automations, and recent deliveries.',
          )}
          actions={
            <div className={styles.headerActions}>
              <UIButton
                aria-label={t('workflow.triggers.actions.refresh', undefined, 'Refresh')}
                icon={<UIIcon name="refresh" size="sm" />}
                onClick={() => {
                  void loadAll();
                  void cronsQuery.refetch();
                }}
              />
              <UIButton variant="primary" icon={<UIIcon name="plus" size="base" />} onClick={() => openCreateDrawer()}>
                {t('workflow.triggers.actions.newTrigger', undefined, 'New trigger')}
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
            { key: 'events', label: t('workflow.triggers.tabs.events', undefined, 'Events'), children: eventsTab },
            { key: 'schedules', label: t('workflow.triggers.tabs.schedules', undefined, 'Schedules'), children: schedulesTab },
            { key: 'proposals', label: proposalsLabel, children: proposalsTab },
            { key: 'deliveries', label: t('workflow.triggers.tabs.deliveries', undefined, 'Deliveries'), children: deliveriesTab },
          ]}
        />
      </div>

      <UIDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={
          editingId
            ? t('workflow.triggers.drawer.editTitle', undefined, 'Edit trigger')
            : t('workflow.triggers.drawer.createTitle', undefined, 'Create trigger')
        }
        width={480}
        className={styles.opaqueDrawer}
        styles={OPAQUE_DRAWER_STYLES}
        mobileBottomSheet
        footer={
          <div className={styles.drawerFooter}>
            <UIButton onClick={() => setDrawerOpen(false)}>
              {t('workflow.triggers.actions.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton variant="primary" htmlType="submit" form="trigger-editor-form" loading={saving}>
              {t('workflow.triggers.drawer.submit', undefined, 'Enable trigger')}
            </UIButton>
          </div>
        }
      >
        <form id="trigger-editor-form" className={styles.formStack} onSubmit={(event) => void handleSaveTrigger(event)}>
          <div className={styles.projectBadgeLine}>
            <span className={styles.projectBadge}>
              {t('workflow.triggers.projectBadge', { project: projectDisplayName }, `Project: ${projectDisplayName}`)}
            </span>
          </div>

          {drawerError && <UIAlert variant="error" showIcon message={drawerError} />}

          {connectionsError && !sourceInput.startsWith('plugin:') && (
            <UIAlert
              variant="error"
              showIcon
              message={connectionsError}
              action={
                <UIButton size="small" onClick={() => void retryResource('connections')}>
                  {t('workflow.triggers.actions.retry', undefined, 'Retry')}
                </UIButton>
              }
            />
          )}

          {sourceInput.startsWith('plugin:') ? (
            <p className={styles.pluginSourceNote}>
              {t(
                'workflow.triggers.picker.pluginSourceNote',
                undefined,
                'Plugin domain event — no webhook connection required.',
              )}
            </p>
          ) : missingProvider ? (
            <UIAlert
              variant="warning"
              showIcon
              message={
                <span>
                  {t(
                    'workflow.triggers.connections.missingProvider',
                    { provider: missingProvider },
                    `No ${missingProvider} connection found yet.`,
                  )}{' '}
                  <Link to="/admin/platform/connections" className={styles.scheduleLink}>
                    {t('workflow.triggers.connections.configureLink', undefined, 'Configure connections →')}
                  </Link>
                </span>
              }
            />
          ) : !connectionsError && usableConnections.length === 0 ? (
            <UIAlert
              variant="info"
              showIcon
              message={
                <span>
                  {t(
                    'workflow.triggers.connections.emptyHint',
                    undefined,
                    'No external connections configured yet.',
                  )}{' '}
                  <Link to="/admin/platform/connections" className={styles.scheduleLink}>
                    {t('workflow.triggers.connections.configureLink', undefined, 'Configure connections →')}
                  </Link>
                </span>
              }
            />
          ) : null}

          <UIField label={t('workflow.triggers.fields.name', undefined, 'Name')} htmlFor="trigger-name-input">
            <UIInput
              id="trigger-name-input"
              value={nameInput}
              placeholder={t('workflow.triggers.fields.namePlaceholder', undefined, 'e.g. CI auto-fix')}
              onChange={setNameInput}
            />
          </UIField>

          <UIField label={t('workflow.triggers.fields.source', undefined, 'Source')} htmlFor="trigger-source-select" required>
            <UISelect
              id="trigger-source-select"
              fullWidth
              value={sourceInput}
              options={sourceOptions}
              onChange={(value) => {
                const next = String(value);
                setSourceInput(next);
                setMissingProvider(null);
                const nextCatalog = groupCatalogEvents(eventCatalog.filter((entry) => entry.source === next));
                const firstEvent = nextCatalog.primary[0] ?? nextCatalog.detailed[0];
                if (firstEvent) {
                  applyCatalogEventSelection(firstEvent);
                } else {
                  setEventInput(next.startsWith('plugin:') ? '' : defaultEventForSource(next, usableConnections));
                }
              }}
            />
          </UIField>

          {catalogEventsForSource.length > 0 && (
            <div className={styles.eventPicker} role="listbox" aria-label={t('workflow.triggers.fields.eventName', undefined, 'Event name')}>
              {groupedCatalogEvents.primary.length > 0 && (
                <>
                  <div className={styles.eventPickerGroupLabel}>
                    {t('workflow.triggers.picker.primaryEvents', undefined, 'Primary events')}
                  </div>
                  {groupedCatalogEvents.primary.map((entry) => {
                    const selected = entry.event === eventInput;
                    return (
                      <UIButton
                        key={`${entry.source}:${entry.event}`}
                        variant="text"
                        htmlType="button"
                        role="option"
                        aria-selected={selected}
                        className={`${styles.eventOption} ${selected ? styles.eventOptionSelected : ''}`}
                        onClick={() => applyCatalogEventSelection(entry)}
                      >
                        <span className={styles.eventOptionHeader}>
                          <span className={styles.eventOptionTitle}>{entry.title || entry.event}</span>
                          {entry.version !== undefined && (
                            <UITag variant="neutral">
                              {t('workflow.triggers.picker.versionLabel', { version: String(entry.version) }, `v${entry.version}`)}
                            </UITag>
                          )}
                        </span>
                        {entry.description && <span className={styles.eventOptionDesc}>{entry.description}</span>}
                      </UIButton>
                    );
                  })}
                </>
              )}
              {groupedCatalogEvents.detailed.length > 0 && (
                <>
                  <div className={styles.eventPickerDivider}>
                    {t('workflow.triggers.picker.detailedEvents', undefined, 'Detailed events')}
                  </div>
                  {groupedCatalogEvents.detailed.map((entry) => {
                    const selected = entry.event === eventInput;
                    return (
                      <UIButton
                        key={`${entry.source}:${entry.event}`}
                        variant="text"
                        htmlType="button"
                        role="option"
                        aria-selected={selected}
                        className={`${styles.eventOption} ${selected ? styles.eventOptionSelected : ''}`}
                        onClick={() => applyCatalogEventSelection(entry)}
                      >
                        <span className={styles.eventOptionHeader}>
                          <span className={styles.eventOptionTitle}>{entry.title || entry.event}</span>
                          {entry.version !== undefined && (
                            <UITag variant="neutral">
                              {t('workflow.triggers.picker.versionLabel', { version: String(entry.version) }, `v${entry.version}`)}
                            </UITag>
                          )}
                        </span>
                        {entry.description && <span className={styles.eventOptionDesc}>{entry.description}</span>}
                      </UIButton>
                    );
                  })}
                </>
              )}
            </div>
          )}

          <UIField label={t('workflow.triggers.fields.eventName', undefined, 'Event name')} htmlFor="trigger-event-input" required>
            <UIInput
              id="trigger-event-input"
              value={eventInput}
              placeholder="workflow_run.completed"
              onChange={setEventInput}
            />
          </UIField>

          <UIField label={t('workflow.triggers.fields.targetWorkflow', undefined, 'Target workflow')} htmlFor="trigger-workflow-input" required>
            <UIInput
              id="trigger-workflow-input"
              value={workflowRefInput}
              placeholder="ci-failure-auto-fix"
              onChange={setWorkflowRefInput}
            />
          </UIField>

          <TriggerConditionField
            t={t}
            filterInput={filterInput}
            onChange={setFilterInput}
          />

          {(Object.keys(inputMapState).length > 0 || (selectedCatalogEvent?.schema?.required?.length ?? 0) > 0) && (() => {
            const summary = computeAutoMapSummary(inputMapState, selectedCatalogEvent?.schema);
            const showEditor = mappingExpanded || summary.missingRequired.length > 0;
            const entries = Object.entries(inputMapState);
            return (
              <div className={styles.autoMapBox}>
                <div className={styles.autoMapHeader}>
                  <div className={styles.autoMapTitleGroup}>
                    <span className={styles.autoMapHeading}>
                      {t('workflow.triggers.autoMap.heading', undefined, 'Auto-mapped inputs')}
                    </span>
                    <span className={styles.autoMapSummary}>
                      {t(
                        'workflow.triggers.autoMap.summary',
                        { mapped: summary.mappedCount, total: summary.totalCount },
                        `${summary.mappedCount} of ${summary.totalCount} inputs mapped automatically`,
                      )}
                    </span>
                  </div>
                  <UIButton
                    size="small"
                    variant="text"
                    onClick={() => setMappingExpanded((prev) => !prev)}
                  >
                    {showEditor
                      ? t('workflow.triggers.autoMap.done', undefined, 'Done')
                      : t('workflow.triggers.autoMap.edit', undefined, 'Edit')}
                  </UIButton>
                </div>

                {summary.missingRequired.length > 0 && (
                  <UIAlert
                    variant="warning"
                    showIcon
                    message={t(
                      'workflow.triggers.autoMap.missingRequired',
                      { fields: summary.missingRequired.join(', ') },
                      `Required field needs mapping: ${summary.missingRequired.join(', ')}`,
                    )}
                  />
                )}

                {!showEditor && entries.length > 0 && (
                  <div className={styles.pillList}>
                    {entries.map(([key, value]) => (
                      <UITag key={key} variant="neutral">
                        {formatInputPillLabel(key, value, eventInput, sourceInput, locale, selectedCatalogEvent?.title)}
                      </UITag>
                    ))}
                  </div>
                )}

                {showEditor && (
                  <div className={styles.mappingEditor}>
                    {Array.from(
                      new Set([...Object.keys(inputMapState), ...(selectedCatalogEvent?.schema?.required ?? [])]),
                    ).map((key) => (
                      <div key={key} className={styles.mappingRow}>
                        <div className={styles.mappingLabelLine}>
                          <span>{humanizeFieldName(key, locale)}</span>
                          <span className={styles.mono}>{key}</span>
                        </div>
                        <UIInput
                          aria-label={key}
                          value={inputMapState[key] ?? ''}
                          placeholder={`{{event.data.${key}}}`}
                          onChange={(val) =>
                            setInputMapState((prev) => ({
                              ...prev,
                              [key]: val,
                            }))
                          }
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}

          <UICard
            size="sm"
            title={t('workflow.triggers.drawer.permissionsRequired', undefined, 'Permissions required')}
          >
            <ul className={styles.bulletList}>
              {derivedPermissions.map((perm) => (
                <li key={perm}>
                  <UIIcon name="check" size="sm" className={styles.bulletIcon} />
                  <span>{perm}</span>
                </li>
              ))}
            </ul>
          </UICard>
        </form>
      </UIDrawer>

      <UIDrawer
        open={Boolean(dryRunTrigger)}
        onClose={() => setDryRunTrigger(null)}
        title={t('workflow.triggers.dryRun.title', undefined, 'Test event (Dry run)')}
        width={480}
        className={styles.opaqueDrawer}
        styles={OPAQUE_DRAWER_STYLES}
        mobileBottomSheet
      >
        {(() => {
          const dryRunCatalog = dryRunTrigger
            ? eventCatalog.find((entry) => entry.source === dryRunTrigger.source && entry.event === dryRunTrigger.event) ??
              eventCatalog.find((entry) => entry.event === dryRunTrigger.event)
            : null;
          const variants = dryRunCatalog?.sampleVariants ?? [];
          return (
            <div className={styles.formStack}>
              <div className={styles.projectBadgeLine}>
                <span className={styles.projectBadge}>
                  {t('workflow.triggers.projectBadge', { project: projectDisplayName }, `Project: ${projectDisplayName}`)}
                </span>
              </div>

              {variants.length > 0 ? (
                <UIField label={t('workflow.triggers.dryRun.sampleVariants', undefined, 'Sample payload variant')}>
                  <UISegmented
                    value={selectedVariantId ?? variants[0]!.id}
                    options={variants.map((variant) => ({
                      label: variant.label,
                      value: variant.id,
                    }))}
                    onChange={(next) => {
                      const chosen = variants.find((variant) => variant.id === String(next));
                      if (chosen) {
                        setSelectedVariantId(chosen.id);
                        setSampleJson(JSON.stringify(chosen.payload, null, 2));
                      }
                    }}
                  />
                </UIField>
              ) : (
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
              )}

              <UIField label={t('workflow.triggers.dryRun.samplePayload', undefined, 'Sample payload (JSON)')}>
                <UIInputTextArea
                  className={styles.monoTextArea}
                  rows={7}
                  value={sampleJson}
                  onChange={(e) => setSampleJson(e.target.value)}
                />
              </UIField>

              {dryRunError && <UIAlert variant="error" showIcon message={dryRunError} />}

              <div className={styles.dryRunActionRow}>
                <UIButton variant="primary" loading={dryRunLoading} onClick={() => void handleRunDryRun()}>
                  {t('workflow.triggers.dryRun.sendButton', undefined, 'Send test event')}
                </UIButton>
                <span className={styles.dryRunTrustCue}>
                  {t('workflow.triggers.dryRun.trustCue', undefined, "Dry run — won't start a workflow")}
                </span>
              </div>

              {dryRunResult && (
                <div className={styles.dryRunResult} data-testid="dry-run-result">
                  <ul className={styles.verdictList}>
                    <li className={styles.verdictItem}>
                      <UITag variant={dryRunResult.matched ? 'success' : 'default'}>
                        {dryRunResult.matched
                          ? t('workflow.triggers.dryRun.matched', undefined, 'Matched')
                          : t('workflow.triggers.dryRun.ignored', undefined, 'Ignored')}
                      </UITag>
                      <span>
                        {dryRunResult.matched
                          ? t('workflow.triggers.dryRun.verdictMatched', undefined, 'Matches filter')
                          : t('workflow.triggers.dryRun.verdictFiltered', undefined, 'Filtered out')}
                      </span>
                    </li>
                    <li className={styles.verdictItem}>
                      <span>
                        {dryRunResult.matched
                          ? t(
                              'workflow.triggers.dryRun.inputsSummary',
                              { count: Object.keys(dryRunResult.inputs ?? {}).length },
                              `${Object.keys(dryRunResult.inputs ?? {}).length} mapped inputs ready`,
                            )
                          : t('workflow.triggers.dryRun.verdictFiltered', undefined, 'Filtered out')}
                      </span>
                    </li>
                    <li className={styles.verdictItem}>
                      <span>
                        {t(
                          'workflow.triggers.dryRun.nextStepZero',
                          undefined,
                          '0 runs created. No workflow run was created.',
                        )}
                      </span>
                    </li>
                  </ul>
                  {dryRunResult.matched && Object.keys(dryRunResult.inputs ?? {}).length > 0 && (
                    <UICard
                      size="sm"
                      title={t('workflow.triggers.dryRun.resolvedInputs', undefined, 'Resolved inputs')}
                    >
                      <UIKeyValueList
                        columns={1}
                        layout="horizontal"
                        items={Object.entries(dryRunResult.inputs).map(([key, value]) => ({
                          key,
                          label: key,
                          value: typeof value === 'string' ? value : JSON.stringify(value),
                          mono: true,
                        }))}
                      />
                    </UICard>
                  )}
                </div>
              )}
            </div>
          );
        })()}
      </UIDrawer>

      {/* Unified Needs review drawer (2 independent gates) */}
      <UIDrawer
        open={Boolean(reviewTrigger)}
        onClose={() => setReviewTrigger(null)}
        title={t('workflow.triggers.review.title', undefined, 'Needs review')}
        width={480}
        className={styles.opaqueDrawer}
        styles={OPAQUE_DRAWER_STYLES}
        mobileBottomSheet
        footer={(() => {
          if (!reviewTrigger) {
            return null;
          }
          const needsSchema = Boolean(reviewTrigger.schemaReviewRequired);
          const needsPerms = Boolean(reviewTrigger.permissionsUpdated);
          const canConfirm = (!needsSchema || schemaAck) && (!needsPerms || permissionsAck);
          return (
            <div className={styles.drawerFooter}>
              <UIButton onClick={() => setReviewTrigger(null)}>
                {t('workflow.triggers.actions.cancel', undefined, 'Cancel')}
              </UIButton>
              <UIButton
                variant="primary"
                disabled={!canConfirm}
                loading={reviewSubmitting}
                onClick={() => void handleConfirmReview()}
              >
                {t('workflow.triggers.review.confirm', undefined, 'Confirm & resume')}
              </UIButton>
            </div>
          );
        })()}
      >
        {reviewTrigger && (() => {
          const schemaDiff = normalizeSchemaDiff(
            reviewTrigger.schemaDiff ?? reviewTrigger.schemaDiffSummary,
          );
          const newPermissions =
            reviewTrigger.newPermissions ??
            reviewTrigger.requestedPermissions ??
            derivePermissions(reviewTrigger.workflowRef, reviewTrigger.source, reviewTrigger.event, t);
          const projectLabel = reviewTrigger.projectName?.trim() || projectDisplayName;
          return (
            <div className={styles.formStack}>
              <div className={styles.projectBadgeLine}>
                <span className={styles.projectBadge}>
                  {t('workflow.triggers.projectBadge', { project: projectLabel }, `Project: ${projectLabel}`)}
                </span>
                <span className={styles.mono}>{reviewTrigger.name || reviewTrigger.workflowRef}</span>
              </div>
              <p className={styles.reviewNote}>
                {t(
                  'workflow.triggers.review.subtitle',
                  undefined,
                  'Acknowledge every change below before resuming this trigger.',
                )}
              </p>
              {reviewError && <UIAlert variant="error" showIcon message={reviewError} />}

              {reviewTrigger.schemaReviewRequired && (
                <section className={styles.reviewSection}>
                  <h3 className={styles.reviewSectionTitle}>
                    {t('workflow.triggers.review.schemaSection', undefined, 'Updated event fields')}
                  </h3>
                  {schemaDiff && schemaDiff.fields.length > 0 ? (
                    <ul className={styles.diffList}>
                      {schemaDiff.fields.map((item) => {
                        const changeLabel =
                          item.change === 'added'
                            ? t('workflow.triggers.review.schemaChange.added', undefined, 'Added')
                            : item.change === 'removed'
                              ? t('workflow.triggers.review.schemaChange.removed', undefined, 'Removed')
                              : t('workflow.triggers.review.schemaChange.changed', undefined, 'Changed');
                        const changeVariant =
                          item.change === 'added' ? 'success' : item.change === 'removed' ? 'error' : 'warning';
                        return (
                          <li key={`${item.change}:${item.field}`} className={styles.diffRow}>
                            <div className={styles.diffHeader}>
                              <UITag variant={changeVariant}>{changeLabel}</UITag>
                              <span className={styles.diffFieldName}>{item.field}</span>
                            </div>
                            {(item.previousType || item.nextType || item.detail) && (
                              <div className={styles.diffMeta}>
                                {item.previousType && item.nextType
                                  ? `${item.previousType} → ${item.nextType}`
                                  : item.detail || item.nextType || item.previousType}
                              </div>
                            )}
                            {item.change !== 'removed' && (
                              <UIInput
                                aria-label={`${t('workflow.triggers.review.mappingLabel', undefined, 'Mapping')} ${item.field}`}
                                value={reviewInputMap[item.field] ?? `{{event.data.${item.field}}}`}
                                onChange={(val) =>
                                  setReviewInputMap((prev) => ({
                                    ...prev,
                                    [item.field]: val,
                                  }))
                                }
                              />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className={styles.reviewNote}>
                      {t(
                        'workflow.triggers.review.schemaEmpty',
                        undefined,
                        'The event contract changed. Review mappings below before resuming.',
                      )}
                    </p>
                  )}
                  <div className={styles.reviewAck}>
                    <UICheckbox checked={schemaAck} onChange={setSchemaAck}>
                      {t(
                        'workflow.triggers.review.schemaAck',
                        undefined,
                        'I reviewed the updated event fields and mappings',
                      )}
                    </UICheckbox>
                  </div>
                </section>
              )}

              {reviewTrigger.permissionsUpdated && (
                <section className={styles.reviewSection}>
                  <h3 className={styles.reviewSectionTitle}>
                    {t('workflow.triggers.review.permissionsSection', undefined, 'New workflow permissions')}
                  </h3>
                  <ul className={styles.diffList}>
                    {newPermissions.map((perm) => (
                      <li key={perm} className={styles.diffRow}>
                        <span className={styles.diffMeta}>{perm}</span>
                      </li>
                    ))}
                  </ul>
                  <div className={styles.reviewAck}>
                    <UICheckbox checked={permissionsAck} onChange={setPermissionsAck}>
                      {t(
                        'workflow.triggers.review.permissionsAck',
                        undefined,
                        'I approve the updated workflow permissions',
                      )}
                    </UICheckbox>
                  </div>
                </section>
              )}
            </div>
          );
        })()}
      </UIDrawer>

      {/* Sibling-safe Replay confirmation modal */}
      <UIConfirmModal
        open={Boolean(replayTarget)}
        title={(() => {
          const targetTrigger = replayTarget
            ? triggers.find((item) => item.subscriptionId === replayTarget.subscriptionId)
            : undefined;
          const label = targetTrigger?.name || replayTarget?.subscriptionId || '';
          return t('workflow.triggers.replay.title', { name: label }, `Replay only ${label}`);
        })()}
        description={
          <div className={styles.modalMeta}>
            <span className={styles.projectBadge}>
              {t('workflow.triggers.projectBadge', { project: projectDisplayName }, `Project: ${projectDisplayName}`)}
            </span>
            <span>
              {t(
                'workflow.triggers.replay.body',
                undefined,
                'Other subscriptions for this event will not run again.',
              )}
            </span>
          </div>
        }
        confirmLabel={t('workflow.triggers.replay.confirm', undefined, 'Replay this trigger')}
        cancelLabel={t('workflow.triggers.actions.cancel', undefined, 'Cancel')}
        loading={replaySubmitting}
        onCancel={() => {
          if (!replaySubmitting) {
            setReplayTarget(null);
          }
        }}
        onConfirm={() => {
          if (replayTarget) {
            void handleReplayDelivery(replayTarget);
          }
        }}
      />

      {/* Source unavailable: Remove trigger confirmation modal */}
      <UIConfirmModal
        open={Boolean(removeTarget)}
        title={t(
          'workflow.triggers.remove.title',
          { name: removeTarget?.name || removeTarget?.workflowRef || '' },
          `Remove trigger “${removeTarget?.name || removeTarget?.workflowRef || ''}”?`,
        )}
        description={
          <div className={styles.modalMeta}>
            <span className={styles.projectBadge}>
              {t('workflow.triggers.projectBadge', { project: projectDisplayName }, `Project: ${projectDisplayName}`)}
            </span>
            <span>
              {t(
                'workflow.triggers.remove.body',
                undefined,
                'Past delivery and run history will remain readable. This trigger will stop listening for events.',
              )}
            </span>
          </div>
        }
        confirmLabel={t('workflow.triggers.remove.confirm', undefined, 'Remove trigger')}
        cancelLabel={t('workflow.triggers.actions.cancel', undefined, 'Cancel')}
        danger
        loading={removeSubmitting}
        onCancel={() => {
          if (!removeSubmitting) {
            setRemoveTarget(null);
          }
        }}
        onConfirm={() => {
          if (removeTarget) {
            void handleRemoveTrigger(removeTarget);
          }
        }}
      />
    </UIPage>
  );
}

function TriggerConditionField({
  t,
  filterInput,
  onChange,
}: {
  t: TranslateFn;
  filterInput: string;
  onChange: (next: string) => void;
}) {
  const [jsonMode, setJsonMode] = React.useState(false);
  const parsedRows = React.useMemo(() => parseJsonConditions(filterInput), [filterInput]);
  const [rows, setRows] = React.useState<Array<{ field: string; value: string }>>(
    () => parsedRows ?? [],
  );

  React.useEffect(() => {
    if (parsedRows !== null) {
      setRows(parsedRows);
    }
  }, [filterInput, parsedRows]);

  const effectiveJsonMode = jsonMode || parsedRows === null;

  const updateRows = (nextRows: Array<{ field: string; value: string }>) => {
    setRows(nextRows);
    onChange(serializeConditions(nextRows));
  };

  return (
    <div>
      <div className={styles.conditionToggle}>
        <label className="typo-label" htmlFor="trigger-filter-input">
          {t('workflow.triggers.conditions.label', undefined, 'Conditions (optional)')}
        </label>
        {parsedRows !== null && (
          <UIButton size="small" variant="text" onClick={() => setJsonMode((prev) => !prev)}>
            {effectiveJsonMode
              ? t('workflow.triggers.conditions.simpleBuilder', undefined, 'Simple builder')
              : 'JSON'}
          </UIButton>
        )}
      </div>
      {effectiveJsonMode ? (
        <UIInputTextArea
          id="trigger-filter-input"
          className={styles.monoTextArea}
          rows={3}
          placeholder='{"conclusion": "failure"}'
          value={filterInput}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <div className={styles.conditionBuilder}>
          {rows.map((row, idx) => (
            <div key={idx} className={styles.conditionRow}>
              <UIInput
                aria-label={t('workflow.triggers.conditions.fieldAria', undefined, 'Event field')}
                placeholder={t('workflow.triggers.conditions.fieldPlaceholder', undefined, 'Field (e.g. conclusion)')}
                value={row.field}
                onChange={(val) => updateRows(rows.map((r, i) => (i === idx ? { ...r, field: val } : r)))}
              />
              <UIInput
                aria-label={t('workflow.triggers.conditions.valueAria', undefined, 'Value')}
                placeholder={t('workflow.triggers.conditions.valuePlaceholder', undefined, 'Value (e.g. failure)')}
                value={row.value}
                onChange={(val) => updateRows(rows.map((r, i) => (i === idx ? { ...r, value: val } : r)))}
              />
              <UIButton
                size="small"
                variant="text"
                aria-label={t('workflow.triggers.conditions.removeAria', undefined, 'Remove condition')}
                onClick={() => updateRows(rows.filter((_, i) => i !== idx))}
              >
                ×
              </UIButton>
            </div>
          ))}
          <div>
            <UIButton
              size="small"
              icon={<UIIcon name="plus" size="xs" />}
              onClick={() => updateRows([...rows, { field: '', value: '' }])}
            >
              {t('workflow.triggers.conditions.add', undefined, 'Add condition')}
            </UIButton>
          </div>
        </div>
      )}
    </div>
  );
}
