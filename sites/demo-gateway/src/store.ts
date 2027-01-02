/**
 * Deterministic in-memory DemoScenarioStore and bounded LRU DemoSessionManager
 * for S-412 interactive zero-install demos.
 *
 * Strictly synthetic fixtures only: `kbl_pat_demo_*`, `kbl_app_demo_*`,
 * `demo@kblabs.dev`, zero real secrets, zero host filesystem paths.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { DemoErrorCode, DemoErrorDetails } from './envelope.js';

export const DEMO_PROJECT_ID = 'prj_demo_kb_labs';
export const DEMO_PROJECT_NAME = 'demo-app';
export const DEMO_TENANT_ID = 'ten_demo';
export const DEMO_USER_ID = 'usr_demo_dev';
export const DEMO_USER_EMAIL = 'demo@kblabs.dev';
export const DEMO_PLUGIN_ID = '@acme/jira-release-summary';
export const DEMO_PLUGIN_VERSION = '0.1.0';
export const DEMO_INSTALL_COMMAND = `kb marketplace install ${DEMO_PLUGIN_ID}@${DEMO_PLUGIN_VERSION}`;

export const ALLOWED_LLM_PROVIDERS = ['openai', 'anthropic'] as const;
export type AllowedLlmProvider = (typeof ALLOWED_LLM_PROVIDERS)[number];

export const ALLOWED_VECTOR_PROVIDERS = ['sqlite', 'qdrant'] as const;
export type AllowedVectorProvider = (typeof ALLOWED_VECTOR_PROVIDERS)[number];

export type AdapterSwapSlot = 'llm' | 'vectorStore';

export const CONNECTED_SERVICES = [
  'support-bot',
  'docs-search',
  'release-metrics',
] as const;
export type ConnectedServiceName = (typeof CONNECTED_SERVICES)[number];

export const PLATFORM_ALLOWED_METHODS: Record<string, ReadonlySet<string>> = {
  llm: new Set(['complete', 'stream', 'chatWithTools']),
  cache: new Set(['get', 'set', 'delete', 'clear']),
  vectorStore: new Set(['search', 'upsert', 'delete', 'count']),
  analytics: new Set(['track', 'identify', 'flush', 'getEvents', 'getStats', 'getDailyStats']),
  embeddings: new Set(['embed']),
  storage: new Set(['read', 'write', 'delete', 'list', 'exists']),
};

export const DEMO_DEFAULT_PERMISSIONS = [
  'platform:settings:read',
  'platform:settings:write',
  '@kb-labs/mind',
  '@kb-labs/review',
  'plugins:read',
  'workflows:read',
  'workflows:write',
  'projects:read',
  'logs:read',
  'analytics:read',
  'llm:use',
] as const;

export class DemoStoreError extends Error {
  constructor(
    public readonly code: DemoErrorCode,
    message: string,
    public readonly options: {
      cause?: string;
      hint?: string;
      details?: DemoErrorDetails;
    } = {},
  ) {
    super(message);
    this.name = 'DemoStoreError';
  }
}

// ── Studio V2 Registry Types (matching core/plugin-contracts/src/studio.ts) ──

export interface DemoStudioPageEntry {
  id: string;
  title: string;
  icon?: string;
  route: string;
  entry: string;
  requiredPermissions?: readonly string[];
  order?: number;
}

export interface DemoStudioMenuEntry {
  id: string;
  label: string;
  icon?: string;
  target: string;
  order?: number;
  requiredPermissions?: readonly string[];
  badge?: string;
}

export interface DemoStudioPluginEntryV2 {
  pluginId: string;
  displayName?: string;
  pluginVersion?: string;
  remoteName: string;
  remoteEntryUrl: string;
  pages: DemoStudioPageEntry[];
  menus: DemoStudioMenuEntry[];
  navigation?: { section: string };
}

export interface DemoStudioRegistryV2 {
  schema: 'kb.studio/2';
  schemaVersion: 2;
  generatedAt: string;
  rev: number;
  plugins: DemoStudioPluginEntryV2[];
}

export interface DemoRegistryEvent {
  type: 'registry.updated' | 'registry.reset';
  rev: number;
  projectId: string;
  pluginId?: string;
  ts: string;
  registry: DemoStudioRegistryV2;
}

// ── Case 1: Plugin Builder ───────────────────────────────────────────────────

export interface DemoPluginDraft {
  schema: 'kb.plugin/3';
  id: string;
  version: string;
  displayName: string;
  description: string;
  kind: 'plugin';
  scope: 'project';
  promptSummary: string;
  permissions: {
    network: { fetch: string[] };
    env: string[];
  };
  secretBoundary: {
    withheldFromPrompt: string[];
    rawPromptContainsSecret: false;
    note: string;
  };
  manifest: {
    cli: { commands: Array<{ path: string; describe: string }> };
    rest: { basePath: string; routes: Array<{ method: string; path: string }> };
    studio: { route: string; menuLabel: string };
  };
  draftedAt: string;
}

export interface DemoSharePackageSpec {
  schema: 'kb.share-package/1';
  id: string;
  version: string;
  kind: 'plugin';
  scope: 'project';
  capabilities: string[];
}

export interface DemoPluginBuilderState {
  draft: DemoPluginDraft | null;
  approved: boolean;
  approvedAt: string | null;
  shareSpec: DemoSharePackageSpec | null;
  installCommand: string | null;
}

// ── Case 2: Scoped PAT ───────────────────────────────────────────────────────

export interface DemoPatRecord {
  id: string;
  name: string;
  prefix: string;
  maskedToken: string;
  userId: string;
  tenantId: string;
  allowedProjectIds: string[] | null;
  allowedPermissions: string[] | null;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

interface InternalPatEntry {
  record: DemoPatRecord;
  tokenHash: string;
}

export interface DemoAuditEntry {
  id: string;
  ts: string;
  decision: 'allow' | 'deny' | 'info';
  action: string;
  tokenId?: string;
  tokenName?: string;
  permission?: string;
  projectId?: string;
  statusCode?: number;
  code?: DemoErrorCode;
  reason: string;
}

// ── Case 3: Gateway Platform Apps & Config Swap ──────────────────────────────

export interface DemoPlatformAppRecord {
  appId: string;
  name: string;
  tenantId: string;
  projectId: string;
  prefix: string;
  maskedToken: string;
  permissions: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

interface InternalPlatformAppEntry {
  record: DemoPlatformAppRecord;
  tokenHash: string;
}

export interface DemoConnectedServiceState {
  name: ConnectedServiceName;
  llmProvider: AllowedLlmProvider;
  vectorProvider: AllowedVectorProvider;
  analyticsProvider: 'sqlite';
  lastEndpoint: string;
  lastCallAt: string | null;
  codeDiffLines: 0;
  calls: number;
}

export interface DemoPlatformConfigSnapshot {
  schema: 'kb.platform.config/1';
  ts: string;
  adapters: {
    llm: string;
    vectorStore: string;
    analytics: string;
  };
  adapterOptions: {
    llm: { model: string; streaming: true };
    vectorStore: { maxConnections: 10 };
  };
  execution: { mode: 'simulated' };
  redacted: string[];
  services: DemoConnectedServiceState[];
  codeDiffLines: 0;
}

// ── Case 4: Release Gate Workflow ────────────────────────────────────────────

export interface DemoStepRun {
  id: string;
  name: string;
  status: 'queued' | 'running' | 'success' | 'failed' | 'cancelled' | 'skipped' | 'waiting_approval';
  spec: {
    name: string;
    summary: string;
  };
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  outputs?: Record<string, unknown>;
  error: Record<string, unknown> | null;
}

export interface DemoJobRun {
  id: string;
  jobName: string;
  status: 'queued' | 'running' | 'success' | 'failed' | 'cancelled' | 'waiting_approval';
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  steps: DemoStepRun[];
  error: Record<string, unknown> | null;
}

export interface DemoTokenCostSummary {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedUsd: number;
  currency: 'USD';
  provider: AllowedLlmProvider;
  simulated: true;
}

export interface DemoWorkflowRun {
  id: string;
  projectId: string;
  name: string;
  version: string;
  status: 'queued' | 'running' | 'success' | 'failed' | 'cancelled' | 'waiting_approval';
  eventSequence: number;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  trigger: {
    type: 'manual';
    actor: string;
  };
  jobs: DemoJobRun[];
  result?: {
    summary: string;
    publishExecuted: boolean;
    metrics: Record<string, number | string | boolean>;
    tokenCost: DemoTokenCostSummary;
  };
}

export interface DemoWorkflowEvent {
  type:
    | 'workflow.event'
    | 'run.started'
    | 'run.finished'
    | 'run.cancelled'
    | 'job.started'
    | 'job.succeeded'
    | 'job.cancelled'
    | 'step.started'
    | 'step.succeeded'
    | 'step.cancelled'
    | 'step.skipped'
    | 'step.waitingApproval'
    | 'workflow.done';
  runId: string;
  jobId?: string;
  stepId?: string;
  sequence: number;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface DemoActivityInteraction {
  id: string;
  type: 'approval';
  status: 'pending' | 'approved' | 'rejected';
  runId: string;
  jobId: string;
  stepId: string;
  title: string;
  summary: string;
  createdAt: string;
  resolvedAt: string | null;
  resolution?: {
    action: 'approve' | 'reject';
    comment?: string;
  };
}

export interface DemoLogEntry {
  id: string;
  ts: string;
  level: 'info' | 'warn' | 'error';
  service: string;
  message: string;
  meta?: Record<string, string | number | boolean>;
}

export interface DemoProjectEntry {
  id: string;
  name: string;
  status: 'active';
  declaration: 'present';
  pathExists: true;
  addedAt: string;
  lastUsedAt: string;
  path: string;
  stateDir: string;
  runtime: {
    state: 'ready';
    lastUsedAt: string;
    restarts: 0;
    keptRunningSchedules: 0;
  };
}

export interface DemoSnapshot {
  simulated: true;
  project: DemoProjectEntry;
  registryRev: number;
  registryPluginCount: number;
  pluginBuilder: DemoPluginBuilderState;
  tokens: DemoPatRecord[];
  auditLog: DemoAuditEntry[];
  apps: DemoPlatformAppRecord[];
  platformConfig: DemoPlatformConfigSnapshot;
  workflowRuns: DemoWorkflowRun[];
  activities: DemoActivityInteraction[];
  logs: DemoLogEntry[];
  llmUsage: {
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    activeProvider: AllowedLlmProvider;
  };
}

const VALID_PROJECT_ID_RE = /^[A-Za-z0-9._-]+$/;
const MAX_LOGS = 100;
const MAX_AUDIT = 100;
const MAX_PATS = 25;
const MAX_APPS = 25;
const MAX_RUNS = 15;
const MAX_ACTIVITIES = 30;
const MAX_NAME_LENGTH = 80;
const MAX_PROJECT_ID_LENGTH = 64;
const MAX_ALLOWED_PROJECT_IDS = 16;
const MAX_ALLOWED_PERMISSIONS = 25;
const MAX_PERMISSION_LENGTH = 128;
const MAX_APP_PERMISSIONS_KEYS = 32;
const MAX_APP_PERMISSIONS_DEPTH = 3;
const MAX_APP_PERMISSIONS_BYTES = 2048;
const MAX_MESSAGE_LENGTH = 512;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isValidProjectId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_PROJECT_ID_LENGTH &&
    value !== '.' &&
    value !== '..' &&
    VALID_PROJECT_ID_RE.test(value)
  );
}

function validateAndClonePermissions(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DemoStoreError('KB_RUNTIME_INPUT_INVALID', 'permissions must be an object.', {
      details: { field: 'permissions' },
    });
  }

  let totalKeys = 0;

  const cloneValue = (value: unknown, depth: number): unknown => {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
      return value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new DemoStoreError(
          'KB_RUNTIME_INPUT_INVALID',
          'permissions contains a non-finite number.',
          { details: { field: 'permissions' } },
        );
      }
      return value;
    }
    if (depth >= MAX_APP_PERMISSIONS_DEPTH) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        `permissions nesting depth must be at most ${MAX_APP_PERMISSIONS_DEPTH}.`,
        { details: { field: 'permissions' } },
      );
    }
    if (Array.isArray(value)) {
      if (value.length > MAX_APP_PERMISSIONS_KEYS) {
        throw new DemoStoreError(
          'KB_RUNTIME_INPUT_INVALID',
          `permissions arrays must contain at most ${MAX_APP_PERMISSIONS_KEYS} items.`,
          { details: { field: 'permissions' } },
        );
      }
      return value.map((item) => cloneValue(item, depth + 1));
    }
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(key)) {
          throw new DemoStoreError(
            'KB_RUNTIME_INPUT_INVALID',
            `permissions contains forbidden key "${key}".`,
            { details: { field: 'permissions' } },
          );
        }
        totalKeys += 1;
        if (totalKeys > MAX_APP_PERMISSIONS_KEYS) {
          throw new DemoStoreError(
            'KB_RUNTIME_INPUT_INVALID',
            `permissions must contain at most ${MAX_APP_PERMISSIONS_KEYS} keys.`,
            { details: { field: 'permissions' } },
          );
        }
        out[key] = cloneValue(entryValue, depth + 1);
      }
      return out;
    }
    throw new DemoStoreError(
      'KB_RUNTIME_INPUT_INVALID',
      'permissions contains an unsupported value type.',
      { details: { field: 'permissions' } },
    );
  };

  const cloned = cloneValue(raw, 0) as Record<string, unknown>;
  const byteLength = Buffer.byteLength(JSON.stringify(cloned), 'utf8');
  if (byteLength > MAX_APP_PERMISSIONS_BYTES) {
    throw new DemoStoreError(
      'KB_RUNTIME_INPUT_INVALID',
      `permissions must be at most ${MAX_APP_PERMISSIONS_BYTES} UTF-8 bytes.`,
      { details: { field: 'permissions' } },
    );
  }
  return cloned;
}

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

function maskToken(prefix: string, rawToken: string): string {
  const suffix = rawToken.slice(-4);
  return `${prefix}****${suffix}`;
}

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

function llmModelForProvider(provider: AllowedLlmProvider): string {
  return provider === 'anthropic' ? 'claude-3-5-haiku' : 'gpt-4o-mini';
}

function adapterPackageForLlm(provider: AllowedLlmProvider): string {
  return provider === 'anthropic' ? '@kb-labs/adapters-anthropic' : '@kb-labs/adapters-openai';
}

function adapterPackageForVector(provider: AllowedVectorProvider): string {
  return provider === 'qdrant' ? '@kb-labs/adapters-qdrant' : '@kb-labs/adapters-sqlite';
}

function sanitizePromptSummary(raw?: string): string {
  const fallback = 'Build Jira/Release Summary plugin';
  if (!raw) return fallback;
  const cleaned = raw
    .replace(/\b(?:JIRA_TOKEN|API_KEY|SECRET|TOKEN|PASSWORD)\s*[:=]\s*\S+/gi, '[withheld]')
    .replace(/(?:sk-|ghp_|kbl_pat_|kbl_app_)[A-Za-z0-9_-]+/g, '[withheld]')
    .trim();
  return cleaned ? cleaned.slice(0, 120) : fallback;
}

export class DemoScenarioStore {
  private createdAt = new Date().toISOString();
  private registryRev = 1;
  private registryPlugins: DemoStudioPluginEntryV2[] = [];
  private pluginBuilder: DemoPluginBuilderState = {
    draft: null,
    approved: false,
    approvedAt: null,
    shareSpec: null,
    installCommand: null,
  };
  private pats: InternalPatEntry[] = [];
  private auditLog: DemoAuditEntry[] = [];
  private apps: InternalPlatformAppEntry[] = [];
  private llmProvider: AllowedLlmProvider = 'openai';
  private vectorProvider: AllowedVectorProvider = 'sqlite';
  private services: DemoConnectedServiceState[] = this.createInitialServices();
  private workflowRuns: Map<string, DemoWorkflowRun> = new Map();
  private workflowEvents: Map<string, DemoWorkflowEvent[]> = new Map();
  private activities: DemoActivityInteraction[] = [];
  private logs: DemoLogEntry[] = [];
  private llmUsage = {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };

  private registrySubscribers = new Set<(event: DemoRegistryEvent) => void>();
  private workflowSubscribers = new Map<string, Set<(event: DemoWorkflowEvent) => void>>();
  private streamDisposers = new Set<() => void>();

  registerStreamDisposer(cleanup: () => void): () => void {
    this.streamDisposers.add(cleanup);
    return () => {
      this.streamDisposers.delete(cleanup);
    };
  }

  get activeStreamCount(): number {
    return this.streamDisposers.size;
  }

  private createInitialServices(): DemoConnectedServiceState[] {
    return CONNECTED_SERVICES.map((name) => ({
      name,
      llmProvider: this.llmProvider,
      vectorProvider: this.vectorProvider,
      analyticsProvider: 'sqlite',
      lastEndpoint: name === 'docs-search' ? '/platform/v1/vectorStore/search' : name === 'release-metrics' ? '/platform/v1/analytics/track' : '/api/v1/llm/chat/completions',
      lastCallAt: null,
      codeDiffLines: 0,
      calls: 0,
    }));
  }

  private pushLog(level: DemoLogEntry['level'], service: string, message: string, meta?: Record<string, string | number | boolean>): void {
    this.logs.unshift({
      id: randomId('log'),
      ts: new Date().toISOString(),
      level,
      service,
      message: message.slice(0, MAX_MESSAGE_LENGTH),
      ...(meta ? { meta } : {}),
    });
    if (this.logs.length > MAX_LOGS) {
      this.logs.length = MAX_LOGS;
    }
  }

  private pushAudit(entry: Omit<DemoAuditEntry, 'id' | 'ts'>): DemoAuditEntry {
    const full: DemoAuditEntry = {
      id: randomId('aud'),
      ts: new Date().toISOString(),
      ...entry,
      reason: entry.reason.slice(0, MAX_MESSAGE_LENGTH),
    };
    this.auditLog.unshift(full);
    if (this.auditLog.length > MAX_AUDIT) {
      this.auditLog.length = MAX_AUDIT;
    }
    return full;
  }

  private emitRegistry(type: DemoRegistryEvent['type'], pluginId?: string): void {
    const event: DemoRegistryEvent = {
      type,
      rev: this.registryRev,
      projectId: DEMO_PROJECT_ID,
      ...(pluginId ? { pluginId } : {}),
      ts: new Date().toISOString(),
      registry: this.getRegistry(),
    };
    for (const listener of this.registrySubscribers) {
      listener(event);
    }
  }

  private emitWorkflowEvent(
    runId: string,
    event: Omit<DemoWorkflowEvent, 'sequence' | 'timestamp' | 'runId'>,
  ): DemoWorkflowEvent {
    const run = this.workflowRuns.get(runId);
    const list = this.workflowEvents.get(runId) ?? [];
    const sequence = (run?.eventSequence ?? list.length) + 1;
    if (run) {
      run.eventSequence = sequence;
    }
    const full: DemoWorkflowEvent = {
      ...event,
      runId,
      sequence,
      timestamp: new Date().toISOString(),
    };
    list.push(full);
    this.workflowEvents.set(runId, list);

    const subs = this.workflowSubscribers.get(runId);
    if (subs) {
      for (const listener of subs) {
        listener(full);
      }
    }
    return full;
  }

  // ── Core Accessors ─────────────────────────────────────────────────────────

  getProject(): DemoProjectEntry {
    const now = new Date().toISOString();
    return {
      id: DEMO_PROJECT_ID,
      name: DEMO_PROJECT_NAME,
      status: 'active',
      declaration: 'present',
      pathExists: true,
      addedAt: this.createdAt,
      lastUsedAt: now,
      path: `/demo/projects/${DEMO_PROJECT_NAME}`,
      stateDir: `/demo/state/${DEMO_PROJECT_ID}`,
      runtime: {
        state: 'ready',
        lastUsedAt: now,
        restarts: 0,
        keptRunningSchedules: 0,
      },
    };
  }

  getRegistry(): DemoStudioRegistryV2 {
    return {
      schema: 'kb.studio/2',
      schemaVersion: 2,
      generatedAt: new Date().toISOString(),
      rev: this.registryRev,
      plugins: this.registryPlugins.map((entry) => ({ ...entry })),
    };
  }

  getLogs(): DemoLogEntry[] {
    return [...this.logs];
  }

  getAuditLog(): DemoAuditEntry[] {
    return [...this.auditLog];
  }

  getAnalyticsStats(): Record<string, unknown> {
    return {
      simulated: true,
      totalAuditEvents: this.auditLog.length,
      allowDecisions: this.auditLog.filter((e) => e.decision === 'allow').length,
      denyDecisions: this.auditLog.filter((e) => e.decision === 'deny').length,
      activeTokens: this.pats.filter((p) => p.record.revokedAt === null).length,
      activeApps: this.apps.filter((a) => a.record.revokedAt === null).length,
      installedPlugins: this.registryPlugins.length,
      workflowRuns: this.workflowRuns.size,
      activeLlmProvider: this.llmProvider,
      activeVectorProvider: this.vectorProvider,
    };
  }

  getLlmUsage(): DemoSnapshot['llmUsage'] {
    return {
      ...this.llmUsage,
      activeProvider: this.llmProvider,
    };
  }

  getSnapshot(): DemoSnapshot {
    return {
      simulated: true,
      project: this.getProject(),
      registryRev: this.registryRev,
      registryPluginCount: this.registryPlugins.length,
      pluginBuilder: {
        ...this.pluginBuilder,
        draft: this.pluginBuilder.draft ? { ...this.pluginBuilder.draft } : null,
        shareSpec: this.pluginBuilder.shareSpec ? { ...this.pluginBuilder.shareSpec } : null,
      },
      tokens: this.listTokens(),
      auditLog: this.getAuditLog(),
      apps: this.listApps(),
      platformConfig: this.getPlatformConfig(),
      workflowRuns: this.listWorkflowRuns(),
      activities: this.listActivities(),
      logs: this.getLogs(),
      llmUsage: this.getLlmUsage(),
    };
  }

  // ── Subscriptions ──────────────────────────────────────────────────────────

  subscribeRegistry(listener: (event: DemoRegistryEvent) => void): () => void {
    this.registrySubscribers.add(listener);
    return () => {
      this.registrySubscribers.delete(listener);
    };
  }

  subscribeWorkflow(runId: string, listener: (event: DemoWorkflowEvent) => void): () => void {
    let set = this.workflowSubscribers.get(runId);
    if (!set) {
      set = new Set();
      this.workflowSubscribers.set(runId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.workflowSubscribers.delete(runId);
      }
    };
  }

  disposeSubscribers(): void {
    this.registrySubscribers.clear();
    this.workflowSubscribers.clear();
    for (const dispose of [...this.streamDisposers]) {
      dispose();
    }
    this.streamDisposers.clear();
  }

  // ── Reset ──────────────────────────────────────────────────────────────────

  reset(): DemoSnapshot {
    this.createdAt = new Date().toISOString();
    this.registryRev += 1;
    this.registryPlugins = [];
    this.pluginBuilder = {
      draft: null,
      approved: false,
      approvedAt: null,
      shareSpec: null,
      installCommand: null,
    };
    this.pats = [];
    this.auditLog = [];
    this.apps = [];
    this.llmProvider = 'openai';
    this.vectorProvider = 'sqlite';
    this.services = this.createInitialServices();
    this.workflowRuns.clear();
    this.workflowEvents.clear();
    this.activities = [];
    this.logs = [];
    this.llmUsage = {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    };
    this.emitRegistry('registry.reset');
    return this.getSnapshot();
  }

  // ── Case 1: Plugin Builder ─────────────────────────────────────────────────

  draftPlugin(prompt?: string): DemoPluginDraft {
    const draft: DemoPluginDraft = {
      schema: 'kb.plugin/3',
      id: DEMO_PLUGIN_ID,
      version: DEMO_PLUGIN_VERSION,
      displayName: 'Jira Release Summary',
      description: 'Summarizes release tickets from Jira without exposing JIRA_TOKEN to the LLM prompt.',
      kind: 'plugin',
      scope: 'project',
      promptSummary: sanitizePromptSummary(prompt),
      permissions: {
        network: { fetch: ['api.atlassian.com'] },
        env: ['JIRA_TOKEN'],
      },
      secretBoundary: {
        withheldFromPrompt: ['JIRA_TOKEN'],
        rawPromptContainsSecret: false,
        note: 'JIRA_TOKEN is injected by the host runtime at execution time and never placed in the raw prompt.',
      },
      manifest: {
        cli: {
          commands: [
            { path: 'jira release-summary', describe: 'Generate release summary from Jira issues' },
          ],
        },
        rest: {
          basePath: '/jira-release-summary',
          routes: [
            { method: 'GET', path: '/summaries' },
            { method: 'POST', path: '/summaries/generate' },
          ],
        },
        studio: {
          route: '/jira-release-summary',
          menuLabel: 'Jira Release Summary',
        },
      },
      draftedAt: new Date().toISOString(),
    };

    this.pluginBuilder = {
      draft,
      approved: false,
      approvedAt: null,
      shareSpec: null,
      installCommand: null,
    };
    this.pushLog('info', 'plugin-builder', `Drafted kb.plugin/3 manifest for ${DEMO_PLUGIN_ID}@${DEMO_PLUGIN_VERSION}`, {
      withheldEnv: 'JIRA_TOKEN',
      networkHost: 'api.atlassian.com',
    });
    this.pushAudit({
      decision: 'info',
      action: 'plugin.drafted',
      projectId: DEMO_PROJECT_ID,
      reason: `Drafted ${DEMO_PLUGIN_ID}@${DEMO_PLUGIN_VERSION} pending permission approval.`,
    });
    return draft;
  }

  approvePlugin(): {
    plugin: DemoStudioPluginEntryV2;
    registry: DemoStudioRegistryV2;
    shareSpec: DemoSharePackageSpec;
    installCommand: string;
  } {
    if (!this.pluginBuilder.draft) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        'No drafted plugin manifest is pending approval.',
        {
          hint: 'Call POST /demo/cases/plugin-builder/draft before approving the plugin.',
          details: { field: 'draft' },
        },
      );
    }

    const pluginEntry: DemoStudioPluginEntryV2 = {
      pluginId: DEMO_PLUGIN_ID,
      displayName: 'Jira Release Summary',
      pluginVersion: DEMO_PLUGIN_VERSION,
      remoteName: 'jira_release_summary_demo',
      remoteEntryUrl: '/demo/remotes/jira-release-summary/remoteEntry.js',
      pages: [
        {
          id: 'jira-release-summary.overview',
          title: 'Jira Release Summary',
          icon: 'FileTextOutlined',
          route: '/jira-release-summary',
          entry: './Overview',
          order: 50,
        },
      ],
      menus: [
        {
          id: 'jira-release-summary.menu',
          label: 'Jira Release Summary',
          icon: 'FileTextOutlined',
          target: 'jira-release-summary.overview',
          order: 50,
          badge: 'demo',
        },
      ],
      navigation: { section: 'plugins' },
    };

    if (!this.registryPlugins.some((p) => p.pluginId === DEMO_PLUGIN_ID)) {
      this.registryPlugins.push(pluginEntry);
    }
    this.registryRev += 1;

    const capabilities = [
      'cli:jira release-summary',
      'rest:GET /summaries',
      'rest:POST /summaries/generate',
    ].sort();

    // Strictly allowlisted kb.share-package/1 fields (no tokens, env values, or host paths)
    const shareSpec: DemoSharePackageSpec = {
      schema: 'kb.share-package/1',
      id: DEMO_PLUGIN_ID,
      version: DEMO_PLUGIN_VERSION,
      kind: 'plugin',
      scope: 'project',
      capabilities,
    };

    const approvedAt = new Date().toISOString();
    this.pluginBuilder = {
      ...this.pluginBuilder,
      approved: true,
      approvedAt,
      shareSpec,
      installCommand: DEMO_INSTALL_COMMAND,
    };

    this.pushLog('info', 'studio-registry', `Approved ${DEMO_PLUGIN_ID}@${DEMO_PLUGIN_VERSION}; registry rev=${this.registryRev}`, {
      rev: this.registryRev,
    });
    this.pushAudit({
      decision: 'allow',
      action: 'plugin.approved',
      projectId: DEMO_PROJECT_ID,
      statusCode: 200,
      reason: `Approved ${DEMO_PLUGIN_ID} permissions (network: api.atlassian.com, env: JIRA_TOKEN withheld from prompt).`,
    });
    this.emitRegistry('registry.updated', DEMO_PLUGIN_ID);

    return {
      plugin: pluginEntry,
      registry: this.getRegistry(),
      shareSpec,
      installCommand: DEMO_INSTALL_COMMAND,
    };
  }

  // ── Case 2: Scoped PAT ─────────────────────────────────────────────────────

  listTokens(): DemoPatRecord[] {
    return this.pats.map((entry) => ({ ...entry.record }));
  }

  createToken(input: {
    name?: string;
    expiresInDays?: number;
    allowedProjectIds?: string[] | null;
    allowedPermissions?: string[] | null;
  }): { token: string; tokenRecord: DemoPatRecord } {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > MAX_NAME_LENGTH) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        `name is required and must be at most ${MAX_NAME_LENGTH} characters.`,
        { details: { field: 'name' } },
      );
    }

    const expiresInDays = input.expiresInDays ?? 30;
    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        'expiresInDays must be an integer from 1 to 365.',
        { details: { field: 'expiresInDays' } },
      );
    }

    let allowedProjectIds: string[] | null = null;
    if (input.allowedProjectIds !== undefined && input.allowedProjectIds !== null) {
      if (
        !Array.isArray(input.allowedProjectIds) ||
        input.allowedProjectIds.length > MAX_ALLOWED_PROJECT_IDS ||
        input.allowedProjectIds.some((pid) => typeof pid !== 'string' || !isValidProjectId(pid.trim()))
      ) {
        throw new DemoStoreError(
          'KB_RUNTIME_INPUT_INVALID',
          `allowedProjectIds must be an array of at most ${MAX_ALLOWED_PROJECT_IDS} valid project IDs (up to ${MAX_PROJECT_ID_LENGTH} characters each).`,
          { details: { field: 'allowedProjectIds' } },
        );
      }
      allowedProjectIds = [...new Set(input.allowedProjectIds.map((pid) => pid.trim()))];
    }

    let allowedPermissions: string[] | null = null;
    if (input.allowedPermissions !== undefined && input.allowedPermissions !== null) {
      if (
        !Array.isArray(input.allowedPermissions) ||
        input.allowedPermissions.length > MAX_ALLOWED_PERMISSIONS ||
        input.allowedPermissions.some((perm) => {
          if (typeof perm !== 'string') return true;
          const trimmed = perm.trim();
          return !trimmed || trimmed.length > MAX_PERMISSION_LENGTH || trimmed.includes('*');
        })
      ) {
        throw new DemoStoreError(
          'KB_RUNTIME_INPUT_INVALID',
          `allowedPermissions must be an array of at most ${MAX_ALLOWED_PERMISSIONS} explicit non-wildcard permission IDs (up to ${MAX_PERMISSION_LENGTH} characters each).`,
          {
            hint: 'Remove wildcard "*" entries and list explicit permissions such as "@kb-labs/mind" or "@kb-labs/review".',
            details: { field: 'allowedPermissions' },
          },
        );
      }
      allowedPermissions = [...new Set(input.allowedPermissions.map((perm) => perm.trim()))];
    }

    const rawSecret = `kbl_pat_demo_${randomBytes(12).toString('hex')}`;
    const prefix = 'kbl_pat_demo_';
    const now = Date.now();
    const record: DemoPatRecord = {
      id: randomId('pat_demo'),
      name,
      prefix,
      maskedToken: maskToken(prefix, rawSecret),
      userId: DEMO_USER_ID,
      tenantId: DEMO_TENANT_ID,
      allowedProjectIds,
      allowedPermissions,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + expiresInDays * 24 * 60 * 60 * 1000).toISOString(),
      revokedAt: null,
    };

    this.pats.unshift({
      record,
      tokenHash: hashToken(rawSecret),
    });
    if (this.pats.length > MAX_PATS) {
      this.pats.length = MAX_PATS;
    }

    this.pushAudit({
      decision: 'info',
      action: 'token.created',
      tokenId: record.id,
      tokenName: record.name,
      projectId: allowedProjectIds?.[0] ?? DEMO_PROJECT_ID,
      statusCode: 201,
      reason: `Issued scoped PAT ${record.maskedToken} (${(allowedPermissions ?? []).join(', ') || 'no permissions'}).`,
    });
    this.pushLog('info', 'auth', `Created scoped PAT ${record.id} (${record.name})`, {
      maskedToken: record.maskedToken,
    });

    return { token: rawSecret, tokenRecord: { ...record } };
  }

  revokeToken(id: string): boolean {
    const entry = this.pats.find((item) => item.record.id === id);
    if (!entry) return false;
    if (!entry.record.revokedAt) {
      entry.record.revokedAt = new Date().toISOString();
      this.pushAudit({
        decision: 'info',
        action: 'token.revoked',
        tokenId: entry.record.id,
        tokenName: entry.record.name,
        statusCode: 200,
        reason: `Revoked PAT ${entry.record.id}.`,
      });
    }
    return true;
  }

  invokeScopedCall(input: {
    tokenId?: string;
    rawToken?: string;
    permission: string;
    action?: string;
    projectId?: string;
  }):
    | {
        allowed: true;
        statusCode: 200;
        auditEntry: DemoAuditEntry;
        result: Record<string, unknown>;
      }
    | {
        allowed: false;
        statusCode: 403;
        permission: string;
        reason: string;
        auditEntry: DemoAuditEntry;
      } {
    const permission = typeof input.permission === 'string' ? input.permission.trim() : '';
    if (!permission || permission.length > MAX_PERMISSION_LENGTH) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        `permission is required and must be at most ${MAX_PERMISSION_LENGTH} characters.`,
        { details: { field: 'permission' } },
      );
    }
    const action = (input.action?.trim() || `${permission}.invoke`).slice(0, MAX_NAME_LENGTH);
    const projectId = input.projectId?.trim() || DEMO_PROJECT_ID;
    if (projectId.length > MAX_PROJECT_ID_LENGTH) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        `projectId must be at most ${MAX_PROJECT_ID_LENGTH} characters.`,
        { details: { field: 'projectId' } },
      );
    }

    let entry: InternalPatEntry | undefined;
    if (input.tokenId) {
      entry = this.pats.find((item) => item.record.id === input.tokenId);
    } else if (input.rawToken) {
      const targetHash = hashToken(input.rawToken);
      entry = this.pats.find((item) => item.tokenHash === targetHash);
    }

    if (!entry || entry.record.revokedAt !== null) {
      throw new DemoStoreError('KB_AUTH_REQUIRED', 'Scoped PAT is missing, invalid, or revoked.', {
        details: { gatewayUrl: 'http://demo.kblabs.invalid' },
      });
    }

    const projectAllowed =
      !entry.record.allowedProjectIds ||
      entry.record.allowedProjectIds.length === 0 ||
      entry.record.allowedProjectIds.includes(projectId);

    const permAllowed =
      Array.isArray(entry.record.allowedPermissions) &&
      entry.record.allowedPermissions.includes(permission);

    if (projectAllowed && permAllowed) {
      const auditEntry = this.pushAudit({
        decision: 'allow',
        action,
        tokenId: entry.record.id,
        tokenName: entry.record.name,
        permission,
        projectId,
        statusCode: 200,
        reason: `Allowed ${action}: token "${entry.record.name}" includes "${permission}".`,
      });
      this.pushLog('info', 'policy', `ALLOW ${action} via ${entry.record.id}`, {
        permission,
        projectId,
      });
      return {
        allowed: true,
        statusCode: 200,
        auditEntry,
        result: {
          simulated: true,
          action,
          permission,
          projectId,
          tokenId: entry.record.id,
          summary: `Simulated ${permission} call succeeded for project ${projectId}.`,
        },
      };
    }

    const reason = !projectAllowed
      ? `Token "${entry.record.name}" (${entry.record.id}) is not scoped to project "${projectId}".`
      : `Token "${entry.record.name}" (${entry.record.id}) grants [${(entry.record.allowedPermissions ?? []).join(', ') || 'none'}], not "${permission}".`;

    const auditEntry = this.pushAudit({
      decision: 'deny',
      action,
      tokenId: entry.record.id,
      tokenName: entry.record.name,
      permission,
      projectId,
      statusCode: 403,
      code: 'KB_AUTH_FORBIDDEN',
      reason,
    });
    this.pushLog('warn', 'policy', `DENY ${action} via ${entry.record.id}: missing ${permission}`, {
      permission,
      projectId,
    });

    return {
      allowed: false,
      statusCode: 403,
      permission,
      reason,
      auditEntry,
    };
  }

  // ── Case 3: Gateway Platform Apps & Config Swap ────────────────────────────

  listApps(): DemoPlatformAppRecord[] {
    return this.apps.map((item) => ({ ...item.record }));
  }

  createApp(input: {
    name?: string;
    projectId?: string;
    permissions?: unknown;
  }): { app: DemoPlatformAppRecord; token: string } {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > MAX_NAME_LENGTH) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        `name must be a non-empty string up to ${MAX_NAME_LENGTH} characters.`,
        { details: { field: 'name' } },
      );
    }

    const projectId = input.projectId?.trim() || DEMO_PROJECT_ID;
    if (!isValidProjectId(projectId)) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        'projectId must match /^[A-Za-z0-9._-]+$/ and not be "." or "..".',
        { details: { field: 'projectId' } },
      );
    }

    const permissions = validateAndClonePermissions(input.permissions);

    const rawToken = `kbl_app_demo_${randomBytes(12).toString('hex')}`;
    const prefix = 'kbl_app_demo_';
    const now = Date.now();
    const record: DemoPlatformAppRecord = {
      appId: randomId('app_demo'),
      name,
      tenantId: DEMO_TENANT_ID,
      projectId,
      prefix,
      maskedToken: maskToken(prefix, rawToken),
      permissions,
      createdBy: DEMO_USER_ID,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 90 * 24 * 60 * 60 * 1000).toISOString(),
      revokedAt: null,
    };

    this.apps.unshift({
      record,
      tokenHash: hashToken(rawToken),
    });
    if (this.apps.length > MAX_APPS) {
      this.apps.length = MAX_APPS;
    }

    this.pushAudit({
      decision: 'info',
      action: 'platform_app.created',
      tokenId: record.appId,
      tokenName: record.name,
      projectId,
      statusCode: 201,
      reason: `Registered Platform App ${record.appId} (${record.maskedToken}).`,
    });
    this.pushLog('info', 'gateway', `Registered Platform App ${record.appId} (${record.name})`, {
      projectId,
    });

    return { app: { ...record }, token: rawToken };
  }

  revokeApp(appId: string): boolean {
    const entry = this.apps.find((item) => item.record.appId === appId);
    if (!entry) return false;
    if (!entry.record.revokedAt) {
      entry.record.revokedAt = new Date().toISOString();
      this.pushAudit({
        decision: 'info',
        action: 'platform_app.revoked',
        tokenId: appId,
        tokenName: entry.record.name,
        statusCode: 200,
        reason: `Revoked Platform App ${appId}.`,
      });
    }
    return true;
  }

  getPlatformConfig(): DemoPlatformConfigSnapshot {
    return {
      schema: 'kb.platform.config/1',
      ts: new Date().toISOString(),
      adapters: {
        llm: adapterPackageForLlm(this.llmProvider),
        vectorStore: adapterPackageForVector(this.vectorProvider),
        analytics: '@kb-labs/adapters-sqlite',
      },
      adapterOptions: {
        llm: {
          model: llmModelForProvider(this.llmProvider),
          streaming: true,
        },
        vectorStore: {
          maxConnections: 10,
        },
      },
      execution: { mode: 'simulated' },
      redacted: ['llm.apiKey'],
      services: this.services.map((svc) => ({ ...svc })),
      codeDiffLines: 0,
    };
  }

  swapAdapter(input: { slot: string; provider: string }): DemoPlatformConfigSnapshot {
    const { slot, provider } = input;
    if (slot === 'llm') {
      if (!(ALLOWED_LLM_PROVIDERS as readonly string[]).includes(provider)) {
        throw new DemoStoreError(
          'KB_RUNTIME_INPUT_INVALID',
          `Unsupported llm provider "${provider}". Allowed: ${ALLOWED_LLM_PROVIDERS.join(', ')}.`,
          { details: { field: 'provider' } },
        );
      }
      this.llmProvider = provider as AllowedLlmProvider;
    } else if (slot === 'vectorStore') {
      if (!(ALLOWED_VECTOR_PROVIDERS as readonly string[]).includes(provider)) {
        throw new DemoStoreError(
          'KB_RUNTIME_INPUT_INVALID',
          `Unsupported vectorStore provider "${provider}". Allowed: ${ALLOWED_VECTOR_PROVIDERS.join(', ')}.`,
          { details: { field: 'provider' } },
        );
      }
      this.vectorProvider = provider as AllowedVectorProvider;
    } else {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        `Unsupported adapter slot "${slot}". Allowed: llm, vectorStore.`,
        { details: { field: 'slot' } },
      );
    }

    const now = new Date().toISOString();
    this.services = this.services.map((svc) => ({
      ...svc,
      llmProvider: this.llmProvider,
      vectorProvider: this.vectorProvider,
      lastCallAt: now,
      codeDiffLines: 0,
    }));

    for (const svc of this.services) {
      this.pushLog('info', svc.name, `Routed ${slot} calls to ${provider} with 0 code edits`, {
        slot,
        provider,
        codeDiffLines: 0,
      });
    }
    this.pushAudit({
      decision: 'info',
      action: 'platform.config.updated',
      statusCode: 200,
      reason: `Swapped ${slot} adapter to "${provider}" across 3 services (codeDiffLines: 0).`,
    });

    return this.getPlatformConfig();
  }

  invokePlatformAdapter(adapter: string, method: string, args: unknown[] = []): Record<string, unknown> {
    const allowed = Object.hasOwn(PLATFORM_ALLOWED_METHODS, adapter)
      ? PLATFORM_ALLOWED_METHODS[adapter]
      : undefined;
    if (!allowed || !allowed.has(method)) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        `Unsupported platform call "${adapter}.${method}".`,
        {
          hint: 'Request GET /platform/v1/adapters to see supported adapter methods, then retry.',
          details: { adapter, method },
        },
      );
    }

    const now = new Date().toISOString();
    const targetService =
      adapter === 'vectorStore' ? 'docs-search' : adapter === 'analytics' ? 'release-metrics' : 'support-bot';
    const svc = this.services.find((s) => s.name === targetService);
    if (svc) {
      svc.lastEndpoint = `/platform/v1/${adapter}/${method}`;
      svc.lastCallAt = now;
      svc.calls += 1;
    }

    const activeProvider =
      adapter === 'llm'
        ? this.llmProvider
        : adapter === 'vectorStore'
          ? this.vectorProvider
          : 'sqlite';

    if (adapter === 'llm') {
      this.recordLlmUsage(84, 42);
    }

    this.pushLog('info', targetService, `POST /platform/v1/${adapter}/${method} -> ${activeProvider}`, {
      provider: activeProvider,
      argCount: args.length,
    });

    return {
      simulated: true,
      adapter,
      method,
      provider: activeProvider,
      package:
        adapter === 'llm'
          ? adapterPackageForLlm(this.llmProvider)
          : adapter === 'vectorStore'
            ? adapterPackageForVector(this.vectorProvider)
            : `@kb-labs/adapters-${activeProvider}`,
      service: targetService,
      codeDiffLines: 0,
      ts: now,
    };
  }

  recordLlmUsage(promptTokens: number, completionTokens: number): void {
    this.llmUsage.requests += 1;
    this.llmUsage.promptTokens += promptTokens;
    this.llmUsage.completionTokens += completionTokens;
    this.llmUsage.totalTokens += promptTokens + completionTokens;
  }

  simulateChatCompletion(model?: string): Record<string, unknown> {
    const activeModel = model || llmModelForProvider(this.llmProvider);
    const promptTokens = 112;
    const completionTokens = 54;
    this.recordLlmUsage(promptTokens, completionTokens);
    const svc = this.services.find((s) => s.name === 'support-bot');
    if (svc) {
      svc.lastEndpoint = '/api/v1/llm/chat/completions';
      svc.lastCallAt = new Date().toISOString();
      svc.calls += 1;
    }
    this.pushLog('info', 'support-bot', `LLM chat completion routed to ${this.llmProvider} (${activeModel})`, {
      provider: this.llmProvider,
      totalTokens: promptTokens + completionTokens,
    });
    return {
      id: randomId('chatcmpl_demo'),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: activeModel,
      provider: this.llmProvider,
      simulated: true,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: `[Simulated via ${this.llmProvider}] Drafted summary with zero service code changes.`,
          },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  }

  // ── Case 4: Release Gate Workflow ──────────────────────────────────────────

  listWorkflowRuns(): DemoWorkflowRun[] {
    return [...this.workflowRuns.values()].map((r) => structuredClone(r));
  }

  getWorkflowRun(runId: string): DemoWorkflowRun | null {
    const run = this.workflowRuns.get(runId);
    return run ? structuredClone(run) : null;
  }

  getWorkflowEvents(runId: string): DemoWorkflowEvent[] {
    const list = this.workflowEvents.get(runId);
    return list ? list.map((e) => ({ ...e })) : [];
  }

  listActivities(): DemoActivityInteraction[] {
    return this.activities.map((a) => ({ ...a }));
  }

  startReleaseRun(input?: { targetBranch?: string; version?: string }): {
    run: DemoWorkflowRun;
    interaction: DemoActivityInteraction;
    events: DemoWorkflowEvent[];
  } {
    const runId = randomId('run_demo');
    const jobId = 'job_release_dry_run';
    const targetBranch = input?.targetBranch?.trim() || 'main';
    if (targetBranch.length > MAX_NAME_LENGTH) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        `targetBranch must be at most ${MAX_NAME_LENGTH} characters.`,
        { details: { field: 'targetBranch' } },
      );
    }
    const version = input?.version?.trim() || '0.4.0';
    if (version.length > MAX_NAME_LENGTH) {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        `version must be at most ${MAX_NAME_LENGTH} characters.`,
        { details: { field: 'version' } },
      );
    }
    const startedAt = new Date().toISOString();

    const diffPreview = [
      `--- a/packages/demo-app/CHANGELOG.md`,
      `+++ b/packages/demo-app/CHANGELOG.md`,
      `@@ -1,3 +1,8 @@`,
      `+## ${version} (dry-run)`,
      `+- Add @acme/jira-release-summary plugin manifest`,
      `+- Enforce scoped PAT checks on deploy actions`,
      `+- Route support-bot and docs-search through Gateway config`,
    ].join('\n');

    const changelogPreview = `## ${version}\n- Added Jira release summary plugin\n- Enforced scoped PAT deny rules\n- Switched provider adapters in config only`;

    const run: DemoWorkflowRun = {
      id: runId,
      projectId: DEMO_PROJECT_ID,
      name: 'release-dry-run',
      version: '1.0.0',
      status: 'waiting_approval',
      eventSequence: 0,
      startedAt,
      trigger: { type: 'manual', actor: DEMO_USER_EMAIL },
      jobs: [
        {
          id: jobId,
          jobName: 'Release dry-run in isolated worktree',
          status: 'waiting_approval',
          startedAt,
          error: null,
          steps: [
            {
              id: 'step-worktree',
              name: 'Create isolated git worktree',
              status: 'success',
              spec: { name: 'worktree', summary: `Create worktree for release/${version}` },
              startedAt,
              finishedAt: startedAt,
              durationMs: 420,
              outputs: { branch: `release/demo-v${version}`, isolated: true },
              error: null,
            },
            {
              id: 'step-diff-changelog',
              name: 'Generate diff and changelog preview',
              status: 'success',
              spec: { name: 'diff-changelog', summary: 'Compute diff and changelog' },
              startedAt,
              finishedAt: startedAt,
              durationMs: 680,
              outputs: { diffPreview, changelogPreview, targetBranch, version },
              error: null,
            },
            {
              id: 'step-approval',
              name: 'Activity Center approval gate',
              status: 'waiting_approval',
              spec: { name: 'approval', summary: `Approve release dry-run v${version} to ${targetBranch}` },
              startedAt,
              outputs: {
                diffPreview,
                changelogPreview,
                targetBranch,
                version,
                publishExecuted: false,
              },
              error: null,
            },
            {
              id: 'step-apply',
              name: 'Apply release dry-run',
              status: 'queued',
              spec: { name: 'apply', summary: 'Record release summary (dry-run)' },
              outputs: { publishExecuted: false },
              error: null,
            },
          ],
        },
      ],
    };

    this.workflowRuns.set(runId, run);
    this.workflowEvents.set(runId, []);
    while (this.workflowRuns.size > MAX_RUNS) {
      const oldestRunId = this.workflowRuns.keys().next().value;
      if (!oldestRunId) break;
      this.workflowRuns.delete(oldestRunId);
      this.workflowEvents.delete(oldestRunId);
      this.workflowSubscribers.delete(oldestRunId);
    }

    const interaction: DemoActivityInteraction = {
      id: randomId('act_demo'),
      type: 'approval',
      status: 'pending',
      runId,
      jobId,
      stepId: 'step-approval',
      title: `Approve release dry-run v${version}`,
      summary: `Target branch: ${targetBranch}. Publish has not executed yet.`,
      createdAt: startedAt,
      resolvedAt: null,
    };
    this.activities.unshift(interaction);
    if (this.activities.length > MAX_ACTIVITIES) {
      this.activities.length = MAX_ACTIVITIES;
    }

    this.emitWorkflowEvent(runId, { type: 'run.started', payload: { status: 'running', targetBranch, version } });
    this.emitWorkflowEvent(runId, { type: 'job.started', jobId, payload: { jobName: run.jobs[0]!.jobName } });
    this.emitWorkflowEvent(runId, { type: 'step.started', jobId, stepId: 'step-worktree', payload: { status: 'running' } });
    this.emitWorkflowEvent(runId, { type: 'step.succeeded', jobId, stepId: 'step-worktree', payload: { durationMs: 420, outputs: { branch: `release/demo-v${version}` } } });
    this.emitWorkflowEvent(runId, { type: 'step.started', jobId, stepId: 'step-diff-changelog', payload: { status: 'running' } });
    this.emitWorkflowEvent(runId, { type: 'step.succeeded', jobId, stepId: 'step-diff-changelog', payload: { durationMs: 680, outputs: { targetBranch, version } } });
    this.emitWorkflowEvent(runId, {
      type: 'step.waitingApproval',
      jobId,
      stepId: 'step-approval',
      payload: { interactionId: interaction.id, targetBranch, version, publishExecuted: false },
    });

    this.pushLog('info', 'workflow', `Started release dry-run ${runId}; paused at approval gate`, {
      interactionId: interaction.id,
      version,
    });

    return {
      run: structuredClone(run),
      interaction: { ...interaction },
      events: this.getWorkflowEvents(runId),
    };
  }

  resolveApproval(input: {
    runId: string;
    action: string;
    comment?: string;
  }): {
    run: DemoWorkflowRun;
    interaction: DemoActivityInteraction | null;
    events: DemoWorkflowEvent[];
  } {
    const run = this.workflowRuns.get(input.runId);
    if (!run) {
      throw new DemoStoreError('KB_RUNTIME_RESOURCE_NOT_FOUND', `Workflow run "${input.runId}" not found.`);
    }
    if (input.action !== 'approve' && input.action !== 'reject') {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        'action must be "approve" or "reject".',
        { details: { field: 'action' } },
      );
    }
    if (run.status !== 'waiting_approval') {
      throw new DemoStoreError(
        'KB_RUNTIME_INPUT_INVALID',
        `Workflow run "${input.runId}" is not waiting for approval (status: ${run.status}).`,
        { details: { field: 'runId' } },
      );
    }

    const job = run.jobs[0]!;
    const approvalStep = job.steps.find((s) => s.id === 'step-approval')!;
    const applyStep = job.steps.find((s) => s.id === 'step-apply')!;
    const finishedAt = new Date().toISOString();
    const interaction = this.activities.find((a) => a.runId === run.id && a.status === 'pending') ?? null;

    if (interaction) {
      interaction.status = input.action === 'approve' ? 'approved' : 'rejected';
      interaction.resolvedAt = finishedAt;
      interaction.resolution = {
        action: input.action,
        ...(input.comment ? { comment: input.comment.slice(0, 200) } : {}),
      };
    }

    if (input.action === 'approve') {
      approvalStep.status = 'success';
      approvalStep.finishedAt = finishedAt;
      approvalStep.durationMs = 120;
      applyStep.status = 'success';
      applyStep.startedAt = finishedAt;
      applyStep.finishedAt = finishedAt;
      applyStep.durationMs = 310;
      applyStep.outputs = { publishExecuted: true, dryRun: true, summary: 'Release dry-run completed.' };
      job.status = 'success';
      job.finishedAt = finishedAt;
      job.durationMs = 1530;
      run.status = 'success';
      run.finishedAt = finishedAt;
      run.durationMs = 1530;

      const tokenCost: DemoTokenCostSummary = {
        promptTokens: 640,
        completionTokens: 210,
        totalTokens: 850,
        estimatedUsd: 0.0004,
        currency: 'USD',
        provider: this.llmProvider,
        simulated: true,
      };
      this.recordLlmUsage(tokenCost.promptTokens, tokenCost.completionTokens);

      run.result = {
        summary: 'Release dry-run approved and completed in isolated worktree.',
        publishExecuted: true,
        metrics: {
          stepsCompleted: 4,
          durationMs: 1530,
          totalTokens: tokenCost.totalTokens,
          simulated: true,
        },
        tokenCost,
      };

      this.emitWorkflowEvent(run.id, { type: 'step.succeeded', jobId: job.id, stepId: approvalStep.id, payload: { action: 'approve', durationMs: 120 } });
      this.emitWorkflowEvent(run.id, { type: 'step.started', jobId: job.id, stepId: applyStep.id, payload: { status: 'running' } });
      this.emitWorkflowEvent(run.id, { type: 'step.succeeded', jobId: job.id, stepId: applyStep.id, payload: { durationMs: 310, outputs: applyStep.outputs } });
      this.emitWorkflowEvent(run.id, { type: 'job.succeeded', jobId: job.id, payload: { durationMs: 1530 } });
      this.emitWorkflowEvent(run.id, { type: 'run.finished', payload: { status: 'success', durationMs: 1530, tokenCost } });
      this.emitWorkflowEvent(run.id, { type: 'workflow.done', payload: { status: 'success' } });

      this.pushAudit({
        decision: 'allow',
        action: 'workflow.approval.approve',
        projectId: DEMO_PROJECT_ID,
        statusCode: 200,
        reason: `Approved release dry-run ${run.id}.`,
      });
      this.pushLog('info', 'workflow', `Release dry-run ${run.id} approved and finished`, { durationMs: 1530 });
    } else {
      approvalStep.status = 'cancelled';
      approvalStep.finishedAt = finishedAt;
      approvalStep.durationMs = 120;
      applyStep.status = 'skipped';
      applyStep.finishedAt = finishedAt;
      applyStep.outputs = { publishExecuted: false, skippedReason: 'approval_rejected' };
      job.status = 'cancelled';
      job.finishedAt = finishedAt;
      job.durationMs = 1100;
      run.status = 'cancelled';
      run.finishedAt = finishedAt;
      run.durationMs = 1100;

      const tokenCost: DemoTokenCostSummary = {
        promptTokens: 320,
        completionTokens: 90,
        totalTokens: 410,
        estimatedUsd: 0.0002,
        currency: 'USD',
        provider: this.llmProvider,
        simulated: true,
      };
      this.recordLlmUsage(tokenCost.promptTokens, tokenCost.completionTokens);

      run.result = {
        summary: 'Release dry-run rejected at approval gate. Publish did not execute.',
        publishExecuted: false,
        metrics: {
          stepsCompleted: 2,
          durationMs: 1100,
          totalTokens: tokenCost.totalTokens,
          simulated: true,
        },
        tokenCost,
      };

      this.emitWorkflowEvent(run.id, { type: 'step.cancelled', jobId: job.id, stepId: approvalStep.id, payload: { action: 'reject' } });
      this.emitWorkflowEvent(run.id, { type: 'step.skipped', jobId: job.id, stepId: applyStep.id, payload: { publishExecuted: false } });
      this.emitWorkflowEvent(run.id, { type: 'job.cancelled', jobId: job.id, payload: { durationMs: 1100 } });
      this.emitWorkflowEvent(run.id, { type: 'run.cancelled', payload: { status: 'cancelled', durationMs: 1100, tokenCost } });
      this.emitWorkflowEvent(run.id, { type: 'workflow.done', payload: { status: 'cancelled' } });

      this.pushAudit({
        decision: 'deny',
        action: 'workflow.approval.reject',
        projectId: DEMO_PROJECT_ID,
        statusCode: 200,
        reason: `Rejected release dry-run ${run.id}; apply step skipped.`,
      });
      this.pushLog('warn', 'workflow', `Release dry-run ${run.id} rejected at approval gate`, { publishExecuted: false });
    }

    return {
      run: structuredClone(run),
      interaction: interaction ? { ...interaction } : null,
      events: this.getWorkflowEvents(run.id),
    };
  }
}

// ── Bounded LRU Session Manager ──────────────────────────────────────────────

const VALID_SID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export interface DemoSessionManagerOptions {
  maxSessions?: number;
  ttlMs?: number;
  now?: () => number;
}

interface SessionEntry {
  store: DemoScenarioStore;
  lastAccessedAt: number;
}

export class DemoSessionManager {
  readonly maxSessions: number;
  readonly ttlMs: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionEntry>();

  constructor(options: DemoSessionManagerOptions = {}) {
    this.maxSessions = options.maxSessions ?? 1000;
    this.ttlMs = options.ttlMs ?? 30 * 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.sessions.size;
  }

  private pruneExpired(nowMs: number): void {
    for (const [sid, entry] of this.sessions) {
      if (nowMs - entry.lastAccessedAt >= this.ttlMs) {
        entry.store.disposeSubscribers();
        this.sessions.delete(sid);
      }
    }
  }

  private createSession(nowMs: number): { sessionId: string; store: DemoScenarioStore; isNew: true } {
    // Evict least-recently-used entry if at capacity
    while (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.sessions.get(oldestKey);
      oldest?.store.disposeSubscribers();
      this.sessions.delete(oldestKey);
    }

    const sessionId = randomBytes(16).toString('hex');
    const store = new DemoScenarioStore();
    this.sessions.set(sessionId, { store, lastAccessedAt: nowMs });
    return { sessionId, store, isNew: true };
  }

  getExisting(existingSid?: string): { sessionId: string; store: DemoScenarioStore; isNew: false } | null {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    if (!existingSid || !VALID_SID_RE.test(existingSid)) {
      return null;
    }
    const found = this.sessions.get(existingSid);
    if (!found) {
      return null;
    }
    // Refresh LRU position
    this.sessions.delete(existingSid);
    found.lastAccessedAt = nowMs;
    this.sessions.set(existingSid, found);
    return { sessionId: existingSid, store: found.store, isNew: false };
  }

  createNew(): { sessionId: string; store: DemoScenarioStore; isNew: true } {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    return this.createSession(nowMs);
  }

  getOrCreate(existingSid?: string): { sessionId: string; store: DemoScenarioStore; isNew: boolean } {
    return this.getExisting(existingSid) ?? this.createSession(this.now());
  }

  has(sessionId: string): boolean {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    return this.sessions.has(sessionId);
  }

  close(): void {
    for (const entry of this.sessions.values()) {
      entry.store.disposeSubscribers();
    }
    this.sessions.clear();
  }
}
