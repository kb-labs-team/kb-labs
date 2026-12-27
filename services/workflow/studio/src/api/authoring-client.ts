import { StudioApiError, studioFetch } from '@kb-labs/sdk/studio';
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
import type { WorkflowStatusMetadata } from '@kb-labs/workflow-contracts/authoring';
import type { CronInfo } from '@kb-labs/workflow-contracts/rest-api';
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
  metadata?: WorkflowStatusMetadata | null;
  spec?: { id?: string };
  error?: unknown;
}

export interface WorkflowRunJobRecord {
  id: string;
  jobName: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  metadata?: WorkflowStatusMetadata | null;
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

/**
 * Project event-inbox subscription DTO aligned with gateway `SubscriptionRecord`
 * (`services/gateway/contracts/src/event-inbox.ts`). Kept local to avoid
 * adding a cross-service dependency from `@kb-labs/workflow-studio` onto
 * `@kb-labs/gateway-contracts`.
 */
export interface ProjectTriggerRecord {
  subscriptionId: string;
  name?: string;
  description?: string;
  enabled: boolean;
  source: string;
  event: string;
  workflowRef: string;
}

/**
 * Project cron schedule DTO aligned with workflow `CronInfo`
 * (`services/workflow/contracts/src/rest-api.ts`).
 */
export type ProjectCronRecord = CronInfo;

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
  listWorkflowRuns(
    workflowId: string,
    limit?: number,
    options?: { signal?: AbortSignal },
  ): Promise<WorkflowRunListResponse>;
  getRunDetail(
    runId: string,
    options?: { signal?: AbortSignal },
  ): Promise<WorkflowRunDetailResponse>;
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

function buildRoutePath(options: CreateAuthoringClientOptions, relPath: string): string {
  return options.projectId
    ? projectWorkflowRoute(options.projectId, relPath)
    : `/api/v1${relPath}`;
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

interface ResponseSchema<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: { message: string } };
}

/**
 * Runtime contract check for run-dispatch responses (`startWorkflowRun`,
 * `rerunRun`, `restartRun`) ensuring a nonempty `runId` while keeping any
 * extra server fields intact (passthrough semantics).
 * Uses `ResponseSchema<T>` directly because `zod` is not a direct dependency
 * of `@kb-labs/workflow-studio`.
 */
const RunDispatchResponseSchema: ResponseSchema<RunDispatchResponse> = {
  safeParse(input: unknown) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      return {
        success: false,
        error: { message: 'Expected an object with a nonempty runId string.' },
      };
    }
    const candidate = input as Record<string, unknown>;
    if (typeof candidate.runId !== 'string' || candidate.runId.trim().length === 0) {
      return {
        success: false,
        error: { message: 'runId must be a nonempty string.' },
      };
    }
    return {
      success: true,
      data: input as RunDispatchResponse,
    };
  },
};

