import type {
  AiGraphPatchProposal,
  DerivedPermissionsSummary,
  GraphValidationIssue,
  PinDataScope,
  PinDataSourceKind,
  PinDataTtl,
  RedactedSentinel,
  RerunCompatibilityResult,
  RerunMode,
  SourceSyntaxError,
  StagedSavePlan,
  UnsupportedYamlConstruct,
} from '@kb-labs/workflow-contracts';
import { projectWorkflowRoute } from '@kb-labs/workflow-contracts';

export type SourcePathSegment = string | number;

export type WorkflowSourcePatch =
  | {
      op: 'set_scalar';
      path: readonly SourcePathSegment[];
      value: string | number | boolean | null;
    }
  | {
      op: 'delete_key';
      path: readonly SourcePathSegment[];
    }
  | {
      op: 'set_on_manual';
      enabled: boolean;
    }
  | {
      op: 'upsert_step';
      jobId: string;
      step: Record<string, unknown>;
      index?: number;
    }
  | {
      op: 'remove_step';
      jobId: string;
      stepIndex: number;
    }
  | {
      op: 'reorder_step';
      jobId: string;
      fromIndex: number;
      toIndex: number;
    }
  | {
      op: 'set_job_needs';
      jobId: string;
      needs: readonly string[];
    }
  | {
      op: 'set_job_outputs';
      jobId: string;
      outputs: Record<string, string | { source: string }>;
    };

export interface WorkflowListItem {
  workflowId: string;
  fileName: string;
  filePath: string;
  name: string;
  version?: string;
  description?: string;
  documentHash: string;
  parseStatus: 'valid' | 'invalid';
  syntaxErrorCount: number;
  unsupportedConstructCount: number;
  validationErrorCount: number;
  jobCount: number;
  stepCount: number;
  manualEnabled: boolean;
  externalTriggerCount?: number;
  derivedPermissions: DerivedPermissionsSummary;
  updatedAt: string;
}

export interface WorkflowListResponse {
  workflows: WorkflowListItem[];
}

export interface WorkflowSourceResponse {
  workflowId: string;
  filePath?: string;
  revision?: string;
  rawYaml: string;
  documentHash: string;
  parseStatus: 'valid' | 'invalid';
  syntaxErrors: SourceSyntaxError[];
  unsupportedConstructs: UnsupportedYamlConstruct[];
  validationIssues: GraphValidationIssue[];
  derivedPermissions: DerivedPermissionsSummary;
  externalTriggerCount?: number;
}

export interface PatchPreviewRequest {
  rawYaml: string;
  baseDocumentHash: string;
  patches: readonly WorkflowSourcePatch[];
}

export interface PatchPreviewResponse {
  rawYaml: string;
  documentHash: string;
  changed: boolean;
  parseStatus: 'valid' | 'invalid';
  syntaxErrors: SourceSyntaxError[];
  unsupportedConstructs: UnsupportedYamlConstruct[];
  validationIssues: GraphValidationIssue[];
  derivedPermissions: DerivedPermissionsSummary;
}

export interface SavePlanRequest {
  rawYaml: string;
  baseDocumentHash: string;
  forceOverwrite?: boolean;
  retryPlanId?: string;
  createNew?: boolean;
}

export interface SavePlanResponse {
  plan: StagedSavePlan;
  documentHash: string;
  revision?: string;
  rawYaml?: string;
}

export interface DryRunRequest {
  rawYaml: string;
  inputs?: Record<string, unknown>;
  triggerData?: Record<string, unknown>;
}

export type DryRunStepStatus =
  | 'would_run'
  | 'pure'
  | 'simulated'
  | 'sandbox_required'
  | 'synthetic_decision'
  | 'skipped'
  | 'unknown';

export interface DryRunStepPrediction {
  nodeId: string;
  jobKey: string;
  stepKey: string;
  status: DryRunStepStatus;
  reason?: string;
}

export interface DryRunResponse {
  ok: boolean;
  steps: DryRunStepPrediction[];
  warnings?: string[];
}

// ─── Wave 2: Pin Data & Test This Step ────────────────────────────────────────

export interface PinDataDriftInfo {
  stale: boolean;
  addedFields: string[];
  removedFields: string[];
  reason?: string;
}

