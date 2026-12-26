import {
  AUTHORING_ROUTES,
  AiProposalListResponseSchema,
  AiProposalSingleResponseSchema,
  DryRunResponseSchema,
  PatchPreviewResponseSchema,
  PinDeleteResponseSchema,
  PinListResponseSchema,
  PinSingleResponseSchema,
  PublishPreviewResponseSchema,
  RerunCompatibilityResponseSchema,
  SavePlanResponseSchema,
  TestStepResponseSchema,
  WorkflowAuthoringListResponseSchema,
  WorkflowSourceResponseSchema,
  type AiProposalListResponse,
  type AiProposalSingleResponse,
  type AiProposalWire,
  type ApproveAiProposalRequest,
  type AuthoringWorkflowSummaryWire,
  type CreateAiProposalRequest,
  type DryRunRequest,
  type DryRunResponse,
  type GraphValidationIssue,
  type PatchPreviewRequest,
  type PatchPreviewResponse,
  type PinDataRecordWire,
  type PinDeleteResponse,
  type PinListResponse,
  type PinSingleResponse,
  type PublishPermissionDiffWire,
  type PublishPreviewRequest,
  type PublishPreviewResponse,
  type PutPinRequest,
  type RedactedSentinel,
  type RerunCompatibilityRequest,
  type RerunCompatibilityResponse,
  type ReviewAiProposalRequest,
  type SavePlanRequest,
  type SavePlanResponse,
  type SourcePathSegment,
  type StagedSavePlan,
  type TestStepRequest,
  type TestStepResponse,
  type UnsupportedYamlConstruct,
  type WorkflowAuthoringListResponse,
  type WorkflowSourcePatch,
  type WorkflowSourceResponse,
} from '@kb-labs/workflow-contracts/authoring';
import { projectWorkflowRoute } from '@kb-labs/workflow-contracts/routes';

export type {
  AiProposalListResponse,
  AiProposalSingleResponse,
  AiProposalWire,
  ApproveAiProposalRequest,
  AuthoringWorkflowSummaryWire,
  CreateAiProposalRequest,
  DryRunRequest,
  DryRunResponse,
  PatchPreviewRequest,
  PatchPreviewResponse,
  PinDataRecordWire,
  PinDeleteResponse,
  PinListResponse,
  PinSingleResponse,
  PublishPermissionDiffWire,
  PublishPreviewRequest,
  PublishPreviewResponse,
  PutPinRequest,
  RerunCompatibilityRequest,
  RerunCompatibilityResponse,
  ReviewAiProposalRequest,
  SavePlanRequest,
  SavePlanResponse,
  SourcePathSegment,
  TestStepRequest,
  TestStepResponse,
  WorkflowAuthoringListResponse,
  WorkflowSourcePatch,
  WorkflowSourceResponse,
};

export interface RunDispatchResponse {
  runId: string;
  status?: string;
  fromStepId?: string;
}

export interface CatalogWorkflowInputSpec {
  type?: string;
  description?: string;
  required?: boolean;
  default?: unknown;
}

export interface CatalogWorkflowEntry {
  id: string;
  name: string;
  description?: string;
  source?: 'manifest' | 'standalone' | string;
  pluginId?: string;
  status?: string;
  tags?: string[];
  inputs?: Record<string, CatalogWorkflowInputSpec>;
}

export interface CatalogWorkflowListResponse {
  workflows: CatalogWorkflowEntry[];
}

export interface WorkflowRunStepRecord {
  id: string;
  name?: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  error?: unknown;
}

export interface WorkflowRunJobRecord {
  id: string;
  jobName: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  steps?: WorkflowRunStepRecord[];
}

export interface WorkflowRunSummary {
  id: string;
  workflowId?: string;
  name: string;
  version?: string;
  status: string;
  createdAt?: string;
  queuedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  trigger?: { type?: string };
  jobs?: WorkflowRunJobRecord[];
}

export interface WorkflowRunListResponse {
  runs: WorkflowRunSummary[];
}

export interface WorkflowRunDetailResponse {
  run: WorkflowRunSummary;
}

export interface ProjectTriggerRecord {
  id?: string;
  name?: string;
  event?: string;
  workflowId?: string;
  targetWorkflowId?: string;
  enabled?: boolean;
  source?: string;
}

export interface ProjectCronRecord {
  id: string;
  schedule: string;
  target?: { workflowId?: string; handler?: string };
  enabled?: boolean;
  timezone?: string;
  nextFireAt?: string;
}

export interface ProjectTriggersResponse {
  triggers: ProjectTriggerRecord[];
}

