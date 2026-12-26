/**
 * @module @kb-labs/workflow-daemon/api/authoring-api
 *
 * Lossless YAML authoring, surgical CST/AST patch preview, durable staged save
 * protocol (ADR-0072 P0.3 / P0.4, S-454), and pure static dry-run simulator.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import {
  createErrorEnvelope,
  type BaseDocument,
  type IDocumentDatabase,
  type ILogger,
} from '@kb-labs/core-platform';
import type { ForwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { OperationObserver } from '@kb-labs/shared-http';
import {
  AUTHORING_ROUTES,
  WorkflowSpecSchema,
  evaluateExpression,
  extractExpressions,
  getBuiltinSchema,
  getWorkflowSecretNames,
  makeAnonymousStepKey,
  makeJobNodeId,
  makeStepNodeId,
  resolveValue,
  StagedSavePlanSchema,
  validateWorkflowGraph,
  type DerivedPermissionsSummary,
  type ExpressionContext,
  type GraphValidationIssue,
  type GraphValidationIssueCode,
  type IsolationProfile,
  type JobSpec,
  type RerunMode,
  type StagedSavePlan,
  type StepSpec,
  type WorkflowSourcePatch,
  type WorkflowSpec,
} from '@kb-labs/workflow-contracts';
import {
  applySourcePatch,
  parseWorkflowSource,
  projectWorkflowGraph,
  type TextRangeEdit,
  type UnsupportedYamlConstruct,
  type WorkflowGraphProjection,
  type WorkflowService,
  type YamlSyntaxError,
} from '@kb-labs/workflow-engine';
import { isWorkflowSecuredMode, requireWorkflowPermission } from './auth-guard.js';

export interface RegisterAuthoringAPIOptions {
  readonly server: FastifyInstance;
  readonly workspaceRoot: string;
  readonly logger: ILogger;
  readonly observability: OperationObserver;
  readonly projectId?: string;
  readonly workflowService?: WorkflowService;
  readonly documentDatabase?: IDocumentDatabase;
}

export interface AuthoringValidationIssue {
  readonly code: GraphValidationIssueCode | 'SCHEMA_VALIDATION_ERROR';
  readonly severity: 'error' | 'warning';
  readonly message: string;
  readonly nodeId?: string;
  readonly edgeId?: string;
  readonly jobKey?: string;
  readonly stepKey?: string;
  readonly fieldPath?: string;
  readonly relatedIds?: string[];
}

export type DryRunConditionResult = 'true' | 'false' | 'unknown' | 'skipped_by_job';
export type DryRunBranchOutcome = 'run' | 'skipped' | 'unknown';
export type DryRunStepClassification =
  | 'pure'
  | 'simulated'
  | 'sandbox_required'
  | 'synthetic_decision';
export type DryRunStepStatus =
  | 'unknown'
  | 'skipped'
  | 'pure'
  | 'simulated'
  | 'sandbox_required'
  | 'synthetic_decision';

export interface DryRunStepResult {
  readonly nodeId: string;
  readonly jobKey: string;
  readonly stepKey: string;
  readonly index: number;
  readonly name: string;
  readonly uses?: string;
  readonly conditionResult: DryRunConditionResult;
  readonly outcome: DryRunBranchOutcome;
  readonly classification: DryRunStepClassification;
  readonly status: DryRunStepStatus;
  readonly reason?: string;
  readonly unresolvedInputs: readonly string[];
}

export interface DryRunJobResult {
  readonly jobId: string;
  readonly nodeId: string;
  readonly needs: readonly string[];
  readonly runsOn: JobSpec['runsOn'];
  readonly conditionResult: 'true' | 'false' | 'unknown';
  readonly status: DryRunBranchOutcome;
  readonly reason?: string;
  readonly steps: readonly DryRunStepResult[];
}

export interface AuthoringWorkflowSummary {
  readonly workflowId: string;
  readonly fileName: string;
  readonly filePath: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly documentHash: string;
  readonly parseStatus: 'valid' | 'invalid';
  readonly syntaxErrorCount: number;
  readonly unsupportedConstructCount: number;
  readonly validationErrorCount: number;
  readonly jobCount: number;
  readonly stepCount: number;
  readonly manualEnabled: boolean;
  readonly derivedPermissions: DerivedPermissionsSummary;
  readonly updatedAt: string;
}

interface WorkflowSavePlanDoc extends BaseDocument {
  planId: string;
  projectId: string;
  workflowKey: string;
  status: StagedSavePlan['status'];
  plan: StagedSavePlan;
}

interface SavePlanStore {
  create(plan: StagedSavePlan): Promise<void>;
  update(plan: StagedSavePlan): Promise<void>;
  get(planId: string): Promise<StagedSavePlan | null>;
}

const SAVE_PLANS_COLLECTION = 'workflow_save_plans';
const WORKFLOW_RUN_RECORDS_COLLECTION = 'workflow_run_records_v1';
const SAFE_WORKFLOW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const RESERVED_PUBLISH_FILES = new Set([
  'workflow.yaml',
  'metadata.json',
  'trigger-template.json',
  'package.json',
  'readme.md',
]);

const workflowWriteLocks = new Map<string, Promise<unknown>>();

async function withWorkflowWriteLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = workflowWriteLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  const chained = prev.then(() => current, () => current);
  workflowWriteLocks.set(lockKey, chained);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (workflowWriteLocks.get(lockKey) === chained) {
      workflowWriteLocks.delete(lockKey);
    }
  }
}

interface StoredRunRecordDoc extends BaseDocument {
  projectId: string;
  runId: string;
  revision?: number;
  payload?: string;
}

async function lookupAuthoritativeRun(
  documentDatabase: IDocumentDatabase | undefined,
  projectId: string,
  runId: string,
): Promise<StoredRunRecordDoc | null> {
  if (!documentDatabase) {
    return null;
  }
  const docs = await documentDatabase.find<StoredRunRecordDoc>(
    WORKFLOW_RUN_RECORDS_COLLECTION,
    { projectId, runId },
    { limit: 1 },
  );
  return docs[0] ?? null;
}

function isUnsafePublishScriptPath(scriptName: string): boolean {
  if (
    !scriptName ||
    scriptName.includes('\0') ||
    scriptName.includes('\\') ||
    scriptName.startsWith('/') ||
    scriptName.includes('..') ||
    isAbsolute(scriptName)
  ) {
    return true;
  }
  const segments = scriptName.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return true;
  }
  return RESERVED_PUBLISH_FILES.has(scriptName) || RESERVED_PUBLISH_FILES.has(scriptName.toLowerCase());
}
const QUOTED_LITERAL_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g;
const SECRET_REF_RE = /\bsecrets\.([a-zA-Z0-9_-]+)/g;
const STEP_OUTPUT_REF_RE = /\bsteps\.([a-zA-Z0-9_-]+)\.outputs(?:\.([a-zA-Z0-9_.-]+))?/g;
const JOB_OUTPUT_REF_RE = /\bjobs\.([a-zA-Z0-9_-]+)\.outputs(?:\.([a-zA-Z0-9_.-]+))?/g;

const ISOLATION_PERMISSIVENESS: Readonly<Record<IsolationProfile, number>> = {
  strict: 0,
  balanced: 1,
  relaxed: 2,
};

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripQuotedLiterals(expr: string): string {
  return expr.replace(QUOTED_LITERAL_RE, '""');
}

function emptyDerivedPermissions(): DerivedPermissionsSummary {
  return {
    secrets: [],
    plugins: [],
    commands: [],
    subWorkflows: [],
    usesShell: false,
    usesWorkspacePatch: false,
    usesApproval: false,
    usesWaitEvent: false,
    isolationProfiles: [],
  };
}

function extractPluginIdFromUses(pluginRef: string): string {
  const withoutHash = pluginRef.split('#')[0] ?? pluginRef;
  const parts = withoutHash.split('/');
  if (parts[0]?.startsWith('@') && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  const firstSegment = parts[0] ?? withoutHash;
  const colonIdx = firstSegment.indexOf(':');
  return colonIdx > 0 ? firstSegment.slice(0, colonIdx) : firstSegment;
}

function collectStringsDeep(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStringsDeep(item, out);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value)) {
      collectStringsDeep(entry, out);
    }
  }
}

function collectJobSteps(job: JobSpec): StepSpec[] {
  const allSteps: StepSpec[] = [...job.steps];
  if (job.hooks) {
    for (const hookSteps of Object.values(job.hooks)) {
      if (Array.isArray(hookSteps)) {
        allSteps.push(...hookSteps);
      }
    }
  }
  return allSteps;
}

/**
 * Derive effective workflow capabilities (plugins, commands, sub-workflows,
 * builtins, MCP references, secrets, and isolation profiles) directly from a
 * validated `WorkflowSpec`.
 */
export function deriveWorkflowPermissions(spec: WorkflowSpec): DerivedPermissionsSummary {
  const secrets = new Set<string>(getWorkflowSecretNames(spec));
  const plugins = new Set<string>();
  const commands = new Set<string>();
  const subWorkflows = new Set<string>();
  const isolationProfiles = new Set<IsolationProfile>();

  let usesShell = false;
  let usesWorkspacePatch = false;
  let usesApproval = false;
  let usesWaitEvent = false;

  if (spec.isolation) {
    isolationProfiles.add(spec.isolation);
  }

  for (const job of Object.values(spec.jobs)) {
    if (job.isolation) {
      isolationProfiles.add(job.isolation);
    }
    for (const step of collectJobSteps(job)) {
      if (typeof step.run === 'string' && step.run.length > 0) {
        usesShell = true;
      }
      const uses = step.uses;
      if (uses === 'builtin:shell') {
        usesShell = true;
      } else if (uses === 'builtin:workspace-patch') {
        usesWorkspacePatch = true;
      } else if (uses === 'builtin:approval') {
        usesApproval = true;
      } else if (uses === 'builtin:wait-event') {
        usesWaitEvent = true;
      } else if (uses === 'builtin:gate') {
        // Pure control-flow builtin
      } else if (typeof uses === 'string' && uses.length > 0) {
        if (uses.startsWith('command:')) {
          const cmd = uses.slice('command:'.length).trim();
          if (cmd) {
            commands.add(cmd);
          }
        } else if (uses.startsWith('workflow:')) {
          const subWf = uses.slice('workflow:'.length).trim();
          if (subWf) {
            subWorkflows.add(subWf);
          }
        } else if (uses.startsWith('plugin:')) {
          const pluginId = extractPluginIdFromUses(uses.slice('plugin:'.length).trim());
          if (pluginId) {
            plugins.add(pluginId);
          }
        } else if (uses.startsWith('mcp:')) {
          plugins.add(uses.trim());
        } else if (!uses.startsWith('builtin:')) {
          const pluginId = extractPluginIdFromUses(uses.trim());
          if (pluginId) {
            plugins.add(pluginId);
          }
        }
      }

      if (step.with && typeof step.with.mcpServer === 'string' && step.with.mcpServer.trim()) {
        plugins.add(`mcp:${step.with.mcpServer.trim()}`);
      }
    }
  }

  // Scan all expression strings across the spec for `secrets.<NAME>` references.
  const allStrings: string[] = [];
  collectStringsDeep(spec, allStrings);
  for (const str of allStrings) {
    for (const expr of extractExpressions(str)) {
      const sanitized = stripQuotedLiterals(expr);
      SECRET_REF_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = SECRET_REF_RE.exec(sanitized)) !== null) {
        if (match[1]) {
          secrets.add(match[1]);
        }
      }
    }
  }

  return {
    secrets: [...secrets].sort(),
    plugins: [...plugins].sort(),
    commands: [...commands].sort(),
    subWorkflows: [...subWorkflows].sort(),
    usesShell,
    usesWorkspacePatch,
    usesApproval,
    usesWaitEvent,
    isolationProfiles: [...isolationProfiles].sort(),
  };
}

function didPermissionsWiden(
  before: DerivedPermissionsSummary,
  after: DerivedPermissionsSummary,
): boolean {
  const addedInSet = (prev: readonly string[], next: readonly string[]): boolean => {
    const prevSet = new Set(prev);
    return next.some((item) => !prevSet.has(item));
  };

  if (addedInSet(before.secrets, after.secrets)) { return true; }
  if (addedInSet(before.plugins, after.plugins)) { return true; }
  if (addedInSet(before.commands, after.commands)) { return true; }
  if (addedInSet(before.subWorkflows, after.subWorkflows)) { return true; }
  if (!before.usesShell && after.usesShell) { return true; }
  if (!before.usesWorkspacePatch && after.usesWorkspacePatch) { return true; }
  if (!before.usesApproval && after.usesApproval) { return true; }
  if (!before.usesWaitEvent && after.usesWaitEvent) { return true; }

  const beforeMax = before.isolationProfiles.reduce(
    (max, profile) => Math.max(max, ISOLATION_PERMISSIVENESS[profile]),
    -1,
  );
  const afterMax = after.isolationProfiles.reduce(
    (max, profile) => Math.max(max, ISOLATION_PERMISSIVENESS[profile]),
    -1,
  );
  if (beforeMax >= 0 && afterMax > beforeMax) { return true; }

  return false;
}

function mapZodErrorToIssues(error: {
  readonly issues: ReadonlyArray<{ readonly message: string; readonly path: ReadonlyArray<PropertyKey> }>;
}): AuthoringValidationIssue[] {
  return error.issues.map((issue) => ({
    code: 'SCHEMA_VALIDATION_ERROR',
    severity: 'error',
    message: issue.message,
    fieldPath: issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)',
  }));
}

interface SourceAnalysis {
  readonly documentHash: string;
  readonly parseStatus: 'valid' | 'invalid';
  readonly syntaxErrors: readonly YamlSyntaxError[];
  readonly unsupportedConstructs: readonly UnsupportedYamlConstruct[];
  readonly spec: WorkflowSpec | null;
  readonly validationIssues: readonly AuthoringValidationIssue[];
  readonly graphProjection: WorkflowGraphProjection | null;
  readonly derivedPermissions: DerivedPermissionsSummary;
}