export interface WorkflowPinRecord {
  nodeKey: string;
  sampleId: string;
  sourceKind: PinDataSourceKind;
  scope: PinDataScope;
  ttl: PinDataTtl;
  payload: Record<string, unknown>;
  redactedFieldCount: number;
  truncated?: boolean;
  truncationReason?: string;
  isFixture?: boolean;
  contractFingerprint?: string;
  drift?: PinDataDriftInfo;
  createdAt: string;
  expiresAt?: string;
}

export interface WorkflowPinsResponse {
  pins: WorkflowPinRecord[];
}

export interface PutPinRequest {
  sourceKind?: PinDataSourceKind;
  scope?: PinDataScope;
  ttl: PinDataTtl;
  payload: Record<string, unknown>;
  isFixture?: boolean;
}

export interface DeletePinResponse {
  ok: boolean;
  nodeKey: string;
}

export type StepContainmentMode =
  | 'simulated'
  | 'sandbox_required'
  | 'synthetic_decision'
  | 'pure';

export interface TestStepRequest {
  rawYaml: string;
  jobKey: string;
  stepKey: string;
  nodeId: string;
  inputs?: Record<string, unknown>;
  pinnedPayload?: Record<string, unknown>;
  syntheticApproval?: 'approved' | 'rejected';
  syntheticEvent?: Record<string, unknown>;
}

export interface TestStepResponse {
  ok: boolean;
  nodeId: string;
  containment: StepContainmentMode;
  upstreamStepsExecuted: number;
  sideEffectsExecuted: number;
  output: unknown;
  warnings?: string[];
  error?: string;
  durationMs?: number;
}

// ─── Wave 2: Rerun Compatibility ──────────────────────────────────────────────

export interface RerunCompatibilityRequest {
  sourceRunId: string;
  mode: RerunMode;
  rawYaml?: string;
  targetJobId?: string;
  targetStepId?: string;
  sourceHash?: string;
}

export interface RerunCompatibilityResponse extends RerunCompatibilityResult {
  reusableNodeIds: string[];
  invalidatedNodeIds: string[];
}

// ─── Wave 3: AI Co-Authoring Proposals ────────────────────────────────────────

export interface AiProposalListResponse {
  proposals: AiGraphPatchProposal[];
}

export interface ReviewAiProposalRequest {
  baseDocumentHash: string;
  acceptedOpIds: string[];
  rejectedOpIds: string[];
  tweaks?: Record<string, unknown>;
  invalidateApproval?: boolean;
}

export interface ReviewAiProposalResponse {
  proposal: AiGraphPatchProposal;
  recalculatedPermissions: DerivedPermissionsSummary;
  approvalInvalidated: boolean;
  blockedOpErrors?: Array<{ opId: string; missingDependencyOpIds: string[]; message: string }>;
}

export interface ApproveAiProposalRequest {
  proposalDigest: string;
  baseDocumentHash: string;
  acceptedOpIds: string[];
  rejectedOpIds: string[];
  tweaks?: Record<string, unknown>;
}

export interface ApproveAiProposalResponse {
  proposal: AiGraphPatchProposal;
  draftRawYaml: string;
  draftDocumentHash: string;
  derivedPermissions: DerivedPermissionsSummary;
}

// ─── Wave 4: Marketplace Publish Review ───────────────────────────────────────

export type PublishScanCategory = 'secret' | 'local_path' | 'hidden_binding' | 'permission_mismatch';

export interface PublishScanFinding {
  id: string;
  severity: 'blocking' | 'warning';
  category: PublishScanCategory;
  file: string;
  line?: number;
  message: string;
  snippet?: string;
}

export interface PublishPermissionDiffEntry {
  capability: string;
  kind: 'secret' | 'plugin' | 'command' | 'sub_workflow' | 'shell' | 'workspace_patch' | 'approval' | 'wait_event';
  declared: boolean;
  derived: boolean;
  mismatch: boolean;
  source?: string;
}

export interface PublishPreviewRequest {
  rawYaml: string;
  declaredPermissions?: string[];
  version?: string;
  channel?: string;
}

export interface PublishPreviewResponse {
  artifactDigest: string;
  packageName: string;
  version: string;
  channel: string;
  triggersForcedDisabled: boolean;
  strippedFields: string[];
  findings: PublishScanFinding[];
  permissionDiff: PublishPermissionDiffEntry[];
  hasBlockingFindings: boolean;
  hasPermissionMismatch: boolean;
  readmePreview?: string;
  sanitizedYamlPreview?: string;
}