export interface ProjectCronsResponse {
  crons: ProjectCronRecord[];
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
  listWorkflows(): Promise<WorkflowAuthoringListResponse>;
  getSource(workflowId: string): Promise<WorkflowSourceResponse>;
  patchPreview(workflowId: string, request: PatchPreviewRequest): Promise<PatchPreviewResponse>;
  savePlan(workflowId: string, request: SavePlanRequest): Promise<SavePlanResponse>;
  dryRun(workflowId: string, request: DryRunRequest): Promise<DryRunResponse>;
  getPins(workflowId: string): Promise<PinListResponse>;
  putPin(workflowId: string, nodeKey: string, body: PutPinRequest): Promise<PinSingleResponse>;
  deletePin(workflowId: string, nodeKey: string): Promise<PinDeleteResponse>;
  testStep(workflowId: string, body: TestStepRequest): Promise<TestStepResponse>;
  listAiProposals(workflowId: string): Promise<AiProposalListResponse>;
  createAiProposal(
    workflowId: string,
    body: CreateAiProposalRequest,
  ): Promise<AiProposalSingleResponse>;
  reviewAiProposal(
    workflowId: string,
    proposalId: string,
    body: ReviewAiProposalRequest,
  ): Promise<AiProposalSingleResponse>;
  approveAiProposal(
    workflowId: string,
    proposalId: string,
    body: ApproveAiProposalRequest,
  ): Promise<AiProposalSingleResponse>;
  checkRerunCompatibility(
    workflowId: string,
    body: RerunCompatibilityRequest,
  ): Promise<RerunCompatibilityResponse>;
  publishPreview(
    workflowId: string,
    body: PublishPreviewRequest,
  ): Promise<PublishPreviewResponse>;
  rerunRun(runId: string, body?: { failedOnly?: boolean }): Promise<RunDispatchResponse>;
  restartRun(
    runId: string,
    body?: { fromStepId?: string; env?: Record<string, string> },
  ): Promise<RunDispatchResponse>;
  listCatalogWorkflows(): Promise<CatalogWorkflowListResponse>;
  listWorkflowRuns(workflowId: string, limit?: number): Promise<WorkflowRunListResponse>;
  getRunDetail(runId: string): Promise<WorkflowRunDetailResponse>;
  startWorkflowRun(
    workflowId: string,
    inputs?: Record<string, unknown>,
  ): Promise<RunDispatchResponse>;
  listProjectTriggers?(): Promise<ProjectTriggersResponse>;
  listProjectCrons?(): Promise<ProjectCronsResponse>;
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

function fillRouteTemplate(
  template: string,
  params: Record<string, string>,
): string {
  return template.replace(/:([a-zA-Z0-9_]+)/g, (_, key: string) => {
    const val = params[key];
    if (val === undefined) {
      throw new Error(`Missing route parameter ":${key}" for template "${template}"`);
    }
    return encodeURIComponent(val);
  });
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

interface RawEnvelope<T> {
  ok?: boolean;
  code?: string;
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

interface ResponseSchema<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: { message: string } };
}

async function requestJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  schema?: ResponseSchema<T>,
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
      parsed?.code ??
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

  const payload =
    parsed && typeof parsed === 'object' && 'data' in parsed && parsed.data !== undefined
      ? parsed.data
      : parsed;

  if (schema) {
    const validated = schema.safeParse(payload);
    if (!validated.success) {
      throw new AuthoringApiError({
        status: response.status,
        code: 'WIRE_CONTRACT_MISMATCH',
        message: `Response failed canonical wire contract validation: ${validated.error.message}`,
      });
    }
    return validated.data;
  }

  return payload as T;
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

  const jsonPostHeaders = {
    ...baseHeaders,
    'Content-Type': 'application/json',
  };