function analyzeWorkflowSource(workflowId: string, rawYaml: string): SourceAnalysis {
  const parsed = parseWorkflowSource(rawYaml);
  if (parsed.parseStatus === 'invalid' || !parsed.specPreview) {
    return {
      documentHash: parsed.documentHash,
      parseStatus: parsed.parseStatus,
      syntaxErrors: parsed.syntaxErrors,
      unsupportedConstructs: parsed.unsupportedConstructs,
      spec: null,
      validationIssues:
        parsed.parseStatus === 'valid'
          ? [
              {
                code: 'SCHEMA_VALIDATION_ERROR',
                severity: 'error',
                message: 'Workflow YAML root document must be a mapping object.',
                fieldPath: '(root)',
              },
            ]
          : [],
      graphProjection: null,
      derivedPermissions: emptyDerivedPermissions(),
    };
  }

  const schemaResult = WorkflowSpecSchema.safeParse(parsed.specPreview);
  if (!schemaResult.success) {
    return {
      documentHash: parsed.documentHash,
      parseStatus: 'valid',
      syntaxErrors: parsed.syntaxErrors,
      unsupportedConstructs: parsed.unsupportedConstructs,
      spec: null,
      validationIssues: mapZodErrorToIssues(schemaResult.error),
      graphProjection: null,
      derivedPermissions: emptyDerivedPermissions(),
    };
  }

  const spec = schemaResult.data;
  const graphIssues: GraphValidationIssue[] = validateWorkflowGraph(spec, {
    workflowKey: workflowId,
  });
  const graphProjection = projectWorkflowGraph(spec, { workflowKey: workflowId });
  const derivedPermissions = deriveWorkflowPermissions(spec);

  return {
    documentHash: parsed.documentHash,
    parseStatus: 'valid',
    syntaxErrors: parsed.syntaxErrors,
    unsupportedConstructs: parsed.unsupportedConstructs,
    spec,
    validationIssues: graphIssues,
    graphProjection,
    derivedPermissions,
  };
}

// ─── Path confinement inside <workspaceRoot>/.kb/workflows/ ──────────────────

type ValidatedWorkflowId =
  | { readonly ok: true; readonly canonicalId: string; readonly explicitExtension?: '.yaml' | '.yml' }
  | { readonly ok: false; readonly message: string };

function validateWorkflowIdParam(rawId: string): ValidatedWorkflowId {
  if (typeof rawId !== 'string' || rawId.length === 0) {
    return { ok: false, message: 'Workflow ID must be a non-empty string.' };
  }
  const lower = rawId.toLowerCase();
  if (
    rawId.includes('\0') ||
    rawId.includes('/') ||
    rawId.includes('\\') ||
    rawId.includes('..') ||
    rawId.startsWith('.') ||
    lower.includes('%2f') ||
    lower.includes('%5c') ||
    lower.includes('%2e')
  ) {
    return { ok: false, message: `Invalid workflow ID "${rawId}": path traversal or separator characters are not allowed.` };
  }
  if (!SAFE_WORKFLOW_ID_RE.test(rawId)) {
    return { ok: false, message: `Invalid workflow ID "${rawId}": must start with an alphanumeric character and contain only letters, digits, ".", "_", or "-".` };
  }

  if (rawId.endsWith('.yaml')) {
    const stem = rawId.slice(0, -'.yaml'.length);
    if (!stem) {
      return { ok: false, message: `Invalid workflow ID "${rawId}".` };
    }
    return { ok: true, canonicalId: stem, explicitExtension: '.yaml' };
  }
  if (rawId.endsWith('.yml')) {
    const stem = rawId.slice(0, -'.yml'.length);
    if (!stem) {
      return { ok: false, message: `Invalid workflow ID "${rawId}".` };
    }
    return { ok: true, canonicalId: stem, explicitExtension: '.yml' };
  }
  return { ok: true, canonicalId: rawId };
}

function isInsideDirectory(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.includes(sep);
}

type ResolvedWorkflowTarget =
  | {
      readonly ok: true;
      readonly canonicalId: string;
      readonly fileName: string;
      readonly filePath: string;
      readonly absolutePath: string;
      readonly exists: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403;
      readonly message: string;
    };

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function assertPathConfinedToWorkflowsDir(
  workflowsDir: string,
  candidatePath: string,
  checkRealpath: boolean,
): Promise<boolean> {
  if (!isInsideDirectory(workflowsDir, candidatePath)) {
    return false;
  }
  if (!checkRealpath) {
    return true;
  }
  try {
    const [realDir, realFile] = await Promise.all([
      realpath(workflowsDir),
      realpath(candidatePath),
    ]);
    return isInsideDirectory(realDir, realFile);
  } catch {
    return false;
  }
}

async function resolveWorkflowTarget(
  workflowsDir: string,
  rawId: string,
): Promise<ResolvedWorkflowTarget> {
  const validated = validateWorkflowIdParam(rawId);
  if (!validated.ok) {
    return { ok: false, status: 400, message: validated.message };
  }

  const candidateNames: string[] = validated.explicitExtension
    ? [`${validated.canonicalId}${validated.explicitExtension}`]
    : [`${validated.canonicalId}.yaml`, `${validated.canonicalId}.yml`];

  for (const fileName of candidateNames) {
    const absolutePath = resolve(workflowsDir, fileName);
    if (!isInsideDirectory(workflowsDir, absolutePath)) {
      return { ok: false, status: 403, message: 'Resolved workflow path escapes .kb/workflows directory.' };
    }
    if (await fileExists(absolutePath)) {
      const confined = await assertPathConfinedToWorkflowsDir(workflowsDir, absolutePath, true);
      if (!confined) {
        return { ok: false, status: 403, message: 'Workflow file symlink escapes .kb/workflows directory.' };
      }
      const info = await stat(absolutePath);
      if (!info.isFile()) {
        return { ok: false, status: 400, message: 'Workflow target is not a regular file.' };
      }
      return {
        ok: true,
        canonicalId: validated.canonicalId,
        fileName,
        filePath: `.kb/workflows/${fileName}`,
        absolutePath,
        exists: true,
      };
    }
  }

  const defaultFileName = candidateNames[0]!;
  const defaultAbsolutePath = resolve(workflowsDir, defaultFileName);
  if (!isInsideDirectory(workflowsDir, defaultAbsolutePath)) {
    return { ok: false, status: 403, message: 'Resolved workflow path escapes .kb/workflows directory.' };
  }
  return {
    ok: true,
    canonicalId: validated.canonicalId,
    fileName: defaultFileName,
    filePath: `.kb/workflows/${defaultFileName}`,
    absolutePath: defaultAbsolutePath,
    exists: false,
  };
}

// ─── Recoverable StagedSavePlan store ────────────────────────────────────────

function createSavePlanStore(documentDatabase?: IDocumentDatabase): SavePlanStore {
  if (documentDatabase) {
    let collectionReady: Promise<void> | undefined;
    const ensureReady = async (): Promise<void> => {
      if (typeof documentDatabase.ensureCollection !== 'function') {
        return;
      }
      if (!collectionReady) {
        collectionReady = documentDatabase
          .ensureCollection(SAVE_PLANS_COLLECTION, {
            indexes: [{ path: ['planId'], unique: true }],
          })
          .catch((error) => {
            collectionReady = undefined;
            throw error;
          });
      }
      await collectionReady;
    };

    return {
      async create(plan: StagedSavePlan): Promise<void> {
        await ensureReady();
        await documentDatabase.insertOne<WorkflowSavePlanDoc>(SAVE_PLANS_COLLECTION, {
          planId: plan.planId,
          projectId: plan.projectId,
          workflowKey: plan.workflowKey,
          status: plan.status,
          plan,
        });
      },
      async update(plan: StagedSavePlan): Promise<void> {
        await ensureReady();
        await documentDatabase.updateOne<WorkflowSavePlanDoc>(
          SAVE_PLANS_COLLECTION,
          { planId: plan.planId },
          { $set: { status: plan.status, plan } },
        );
      },
      async get(planId: string): Promise<StagedSavePlan | null> {
        await ensureReady();
        const docs = await documentDatabase.find<WorkflowSavePlanDoc>(
          SAVE_PLANS_COLLECTION,
          { planId },
          { limit: 1 },
        );
        return docs[0]?.plan ?? null;
      },
    };
  }

  const memoryStore = new Map<string, StagedSavePlan>();
  return {
    async create(plan: StagedSavePlan): Promise<void> {
      memoryStore.set(plan.planId, plan);
    },
    async update(plan: StagedSavePlan): Promise<void> {
      memoryStore.set(plan.planId, plan);
    },
    async get(planId: string): Promise<StagedSavePlan | null> {
      return memoryStore.get(planId) ?? null;
    },
  };
}

// ─── Pure Static Dry-Run Simulator ───────────────────────────────────────────

function unwrapConditionExpression(rawIf: string): string {
  const trimmed = rawIf.trim();
  const match = trimmed.match(/^\$\{\{\s*([\s\S]+?)\s*\}\}$/);
  return match ? match[1]!.trim() : trimmed;
}

function findUnavailableOutputReferences(expression: string): string[] {
  const sanitized = stripQuotedLiterals(expression);
  const refs: string[] = [];

  STEP_OUTPUT_REF_RE.lastIndex = 0;
  let stepMatch: RegExpExecArray | null;
  while ((stepMatch = STEP_OUTPUT_REF_RE.exec(sanitized)) !== null) {
    refs.push(stepMatch[0]);
  }

  JOB_OUTPUT_REF_RE.lastIndex = 0;
  let jobMatch: RegExpExecArray | null;
  while ((jobMatch = JOB_OUTPUT_REF_RE.exec(sanitized)) !== null) {
    refs.push(jobMatch[0]);
  }

  return [...new Set(refs)];
}

function collectUnresolvedStepInputs(step: StepSpec): string[] {
  const strings: string[] = [];
  if (step.with) {
    collectStringsDeep(step.with, strings);
  }
  if (step.env) {
    collectStringsDeep(step.env, strings);
  }
  const refs = new Set<string>();
  for (const str of strings) {
    for (const expr of extractExpressions(str)) {
      for (const ref of findUnavailableOutputReferences(expr)) {
        refs.add(ref);
      }
    }
  }
  return [...refs];
}

function classifyStepForDryRun(step: StepSpec): DryRunStepClassification {
  const uses = step.uses ?? (typeof step.run === 'string' ? 'builtin:shell' : undefined);
  if (uses) {
    const builtin = getBuiltinSchema(uses);
    if (builtin) {
      if (builtin.testBehavior === 'sandbox_required') { return 'sandbox_required'; }
      if (builtin.testBehavior === 'pure') { return 'pure'; }
      if (builtin.testBehavior === 'synthetic_decision') { return 'synthetic_decision'; }
      return 'simulated';
    }
  }
  // External plugin / command / MCP / sub-workflow / unknown capability: always simulated.
  return 'simulated';
}

function evaluateStaticCondition(
  rawIf: string | undefined,
  context: ExpressionContext,
): { readonly result: 'true' | 'false' | 'unknown'; readonly reason?: string } {
  if (rawIf === undefined || rawIf.trim().length === 0) {
    return { result: 'true' };
  }
  const inner = unwrapConditionExpression(rawIf);
  const unavailableRefs = findUnavailableOutputReferences(inner);
  if (unavailableRefs.length > 0) {
    return {
      result: 'unknown',
      reason: `Condition depends on unexecuted output: ${unavailableRefs.join(', ')}`,
    };
  }
  const evaluated = evaluateExpression(inner, context);
  return {
    result: evaluated ? 'true' : 'false',
    ...(!evaluated ? { reason: `Condition "${inner}" evaluated to false` } : {}),
  };
}

function sortJobsTopologically(jobs: Record<string, JobSpec>): string[] {
  const jobKeys = Object.keys(jobs);
  const jobSet = new Set(jobKeys);
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: string[] = [];

  const visit = (jobKey: string): void => {
    if (visited.has(jobKey) || visiting.has(jobKey)) {
      return;
    }
    visiting.add(jobKey);
    for (const dep of jobs[jobKey]?.needs ?? []) {
      if (jobSet.has(dep)) {
        visit(dep);
      }
    }
    visiting.delete(jobKey);
    visited.add(jobKey);
    ordered.push(jobKey);
  };

  for (const jobKey of jobKeys) {
    visit(jobKey);
  }
  return ordered;
}