export interface SaveConflictDetails {
  currentDocumentHash: string;
  currentRawYaml: string;
  reason?: string;
}

export class AuthoringApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly conflict?: SaveConflictDetails;
  readonly validationIssues?: GraphValidationIssue[];
  readonly unsupportedConstructs?: UnsupportedYamlConstruct[];
  readonly plan?: StagedSavePlan;

  constructor(options: {
    status: number;
    code: string;
    message: string;
    conflict?: SaveConflictDetails;
    validationIssues?: GraphValidationIssue[];
    unsupportedConstructs?: UnsupportedYamlConstruct[];
    plan?: StagedSavePlan;
  }) {
    super(options.message);
    this.name = 'AuthoringApiError';
    this.status = options.status;
    this.code = options.code;
    this.conflict = options.conflict;
    this.validationIssues = options.validationIssues;
    this.unsupportedConstructs = options.unsupportedConstructs;
    this.plan = options.plan;
  }
}

export interface WorkflowAuthoringClient {
  listWorkflows(): Promise<WorkflowListResponse>;
  getSource(workflowId: string): Promise<WorkflowSourceResponse>;
  patchPreview(workflowId: string, request: PatchPreviewRequest): Promise<PatchPreviewResponse>;
  savePlan(workflowId: string, request: SavePlanRequest): Promise<SavePlanResponse>;
  dryRun(workflowId: string, request: DryRunRequest): Promise<DryRunResponse>;
  getPins(workflowId: string): Promise<WorkflowPinsResponse>;
  putPin(workflowId: string, nodeKey: string, body: PutPinRequest): Promise<WorkflowPinRecord>;
  deletePin(workflowId: string, nodeKey: string): Promise<DeletePinResponse>;
  testStep(workflowId: string, body: TestStepRequest): Promise<TestStepResponse>;
  listAiProposals(workflowId: string): Promise<AiProposalListResponse>;
  reviewAiProposal(
    workflowId: string,
    proposalId: string,
    body: ReviewAiProposalRequest,
  ): Promise<ReviewAiProposalResponse>;
  approveAiProposal(
    workflowId: string,
    proposalId: string,
    body: ApproveAiProposalRequest,
  ): Promise<ApproveAiProposalResponse>;
  checkRerunCompatibility(
    workflowId: string,
    body: RerunCompatibilityRequest,
  ): Promise<RerunCompatibilityResponse>;
  publishPreview(
    workflowId: string,
    body: PublishPreviewRequest,
  ): Promise<PublishPreviewResponse>;
}

export interface CreateAuthoringClientOptions {
  projectId?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
}

const CSRF_COOKIE_NAMES = ['kb_csrf', 'csrf-token'] as const;

export function readCsrfTokenFromCookie(cookieString?: string): string | null {
  const source =
    cookieString ?? (typeof document !== 'undefined' ? document.cookie : '');
  if (!source) {
    return null;
  }
  const pairs = source.split(';');
  for (const name of CSRF_COOKIE_NAMES) {
    for (const pair of pairs) {
      const idx = pair.indexOf('=');
      if (idx === -1) {
        continue;
      }
      const key = pair.slice(0, idx).trim();
      if (key === name) {
        const rawVal = pair.slice(idx + 1).trim();
        if (!rawVal) {
          continue;
        }
        try {
          return decodeURIComponent(rawVal);
        } catch {
          return rawVal;
        }
      }
    }
  }
  return null;
}

function isMutatingMethod(method?: string): boolean {
  const upper = (method ?? 'GET').toUpperCase();
  return upper === 'POST' || upper === 'PUT' || upper === 'DELETE' || upper === 'PATCH';
}

function buildRouteUrl(options: CreateAuthoringClientOptions, relPath: string): string {
  const path = options.projectId
    ? projectWorkflowRoute(options.projectId, relPath)
    : `/api/v1${relPath}`;
  if (!options.baseUrl) {
    return path;
  }
  return `${options.baseUrl.replace(/\/+$/, '')}${path}`;
}

function buildWorkflowAuthoringUrl(
  options: CreateAuthoringClientOptions,
  workflowId: string,
  suffix: string,
): string {
  const encodedId = encodeURIComponent(workflowId);
  return buildRouteUrl(options, `/workflows/${encodedId}/${suffix}`);
}