async function requestJson<T>(
  options: CreateAuthoringClientOptions,
  path: string,
  init: RequestInit,
  schema?: ResponseSchema<T>,
): Promise<T> {
  let payload: T;

  try {
    payload = await studioFetch<T>(path, {
      ...init,
      baseUrl: options.baseUrl,
      fetchImpl: options.fetchImpl,
    });
  } catch (err) {
    if (err instanceof StudioApiError) {
      const status = err.status;
      const body =
        err.payload && typeof err.payload === 'object'
          ? (err.payload as RawEnvelope<T>)
          : undefined;
      const details = body?.error?.details;
      const code =
        body?.code ??
        body?.error?.code ??
        err.code ??
        (status === 409
          ? 'CONFLICT'
          : status === 422
            ? 'UNPROCESSABLE_ENTITY'
            : `HTTP_${status}`);
      const message =
        body?.error?.message ??
        (status === 409 ? 'Workflow source has changed externally.' : err.message);
      const validationIssues =
        body?.validationIssues ??
        (Array.isArray(details?.validationIssues)
          ? (details.validationIssues as GraphValidationIssue[])
          : undefined);
      const unsupportedConstructs =
        body?.unsupportedConstructs ??
        (Array.isArray(details?.unsupportedConstructs)
          ? (details.unsupportedConstructs as UnsupportedYamlConstruct[])
          : undefined);
      const plan =
        body?.plan ??
        (details?.plan && typeof details.plan === 'object'
          ? (details.plan as StagedSavePlan)
          : undefined);

      throw new AuthoringApiError({
        status,
        code,
        message,
        conflict: status === 409 && body ? extractConflict(body) : undefined,
        validationIssues,
        unsupportedConstructs,
        plan,
      });
    }
    throw err;
  }

  if (schema) {
    const validated = schema.safeParse(payload);
    if (!validated.success) {
      throw new AuthoringApiError({
        status: 200,
        code: 'WIRE_CONTRACT_MISMATCH',
        message: `Response failed canonical wire contract validation: ${validated.error.message}`,
      });
    }
    return validated.data;
  }

  return payload;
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
      const url = buildRoutePath(options, AUTHORING_ROUTES.LIST);
      return requestJson(
        options,
        url,
        { method: 'GET', headers: baseHeaders },
        WorkflowAuthoringListResponseSchema,
      );
    },

    getSource(workflowId: string): Promise<WorkflowSourceResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.SOURCE, { id: workflowId }),
      );
      return requestJson(
        options,
        url,
        { method: 'GET', headers: baseHeaders },
        WorkflowSourceResponseSchema,
      );
    },

    patchPreview(
      workflowId: string,
      request: PatchPreviewRequest,
    ): Promise<PatchPreviewResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.PATCH_PREVIEW, { id: workflowId }),
      );
      return requestJson(
        options,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(request) },
        PatchPreviewResponseSchema,
      );
    },

    savePlan(workflowId: string, request: SavePlanRequest): Promise<SavePlanResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.SAVE_PLAN, { id: workflowId }),
      );
      return requestJson(
        options,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(request) },
        SavePlanResponseSchema,
      );
    },

    dryRun(workflowId: string, request: DryRunRequest): Promise<DryRunResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.DRY_RUN, { id: workflowId }),
      );
      return requestJson(
        options,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(request) },
        DryRunResponseSchema,
      );
    },

    getPins(workflowId: string): Promise<PinListResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.PINS, { id: workflowId }),
      );
      return requestJson(
        options,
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
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.PIN_DETAIL, { id: workflowId, nodeKey }),
      );
      return requestJson(
        options,
        url,
        { method: 'PUT', headers: jsonPostHeaders, body: JSON.stringify(body) },
        PinSingleResponseSchema,
      );
    },

    deletePin(workflowId: string, nodeKey: string): Promise<PinDeleteResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.PIN_DETAIL, { id: workflowId, nodeKey }),
      );
      return requestJson(
        options,
        url,
        { method: 'DELETE', headers: baseHeaders },
        PinDeleteResponseSchema,
      );
    },

    testStep(workflowId: string, body: TestStepRequest): Promise<TestStepResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.TEST_STEP, { id: workflowId }),
      );
      return requestJson(
        options,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(body) },
        TestStepResponseSchema,
      );
    },

    listAiProposals(workflowId: string): Promise<AiProposalListResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.AI_PROPOSALS, { id: workflowId }),
      );
      return requestJson(
        options,
        url,
        { method: 'GET', headers: baseHeaders },
        AiProposalListResponseSchema,
      );
    },

    createAiProposal(
      workflowId: string,
      body: CreateAiProposalRequest,
    ): Promise<AiProposalSingleResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.AI_PROPOSALS, { id: workflowId }),
      );
      return requestJson(
        options,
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
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.AI_PROPOSAL_REVIEW, { id: workflowId, proposalId }),
      );
      return requestJson(
        options,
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
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.AI_PROPOSAL_APPROVE, { id: workflowId, proposalId }),
      );
      return requestJson(
        options,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(body) },
        AiProposalSingleResponseSchema,
      );
    },

    checkRerunCompatibility(
      workflowId: string,
      body: RerunCompatibilityRequest,
    ): Promise<RerunCompatibilityResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.RERUN_COMPATIBILITY, { id: workflowId }),
      );
      return requestJson(
        options,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(body) },
        RerunCompatibilityResponseSchema,
      );
    },

    publishPreview(
      workflowId: string,
      body: PublishPreviewRequest,
    ): Promise<PublishPreviewResponse> {
      const url = buildRoutePath(
        options,
        fillRouteTemplate(AUTHORING_ROUTES.PUBLISH_PREVIEW, { id: workflowId }),
      );
      return requestJson(
        options,
        url,
        { method: 'POST', headers: jsonPostHeaders, body: JSON.stringify(body) },
        PublishPreviewResponseSchema,
      );
    },

    rerunRun(
      runId: string,
      body: { failedOnly?: boolean } = {},
    ): Promise<RunDispatchResponse> {
      const url = buildRoutePath(options, `/runs/${encodeURIComponent(runId)}/rerun`);
      return requestJson<RunDispatchResponse>(
        options,
        url,
        {
          method: 'POST',
          headers: jsonPostHeaders,
          body: JSON.stringify(body),
        },
        RunDispatchResponseSchema,
      );
    },

    restartRun(
      runId: string,
      body: { fromStepId?: string; env?: Record<string, string> } = {},
    ): Promise<RunDispatchResponse> {
      const url = buildRoutePath(options, `/runs/${encodeURIComponent(runId)}/restart`);
      return requestJson<RunDispatchResponse>(
        options,
        url,
        {
          method: 'POST',
          headers: jsonPostHeaders,
          body: JSON.stringify(body),
        },
        RunDispatchResponseSchema,
      );
    },

    listCatalogWorkflows(): Promise<CatalogWorkflowListResponse> {
      const url = buildRoutePath(options, '/workflows');
      return requestJson<CatalogWorkflowListResponse>(options, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },

    listWorkflowRuns(
      workflowId: string,
      limit = 20,
      callOptions?: { signal?: AbortSignal },
    ): Promise<WorkflowRunListResponse> {
      const qs = `?limit=${encodeURIComponent(String(limit))}`;
      const url = buildRoutePath(
        options,
        `/workflows/${encodeURIComponent(workflowId)}/runs${qs}`,
      );
      return requestJson<WorkflowRunListResponse>(options, url, {
        method: 'GET',
        headers: baseHeaders,
        signal: callOptions?.signal,
      });
    },

    getRunDetail(
      runId: string,
      callOptions?: { signal?: AbortSignal },
    ): Promise<WorkflowRunDetailResponse> {
      const url = buildRoutePath(options, `/runs/${encodeURIComponent(runId)}`);
      return requestJson<WorkflowRunDetailResponse>(options, url, {
        method: 'GET',
        headers: baseHeaders,
        signal: callOptions?.signal,
      });
    },

    startWorkflowRun(
      workflowId: string,
      inputs: Record<string, unknown> = {},
    ): Promise<RunDispatchResponse> {
      const url = buildRoutePath(
        options,
        `/workflows/${encodeURIComponent(workflowId)}/runs`,
      );
      return requestJson<RunDispatchResponse>(
        options,
        url,
        {
          method: 'POST',
          headers: jsonPostHeaders,
          body: JSON.stringify({ inputs }),
        },
        RunDispatchResponseSchema,
      );
    },

    listProjectTriggers(): Promise<ProjectTriggersResponse> {
      const url = buildRoutePath(options, '/triggers');
      return requestJson<ProjectTriggersResponse>(options, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },

    listProjectCrons(): Promise<ProjectCronsResponse> {
      const url = buildRoutePath(options, '/crons');
      return requestJson<ProjectCronsResponse>(options, url, {
        method: 'GET',
        headers: baseHeaders,
      });
    },
  };
}