function runPureStaticDryRun(
  spec: WorkflowSpec,
  input: {
    readonly triggerData?: Record<string, unknown>;
    readonly inputs?: Record<string, unknown>;
    readonly env?: Record<string, string>;
    readonly context?: Record<string, unknown>;
  },
): { readonly jobs: DryRunJobResult[]; readonly steps: DryRunStepResult[] } {
  const resolvedInputs: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(spec.inputs ?? {})) {
    if (field.default !== undefined) {
      resolvedInputs[key] = field.default;
    }
  }
  if (input.inputs) {
    Object.assign(resolvedInputs, input.inputs);
  }

  const baseEnv: Record<string, string> = {
    ...(spec.env ?? {}),
    ...(input.env ?? {}),
  };

  const baseTrigger: ExpressionContext['trigger'] = {
    type: input.triggerData ? 'event' : 'manual',
    actor: 'dry-run',
    ...(input.triggerData ? { data: input.triggerData } : {}),
  };

  const orderedJobKeys = sortJobsTopologically(spec.jobs);
  const jobOutcomes = new Map<string, DryRunBranchOutcome>();
  const jobResults: DryRunJobResult[] = [];
  const flatSteps: DryRunStepResult[] = [];

  for (const jobKey of orderedJobKeys) {
    const job = spec.jobs[jobKey]!;
    const needs = job.needs ?? [];
    const jobEnv: Record<string, string> = { ...baseEnv, ...(job.env ?? {}) };
    const jobExprCtx: ExpressionContext = {
      env: jobEnv,
      trigger: baseTrigger,
      steps: {},
      jobs: {},
      inputs: resolvedInputs,
      ...(input.context ? { context: input.context } : {}),
    };

    const skippedDep = needs.find((dep) => jobOutcomes.get(dep) === 'skipped');
    const unknownDep = needs.find((dep) => jobOutcomes.get(dep) === 'unknown');
    const ownCond = evaluateStaticCondition(job.if, jobExprCtx);

    let jobStatus: DryRunBranchOutcome;
    let jobReason: string | undefined = ownCond.reason;
    if (ownCond.result === 'false') {
      jobStatus = 'skipped';
    } else if (skippedDep) {
      jobStatus = 'skipped';
      jobReason = `Dependency job "${skippedDep}" was skipped`;
    } else if (ownCond.result === 'unknown') {
      jobStatus = 'unknown';
    } else if (unknownDep) {
      jobStatus = 'unknown';
      jobReason = `Dependency job "${unknownDep}" has unknown branch outcome`;
    } else {
      jobStatus = 'run';
    }

    jobOutcomes.set(jobKey, jobStatus);

    const stepResults: DryRunStepResult[] = [];
    for (let i = 0; i < job.steps.length; i += 1) {
      const step = job.steps[i]!;
      const stepKey = step.id ?? makeAnonymousStepKey(String(i));
      const nodeId = makeStepNodeId(jobKey, stepKey);
      const classification = classifyStepForDryRun(step);
      const unresolvedInputs = collectUnresolvedStepInputs(step);
      const stepExprCtx: ExpressionContext = {
        ...jobExprCtx,
        env: { ...jobEnv, ...(step.env ?? {}) },
      };

      let conditionResult: DryRunConditionResult;
      let outcome: DryRunBranchOutcome;
      let status: DryRunStepStatus;
      let reason: string | undefined;

      if (jobStatus === 'skipped') {
        conditionResult = 'skipped_by_job';
        outcome = 'skipped';
        status = 'skipped';
        reason = jobReason ?? `Job "${jobKey}" was skipped`;
      } else {
        const stepCond = evaluateStaticCondition(step.if, stepExprCtx);
        conditionResult = stepCond.result;
        if (stepCond.result === 'false') {
          outcome = 'skipped';
          status = 'skipped';
          reason = stepCond.reason;
        } else if (stepCond.result === 'unknown') {
          outcome = 'unknown';
          status = 'unknown';
          reason = stepCond.reason;
        } else if (jobStatus === 'unknown') {
          outcome = 'unknown';
          status = 'unknown';
          reason = jobReason ?? `Job "${jobKey}" branch outcome is unknown`;
        } else {
          outcome = 'run';
          status = classification;
        }
      }

      const stepResult: DryRunStepResult = {
        nodeId,
        jobKey,
        stepKey,
        index: i,
        name: step.name,
        ...(step.uses ? { uses: step.uses } : {}),
        conditionResult,
        outcome,
        classification,
        status,
        ...(reason ? { reason } : {}),
        unresolvedInputs,
      };
      stepResults.push(stepResult);
      flatSteps.push(stepResult);
    }

    jobResults.push({
      jobId: jobKey,
      nodeId: makeJobNodeId(jobKey),
      needs,
      runsOn: job.runsOn,
      conditionResult: ownCond.result,
      status: jobStatus,
      ...(jobReason ? { reason: jobReason } : {}),
      steps: stepResults,
    });
  }

  return { jobs: jobResults, steps: flatSteps };
}

// ─── HTTP Route Registration ─────────────────────────────────────────────────

interface WorkflowIdParams {
  id: string;
}

interface PatchPreviewBody {
  baseDocumentHash?: string;
  rawYaml?: string;
  patches?: WorkflowSourcePatch[];
}

interface SavePlanBody {
  baseDocumentHash?: string;
  rawYaml?: string;
  patches?: WorkflowSourcePatch[];
  createNew?: boolean;
  forceOverwrite?: boolean;
  retryPlanId?: string;
}

interface DryRunBody {
  rawYaml?: string;
  triggerData?: Record<string, unknown>;
  inputs?: Record<string, unknown>;
  env?: Record<string, string>;
  context?: Record<string, unknown>;
}

interface TestStepBody {
  rawYaml?: string;
  jobKey?: string;
  stepIndex?: number;
  stepKey?: string;
  nodeId?: string;
  inputs?: Record<string, unknown>;
  triggerData?: Record<string, unknown>;
  pinnedUpstreamOutputs?: Record<string, unknown>;
  pinnedPayload?: Record<string, unknown>;
  syntheticDecision?: unknown;
}

interface RerunCompatibilityBody {
  mode?: RerunMode;
  sourceRunId?: string;
  sourceDocumentHash?: string;
  sourceRevision?: string;
  currentDocumentHash?: string;
  rawYaml?: string;
  targetJobKey?: string;
  targetStepKey?: string;
  jobKey?: string;
  stepKey?: string;
  changedNodeIds?: string[];
  originalInputHash?: string;
  currentInputHash?: string;
  artifactIntegrityValid?: boolean;
  pluginVersionsMatch?: boolean;
  executionScopeMatch?: boolean;
  authorizationValid?: boolean;
  upstreamAncestryValid?: boolean;
}

interface DeclaredPermissionsInput {
  secrets?: string[];
  plugins?: string[];
  commands?: string[];
  subWorkflows?: string[];
  usesShell?: boolean;
  usesWorkspacePatch?: boolean;
  usesApproval?: boolean;
  usesWaitEvent?: boolean;
}

interface PublishPreviewBody {
  rawYaml?: string;
  metadata?: Record<string, unknown>;
  readme?: string;
  scripts?: Record<string, string>;
  declaredPermissions?: DeclaredPermissionsInput;
  triggerTemplate?: Record<string, unknown>;
}

export interface PublishScanFinding {
  readonly code: string;
  readonly severity: 'blocking' | 'warning';
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly snippet: string;
}

export interface PublishPermissionDiff {
  readonly hasMismatch: boolean;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly declared: readonly string[];
  readonly derived: readonly string[];
  readonly missingDeclaredSecrets: readonly string[];
  readonly missingDeclaredPlugins: readonly string[];
  readonly missingDeclaredCommands: readonly string[];
  readonly missingDeclaredSubWorkflows: readonly string[];
  readonly missingDeclaredCapabilities: readonly string[];
  readonly extraDeclaredSecrets: readonly string[];
  readonly extraDeclaredPlugins: readonly string[];
  readonly extraDeclaredCommands: readonly string[];
  readonly extraDeclaredSubWorkflows: readonly string[];
}

// ─── Test-step helpers (S-453) ───────────────────────────────────────────────

function normalizePinnedOutputsForContext(
  pinned?: Record<string, unknown>,
): Record<string, { outputs: Record<string, string | number | boolean | object> }> {
  const result: Record<string, { outputs: Record<string, string | number | boolean | object> }> = {};
  if (!pinned) {
    return result;
  }
  for (const [stepKey, value] of Object.entries(pinned)) {
    if (stepKey === '__proto__' || stepKey === 'constructor' || stepKey === 'prototype') {
      continue;
    }
    const rawOutputs =
      isPlainRecord(value) && isPlainRecord(value.outputs) ? value.outputs : isPlainRecord(value) ? value : {};
    const sanitizedOutputs: Record<string, string | number | boolean | object> = {};
    for (const [outKey, outVal] of Object.entries(rawOutputs)) {
      if (outKey === '__proto__' || outKey === 'constructor' || outKey === 'prototype') {
        continue;
      }
      if (outVal !== null && outVal !== undefined) {
        sanitizedOutputs[outKey] = outVal as string | number | boolean | object;
      }
    }
    result[stepKey] = { outputs: sanitizedOutputs };
  }
  return result;
}

function evaluatePureGateStep(
  step: StepSpec,
  exprContext: ExpressionContext,
): {
  readonly decisionValue: unknown;
  readonly action: string;
  readonly restartFrom?: string;
  readonly skipTo?: string;
  readonly iteration: number;
  readonly maxIterationsReached: boolean;
} {
  const withCfg = step.with ?? {};
  const rawDecision = withCfg.decision;
  let decisionValue: unknown;
  if (typeof rawDecision === 'string') {
    const trimmed = rawDecision.trim();
    const exprMatch = trimmed.match(/^\$\{\{\s*([\s\S]+?)\s*\}\}$/);
    const exprBody = exprMatch ? exprMatch[1]!.trim() : trimmed;
    decisionValue = resolveValue(exprBody, exprContext);
  } else {
    decisionValue = rawDecision;
  }

  const routes = isPlainRecord(withCfg.routes) ? withCfg.routes : {};
  const decisionKey =
    decisionValue === undefined || decisionValue === null ? '' : String(decisionValue);
  const matchedRoute = Object.prototype.hasOwnProperty.call(routes, decisionKey)
    ? routes[decisionKey]
    : typeof withCfg.default === 'string'
      ? withCfg.default
      : isPlainRecord(withCfg.default)
        ? withCfg.default
        : 'fail';

  let action = 'fail';
  let restartFrom: string | undefined;
  let skipTo: string | undefined;

  if (typeof matchedRoute === 'string') {
    if (matchedRoute.startsWith('restartFrom:')) {
      action = 'restartFrom';
      restartFrom = matchedRoute.slice('restartFrom:'.length).trim();
    } else if (matchedRoute.startsWith('skipTo:')) {
      action = 'skipTo';
      skipTo = matchedRoute.slice('skipTo:'.length).trim();
    } else {
      action = matchedRoute;
    }
  } else if (isPlainRecord(matchedRoute)) {
    action = typeof matchedRoute.action === 'string' ? matchedRoute.action : 'fail';
    if (typeof matchedRoute.restartFrom === 'string') {
      restartFrom = matchedRoute.restartFrom;
    }
    if (typeof matchedRoute.skipTo === 'string') {
      skipTo = matchedRoute.skipTo;
    }
  }

  return {
    decisionValue,
    action,
    ...(restartFrom ? { restartFrom } : {}),
    ...(skipTo ? { skipTo } : {}),
    iteration: 1,
    maxIterationsReached: false,
  };
}

// ─── Rerun compatibility helpers (ADR-0072 P0.5) ────────────────────────────