interface RawEnvelope<T> {
  ok?: boolean;
  data?: T;
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  };
  currentDocumentHash?: string;
  currentRawYaml?: string;
  conflictReason?: string;
  validationIssues?: GraphValidationIssue[];
  unsupportedConstructs?: UnsupportedYamlConstruct[];
  plan?: StagedSavePlan;
}

function extractConflict(body: RawEnvelope<unknown>): SaveConflictDetails | undefined {
  const details = body.error?.details;
  const currentDocumentHash =
    (typeof body.currentDocumentHash === 'string' && body.currentDocumentHash) ||
    (typeof details?.currentDocumentHash === 'string' && details.currentDocumentHash) ||
    undefined;
  const currentRawYaml =
    (typeof body.currentRawYaml === 'string' && body.currentRawYaml) ||
    (typeof details?.currentRawYaml === 'string' && details.currentRawYaml) ||
    undefined;

  if (!currentDocumentHash && currentRawYaml === undefined) {
    return undefined;
  }

  return {
    currentDocumentHash: currentDocumentHash ?? 'unknown',
    currentRawYaml: currentRawYaml ?? '',
    reason:
      (typeof body.conflictReason === 'string' ? body.conflictReason : undefined) ??
      (typeof details?.conflictReason === 'string' ? details.conflictReason : undefined) ??
      body.error?.message,
  };
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

async function requestJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<T> {
  const mergedHeaders: Record<string, string> = {};
  if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
    Object.assign(mergedHeaders, init.headers);
  }
  if (isMutatingMethod(init.method) && !hasHeaderCaseInsensitive(mergedHeaders, 'x-csrf-token')) {
    const csrfToken = readCsrfTokenFromCookie();
    if (csrfToken) {
      mergedHeaders['x-csrf-token'] = csrfToken;
    }
  }

  const response = await fetchImpl(url, {
    ...init,
    credentials: 'include',
    headers: mergedHeaders,
  });

  let parsed: RawEnvelope<T> | null = null;
  try {
    parsed = (await response.json()) as RawEnvelope<T>;
  } catch {
    parsed = null;
  }

  if (!response.ok || parsed?.ok === false) {
    const code =
      parsed?.error?.code ??
      (response.status === 409
        ? 'CONFLICT'
        : response.status === 422
          ? 'UNPROCESSABLE_ENTITY'
          : `HTTP_${response.status}`);
    const message =
      parsed?.error?.message ??
      (response.status === 409
        ? 'Workflow source has changed externally.'
        : `Request failed with HTTP ${response.status}`);

    const details = parsed?.error?.details;
    const validationIssues =
      parsed?.validationIssues ??
      (Array.isArray(details?.validationIssues)
        ? (details.validationIssues as GraphValidationIssue[])
        : undefined);
    const unsupportedConstructs =
      parsed?.unsupportedConstructs ??
      (Array.isArray(details?.unsupportedConstructs)
        ? (details.unsupportedConstructs as UnsupportedYamlConstruct[])
        : undefined);
    const plan =
      parsed?.plan ??
      (details?.plan && typeof details.plan === 'object'
        ? (details.plan as StagedSavePlan)
        : undefined);

    throw new AuthoringApiError({
      status: response.status,
      code,
      message,
      conflict: response.status === 409 && parsed ? extractConflict(parsed) : undefined,
      validationIssues,
      unsupportedConstructs,
      plan,
    });
  }

  if (parsed && typeof parsed === 'object' && 'data' in parsed && parsed.data !== undefined) {
    return parsed.data;
  }

  return parsed as unknown as T;
}

export function isRedactedSentinel(value: unknown): value is RedactedSentinel {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).__redacted === true &&
    ((value as Record<string, unknown>).sentinel === '[REDACTED · secret]' ||
      (value as Record<string, unknown>).sentinel === '[REDACTED · pii]')
  );
}