  return {
    listWorkflows(): Promise<WorkflowAuthoringListResponse> {
      const url = buildRouteUrl(options, AUTHORING_ROUTES.LIST);
      return requestJson(
        fetchImpl,
        url,
        { method: 'GET', headers: baseHeaders },
        WorkflowAuthoringListResponseSchema,
      );
    },

    getSource(workflowId: string): Promise<WorkflowSourceResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.SOURCE, { id: workflowId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'GET', headers: baseHeaders },
        WorkflowSourceResponseSchema,
      );
    },

    patchPreview(
      workflowId: string,
      request: PatchPreviewRequest,
    ): Promise<PatchPreviewResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.PATCH_PREVIEW, { id: workflowId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(request) },
        PatchPreviewResponseSchema,
      );
    },

    savePlan(workflowId: string, request: SavePlanRequest): Promise<SavePlanResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.SAVE_PLAN, { id: workflowId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(request) },
        SavePlanResponseSchema,
      );
    },

    dryRun(workflowId: string, request: DryRunRequest): Promise<DryRunResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.DRY_RUN, { id: workflowId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(request) },
        DryRunResponseSchema,
      );
    },

    getPins(workflowId: string): Promise<PinListResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.PINS, { id: workflowId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'GET', headers: baseHeaders },
        PinListResponseSchema,
      );
    },

    putPin(
      workflowId: string,
      nodeKey: string,
      body: PutPinRequest,
    ): Promise<PinSingleResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.PIN_DETAIL, { id: workflowId, nodeKey }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'PUT', headers: jsonPostHeaders, body: JSON.stringify(body) },
        PinSingleResponseSchema,
      );
    },

    deletePin(workflowId: string, nodeKey: string): Promise<PinDeleteResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.PIN_DETAIL, { id: workflowId, nodeKey }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'DELETE', headers: baseHeaders },
        PinDeleteResponseSchema,
      );
    },

    testStep(workflowId: string, body: TestStepRequest): Promise<TestStepResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.TEST_STEP, { id: workflowId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(body) },
        TestStepResponseSchema,
      );
    },

    listAiProposals(workflowId: string): Promise<AiProposalListResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.AI_PROPOSALS, { id: workflowId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'GET', headers: baseHeaders },
        AiProposalListResponseSchema,
      );
    },

    createAiProposal(
      workflowId: string,
      body: CreateAiProposalRequest,
    ): Promise<AiProposalSingleResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.AI_PROPOSALS, { id: workflowId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(body) },
        AiProposalSingleResponseSchema,
      );
    },

    reviewAiProposal(
      workflowId: string,
      proposalId: string,
      body: ReviewAiProposalRequest,
    ): Promise<AiProposalSingleResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.AI_PROPOSAL_REVIEW, { id: workflowId, proposalId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(body) },
        AiProposalSingleResponseSchema,
      );
    },

    approveAiProposal(
      workflowId: string,
      proposalId: string,
      body: ApproveAiProposalRequest,
    ): Promise<AiProposalSingleResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.AI_PROPOSAL_APPROVE, { id: workflowId, proposalId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(body) },
        AiProposalSingleResponseSchema,
      );
    },

    checkRerunCompatibility(
      workflowId: string,
      body: RerunCompatibilityRequest,
    ): Promise<RerunCompatibilityResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.RERUN_COMPATIBILITY, { id: workflowId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(body) },
        RerunCompatibilityResponseSchema,
      );
    },

    publishPreview(
      workflowId: string,
      body: PublishPreviewRequest,
    ): Promise<PublishPreviewResponse> {
      const url = buildRouteUrl(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.PUBLISH_PREVIEW, { id: workflowId }),
      );
      return requestJson(
        fetchImpl,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(body) },
        PublishPreviewResponseSchema,
      );
    },

    rerunRun(
      runId: string,
      body: { failedOnly?: boolean } = {},
    ): Promise<RunDispatchResponse> {
      const url = buildRouteUrl(options, `/runs/${encodeURIComponent(runId)}/rerun`);
      return requestJson<RunDispatchResponse>(fetchImpl, url, {
        method: 'POST',
        headers: jsonPostHeaders,
        body: JSON.stringify(body),
      });
    },

    restartRun(
      runId: string,
      body: { fromStepId?: string; env?: Record<string, string> } = {},
    ): Promise<RunDispatchResponse> {
      const url = buildRouteUrl(options, `/runs/${encodeURIComponent(runId)}/restart`);
      return requestJson<RunDispatchResponse>(fetchImpl, url, {
        method: 'POST',
        headers: jsonPostHeaders,
        body: JSON.stringify(body),
      });
    },

    listCatalogWorkflows(): Promise<CatalogWorkflowListResponse> {
      const url = buildRouteUrl(options, '/workflows');
      return requestJson<CatalogWorkflowListResponse>(fetchImpl, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },

    listWorkflowRuns(workflowId: string, limit = 20): Promise<WorkflowRunListResponse> {
      const qs = `?limit=${encodeURIComponent(String(limit))}`;
      const url = buildRouteUrl(
        options,
        `/workflows/${encodeURIComponent(workflowId)}/runs${qs}`,
      );
      return requestJson<WorkflowRunListResponse>(fetchImpl, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },

    getRunDetail(runId: string): Promise<WorkflowRunDetailResponse> {
      const url = buildRouteUrl(options, `/runs/${encodeURIComponent(runId)}`);
      return requestJson<WorkflowRunDetailResponse>(fetchImpl, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },

    startWorkflowRun(
      workflowId: string,
      inputs: Record<string, unknown> = {},
    ): Promise<RunDispatchResponse> {
      const url = buildRouteUrl(
        options,
        `/workflows/${encodeURIComponent(workflowId)}/runs`,
      );
      return requestJson<RunDispatchResponse>(fetchImpl, url, {
        method: 'POST',
        headers: jsonPostHeaders,
        body: JSON.stringify({ inputs }),
      });
    },

    listProjectTriggers(): Promise<ProjectTriggersResponse> {
      const url = buildRouteUrl(options, '/triggers');
      return requestJson<ProjectTriggersResponse>(fetchImpl, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },

    listProjectCrons(): Promise<ProjectCronsResponse> {
      const url = buildRouteUrl(options, '/crons');
      return requestJson<ProjectCronsResponse>(fetchImpl, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },
  };
}