function computeDownstreamJobReachability(
  jobs: Record<string, JobSpec>,
  startJobKeys: ReadonlySet<string>,
): Set<string> {
  const dependents = new Map<string, string[]>();
  for (const [jobKey, job] of Object.entries(jobs)) {
    for (const dep of job.needs ?? []) {
      const list = dependents.get(dep) ?? [];
      list.push(jobKey);
      dependents.set(dep, list);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [...startJobKeys];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of dependents.get(current) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return visited;
}

// ─── Publish preview scanner helpers (S-459) ─────────────────────────────────

interface ScanRule {
  readonly code: string;
  readonly severity: 'blocking' | 'warning';
  readonly pattern: RegExp;
  readonly message: string;
  readonly redactSnippet: boolean;
}

const PUBLISH_SCAN_RULES: readonly ScanRule[] = [
  {
    code: 'SECRET_PEM_BLOCK',
    severity: 'blocking',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    message: 'Embedded PEM private key detected in distributable artifact.',
    redactSnippet: true,
  },
  {
    code: 'SECRET_JWT',
    severity: 'blocking',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    message: 'JWT token detected in distributable artifact.',
    redactSnippet: true,
  },
  {
    code: 'SECRET_GITHUB_TOKEN',
    severity: 'blocking',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    message: 'GitHub token detected in distributable artifact.',
    redactSnippet: true,
  },
  {
    code: 'SECRET_API_KEY_PREFIX',
    severity: 'blocking',
    pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}\b|\b(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/,
    message: 'API key detected in distributable artifact.',
    redactSnippet: true,
  },
  {
    code: 'SECRET_KB_TOKEN',
    severity: 'blocking',
    pattern: /\bkbl_(?:pat_|app_)?[A-Za-z0-9_-]{8,}\b/,
    message: 'KB Labs token detected in distributable artifact.',
    redactSnippet: true,
  },
  {
    code: 'SECRET_AWS_KEY',
    severity: 'blocking',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    message: 'AWS access key ID detected in distributable artifact.',
    redactSnippet: true,
  },
  {
    code: 'SECRET_BEARER_TOKEN',
    severity: 'blocking',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
    message: 'Bearer authorization token detected in distributable artifact.',
    redactSnippet: true,
  },
  {
    code: 'SECRET_ASSIGNMENT',
    severity: 'blocking',
    pattern: /["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|client[_-]?secret|signing[_-]?secret|webhook[_-]?secret|password|passwd|pwd|secret|token)["']?[ \t]*[:=][ \t]*["']?(?!\$\{\{)[^\s"',;}{]{4,}/i,
    message: 'Hardcoded secret assignment detected in distributable artifact.',
    redactSnippet: true,
  },
  {
    code: 'LOCAL_FILE_URL',
    severity: 'blocking',
    pattern: /\bfile:\/\/[^\s"')]+/i,
    message: 'Local file:// URL is not portable across Marketplace installs.',
    redactSnippet: false,
  },
  {
    code: 'LOCAL_ABS_PATH_MAC',
    severity: 'blocking',
    pattern: /(?:^|[\s"'=(:])\/Users\/[^\s"'),]+/,
    message: 'Local macOS absolute path (/Users/...) is not portable.',
    redactSnippet: false,
  },
  {
    code: 'LOCAL_ABS_PATH_LINUX',
    severity: 'blocking',
    pattern: /(?:^|[\s"'=(:])\/home\/[^\s"'),]+/,
    message: 'Local Linux absolute path (/home/...) is not portable.',
    redactSnippet: false,
  },
  {
    code: 'LOCAL_ABS_PATH_WINDOWS',
    severity: 'blocking',
    pattern: /[A-Za-z]:\\{1,2}(?:Users|Windows|Program Files|[\w.-]+)\\{1,2}[^\s"'),]*/i,
    message: 'Local Windows absolute path is not portable.',
    redactSnippet: false,
  },
  {
    code: 'LOCAL_HOST_URL',
    severity: 'blocking',
    pattern: /\bhttps?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\b/i,
    message: 'Hardcoded localhost/127.0.0.1 endpoint is not portable.',
    redactSnippet: false,
  },
  {
    code: 'HARDCODED_CONNECTION_BINDING',
    severity: 'blocking',
    pattern: /["']?(?:connectionId|grantId|subscriptionId)["']?\s*[:=]\s*["']?[a-zA-Z0-9._:-]+["']?/i,
    message: 'Hardcoded connectionId, grantId, or subscriptionId binding detected.',
    redactSnippet: false,
  },
  {
    code: 'HARDCODED_WEBHOOK_URL',
    severity: 'blocking',
    pattern: /https?:\/\/(?:hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks)\/[^\s"')]+/i,
    message: 'Hardcoded webhook URL detected in distributable artifact.',
    redactSnippet: true,
  },
  {
    code: 'HIDDEN_PIN_DATA_BINDING',
    severity: 'blocking',
    pattern: /\b(?:x-pin-data|pinData|pinnedOutputs)\s*[:=]/i,
    message: 'Pinned sample data must be stripped before Marketplace publication.',
    redactSnippet: false,
  },
];

function redactSecretsInLine(lineText: string): string {
  let sanitized = lineText;
  for (const rule of PUBLISH_SCAN_RULES) {
    if (!rule.redactSnippet) {
      continue;
    }
    const globalPattern = new RegExp(
      rule.pattern.source,
      rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`,
    );
    sanitized = sanitized.replace(globalPattern, '[REDACTED]');
  }
  return sanitized;
}

function scanArtifactFile(file: string, content: string): PublishScanFinding[] {
  const findings: PublishScanFinding[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? '';
    const redactedLine = redactSecretsInLine(lineText).trim().slice(0, 120);
    for (const rule of PUBLISH_SCAN_RULES) {
      if (rule.pattern.test(lineText)) {
        findings.push({
          code: rule.code,
          severity: rule.severity,
          file,
          line: i + 1,
          message: rule.message,
          snippet: rule.redactSnippet ? '[REDACTED]' : redactedLine,
        });
      }
    }
  }
  return findings;
}

function stripPublishBindingsDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripPublishBindingsDeep);
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (
      key === 'pinData' ||
      key === 'x-pin-data' ||
      key === 'pins' ||
      key === 'connectionId' ||
      key === 'grantId' ||
      key === 'subscriptionId' ||
      key === 'position' ||
      key === 'x' ||
      key === 'y'
    ) {
      continue;
    }
    if (key === 'enabled' && typeof val === 'boolean') {
      out[key] = false;
      continue;
    }
    out[key] = stripPublishBindingsDeep(val);
  }
  return out;
}

function sanitizePackagedYaml(sourceYaml: string): string {
  try {
    const parsed: unknown = parseYaml(sourceYaml);
    if (!parsed || typeof parsed !== 'object') {
      return sourceYaml;
    }
    const sanitized = stripPublishBindingsDeep(parsed);
    return stringifyYaml(sanitized);
  } catch {
    return sourceYaml;
  }
}

function flattenDerivedPermissionTokens(derived: DerivedPermissionsSummary): string[] {
  const tokens: string[] = [
    ...derived.secrets.map((s) => `secret:${s}`),
    ...derived.plugins.map((p) => `plugin:${p}`),
    ...derived.commands.map((c) => `command:${c}`),
    ...derived.subWorkflows.map((w) => `workflow:${w}`),
  ];
  if (derived.usesShell) { tokens.push('builtin:shell'); }
  if (derived.usesWorkspacePatch) { tokens.push('builtin:workspace-patch'); }
  if (derived.usesApproval) { tokens.push('builtin:approval'); }
  if (derived.usesWaitEvent) { tokens.push('builtin:wait-event'); }
  return tokens.sort();
}

function flattenDeclaredPermissionTokens(declared?: DeclaredPermissionsInput): string[] {
  const tokens: string[] = [
    ...(declared?.secrets ?? []).map((s) => `secret:${s}`),
    ...(declared?.plugins ?? []).map((p) => `plugin:${p}`),
    ...(declared?.commands ?? []).map((c) => `command:${c}`),
    ...(declared?.subWorkflows ?? []).map((w) => `workflow:${w}`),
  ];
  if (declared?.usesShell) { tokens.push('builtin:shell'); }
  if (declared?.usesWorkspacePatch) { tokens.push('builtin:workspace-patch'); }
  if (declared?.usesApproval) { tokens.push('builtin:approval'); }
  if (declared?.usesWaitEvent) { tokens.push('builtin:wait-event'); }
  return [...new Set(tokens)].sort();
}

function computePublishPermissionDiff(
  derived: DerivedPermissionsSummary,
  declared?: DeclaredPermissionsInput,
): PublishPermissionDiff {
  const effectiveDeclared = declared ?? {};
  const dSecrets = new Set(effectiveDeclared.secrets ?? []);
  const dPlugins = new Set(effectiveDeclared.plugins ?? []);
  const dCommands = new Set(effectiveDeclared.commands ?? []);
  const dSubWorkflows = new Set(effectiveDeclared.subWorkflows ?? []);

  const missingDeclaredSecrets = derived.secrets.filter((s) => !dSecrets.has(s));
  const missingDeclaredPlugins = derived.plugins.filter((p) => !dPlugins.has(p));
  const missingDeclaredCommands = derived.commands.filter((c) => !dCommands.has(c));
  const missingDeclaredSubWorkflows = derived.subWorkflows.filter((w) => !dSubWorkflows.has(w));

  const missingDeclaredCapabilities: string[] = [];
  if (derived.usesShell && !effectiveDeclared.usesShell) {
    missingDeclaredCapabilities.push('builtin:shell');
  }
  if (derived.usesWorkspacePatch && !effectiveDeclared.usesWorkspacePatch) {
    missingDeclaredCapabilities.push('builtin:workspace-patch');
  }
  if (derived.usesApproval && !effectiveDeclared.usesApproval) {
    missingDeclaredCapabilities.push('builtin:approval');
  }
  if (derived.usesWaitEvent && !effectiveDeclared.usesWaitEvent) {
    missingDeclaredCapabilities.push('builtin:wait-event');
  }

  const derivedSecretSet = new Set(derived.secrets);
  const derivedPluginSet = new Set(derived.plugins);
  const derivedCommandSet = new Set(derived.commands);
  const derivedSubWorkflowSet = new Set(derived.subWorkflows);

  const extraDeclaredSecrets = [...dSecrets].filter((s) => !derivedSecretSet.has(s));
  const extraDeclaredPlugins = [...dPlugins].filter((p) => !derivedPluginSet.has(p));
  const extraDeclaredCommands = [...dCommands].filter((c) => !derivedCommandSet.has(c));
  const extraDeclaredSubWorkflows = [...dSubWorkflows].filter((w) => !derivedSubWorkflowSet.has(w));

  const added = [
    ...missingDeclaredSecrets.map((s) => `secret:${s}`),
    ...missingDeclaredPlugins.map((p) => `plugin:${p}`),
    ...missingDeclaredCommands.map((c) => `command:${c}`),
    ...missingDeclaredSubWorkflows.map((w) => `workflow:${w}`),
    ...missingDeclaredCapabilities,
  ].sort();

  const removed = [
    ...extraDeclaredSecrets.map((s) => `secret:${s}`),
    ...extraDeclaredPlugins.map((p) => `plugin:${p}`),
    ...extraDeclaredCommands.map((c) => `command:${c}`),
    ...extraDeclaredSubWorkflows.map((w) => `workflow:${w}`),
  ].sort();

  const hasMismatch = added.length > 0;

  return {
    hasMismatch,
    added,
    removed,
    declared: flattenDeclaredPermissionTokens(effectiveDeclared),
    derived: flattenDerivedPermissionTokens(derived),
    missingDeclaredSecrets,
    missingDeclaredPlugins,
    missingDeclaredCommands,
    missingDeclaredSubWorkflows,
    missingDeclaredCapabilities,
    extraDeclaredSecrets,
    extraDeclaredPlugins,
    extraDeclaredCommands,
    extraDeclaredSubWorkflows,
  };
}

function sendTargetResolutionError(
  reply: FastifyReply,
  target: Extract<ResolvedWorkflowTarget, { ok: false }>,
): FastifyReply {
  if (target.status === 403) {
    return reply.code(403).send({
      ok: false,
      code: 'KB_AUTH_FORBIDDEN',
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: PERMISSIONS.WORKFLOWS_READ },
        message: target.message,
      }),
    });
  }
  return reply.code(400).send({
    ok: false,
    code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
    error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
      message: target.message,
    }),
  });
}

function sendConflict(
  reply: FastifyReply,
  currentRawYaml: string,
  currentDocumentHash: string,
  message: string,
  plan?: StagedSavePlan,
): FastifyReply {
  return reply.code(409).send({
    ok: false,
    code: 'KB_RUNTIME_WORKFLOW_CONFLICT',
    error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_CONFLICT', {
      message,
    }),
    currentDocumentHash,
    currentRawYaml,
    ...(plan ? { plan } : {}),
  });
}

export function registerAuthoringAPI(options: RegisterAuthoringAPIOptions): void {
  const { server, workspaceRoot, logger, observability, projectId, documentDatabase } = options;
  const workflowsDir = resolve(workspaceRoot, '.kb', 'workflows');
  const savePlanStore = createSavePlanStore(documentDatabase);
  const resolvedProjectId = projectId ?? 'default';

  // GET /api/v1/workflows/authoring/list
  server.get(
    `/api/v1${AUTHORING_ROUTES.LIST}`,
    {
      schema: {
        tags: ['Workflow Authoring'],
        summary: 'List project .kb/workflows YAML files with authoring metadata',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (
        !requireWorkflowPermission(
          request.headers as ForwardedIdentityHeaders,
          reply,
          PERMISSIONS.WORKFLOWS_READ,
          { projectId },
        )
      ) {
        return;
      }

      return observability.observeOperation('workflow.authoring.list', async () => {
        let entries: string[];
        try {
          entries = await readdir(workflowsDir);
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
            return { ok: true, workflows: [] as AuthoringWorkflowSummary[] };
          }
          throw error;
        }

        const yamlFiles = entries
          .filter(
            (name) =>
              !name.startsWith('.') && (name.endsWith('.yaml') || name.endsWith('.yml')),
          )
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

        const workflows: AuthoringWorkflowSummary[] = [];
        for (const fileName of yamlFiles) {
          const absolutePath = resolve(workflowsDir, fileName);
          const confined = await assertPathConfinedToWorkflowsDir(
            workflowsDir,
            absolutePath,
            true,
          );
          if (!confined) {
            continue;
          }
          const fileStat = await lstat(absolutePath);
          if (!fileStat.isFile()) {
            continue;
          }
          const rawYaml = await readFile(absolutePath, 'utf8');
          const workflowId = fileName.replace(/\.(?:yaml|yml)$/, '');
          const parsed = parseWorkflowSource(rawYaml);
          const analysis = analyzeWorkflowSource(workflowId, rawYaml);

          const spec = analysis.spec;
          const jobCount = spec ? Object.keys(spec.jobs).length : 0;
          const stepCount = spec
            ? Object.values(spec.jobs).reduce((sum, job) => sum + job.steps.length, 0)
            : 0;
          const previewName =
            typeof parsed.specPreview?.name === 'string' && parsed.specPreview.name.trim()
              ? parsed.specPreview.name
              : workflowId;
          const previewVersion =
            typeof parsed.specPreview?.version === 'string'
              ? parsed.specPreview.version
              : undefined;
          const previewDescription =
            typeof parsed.specPreview?.description === 'string'
              ? parsed.specPreview.description
              : undefined;

          workflows.push({
            workflowId,
            fileName,
            filePath: `.kb/workflows/${fileName}`,
            name: spec?.name ?? previewName,
            ...(spec?.version ?? previewVersion
              ? { version: spec?.version ?? previewVersion }
              : {}),
            ...(spec?.description ?? previewDescription
              ? { description: spec?.description ?? previewDescription }
              : {}),
            documentHash: analysis.documentHash,
            parseStatus: analysis.parseStatus,
            syntaxErrorCount: analysis.syntaxErrors.length,
            unsupportedConstructCount: analysis.unsupportedConstructs.length,
            validationErrorCount: analysis.validationIssues.filter(
              (issue) => issue.severity === 'error',
            ).length,
            jobCount,
            stepCount,
            manualEnabled: spec?.on.manual === true,
            derivedPermissions: analysis.derivedPermissions,
            updatedAt: fileStat.mtime.toISOString(),
          });
        }

        return { ok: true, workflows };
      });
    },
  );

  // GET /api/v1/workflows/:id/source
  server.get<{ Params: WorkflowIdParams }>(
    `/api/v1${AUTHORING_ROUTES.SOURCE}`,
    {
      schema: {
        tags: ['Workflow Authoring'],
        summary: 'Read raw workflow YAML source with validation, graph projection, and derived permissions',
      },
    },
    async (request, reply) => {
      if (
        !requireWorkflowPermission(
          request.headers as ForwardedIdentityHeaders,
          reply,
          PERMISSIONS.WORKFLOWS_READ,
          { projectId },
        )
      ) {
        return;
      }

      const target = await resolveWorkflowTarget(workflowsDir, request.params.id);
      if (!target.ok) {
        return sendTargetResolutionError(reply, target);
      }
      if (!target.exists) {
        return reply.code(404).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
            message: `Workflow source "${target.canonicalId}" was not found in .kb/workflows.`,
          }),
        });
      }

      return observability.observeOperation('workflow.authoring.source', async () => {
        const rawYaml = await readFile(target.absolutePath, 'utf8');
        const analysis = analyzeWorkflowSource(target.canonicalId, rawYaml);

        return {
          ok: true,
          workflowId: target.canonicalId,
          filePath: target.filePath,
          rawYaml,
          documentHash: analysis.documentHash,
          parseStatus: analysis.parseStatus,
          syntaxErrors: analysis.syntaxErrors,
          unsupportedConstructs: analysis.unsupportedConstructs,
          validationIssues: analysis.validationIssues,
          graphProjection: analysis.graphProjection,
          derivedPermissions: analysis.derivedPermissions,
        };
      });
    },
  );

  // POST /api/v1/workflows/:id/patch-preview
  server.post<{ Params: WorkflowIdParams; Body: PatchPreviewBody }>(
    `/api/v1${AUTHORING_ROUTES.PATCH_PREVIEW}`,
    {
      schema: {
        tags: ['Workflow Authoring'],
        summary: 'Preview lossless CST/AST patches or live raw YAML edits with zero disk writes',
      },
    },
    async (request, reply) => {
      if (
        !requireWorkflowPermission(
          request.headers as ForwardedIdentityHeaders,
          reply,
          PERMISSIONS.WORKFLOWS_READ,
          { projectId },
        )
      ) {
        return;
      }

      const target = await resolveWorkflowTarget(workflowsDir, request.params.id);
      if (!target.ok) {
        return sendTargetResolutionError(reply, target);
      }

      const body = request.body ?? {};
      if (body.rawYaml !== undefined && typeof body.rawYaml !== 'string') {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'rawYaml must be a string when provided.',
          }),
        });
      }
      if (body.patches !== undefined && !Array.isArray(body.patches)) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'patches must be an array when provided.',
          }),
        });
      }
      if (body.baseDocumentHash !== undefined && typeof body.baseDocumentHash !== 'string') {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'baseDocumentHash must be a string when provided.',
          }),
        });
      }

      let diskYaml: string | null = null;
      let diskHash: string | null = null;
      if (target.exists) {
        diskYaml = await readFile(target.absolutePath, 'utf8');
        diskHash = sha256Hex(diskYaml);
      }

      if (body.rawYaml === undefined && diskYaml === null) {
        return reply.code(404).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
            message: `Workflow source "${target.canonicalId}" was not found in .kb/workflows.`,
          }),
        });
      }

      if (
        body.baseDocumentHash !== undefined &&
        diskHash !== null &&
        diskYaml !== null &&
        body.baseDocumentHash !== diskHash
      ) {
        return sendConflict(
          reply,
          diskYaml,
          diskHash,
          'Workflow source changed on disk since baseDocumentHash.',
        );
      }

      const baseYaml = body.rawYaml ?? diskYaml!;
      let nextRawYaml = baseYaml;
      let changed = diskYaml !== null ? nextRawYaml !== diskYaml : true;
      let changedRanges: readonly TextRangeEdit[] = [];

      if (body.patches !== undefined) {
        const patchResult = applySourcePatch(baseYaml, body.patches);
        if (!patchResult.ok) {
          return reply.code(422).send({
            ok: false,
            code: patchResult.code,
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
              message: patchResult.message,
            }),
            message: patchResult.message,
            ...(patchResult.line !== undefined ? { line: patchResult.line } : {}),
          });
        }
        nextRawYaml = patchResult.rawYaml;
        changed = patchResult.changed || (diskYaml !== null && nextRawYaml !== diskYaml);
        changedRanges = patchResult.changedRanges;
      }

      const analysis = analyzeWorkflowSource(target.canonicalId, nextRawYaml);
      return {
        ok: true,
        rawYaml: nextRawYaml,
        documentHash: analysis.documentHash,
        changed,
        changedRanges,
        parseStatus: analysis.parseStatus,
        syntaxErrors: analysis.syntaxErrors,
        unsupportedConstructs: analysis.unsupportedConstructs,
        validationIssues: analysis.validationIssues,
        graphProjection: analysis.graphProjection,
        derivedPermissions: analysis.derivedPermissions,
      };
    },
  );

  // POST /api/v1/workflows/:id/save-plan
  server.post<{ Params: WorkflowIdParams; Body: SavePlanBody }>(
    `/api/v1${AUTHORING_ROUTES.SAVE_PLAN}`,
    {
      schema: {
        tags: ['Workflow Authoring'],
        summary: 'Execute the durable staged save protocol with CAS and atomic rename',
      },
    },
    async (request, reply) => {
      const identity = requireWorkflowPermission(
        request.headers as ForwardedIdentityHeaders,
        reply,
        PERMISSIONS.WORKFLOWS_WRITE,
        { projectId },
      );
      if (!identity) {
        return;
      }
      if (identity.kind === 'identity' && identity.auth.source === 'recovery-session') {
        return reply.code(403).send({
          ok: false,
          code: 'KB_AUTH_FORBIDDEN',
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: PERMISSIONS.WORKFLOWS_WRITE },
            message: 'Break-glass recovery sessions cannot mutate workflow definitions.',
          }),
        });
      }

      const target = await resolveWorkflowTarget(workflowsDir, request.params.id);
      if (!target.ok) {
        return sendTargetResolutionError(reply, target);
      }

      const body = request.body ?? {};
      const createNew = body.createNew === true;
      const forceOverwrite = body.forceOverwrite === true;
      const retryPlanId =
        typeof body.retryPlanId === 'string' && body.retryPlanId.trim().length > 0
          ? body.retryPlanId.trim()
          : undefined;

      if (!createNew && !forceOverwrite && !retryPlanId && (typeof body.baseDocumentHash !== 'string' || !body.baseDocumentHash.trim())) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'baseDocumentHash is required unless createNew, forceOverwrite, or retryPlanId is provided.',
          }),
        });
      }
      if (body.rawYaml !== undefined && typeof body.rawYaml !== 'string') {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'rawYaml must be a string when provided.',
          }),
        });
      }
      if (body.patches !== undefined && !Array.isArray(body.patches)) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'patches must be an array when provided.',
          }),
        });
      }
      if (createNew && typeof body.rawYaml !== 'string') {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'rawYaml is required when createNew is true.',
          }),
        });
      }
      if (!createNew && !retryPlanId && body.rawYaml === undefined && body.patches === undefined) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'Either rawYaml or patches must be provided.',
          }),
        });
      }

      // Serialize all mutations for the same workflow file path inside this process.
      return withWorkflowWriteLock(target.absolutePath, async () => {
        // Optional idempotent retry of an existing StagedSavePlan
        let existingRetryPlan: StagedSavePlan | null = null;
        if (retryPlanId) {
          existingRetryPlan = await savePlanStore.get(retryPlanId);
          if (
            !existingRetryPlan ||
            existingRetryPlan.projectId !== resolvedProjectId ||
            existingRetryPlan.workflowKey !== target.canonicalId
          ) {
            return reply.code(404).send({
              ok: false,
              code: 'SAVE_PLAN_NOT_FOUND',
              error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
                message: `Save plan "${retryPlanId}" not found for workflow "${target.canonicalId}".`,
              }),
            });
          }
          if (existingRetryPlan.status === 'committed' && (await fileExists(target.absolutePath))) {
            const existingDiskRaw = await readFile(target.absolutePath, 'utf8');
            const existingDiskHash = sha256Hex(existingDiskRaw);
            if (existingDiskHash === existingRetryPlan.targetDocumentHash) {
              const existingAnalysis = analyzeWorkflowSource(target.canonicalId, existingDiskRaw);
              return {
                ok: true,
                changed: false,
                documentHash: existingDiskHash,
                plan: existingRetryPlan,
                derivedPermissions: existingAnalysis.derivedPermissions,
                graphProjection: existingAnalysis.graphProjection,
              };
            }
          }
        }

        // Preflight CAS check against disk (re-verified under write lock)
        const existsNow = await fileExists(target.absolutePath);
        let currentRawYaml: string | null = null;
        let currentHash: string;
        let displacedDocumentHash: string | undefined;

        if (createNew) {
          if (existsNow && !forceOverwrite) {
            const existingRaw = await readFile(target.absolutePath, 'utf8');
            return sendConflict(
              reply,
              existingRaw,
              sha256Hex(existingRaw),
              `Workflow "${target.canonicalId}" already exists on disk.`,
            );
          }
          if (existsNow && forceOverwrite) {
            currentRawYaml = await readFile(target.absolutePath, 'utf8');
            currentHash = sha256Hex(currentRawYaml);
            displacedDocumentHash = currentHash;
          } else {
            currentHash = body.baseDocumentHash?.trim() || 'new';
          }
        } else {
          if (!existsNow) {
            return reply.code(404).send({
              ok: false,
              code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
              error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
                message: `Workflow source "${target.canonicalId}" was not found in .kb/workflows.`,
              }),
            });
          }
          currentRawYaml = await readFile(target.absolutePath, 'utf8');
          currentHash = sha256Hex(currentRawYaml);
          const expectedBaseHash = body.baseDocumentHash ?? existingRetryPlan?.baseDocumentHash;
          if (!forceOverwrite && expectedBaseHash !== currentHash) {
            return sendConflict(
              reply,
              currentRawYaml,
              currentHash,
              'Workflow source changed externally on disk; reconcile before saving.',
            );
          }
          if (forceOverwrite && expectedBaseHash && expectedBaseHash !== currentHash) {
            displacedDocumentHash = currentHash;
          }
        }

        // Compute nextRawYaml
        let nextRawYaml: string;
        if (body.patches !== undefined) {
          const patchBase = body.rawYaml ?? currentRawYaml ?? '';
          const patchResult = applySourcePatch(patchBase, body.patches);
          if (!patchResult.ok) {
            return reply.code(422).send({
              ok: false,
              code: patchResult.code,
              error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
                message: patchResult.message,
              }),
              message: patchResult.message,
              ...(patchResult.line !== undefined ? { line: patchResult.line } : {}),
            });
          }
          nextRawYaml = patchResult.rawYaml;
        } else if (body.rawYaml !== undefined) {
          nextRawYaml = body.rawYaml;
        } else {
          return reply.code(400).send({
            ok: false,
            code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
              message: 'Either rawYaml or patches must be provided to retry an uncommitted plan.',
            }),
          });
        }

        // Validate syntax + schema + static graph
        const analysis = analyzeWorkflowSource(target.canonicalId, nextRawYaml);
        if (analysis.parseStatus === 'invalid') {
          return reply.code(422).send({
            ok: false,
            code: 'SOURCE_YAML_INVALID',
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
              message: analysis.syntaxErrors[0]?.message ?? 'Workflow YAML syntax is invalid.',
            }),
            syntaxErrors: analysis.syntaxErrors,
            validationIssues: analysis.validationIssues,
          });
        }

        const blockingErrors = analysis.validationIssues.filter(
          (issue) => issue.severity === 'error',
        );
        if (blockingErrors.length > 0) {
          return reply.code(422).send({
            ok: false,
            code: 'WORKFLOW_VALIDATION_FAILED',
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
              message: blockingErrors[0]!.message,
            }),
            syntaxErrors: analysis.syntaxErrors,
            validationIssues: analysis.validationIssues,
          });
        }

        // Operator mutation guard when permissions widen in secured mode
        if (isWorkflowSecuredMode() && identity.kind === 'identity') {
          const previousPermissions =
            currentRawYaml !== null
              ? analyzeWorkflowSource(target.canonicalId, currentRawYaml).derivedPermissions
              : emptyDerivedPermissions();
          if (didPermissionsWiden(previousPermissions, analysis.derivedPermissions)) {
            const hasOperatorAssurance =
              identity.auth.source === 'browser-session' ||
              identity.auth.assurance === 'browser-operator' ||
              identity.auth.assurance === 'owner-reauthenticated';
            if (!hasOperatorAssurance) {
              return reply.code(403).send({
                ok: false,
                code: 'KB_AUTH_FORBIDDEN',
                error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                  details: { permission: PERMISSIONS.WORKFLOWS_WRITE },
                  message:
                    'Widening workflow permissions requires browser-operator confirmation in secured mode.',
                }),
              });
            }
          }
        }

        // Byte-identical no-op: do NOT rewrite disk bytes
        if (currentRawYaml !== null && nextRawYaml === currentRawYaml) {
          const now = new Date().toISOString();
          const plan = StagedSavePlanSchema.parse({
            planId: existingRetryPlan?.planId ?? `plan_${randomUUID()}`,
            projectId: resolvedProjectId,
            workflowKey: target.canonicalId,
            baseDocumentHash: currentHash,
            targetDocumentHash: currentHash,
            status: 'committed',
            ...(forceOverwrite ? { forceOverwrite: true } : {}),
            ...(displacedDocumentHash ? { displacedDocumentHash } : {}),
            steps: [
              {
                id: 'yaml',
                kind: 'yaml',
                entityId: target.filePath,
                status: 'skipped',
                expectedRevision: currentHash,
                appliedRevision: currentHash,
                updatedAt: now,
              },
              {
                id: 'activate',
                kind: 'activate',
                entityId: target.canonicalId,
                status: 'pending_activation',
                updatedAt: now,
              },
            ],
            createdAt: existingRetryPlan?.createdAt ?? now,
            updatedAt: now,
          });
          if (existingRetryPlan) {
            await savePlanStore.update(plan);
          }

          return {
            ok: true,
            changed: false,
            documentHash: currentHash,
            plan,
            derivedPermissions: analysis.derivedPermissions,
            graphProjection: analysis.graphProjection,
          };
        }

        // Durable Staged Save Protocol: persist plan -> CAS re-check under lock -> atomic write -> verify -> commit (pending_activation)
        return observability.observeOperation('workflow.authoring.save_plan', async () => {
          const planId = existingRetryPlan?.planId ?? `plan_${randomUUID()}`;
          const createdAt = existingRetryPlan?.createdAt ?? new Date().toISOString();
          const stageAt = new Date().toISOString();
          let plan: StagedSavePlan = StagedSavePlanSchema.parse({
            planId,
            projectId: resolvedProjectId,
            workflowKey: target.canonicalId,
            baseDocumentHash: currentHash,
            targetDocumentHash: analysis.documentHash,
            status: 'staged',
            ...(forceOverwrite ? { forceOverwrite: true } : {}),
            ...(displacedDocumentHash ? { displacedDocumentHash } : {}),
            steps: [
              {
                id: 'yaml',
                kind: 'yaml',
                entityId: target.filePath,
                status: 'in_progress',
                expectedRevision: currentHash,
                updatedAt: stageAt,
              },
              {
                id: 'revision_verify',
                kind: 'revision_verify',
                entityId: target.filePath,
                status: 'pending',
                updatedAt: stageAt,
              },
              {
                id: 'activate',
                kind: 'activate',
                entityId: target.canonicalId,
                status: 'pending',
                updatedAt: stageAt,
              },
            ],
            createdAt,
            updatedAt: stageAt,
          });

          if (existingRetryPlan) {
            await savePlanStore.update(plan);
          } else {
            await savePlanStore.create(plan);
          }
          await mkdir(workflowsDir, { recursive: true });

          // Re-check disk CAS immediately before swap (unless explicit forceOverwrite)
          if (!createNew && !forceOverwrite) {
            const latestRaw = await readFile(target.absolutePath, 'utf8');
            const latestHash = sha256Hex(latestRaw);
            if (latestHash !== currentHash) {
              const conflictTime = new Date().toISOString();
              plan = StagedSavePlanSchema.parse({
                ...plan,
                status: 'conflict',
                conflictReason: 'Workflow source changed externally before atomic commit.',
                updatedAt: conflictTime,
                steps: plan.steps.map((s) =>
                  s.id === 'yaml'
                    ? { ...s, status: 'conflict', errorMessage: 'Hash drift detected before swap', updatedAt: conflictTime }
                    : s,
                ),
              });
              await savePlanStore.update(plan);
              return sendConflict(
                reply,
                latestRaw,
                latestHash,
                'Workflow source changed externally before atomic commit.',
                plan,
              );
            }
          }

          if (createNew && !forceOverwrite) {
            // OS-level exclusive creation using open(dest, 'wx')
            let fileHandle;
            try {
              fileHandle = await open(target.absolutePath, 'wx', 0o644);
              await fileHandle.writeFile(nextRawYaml, 'utf8');
              await fileHandle.close();
              fileHandle = undefined;
            } catch (error) {
              if (fileHandle) {
                await fileHandle.close().catch(() => undefined);
                await unlink(target.absolutePath).catch(() => undefined);
              }
              if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
                const latestRaw = await readFile(target.absolutePath, 'utf8');
                const latestHash = sha256Hex(latestRaw);
                const conflictTime = new Date().toISOString();
                plan = StagedSavePlanSchema.parse({
                  ...plan,
                  status: 'conflict',
                  conflictReason: 'Workflow file was created concurrently before commit.',
                  updatedAt: conflictTime,
                  steps: plan.steps.map((s) =>
                    s.id === 'yaml'
                      ? { ...s, status: 'conflict', errorMessage: 'Concurrent file creation (EEXIST)', updatedAt: conflictTime }
                      : s,
                  ),
                });
                await savePlanStore.update(plan);
                return sendConflict(
                  reply,
                  latestRaw,
                  latestHash,
                  'Workflow file was created concurrently before commit.',
                  plan,
                );
              }
              const failTime = new Date().toISOString();
              const message = error instanceof Error ? error.message : String(error);
              plan = StagedSavePlanSchema.parse({
                ...plan,
                status: 'failed',
                updatedAt: failTime,
                steps: plan.steps.map((s) =>
                  s.id === 'yaml'
                    ? { ...s, status: 'failed', errorMessage: message, updatedAt: failTime }
                    : s,
                ),
              });
              await savePlanStore.update(plan);
              logger.error('[authoring-api] Exclusive YAML create failed', error instanceof Error ? error : undefined, {
                planId,
                workflowId: target.canonicalId,
              });
              throw error;
            }
          } else {
            // Atomic write via sibling temp file + rename
            const tmpPath = join(workflowsDir, `.${target.fileName}.${planId}.tmp`);
            try {
              await writeFile(tmpPath, nextRawYaml, { encoding: 'utf8' });
              if (!createNew && !forceOverwrite) {
                const recheckRaw = await readFile(target.absolutePath, 'utf8');
                const recheckHash = sha256Hex(recheckRaw);
                if (recheckHash !== currentHash) {
                  await unlink(tmpPath).catch(() => undefined);
                  const conflictTime = new Date().toISOString();
                  plan = StagedSavePlanSchema.parse({
                    ...plan,
                    status: 'conflict',
                    conflictReason: 'Workflow source changed externally before atomic rename.',
                    updatedAt: conflictTime,
                    steps: plan.steps.map((s) =>
                      s.id === 'yaml'
                        ? { ...s, status: 'conflict', errorMessage: 'Hash drift detected immediately before rename', updatedAt: conflictTime }
                        : s,
                    ),
                  });
                  await savePlanStore.update(plan);
                  return sendConflict(
                    reply,
                    recheckRaw,
                    recheckHash,
                    'Workflow source changed externally before atomic rename.',
                    plan,
                  );
                }
              }
              await rename(tmpPath, target.absolutePath);
            } catch (error) {
              await unlink(tmpPath).catch(() => undefined);
              const failTime = new Date().toISOString();
              const message = error instanceof Error ? error.message : String(error);
              plan = StagedSavePlanSchema.parse({
                ...plan,
                status: 'failed',
                updatedAt: failTime,
                steps: plan.steps.map((s) =>
                  s.id === 'yaml'
                    ? { ...s, status: 'failed', errorMessage: message, updatedAt: failTime }
                    : s,
                ),
              });
              await savePlanStore.update(plan);
              logger.error('[authoring-api] Atomic YAML write failed', error instanceof Error ? error : undefined, {
                planId,
                workflowId: target.canonicalId,
              });
              throw error;
            }
          }

          // Post-write hash verification
          const writtenRaw = await readFile(target.absolutePath, 'utf8');
          const writtenHash = sha256Hex(writtenRaw);
          if (writtenHash !== analysis.documentHash) {
            const failTime = new Date().toISOString();
            plan = StagedSavePlanSchema.parse({
              ...plan,
              status: 'failed',
              updatedAt: failTime,
              steps: plan.steps.map((s) =>
                s.id === 'yaml'
                  ? { ...s, status: 'succeeded', appliedRevision: analysis.documentHash, updatedAt: failTime }
                  : s.id === 'revision_verify'
                    ? {
                        ...s,
                        status: 'failed',
                        errorMessage: `Post-write hash mismatch: expected ${analysis.documentHash}, got ${writtenHash}`,
                        updatedAt: failTime,
                      }
                    : s,
              ),
            });
            await savePlanStore.update(plan);
            return sendConflict(
              reply,
              writtenRaw,
              writtenHash,
              'Post-write hash verification detected a concurrent external modification.',
              plan,
            );
          }

          // Honest activation status: no live Control-Plane subscription/grant transaction
          // occurred in this local file save path, so keep activate='pending_activation'
          // and omit trustedRevision.
          const commitTime = new Date().toISOString();
          plan = StagedSavePlanSchema.parse({
            ...plan,
            status: 'committed',
            updatedAt: commitTime,
            steps: plan.steps.map((s) =>
              s.id === 'activate'
                ? {
                    ...s,
                    status: 'pending_activation',
                    updatedAt: commitTime,
                  }
                : {
                    ...s,
                    status: 'succeeded',
                    appliedRevision: writtenHash,
                    updatedAt: commitTime,
                  },
            ),
          });
          await savePlanStore.update(plan);

          return {
            ok: true,
            changed: true,
            documentHash: writtenHash,
            plan,
            derivedPermissions: analysis.derivedPermissions,
            graphProjection: analysis.graphProjection,
          };
        });
      });
    },
  );

  // POST /api/v1/workflows/:id/dry-run
  server.post<{ Params: WorkflowIdParams; Body: DryRunBody }>(
    `/api/v1${AUTHORING_ROUTES.DRY_RUN}`,
    {
      schema: {
        tags: ['Workflow Authoring'],
        summary: 'Run a pure static dry-run simulation with zero persisted runs and zero side effects',
      },
    },
    async (request, reply) => {
      if (
        !requireWorkflowPermission(
          request.headers as ForwardedIdentityHeaders,
          reply,
          PERMISSIONS.WORKFLOWS_READ,
          { projectId },
        )
      ) {
        return;
      }

      const target = await resolveWorkflowTarget(workflowsDir, request.params.id);
      if (!target.ok) {
        return sendTargetResolutionError(reply, target);
      }

      const body = request.body ?? {};
      if (body.rawYaml !== undefined && typeof body.rawYaml !== 'string') {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'rawYaml must be a string when provided.',
          }),
        });
      }
      if (body.triggerData !== undefined && !isPlainRecord(body.triggerData)) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'triggerData must be a plain object when provided.',
          }),
        });
      }
      if (body.inputs !== undefined && !isPlainRecord(body.inputs)) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'inputs must be a plain object when provided.',
          }),
        });
      }
      if (body.context !== undefined && !isPlainRecord(body.context)) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'context must be a plain object when provided.',
          }),
        });
      }

      let sourceYaml: string;
      if (body.rawYaml !== undefined) {
        sourceYaml = body.rawYaml;
      } else {
        if (!target.exists) {
          return reply.code(404).send({
            ok: false,
            code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
              message: `Workflow source "${target.canonicalId}" was not found in .kb/workflows.`,
            }),
          });
        }
        sourceYaml = await readFile(target.absolutePath, 'utf8');
      }

      const analysis = analyzeWorkflowSource(target.canonicalId, sourceYaml);
      if (analysis.parseStatus === 'invalid' || !analysis.spec) {
        return reply.code(422).send({
          ok: false,
          code: analysis.parseStatus === 'invalid' ? 'SOURCE_YAML_INVALID' : 'WORKFLOW_VALIDATION_FAILED',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message:
              analysis.syntaxErrors[0]?.message ??
              analysis.validationIssues[0]?.message ??
              'Workflow specification is invalid and cannot be simulated.',
          }),
          syntaxErrors: analysis.syntaxErrors,
          validationIssues: analysis.validationIssues,
        });
      }

      const simulation = runPureStaticDryRun(analysis.spec, {
        ...(body.triggerData ? { triggerData: body.triggerData } : {}),
        ...(body.inputs ? { inputs: body.inputs } : {}),
        ...(body.env ? { env: body.env } : {}),
        ...(body.context ? { context: body.context } : {}),
      });

      return {
        ok: true,
        workflowId: target.canonicalId,
        documentHash: analysis.documentHash,
        persistedRuns: 0,
        sideEffectsExecuted: 0,
        validationIssues: analysis.validationIssues,
        derivedPermissions: analysis.derivedPermissions,
        jobs: simulation.jobs,
        steps: simulation.steps,
        summary: {
          totalJobs: simulation.jobs.length,
          totalSteps: simulation.steps.length,
          unknownSteps: simulation.steps.filter((s) => s.status === 'unknown').length,
          skippedSteps: simulation.steps.filter((s) => s.status === 'skipped').length,
          simulatedSteps: simulation.steps.filter((s) => s.classification === 'simulated').length,
          sandboxRequiredSteps: simulation.steps.filter((s) => s.classification === 'sandbox_required').length,
        },
      };
    },
  );

  // POST /api/v1/workflows/:id/test-step (S-453 Containment)
  server.post<{ Params: WorkflowIdParams; Body: TestStepBody }>(
    `/api/v1${AUTHORING_ROUTES.TEST_STEP}`,
    {
      schema: {
        tags: ['Workflow Authoring'],
        summary: 'Test a single step in isolation with zero upstream executions and strict containment',
      },
    },
    async (request, reply) => {
      if (
        !requireWorkflowPermission(
          request.headers as ForwardedIdentityHeaders,
          reply,
          PERMISSIONS.WORKFLOWS_READ,
          { projectId },
        )
      ) {
        return;
      }

      const target = await resolveWorkflowTarget(workflowsDir, request.params.id);
      if (!target.ok) {
        return sendTargetResolutionError(reply, target);
      }

      const body = request.body ?? {};
      if (typeof body.jobKey !== 'string' || !body.jobKey.trim()) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'jobKey is required.',
          }),
        });
      }
      const hasStepIndex =
        typeof body.stepIndex === 'number' &&
        Number.isInteger(body.stepIndex) &&
        body.stepIndex >= 0;
      const hasStepKey = typeof body.stepKey === 'string' && body.stepKey.trim().length > 0;
      if (!hasStepIndex && !hasStepKey) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'Either stepIndex (non-negative integer) or stepKey is required.',
          }),
        });
      }

      let sourceYaml: string;
      if (typeof body.rawYaml === 'string') {
        sourceYaml = body.rawYaml;
      } else {
        if (!target.exists) {
          return reply.code(404).send({
            ok: false,
            code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
              message: `Workflow source "${target.canonicalId}" was not found in .kb/workflows.`,
            }),
          });
        }
        sourceYaml = await readFile(target.absolutePath, 'utf8');
      }

      const analysis = analyzeWorkflowSource(target.canonicalId, sourceYaml);
      if (analysis.parseStatus === 'invalid' || !analysis.spec) {
        return reply.code(422).send({
          ok: false,
          code: analysis.parseStatus === 'invalid' ? 'SOURCE_YAML_INVALID' : 'WORKFLOW_VALIDATION_FAILED',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message:
              analysis.syntaxErrors[0]?.message ??
              analysis.validationIssues[0]?.message ??
              'Workflow specification is invalid.',
          }),
          syntaxErrors: analysis.syntaxErrors,
          validationIssues: analysis.validationIssues,
        });
      }

      const job = Object.prototype.hasOwnProperty.call(analysis.spec.jobs, body.jobKey)
        ? analysis.spec.jobs[body.jobKey]
        : undefined;
      if (!job) {
        return reply.code(404).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
            message: `Job "${body.jobKey}" not found in workflow "${target.canonicalId}".`,
          }),
        });
      }

      let resolvedStepIndex: number;
      if (hasStepIndex) {
        resolvedStepIndex = body.stepIndex!;
      } else {
        const wantedKey = body.stepKey!.trim();
        resolvedStepIndex = job.steps.findIndex((candidate, idx) => {
          const candidateKey = candidate.id ?? makeAnonymousStepKey(String(idx));
          return candidateKey === wantedKey || candidate.id === wantedKey;
        });
        if (resolvedStepIndex === -1) {
          return reply.code(404).send({
            ok: false,
            code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
              message: `Step "${wantedKey}" not found in job "${body.jobKey}".`,
            }),
          });
        }
      }

      const step = job.steps[resolvedStepIndex];
      if (!step) {
        return reply.code(404).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
            message: `Step index ${resolvedStepIndex} out of range for job "${body.jobKey}".`,
          }),
        });
      }

      const stepKey = step.id ?? makeAnonymousStepKey(String(resolvedStepIndex));
      const nodeId = makeStepNodeId(body.jobKey, stepKey);
      const pinnedRaw = isPlainRecord(body.pinnedUpstreamOutputs)
        ? body.pinnedUpstreamOutputs
        : isPlainRecord(body.pinnedPayload)
          ? body.pinnedPayload
          : undefined;
      const pinnedKeys = new Set(Object.keys(pinnedRaw ?? {}));
      const skippedUpstreamSteps = job.steps.slice(0, resolvedStepIndex).map((prev, idx) => {
        const prevKey = prev.id ?? makeAnonymousStepKey(String(idx));
        return {
          stepKey: prevKey,
          name: prev.name,
          status: pinnedKeys.has(prevKey) ? 'skipped_pinned' : 'skipped_unexecuted',
        };
      });

      const resolvedInputs: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(analysis.spec.inputs ?? {})) {
        if (field.default !== undefined) {
          resolvedInputs[key] = field.default;
        }
      }
      if (isPlainRecord(body.inputs)) {
        Object.assign(resolvedInputs, body.inputs);
      }

      const exprContext: ExpressionContext = {
        env: { ...(analysis.spec.env ?? {}), ...(job.env ?? {}), ...(step.env ?? {}) },
        trigger: {
          type: body.triggerData ? 'event' : 'manual',
          actor: 'test-step',
          ...(isPlainRecord(body.triggerData) ? { data: body.triggerData } : {}),
        },
        inputs: resolvedInputs,
        steps: normalizePinnedOutputsForContext(pinnedRaw),
        jobs: {},
      };

      const startedAt = Date.now();
      const uses = step.uses ?? (typeof step.run === 'string' ? 'builtin:shell' : undefined);

      // Fail closed for shell / run: requires verified disposable sandbox attestation (false on host).
      if (uses === 'builtin:shell' || (typeof step.run === 'string' && step.run.length > 0)) {
        return {
          ok: true,
          workflowId: target.canonicalId,
          jobKey: body.jobKey,
          stepIndex: resolvedStepIndex,
          stepKey,
          nodeId,
          uses: uses ?? 'builtin:shell',
          status: 'sandbox_required',
          containment: 'sandbox_required',
          executed: false,
          sandboxAttested: false,
          upstreamExecutedCount: 0,
          sideEffectsExecuted: 0,
          skippedUpstreamSteps,
          durationMs: Date.now() - startedAt,
          message:
            'Execution blocked (fail-closed): builtin:shell / run steps require a verified disposable sandbox attestation, which is not available on the local daemon host.',
          output: null,
          logs: ['[containment] Blocked shell execution: disposable sandbox attestation missing.'],
        };
      }

      // Pure evaluation for builtin:gate.
      if (uses === 'builtin:gate') {
        const gateOutput = evaluatePureGateStep(step, exprContext);
        return {
          ok: true,
          workflowId: target.canonicalId,
          jobKey: body.jobKey,
          stepIndex: resolvedStepIndex,
          stepKey,
          nodeId,
          uses,
          status: 'pure',
          containment: 'pure',
          executed: true,
          upstreamExecutedCount: 0,
          sideEffectsExecuted: 0,
          skippedUpstreamSteps,
          durationMs: Date.now() - startedAt,
          output: gateOutput,
          logs: [
            `[gate] Evaluated decision=${JSON.stringify(gateOutput.decisionValue)} -> action=${gateOutput.action}`,
          ],
        };
      }

      // Synthetic decision for builtin:approval (no real approval record created).
      if (uses === 'builtin:approval') {
        const decision = body.syntheticDecision;
        const approved =
          typeof decision === 'boolean'
            ? decision
            : isPlainRecord(decision) && typeof decision.approved === 'boolean'
              ? decision.approved
              : decision === 'reject'
                ? false
                : true;
        const action =
          isPlainRecord(decision) && typeof decision.action === 'string'
            ? decision.action
            : typeof decision === 'string'
              ? decision
              : approved
                ? 'approve'
                : 'reject';
        const comment =
          isPlainRecord(decision) && typeof decision.comment === 'string'
            ? decision.comment
            : 'Synthetic test-step approval (no approval record persisted)';
        return {
          ok: true,
          workflowId: target.canonicalId,
          jobKey: body.jobKey,
          stepIndex: resolvedStepIndex,
          stepKey,
          nodeId,
          uses,
          status: 'synthetic_decision',
          containment: 'synthetic_decision',
          executed: true,
          upstreamExecutedCount: 0,
          sideEffectsExecuted: 0,
          realApprovalCreated: false,
          skippedUpstreamSteps,
          durationMs: Date.now() - startedAt,
          output: { approved, action, comment },
          logs: [`[approval] Applied synthetic decision: action=${action}, approved=${String(approved)}.`],
        };
      }

      // Synthetic decision for builtin:wait-event (no durable wait registered).
      if (uses === 'builtin:wait-event') {
        const decision = isPlainRecord(body.syntheticDecision) ? body.syntheticDecision : undefined;
        const timedOut =
          decision?.timedOut === true || body.syntheticDecision === 'timeout';
        const matched = !timedOut;
        const eventType =
          typeof step.with?.event === 'string' ? step.with.event : 'synthetic.event';
        const output = {
          matched,
          timedOut,
          eventType,
          ...(matched ? { eventId: 'synthetic-event-1', matchedAt: new Date().toISOString() } : {}),
          ...(isPlainRecord(decision?.payload) ? { payload: decision.payload } : {}),
        };
        return {
          ok: true,
          workflowId: target.canonicalId,
          jobKey: body.jobKey,
          stepIndex: resolvedStepIndex,
          stepKey,
          nodeId,
          uses,
          status: 'synthetic_decision',
          containment: 'synthetic_decision',
          executed: true,
          upstreamExecutedCount: 0,
          sideEffectsExecuted: 0,
          durableWaitCreated: false,
          skippedUpstreamSteps,
          durationMs: Date.now() - startedAt,
          output,
          logs: [`[wait-event] Applied synthetic event outcome: matched=${String(matched)}, timedOut=${String(timedOut)}.`],
        };
      }

      // External write plugins, unknown plugins, MCP, command:, workflow:, builtin:workspace-patch -> ALWAYS simulated.
      return {
        ok: true,
        workflowId: target.canonicalId,
        jobKey: body.jobKey,
        stepIndex: resolvedStepIndex,
        stepKey,
        nodeId,
        ...(uses ? { uses } : {}),
        status: 'simulated',
        containment: 'simulated',
        executed: false,
        upstreamExecutedCount: 0,
        sideEffectsExecuted: 0,
        skippedUpstreamSteps,
        durationMs: Date.now() - startedAt,
        message: `Step "${stepKey}" (${uses ?? 'unknown'}) was strictly simulated with zero real side effects.`,
        output: {
          simulated: true,
          uses: uses ?? null,
        },
        logs: [`[containment] Simulated step "${stepKey}" (${uses ?? 'unknown'}) — zero side effects executed.`],
      };
    },
  );

  // POST /api/v1/workflows/:id/rerun-compatibility (ADR-0072 P0.5)
  server.post<{ Params: WorkflowIdParams; Body: RerunCompatibilityBody }>(
    `/api/v1${AUTHORING_ROUTES.RERUN_COMPATIBILITY}`,
    {
      schema: {
        tags: ['Workflow Authoring'],
        summary: 'Evaluate checkpoint reuse compatibility across replay_original, run_again, and rerun_from_here',
      },
    },
    async (request, reply) => {
      if (
        !requireWorkflowPermission(
          request.headers as ForwardedIdentityHeaders,
          reply,
          PERMISSIONS.WORKFLOWS_READ,
          { projectId },
        )
      ) {
        return;
      }

      const target = await resolveWorkflowTarget(workflowsDir, request.params.id);
      if (!target.ok) {
        return sendTargetResolutionError(reply, target);
      }

      const body = request.body ?? {};
      const mode = body.mode;
      if (mode !== 'replay_original' && mode !== 'run_again' && mode !== 'rerun_from_here') {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'mode must be one of: replay_original, run_again, rerun_from_here.',
          }),
        });
      }

      let sourceYaml: string;
      if (typeof body.rawYaml === 'string') {
        sourceYaml = body.rawYaml;
      } else {
        if (!target.exists) {
          return reply.code(404).send({
            ok: false,
            code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
              message: `Workflow source "${target.canonicalId}" was not found in .kb/workflows.`,
            }),
          });
        }
        sourceYaml = await readFile(target.absolutePath, 'utf8');
      }

      const analysis = analyzeWorkflowSource(target.canonicalId, sourceYaml);
      if (analysis.parseStatus === 'invalid' || !analysis.spec) {
        return reply.code(422).send({
          ok: false,
          code: analysis.parseStatus === 'invalid' ? 'SOURCE_YAML_INVALID' : 'WORKFLOW_VALIDATION_FAILED',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message:
              analysis.syntaxErrors[0]?.message ??
              analysis.validationIssues[0]?.message ??
              'Workflow specification is invalid.',
          }),
        });
      }

      const spec = analysis.spec;
      const allJobIds = Object.keys(spec.jobs);
      const allStepNodeIds: string[] = [];
      const jobStepsMap = new Map<string, string[]>();
      const stepToJobMap = new Map<string, string>();
      const stepKeyToNodeId = new Map<string, string>();

      for (const [jobKey, job] of Object.entries(spec.jobs)) {
        const nodeIds: string[] = [];
        for (let i = 0; i < job.steps.length; i += 1) {
          const stepKey = job.steps[i]!.id ?? makeAnonymousStepKey(String(i));
          const stepNodeId = makeStepNodeId(jobKey, stepKey);
          nodeIds.push(stepNodeId);
          allStepNodeIds.push(stepNodeId);
          stepToJobMap.set(stepNodeId, jobKey);
          stepKeyToNodeId.set(stepKey, stepNodeId);
          stepKeyToNodeId.set(`${jobKey}:${stepKey}`, stepNodeId);
          stepKeyToNodeId.set(stepNodeId, stepNodeId);
        }
        jobStepsMap.set(jobKey, nodeIds);
      }

      const allNodeIds = [
        ...allJobIds.map((j) => makeJobNodeId(j)),
        ...allStepNodeIds,
      ];

      if (mode === 'run_again') {
        return {
          ok: true,
          mode,
          compatible: true,
          invalidatedNodeIds: allNodeIds,
          reusableNodeIds: [],
          invalidatedJobIds: allJobIds,
          reusableJobIds: [],
          invalidatedStepIds: allStepNodeIds,
          reusableStepIds: [],
          reasons: ['run_again executes the full workflow fresh without reusing checkpoints.'],
          checkedChecks: {
            upstreamDependencies: false,
            inputsMatch: false,
            pluginVersionsMatch: false,
            artifactIntegrityMatch: false,
            executionScopeMatch: false,
            authorizationValid: false,
          },
        };
      }

      // Fail-closed provenance & integrity checks (P0.5)
      const sourceRunId =
        typeof body.sourceRunId === 'string' && body.sourceRunId.trim().length > 0
          ? body.sourceRunId.trim()
          : undefined;
      const sourceDocumentHash =
        typeof body.sourceDocumentHash === 'string' && body.sourceDocumentHash.trim().length > 0
          ? body.sourceDocumentHash.trim()
          : typeof body.sourceRevision === 'string' && body.sourceRevision.trim().length > 0
            ? body.sourceRevision.trim()
            : undefined;
      const targetJobKey = body.targetJobKey ?? body.jobKey;
      const targetStepKey = body.targetStepKey ?? body.stepKey;

      const missingProvenanceReasons: string[] = [];
      if (!sourceRunId) {
        missingProvenanceReasons.push('Missing sourceRunId.');
      }
      if (!sourceDocumentHash) {
        missingProvenanceReasons.push('Missing sourceDocumentHash.');
      }
      if (mode === 'rerun_from_here' && !targetStepKey && !targetJobKey) {
        missingProvenanceReasons.push('Missing targetStepKey for rerun_from_here.');
      }

      const authoritativeRun = sourceRunId
        ? await lookupAuthoritativeRun(documentDatabase, resolvedProjectId, sourceRunId)
        : null;
      if (sourceRunId && !authoritativeRun) {
        missingProvenanceReasons.push(`Authoritative run record "${sourceRunId}" not found.`);
      }

      if (missingProvenanceReasons.length > 0) {
        return {
          ok: true,
          mode,
          compatible: false,
          ...(targetJobKey ? { targetJobKey } : {}),
          ...(targetStepKey ? { targetStepKey } : {}),
          invalidatedNodeIds: allNodeIds,
          reusableNodeIds: [],
          invalidatedJobIds: allJobIds,
          reusableJobIds: [],
          invalidatedStepIds: allStepNodeIds,
          reusableStepIds: [],
          reasons: ['missing_run_provenance', ...missingProvenanceReasons],
          checkedChecks: {
            upstreamDependencies: false,
            inputsMatch: false,
            pluginVersionsMatch: false,
            artifactIntegrityMatch: false,
            executionScopeMatch: false,
            authorizationValid: false,
          },
        };
      }

      const currentDocumentHash = body.currentDocumentHash ?? analysis.documentHash;
      const inputsMatch =
        body.originalInputHash !== undefined &&
        body.currentInputHash !== undefined &&
        body.originalInputHash === body.currentInputHash;
      const pluginVersionsMatch = body.pluginVersionsMatch === true;
      const artifactIntegrityMatch = body.artifactIntegrityValid === true;
      const executionScopeMatch = body.executionScopeMatch === true;
      const authorizationValid = body.authorizationValid === true;
      const upstreamDependencies = body.upstreamAncestryValid === true;

      const checkedChecks = {
        upstreamDependencies,
        inputsMatch,
        pluginVersionsMatch,
        artifactIntegrityMatch,
        executionScopeMatch,
        authorizationValid,
      };

      const reasons: string[] = [];
      if (!upstreamDependencies) { reasons.push('Upstream checkpoint ancestry is unverified or changed.'); }
      if (!inputsMatch) { reasons.push('Input hash is unverified or changed since the original run.'); }
      if (!pluginVersionsMatch) { reasons.push('Plugin or step implementation version match is unverified or changed.'); }
      if (!artifactIntegrityMatch) { reasons.push('Artifact integrity verification is missing or failed.'); }
      if (!executionScopeMatch) { reasons.push('Execution scope match is unverified or changed.'); }
      if (!authorizationValid) { reasons.push('Authorization or approval validity is unverified or expired.'); }

      const revisionChanged = sourceDocumentHash !== currentDocumentHash;
      if (mode === 'replay_original') {
        if (revisionChanged) {
          reasons.push('Workflow revision changed; replay_original requires the exact original revision.');
        }
        const compatible = reasons.length === 0;
        return {
          ok: true,
          mode,
          compatible,
          invalidatedNodeIds: compatible ? [] : allNodeIds,
          reusableNodeIds: compatible ? allNodeIds : [],
          invalidatedJobIds: compatible ? [] : allJobIds,
          reusableJobIds: compatible ? allJobIds : [],
          invalidatedStepIds: compatible ? [] : allStepNodeIds,
          reusableStepIds: compatible ? allStepNodeIds : [],
          reasons,
          checkedChecks,
        };
      }

      // mode === 'rerun_from_here'
      const integrityFailed = reasons.length > 0;
      if (integrityFailed) {
        return {
          ok: true,
          mode,
          compatible: false,
          ...(targetJobKey ? { targetJobKey } : {}),
          ...(targetStepKey ? { targetStepKey } : {}),
          invalidatedNodeIds: allNodeIds,
          reusableNodeIds: [],
          invalidatedJobIds: allJobIds,
          reusableJobIds: [],
          invalidatedStepIds: allStepNodeIds,
          reusableStepIds: [],
          reasons,
          checkedChecks,
        };
      }

      const seedStepNodeIds = new Set<string>();
      const seedJobKeys = new Set<string>();

      if (targetStepKey) {
        const directKey =
          targetJobKey ? `${targetJobKey}:${targetStepKey}` : targetStepKey;
        const resolvedNodeId = stepKeyToNodeId.get(directKey) ?? stepKeyToNodeId.get(targetStepKey);
        if (resolvedNodeId) {
          seedStepNodeIds.add(resolvedNodeId);
        }
      } else if (targetJobKey && spec.jobs[targetJobKey]) {
        seedJobKeys.add(targetJobKey);
      }

      for (const changedId of body.changedNodeIds ?? []) {
        const resolvedStep = stepKeyToNodeId.get(changedId);
        if (resolvedStep) {
          seedStepNodeIds.add(resolvedStep);
        } else if (changedId.startsWith('job:')) {
          const jKey = changedId.slice('job:'.length);
          if (spec.jobs[jKey]) {
            seedJobKeys.add(jKey);
          }
        } else if (spec.jobs[changedId]) {
          seedJobKeys.add(changedId);
        }
      }

      const invalidatedStepSet = new Set<string>();
      const invalidatedJobSet = new Set<string>(seedJobKeys);

      for (const stepNodeId of seedStepNodeIds) {
        invalidatedStepSet.add(stepNodeId);
        const ownerJobKey = stepToJobMap.get(stepNodeId);
        if (ownerJobKey) {
          const jobSteps = jobStepsMap.get(ownerJobKey) ?? [];
          const idx = jobSteps.indexOf(stepNodeId);
          if (idx >= 0) {
            for (let i = idx; i < jobSteps.length; i += 1) {
              invalidatedStepSet.add(jobSteps[i]!);
            }
          }
          invalidatedJobSet.add(ownerJobKey);
          seedJobKeys.add(ownerJobKey);
        }
      }

      const downstreamJobs = computeDownstreamJobReachability(spec.jobs, seedJobKeys);
      for (const depJob of downstreamJobs) {
        invalidatedJobSet.add(depJob);
        for (const depStep of jobStepsMap.get(depJob) ?? []) {
          invalidatedStepSet.add(depStep);
        }
      }
      for (const jKey of seedJobKeys) {
        const hasTargetedStepInJob = [...seedStepNodeIds].some(
          (stepId) => stepToJobMap.get(stepId) === jKey,
        );
        if (!hasTargetedStepInJob) {
          for (const sId of jobStepsMap.get(jKey) ?? []) {
            invalidatedStepSet.add(sId);
          }
        }
      }

      const invalidatedJobIds = allJobIds.filter((j) => invalidatedJobSet.has(j));
      const reusableJobIds = allJobIds.filter((j) => !invalidatedJobSet.has(j));
      const invalidatedStepIds = allStepNodeIds.filter((s) => invalidatedStepSet.has(s));
      const reusableStepIds = allStepNodeIds.filter((s) => !invalidatedStepSet.has(s));
      const invalidatedNodeIds = [
        ...invalidatedJobIds.map((j) => makeJobNodeId(j)),
        ...invalidatedStepIds,
      ];
      const reusableNodeIds = [
        ...reusableJobIds.map((j) => makeJobNodeId(j)),
        ...reusableStepIds,
      ];

      if (revisionChanged) {
        reasons.push('Workflow revision changed; target node and reachable DAG descendants are invalidated.');
      }
      if (invalidatedStepIds.length > 0 && reasons.length === 0) {
        reasons.push(`Invalidated ${invalidatedStepIds.length} step(s) along downstream DAG reachability.`);
      }

      return {
        ok: true,
        mode,
        compatible: true,
        ...(targetJobKey ? { targetJobKey } : {}),
        ...(targetStepKey ? { targetStepKey } : {}),
        invalidatedNodeIds,
        reusableNodeIds,
        invalidatedJobIds,
        reusableJobIds,
        invalidatedStepIds,
        reusableStepIds,
        reasons,
        checkedChecks,
      };
    },
  );

  // POST /api/v1/workflows/:id/publish-preview (S-459 P0 Security Gate)
  server.post<{ Params: WorkflowIdParams; Body: PublishPreviewBody }>(
    `/api/v1${AUTHORING_ROUTES.PUBLISH_PREVIEW}`,
    {
      schema: {
        tags: ['Workflow Authoring'],
        summary: 'Assemble an allow-listed Marketplace TriggerTemplate preview and run full-artifact security & portability scans',
      },
    },
    async (request, reply) => {
      if (
        !requireWorkflowPermission(
          request.headers as ForwardedIdentityHeaders,
          reply,
          PERMISSIONS.WORKFLOWS_READ,
          { projectId },
        )
      ) {
        return;
      }

      const target = await resolveWorkflowTarget(workflowsDir, request.params.id);
      if (!target.ok) {
        return sendTargetResolutionError(reply, target);
      }

      const body = request.body ?? {};
      // Reject caller-provided scripts that overwrite reserved artifact files or traverse paths.
      if (isPlainRecord(body.scripts)) {
        for (const scriptName of Object.keys(body.scripts)) {
          if (isUnsafePublishScriptPath(scriptName)) {
            return reply.code(400).send({
              ok: false,
              code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
              error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
                message: `Script path "${scriptName}" is reserved or contains forbidden path traversal characters.`,
              }),
            });
          }
        }
      }

      let sourceYaml: string;
      if (typeof body.rawYaml === 'string') {
        sourceYaml = body.rawYaml;
      } else {
        if (!target.exists) {
          return reply.code(404).send({
            ok: false,
            code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
              message: `Workflow source "${target.canonicalId}" was not found in .kb/workflows.`,
            }),
          });
        }
        sourceYaml = await readFile(target.absolutePath, 'utf8');
      }

      const analysis = analyzeWorkflowSource(target.canonicalId, sourceYaml);
      const derivedPermissions = analysis.derivedPermissions;

      // Fail-closed validation findings for invalid YAML or invalid WorkflowSpec.
      const findings: PublishScanFinding[] = [];
      if (analysis.parseStatus === 'invalid') {
        findings.push({
          code: 'SOURCE_YAML_INVALID',
          severity: 'blocking',
          file: 'workflow.yaml',
          line: analysis.syntaxErrors[0]?.range.startLine ?? 1,
          message: analysis.syntaxErrors[0]?.message ?? 'Workflow YAML syntax is invalid.',
          snippet: '',
        });
      } else if (!analysis.spec) {
        findings.push({
          code: 'WORKFLOW_VALIDATION_FAILED',
          severity: 'blocking',
          file: 'workflow.yaml',
          line: 1,
          message:
            analysis.validationIssues[0]?.message ??
            'Workflow specification failed schema validation.',
          snippet: '',
        });
      }

      // Assemble allow-listed distributable artifact files with structural sanitization.
      const sanitizedMetadata = stripPublishBindingsDeep(
        isPlainRecord(body.metadata)
          ? body.metadata
          : {
              id: target.canonicalId,
              name: analysis.spec?.name ?? target.canonicalId,
              version: analysis.spec?.version ?? '1.0.0',
              ...(analysis.spec?.description ? { description: analysis.spec.description } : {}),
            },
      ) as Record<string, unknown>;

      const triggerTemplate = stripPublishBindingsDeep({
        templateId: target.canonicalId,
        version: analysis.spec?.version ?? '1.0.0',
        enabled: false,
        requiredSecrets: [...derivedPermissions.secrets],
        requiredPermissions: body.declaredPermissions ?? {},
        ...(isPlainRecord(body.triggerTemplate) ? body.triggerTemplate : {}),
      }) as Record<string, unknown>;
      triggerTemplate.enabled = false;

      const readmeContent =
        typeof body.readme === 'string'
          ? body.readme
          : `# ${analysis.spec?.name ?? target.canonicalId}\n\n${analysis.spec?.description ?? 'Reusable KB Labs workflow template.'}\n`;

      const packagedYaml = sanitizePackagedYaml(sourceYaml);
      const artifactFiles: Record<string, string> = {
        'workflow.yaml': packagedYaml,
        'metadata.json': JSON.stringify(sanitizedMetadata, null, 2),
        'trigger-template.json': JSON.stringify(triggerTemplate, null, 2),
        'README.md': readmeContent,
      };
      if (isPlainRecord(body.scripts)) {
        for (const [scriptName, scriptContent] of Object.entries(body.scripts)) {
          if (typeof scriptContent === 'string') {
            artifactFiles[scriptName] = scriptContent;
          }
        }
      }

      // Scan raw sourceYaml AND every assembled artifact file so stripped hidden bindings,
      // comments, local paths, and JSON/YAML secrets ALWAYS block publication with redacted snippets.
      const scannedContents: Record<string, string> = {
        ...artifactFiles,
        'workflow.yaml': sourceYaml,
      };
      for (const [fileName, fileContent] of Object.entries(scannedContents)) {
        findings.push(...scanArtifactFile(fileName, fileContent));
      }

      // ALWAYS compute declared-vs-derived PermissionDiff (defaulting omitted declaredPermissions to empty).
      const permissionDiff = computePublishPermissionDiff(
        derivedPermissions,
        body.declaredPermissions,
      );
      if (permissionDiff.hasMismatch) {
        findings.push({
          code: 'UNDECLARED_EFFECTIVE_PERMISSION',
          severity: 'blocking',
          file: 'trigger-template.json',
          line: 1,
          message: `Declared requiredPermissions omit derived effective capabilities: ${permissionDiff.added.join(', ')}.`,
          snippet: permissionDiff.added.join(', '),
        });
      }

      const artifactDigest = sha256Hex(
        Object.keys(artifactFiles)
          .sort()
          .map((k) => `${k}\0${artifactFiles[k]}`)
          .join('\n---\n'),
      );
      const canPublish =
        analysis.parseStatus === 'valid' &&
        analysis.spec !== null &&
        !permissionDiff.hasMismatch &&
        findings.filter((f) => f.severity === 'blocking').length === 0;

      return {
        ok: true,
        workflowId: target.canonicalId,
        documentHash: analysis.documentHash,
        artifactDigest,
        canPublish,
        findings,
        permissionDiff,
        derivedPermissions,
        declaredPermissions: body.declaredPermissions ?? null,
        triggerTemplate,
        artifact: {
          files: Object.keys(artifactFiles).sort(),
          metadata: sanitizedMetadata,
          enabled: false,
          hasReadme: readmeContent.length > 0,
        },
      };
    },
  );

  logger.info('[authoring-api] Workflow authoring API endpoints registered', {
    workflowsDir,
  });
}