export function createWorkflowAuthoringClient(
  options: CreateAuthoringClientOptions = {},
): WorkflowAuthoringClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const baseHeaders: Record<string, string> = {
    Accept: 'application/json',
    ...options.headers,
  };

  return {
    listWorkflows(): Promise<WorkflowListResponse> {
      const url = buildRouteUrl(options, '/workflows/authoring/list');
      return requestJson<WorkflowListResponse>(fetchImpl, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },

    getSource(workflowId: string): Promise<WorkflowSourceResponse> {
      const url = buildWorkflowAuthoringUrl(options, workflowId, 'source');
      return requestJson<WorkflowSourceResponse>(fetchImpl, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },

    patchPreview(
      workflowId: string,
      request: PatchPreviewRequest,
    ): Promise<PatchPreviewResponse> {
      const url = buildWorkflowAuthoringUrl(options, workflowId, 'patch-preview');
      return requestJson<PatchPreviewResponse>(fetchImpl, url, {
        method: 'POST',
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(request),
      });
    },

    savePlan(workflowId: string, request: SavePlanRequest): Promise<SavePlanResponse> {
      const url = buildWorkflowAuthoringUrl(options, workflowId, 'save-plan');
      return requestJson<SavePlanResponse>(fetchImpl, url, {
        method: 'POST',
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(request),
      });
    },

    dryRun(workflowId: string, request: DryRunRequest): Promise<DryRunResponse> {
      const url = buildWorkflowAuthoringUrl(options, workflowId, 'dry-run');
      return requestJson<DryRunResponse>(fetchImpl, url, {
        method: 'POST',
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(request),
      });
    },

    getPins(workflowId: string): Promise<WorkflowPinsResponse> {
      const url = buildWorkflowAuthoringUrl(options, workflowId, 'pins');
      return requestJson<WorkflowPinsResponse>(fetchImpl, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },

    putPin(
      workflowId: string,
      nodeKey: string,
      body: PutPinRequest,
    ): Promise<WorkflowPinRecord> {
      const url = buildWorkflowAuthoringUrl(
        options,
        workflowId,
        `pins/${encodeURIComponent(nodeKey)}`,
      );
      return requestJson<WorkflowPinRecord>(fetchImpl, url, {
        method: 'PUT',
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    },

    deletePin(workflowId: string, nodeKey: string): Promise<DeletePinResponse> {
      const url = buildWorkflowAuthoringUrl(
        options,
        workflowId,
        `pins/${encodeURIComponent(nodeKey)}`,
      );
      return requestJson<DeletePinResponse>(fetchImpl, url, {
        method: 'DELETE',
        headers: baseHeaders,
      });
    },

    testStep(workflowId: string, body: TestStepRequest): Promise<TestStepResponse> {
      const url = buildWorkflowAuthoringUrl(options, workflowId, 'test-step');
      return requestJson<TestStepResponse>(fetchImpl, url, {
        method: 'POST',
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    },

    listAiProposals(workflowId: string): Promise<AiProposalListResponse> {
      const url = buildWorkflowAuthoringUrl(options, workflowId, 'ai-proposals');
      return requestJson<AiProposalListResponse>(fetchImpl, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },

    reviewAiProposal(
      workflowId: string,
      proposalId: string,
      body: ReviewAiProposalRequest,
    ): Promise<ReviewAiProposalResponse> {
      const url = buildWorkflowAuthoringUrl(
        options,
        workflowId,
        `ai-proposals/${encodeURIComponent(proposalId)}/review`,
      );
      return requestJson<ReviewAiProposalResponse>(fetchImpl, url, {
        method: 'POST',
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    },

    approveAiProposal(
      workflowId: string,
      proposalId: string,
      body: ApproveAiProposalRequest,
    ): Promise<ApproveAiProposalResponse> {
      const url = buildWorkflowAuthoringUrl(
        options,
        workflowId,
        `ai-proposals/${encodeURIComponent(proposalId)}/approve`,
      );
      return requestJson<ApproveAiProposalResponse>(fetchImpl, url, {
        method: 'POST',
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    },

    checkRerunCompatibility(
      workflowId: string,
      body: RerunCompatibilityRequest,
    ): Promise<RerunCompatibilityResponse> {
      const url = buildWorkflowAuthoringUrl(
        options,
        workflowId,
        'rerun/compatibility',
      );
      return requestJson<RerunCompatibilityResponse>(fetchImpl, url, {
        method: 'POST',
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    },

    publishPreview(
      workflowId: string,
      body: PublishPreviewRequest,
    ): Promise<PublishPreviewResponse> {
      const url = buildWorkflowAuthoringUrl(options, workflowId, 'publish-preview');
      return requestJson<PublishPreviewResponse>(fetchImpl, url, {
        method: 'POST',
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    },
  };
}
