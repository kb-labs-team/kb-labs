import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  UIFullscreenContainer,
  useMediaQuery,
  useProjectScope,
  useShellBack,
} from '@kb-labs/sdk/studio';
import { JOB_STATES, RUN_STATES, STEP_STATES } from '@kb-labs/workflow-constants';
import type { JobRun, StepRun, WorkflowRun } from '@kb-labs/workflow-contracts';
import type {
  AiProposalWire,
  BuiltinStepSchema,
  PinDataTtl,
  RerunMode,
  WorkflowStatusMetadata,
} from '@kb-labs/workflow-contracts/authoring';
import {
  AuthoringApiError,
  createWorkflowAuthoringClient,
  type AuthoringWorkflowSummaryWire,
  type CatalogWorkflowEntry,
  type PinDataRecordWire,
  type ProjectCronRecord,
  type ProjectTriggerRecord,
  type PublishPreviewResponse,
  type RerunCompatibilityResponse,
  type TestStepResponse,
  type WorkflowAuthoringClient,
  type WorkflowRunDetailResponse,
  type WorkflowRunSummary,
  type WorkflowSourcePatch,
  type WorkflowSourceResponse,
} from '../api/authoring-client';
import {
  getStarterTemplateById,
  NewWorkflowModal,
  type StarterTemplateId,
} from '../components/NewWorkflowModal';
import {
  AiProposalDrawer,
  classifyOpDiffKind,
  type AiDiffBadgeKind,
} from '../components/AiProposalDrawer';
import { NodeInspector } from '../components/NodeInspector';
import { PublishReviewDrawer } from '../components/PublishReviewDrawer';
import { RerunModal } from '../components/RerunModal';
import { SaveSummaryDrawer } from '../components/SaveSummaryDrawer';
import { StepPalette } from '../components/StepPalette';
import { StudioHeader } from '../components/StudioHeader';
import { WorkflowCanvas } from '../components/WorkflowCanvas';
import { WorkflowGallery } from '../components/WorkflowGallery';
import { YamlEditorPane } from '../components/YamlEditorPane';
import {
  deriveEffectiveRunStatus,
  deriveEffectiveStepStatus,
  TERMINAL_RUN_STATUSES,
  type EffectiveRunStatus,
} from '../components/shared/workflow-presentation';
import { applyClientYamlPatches } from '../graph/layout';
import { useWorkflowStudioI18n, type StudioLocale } from '../i18n/messages';
import {
  useStudioStore,
  type LiveRunOverlay,
  type StudioMode,
} from '../state/use-studio-store';
import styles from '../styles/studio.module.css';

export interface WorkflowStudioPageProps {
  workflowId?: string;
  projectId?: string;
  initialYaml?: string;
  initialMode?: StudioMode;
  initialOutlineOpen?: boolean;
  initialSplitYamlOpen?: boolean;
  initialLiveRunOverlay?: LiveRunOverlay | null;
  initialPins?: Readonly<Record<string, PinDataRecordWire>>;
  initialAiProposals?: readonly AiProposalWire[];
  initialHeatmapOpen?: boolean;
  authoringClient?: WorkflowAuthoringClient;
  locale?: StudioLocale;
}

function makeNewWorkflowDraftYaml(workflowId: string): string {
  return `name: ${workflowId}
version: 1.0.0
on:
  manual: true
jobs:
  main:
    runsOn: sandbox
    steps:
      - id: start
        name: First step
        uses: builtin:shell
        with:
          command: echo "ready"
`;
}

function buildNewDraftSourceResponse(
  workflowId: string,
  templateId?: string | null,
  customName?: string,
): WorkflowSourceResponse {
  const tpl = getStarterTemplateById(templateId);
  const rawYaml = tpl.buildYaml(customName || workflowId);
  return {
    ok: true,
    workflowId,
    filePath: `.kb/workflows/${workflowId}.yaml`,
    rawYaml,
    documentHash: 'new-draft',
    parseStatus: 'valid',
    syntaxErrors: [],
    unsupportedConstructs: [],
    validationIssues: [],
    graphProjection: null,
    derivedPermissions: {
      secrets: [],
      plugins: [],
      commands: [],
      subWorkflows: [],
      usesShell: true,
      usesWorkspacePatch: false,
      usesApproval: false,
      usesWaitEvent: false,
      isolationProfiles: [],
    },
  };
}

const CANONICAL_RUN_STATES = new Set<string>(RUN_STATES);
const CANONICAL_JOB_STATES = new Set<string>(JOB_STATES);
const CANONICAL_STEP_STATES = new Set<string>(STEP_STATES);

function isRunState(status: string): status is WorkflowRun['status'] {
  return CANONICAL_RUN_STATES.has(status);
}

function isJobState(status: string): status is JobRun['status'] {
  return CANONICAL_JOB_STATES.has(status);
}

function isStepState(status: string): status is StepRun['status'] {
  return CANONICAL_STEP_STATES.has(status);
}

function parseRunStatus(status: string | undefined): WorkflowRun['status'] {
  if (status && isRunState(status)) {
    return status;
  }
  throw new Error(`Invalid workflow run status: ${String(status)}`);
}

function parseStepStatus(status: string | undefined): StepRun['status'] {
  if (status && isStepState(status)) {
    return status;
  }
  throw new Error(`Invalid workflow step status: ${String(status)}`);
}

function parseJobStatus(status: string | undefined): JobRun['status'] {
  if (status && isJobState(status)) {
    return status;
  }
  throw new Error(`Invalid workflow job status: ${String(status)}`);
}

interface CachedRunDetail {
  readonly run: WorkflowRunSummary;
  readonly executionStatus: WorkflowRun['status'];
  readonly displayStatus: EffectiveRunStatus;
}

function extractRunSummary(
  detail: WorkflowRunDetailResponse | WorkflowRunSummary | null | undefined,
): WorkflowRunSummary | null {
  if (!detail) {
    return null;
  }
  if ('run' in detail && detail.run && typeof detail.run === 'object') {
    return detail.run;
  }
  if ('id' in detail && typeof detail.id === 'string') {
    return detail;
  }
  return null;
}

function extractErrorMessage(error: unknown): string | undefined {
  if (typeof error === 'string') {
    return error;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    return message !== undefined ? String(message) : undefined;
  }
  return undefined;
}

interface OverlayRunInput {
  id: string;
  status?: string;
  version?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  jobs?: Array<{
    id: string;
    jobName?: string;
    status?: string;
    metadata?: WorkflowStatusMetadata | null;
    steps?: Array<{
      id: string;
      name?: string;
      status: string;
      startedAt?: string;
      finishedAt?: string;
      durationMs?: number;
      metadata?: WorkflowStatusMetadata | null;
      spec?: { id?: string };
      error?: unknown;
    }>;
  }>;
}

function mapRunToLiveOverlay(
  run: OverlayRunInput,
  projection: ReturnType<typeof useStudioStore>['state']['lastValidProjection'],
  fallbackVersion?: string,
): LiveRunOverlay {
  const nodeStatuses: Record<string, LiveRunOverlay['nodeStatuses'][string]> = {};
  let computeMs = 0;
  const runStatus = run.status && isRunState(run.status) ? run.status : null;

  for (const job of run.jobs ?? []) {
    const rawJobId = typeof job.id === 'string' ? job.id : '';
    const jobKey =
      (typeof job.jobName === 'string' && job.jobName.trim().length > 0
        ? job.jobName
        : rawJobId.split(':').slice(1).join(':')) || 'main';
    const projSteps = projection?.steps.filter((s) => s.jobKey === jobKey) ?? [];
    (job.steps ?? []).forEach((step, idx) => {
      const rawStepId = typeof step.id === 'string' ? step.id : '';
      const start = step.startedAt ? Date.parse(step.startedAt) : NaN;
      const end = step.finishedAt ? Date.parse(step.finishedAt) : NaN;
      const durationMs =
        typeof step.durationMs === 'number'
          ? step.durationMs
          : Number.isFinite(start) && Number.isFinite(end) && end >= start
            ? end - start
            : undefined;
      if (durationMs !== undefined) {
        computeMs += durationMs;
      }
      const effectiveStatus =
        runStatus && isStepState(step.status)
          ? deriveEffectiveStepStatus({ status: step.status }, runStatus)
          : step.status;
      const statusEntry: LiveRunOverlay['nodeStatuses'][string] = {
        status: effectiveStatus,
        ...(step.metadata !== undefined ? { metadata: step.metadata } : {}),
        durationMs,
        computeMs: durationMs,
        costUsd: null,
        error: extractErrorMessage(step.error),
      };
      const tailId = (rawStepId ? rawStepId.split(':').pop() : undefined) ?? String(idx);
      nodeStatuses[`step:${jobKey}:${tailId}`] = statusEntry;
      nodeStatuses[`step:${jobKey}:${idx}`] = statusEntry;
      if (step.spec?.id) {
        nodeStatuses[`step:${jobKey}:${step.spec.id}`] = statusEntry;
      }
      const matchedById = projSteps.find((p) => p.stepKey === step.spec?.id || p.stepKey === tailId);
      const matchedByName = step.name ? projSteps.find((p) => p.label === step.name) : undefined;
      const matchedProj = matchedById ?? matchedByName ?? projSteps[idx];
      if (matchedProj) {
        nodeStatuses[matchedProj.id] = statusEntry;
      }
    });
  }

  const runStart = run.startedAt ? Date.parse(run.startedAt) : NaN;
  const runEnd = run.finishedAt ? Date.parse(run.finishedAt) : NaN;
  const wallClockMs =
    typeof run.durationMs === 'number'
      ? run.durationMs
      : Number.isFinite(runStart) && Number.isFinite(runEnd) && runEnd >= runStart
        ? runEnd - runStart
        : computeMs > 0
          ? computeMs
          : undefined;

  return {
    runId: run.id,
    revision: run.version || fallbackVersion,
    wallClockMs,
    computeMs: computeMs > 0 ? computeMs : undefined,
    totalCostUsd: null,
    comparableSampleCount: 0,
    minComparableSamples: 10,
    nodeStatuses,
  };
}

function buildDefaultStepForCatalogItem(
  item: CatalogWorkflowEntry,
  index: number,
): Record<string, unknown> {
  const shortRaw = item.id.split('/').pop() ?? item.id;
  const safeBase = shortRaw.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'step';
  const id = `${safeBase.slice(0, 24)}-${index + 1}`;
  const uses = item.source === 'manifest' ? item.id : `workflow:${item.id}`;
  const defaultWith: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(item.inputs ?? {})) {
    if (spec.default !== undefined) {
      defaultWith[k] = spec.default;
    } else if (spec.required) {
      defaultWith[k] = '';
    }
  }
  return {
    id,
    name: item.name || item.id,
    uses,
    ...(Object.keys(defaultWith).length > 0 ? { with: defaultWith } : {}),
  };
}

function hasJobCycle(
  jobs: Record<string, { needs?: string[] }>,
  candidateTarget: string,
  candidateSource: string,
): boolean {
  if (candidateTarget === candidateSource) {
    return true;
  }
  const visited = new Set<string>();
  const stack = [candidateSource];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === candidateTarget) {
      return true;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    for (const dep of jobs[current]?.needs ?? []) {
      stack.push(dep);
    }
  }
  return false;
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (target.isContentEditable) {
    return true;
  }
  return Boolean(target.closest('[contenteditable="true"], .cm-editor'));
}

function buildDefaultStepForBuiltin(schema: BuiltinStepSchema, index: number): Record<string, unknown> {
  const shortKind = schema.uses.replace(/^builtin:/, '');
  const id = `${shortKind}-${index + 1}`;
  const defaultWith: Record<string, unknown> = {};

  for (const field of schema.inputs) {
    if (field.defaultValue !== undefined) {
      defaultWith[field.name] = field.defaultValue;
    } else if (field.required) {
      if (field.name === 'command') {
        defaultWith.command = 'echo "hello"';
      } else if (field.name === 'title') {
        defaultWith.title = 'Review and approve';
      } else if (field.name === 'decision') {
        defaultWith.decision = '${{ inputs.decision }}';
      } else if (field.name === 'routes') {
        defaultWith.routes = { ok: 'continue' };
      } else if (field.name === 'event') {
        defaultWith.event = 'github.check_suite.completed';
      } else if (field.name === 'correlationKey') {
        defaultWith.correlationKey = '${{ trigger.data.sha }}';
      } else if (field.name === 'timeoutMs') {
        defaultWith.timeoutMs = 300_000;
      }
    }
  }

  return {
    id,
    name: `New ${shortKind} step`,
    uses: schema.uses,
    ...(Object.keys(defaultWith).length > 0 ? { with: defaultWith } : {}),
  };
}

export default function WorkflowStudioPage({
  workflowId: workflowIdProp,
  projectId,
  initialYaml,
  initialMode,
  initialOutlineOpen = false,
  initialSplitYamlOpen = false,
  initialLiveRunOverlay = null,
  initialPins,
  initialAiProposals,
  initialHeatmapOpen = false,
  authoringClient: injectedClient,
  locale: localeOverride,
}: WorkflowStudioPageProps = {}) {
  const routeParams = useParams<{ workflowId?: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const scopedProjectId = useProjectScope();
  const effectiveProjectId = projectId ?? scopedProjectId ?? undefined;
  const isNewFromUrl = searchParams.get('new') === '1';
  const windowHasNew =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('new') === '1';
  const isNewRoute = isNewFromUrl || windowHasNew;
  const newNameFromUrl =
    searchParams.get('name')?.trim() ||
    (typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('name')?.trim()
      : undefined) ||
    undefined;

  const [gallerySelectedId, setGallerySelectedId] = useState<string | null>(null);
  const [galleryItems, setGalleryItems] = useState<AuthoringWorkflowSummaryWire[]>([]);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [galleryError, setGalleryError] = useState<string | null>(null);
  const [isNewWorkflow, setIsNewWorkflow] = useState(isNewFromUrl);

  const explicitWorkflowId = workflowIdProp ?? routeParams.workflowId ?? gallerySelectedId;
  const showGallery = !explicitWorkflowId && initialYaml === undefined;
  const activeWorkflowId = explicitWorkflowId ?? 'new-workflow';

  const { t, locale } = useWorkflowStudioI18n(localeOverride);

  const client = useMemo(
    () => injectedClient ?? createWorkflowAuthoringClient({ projectId: effectiveProjectId }),
    [injectedClient, effectiveProjectId],
  );

  const effectiveInitialYaml =
    initialYaml ?? (isNewFromUrl ? makeNewWorkflowDraftYaml(activeWorkflowId) : undefined);

  const {
    state,
    dispatch,
    isVisualReadOnly,
    isDirty,
    canUndo,
    canRedo,
    selectNode,
  } = useStudioStore(activeWorkflowId, effectiveInitialYaml, initialLiveRunOverlay);

  // Real catalog items (plugins, actions, sub-workflows) from GET /workflows
  const [catalogItems, setCatalogItems] = useState<CatalogWorkflowEntry[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);

  // Connected platform triggers & cron schedules for this workflow
  const [workflowTriggers, setWorkflowTriggers] = useState<ProjectTriggerRecord[]>([]);
  const [workflowCrons, setWorkflowCrons] = useState<ProjectCronRecord[]>([]);
  const [associationsError, setAssociationsError] = useState<string | null>(null);

  // Guided starter template modal, collapsible desktop inspector & fullscreen focus mode
  const isMobileViewport = useMediaQuery('(max-width: 767.98px)');
  const [newModalOpen, setNewModalOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(isNewWorkflow);
  const [mobileOutlineOpen, setMobileOutlineOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const activeTemplateIdFromUrl = searchParams.get('tpl');

  useEffect(() => {
    if (showGallery) {
      setIsFullscreen(false);
      setMobileOutlineOpen(false);
      setMobileInspectorOpen(false);
    }
  }, [showGallery]);

  useEffect(() => {
    if (!isMobileViewport) {
      setMobileOutlineOpen(false);
      setMobileInspectorOpen(false);
    }
  }, [isMobileViewport]);

  // Real Live-Run history state (when no initialLiveRunOverlay prop is injected)
  const [runsList, setRunsList] = useState<WorkflowRunSummary[]>([]);
  const [runDetailsByKey, setRunDetailsByKey] = useState<Record<string, CachedRunDetail>>({});
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [runDetailError, setRunDetailError] = useState<string | null>(null);
  const [runDetailRetryAttempt, setRunDetailRetryAttempt] = useState(0);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    initialLiveRunOverlay?.runId ?? null,
  );
  const [startingRun, setStartingRun] = useState(false);
  const [canvasNotice, setCanvasNotice] = useState<string | null>(null);
  const [sourceLoadError, setSourceLoadError] = useState<string | null>(null);
  const [sourceLoadAttempt, setSourceLoadAttempt] = useState(0);
  const [dryRunError, setDryRunError] = useState<string | null>(null);

  // Active identity `(projectId, workflowId)` and globally monotonic epoch/sequence refs
  const activeIdentityKey = `${effectiveProjectId ?? ''}\0${activeWorkflowId}`;
  const [loadedSourceIdentity, setLoadedSourceIdentity] = useState<string | null>(
    initialYaml !== undefined ? activeIdentityKey : null,
  );
  const rawYamlRef = useRef(state.rawYaml);
  const activeProjectIdRef = useRef(effectiveProjectId);
  activeProjectIdRef.current = effectiveProjectId;
  const activeWorkflowIdRef = useRef(activeWorkflowId);
  activeWorkflowIdRef.current = activeWorkflowId;
  const activeIdentityRef = useRef(activeIdentityKey);
  activeIdentityRef.current = activeIdentityKey;
  const identityEpochRef = useRef(0);
  const lastSeenIdentityRef = useRef(activeIdentityKey);
  const prevIdentityRef = useRef(activeIdentityKey);
  const prevIsNewRouteRef = useRef(isNewRoute);
  const loadedSourceIdentityRef = useRef<string | null>(
    initialYaml !== undefined ? activeIdentityKey : null,
  );
  const loadedSourceRouteModeRef = useRef<'new' | 'existing' | null>(
    initialYaml !== undefined ? (isNewRoute ? 'new' : 'existing') : null,
  );
  const pendingNewDraftRef = useRef<{
    identityKey: string;
    draft: ReturnType<typeof buildNewDraftSourceResponse>;
  } | null>(null);
  if (lastSeenIdentityRef.current !== activeIdentityKey) {
    lastSeenIdentityRef.current = activeIdentityKey;
    identityEpochRef.current += 1;
    if (initialYaml === undefined) {
      rawYamlRef.current = '';
      loadedSourceIdentityRef.current = null;
    } else {
      rawYamlRef.current = state.rawYaml;
      loadedSourceIdentityRef.current = activeIdentityKey;
    }
  } else {
    rawYamlRef.current = state.rawYaml;
  }
  const docRevisionRef = useRef(0);
  const prevRawYamlForRevRef = useRef(state.rawYaml);
  if (prevRawYamlForRevRef.current !== state.rawYaml) {
    prevRawYamlForRevRef.current = state.rawYaml;
    docRevisionRef.current += 1;
  }
  const validationSeqRef = useRef(0);
  const validationTimerRef = useRef<number | null>(null);
  const runsListSeqRef = useRef(0);
  const startRunSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const testStepSeqRef = useRef(0);
  const aiProposalSeqRef = useRef(0);
  const aiApproveSeqRef = useRef(0);
  const runsAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailInFlightKeyRef = useRef<string | null>(null);
  const detailPollTimerRef = useRef<number | null>(null);
  const fetchedDetailKeysRef = useRef<Set<string>>(new Set());
  const dryRunSeqRef = useRef(0);
  const pinMutationSeqRef = useRef(0);
  const nodePinMutationSeqRef = useRef<Map<string, number>>(new Map());
  const canvasNoticeTimerRef = useRef<number | null>(null);
  const justSavedNewIdentityRef = useRef<string | null>(null);
  const isSourceReady =
    initialYaml !== undefined
      ? true
      : loadedSourceIdentity === activeIdentityKey && !sourceLoadError;
  const isAuthoringBlocked = isVisualReadOnly || !isSourceReady;

  const invalidateValidation = useCallback(() => {
    validationSeqRef.current += 1;
    if (validationTimerRef.current !== null) {
      window.clearTimeout(validationTimerRef.current);
      validationTimerRef.current = null;
    }
    return validationSeqRef.current;
  }, []);

  useEffect(() => {
    return () => {
      if (validationTimerRef.current !== null) {
        window.clearTimeout(validationTimerRef.current);
      }
      if (canvasNoticeTimerRef.current !== null) {
        window.clearTimeout(canvasNoticeTimerRef.current);
      }
      if (detailPollTimerRef.current !== null) {
        window.clearTimeout(detailPollTimerRef.current);
      }
      runsAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, []);

  // Wave 2: Pin Data & Test Step state
  const [pinsByNodeKey, setPinsByNodeKey] = useState<Record<string, PinDataRecordWire>>(
    () => (initialPins ? { ...initialPins } : {}),
  );
  const [testResultsByNodeId, setTestResultsByNodeId] = useState<Record<string, TestStepResponse>>({});
  const [testErrorsByNodeId, setTestErrorsByNodeId] = useState<Record<string, string>>({});
  const [testingNodeId, setTestingNodeId] = useState<string | null>(null);
  const [compareWithRunOpen, setCompareWithRunOpen] = useState(false);

  // Wave 2: Rerun modal state
  const [rerunModalOpen, setRerunModalOpen] = useState(false);
  const [rerunCompatibility, setRerunCompatibility] = useState<RerunCompatibilityResponse | null>(null);
  const [rerunLoading, setRerunLoading] = useState(false);
  const [rerunSubmitting, setRerunSubmitting] = useState(false);
  const [rerunError, setRerunError] = useState<string | null>(null);
  const [rerunSuccessMessage, setRerunSuccessMessage] = useState<string | null>(null);

  // Wave 3: AI Proposal Drawer state
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [aiProposals, setAiProposals] = useState<AiProposalWire[]>(
    () => (initialAiProposals ? [...initialAiProposals] : []),
  );
  const [activeAiProposalId, setActiveAiProposalId] = useState<string | null>(
    () => initialAiProposals?.[0]?.proposalId ?? null,
  );
  const [aiSubmitting, setAiSubmitting] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  // Wave 4: Publish Review Drawer state
  const [publishDrawerOpen, setPublishDrawerOpen] = useState(false);
  const [publishPreview, setPublishPreview] = useState<PublishPreviewResponse | null>(null);
  const [publishLoading, setPublishLoading] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [publishStatusMessage, setPublishStatusMessage] = useState<string | null>(null);

  // Responsive mobile inspector sheet
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);

  useEffect(() => {
    if (initialMode && initialMode !== 'edit') {
      dispatch({ type: 'SET_MODE', mode: initialMode });
    }
  }, [initialMode, dispatch]);

  useEffect(() => {
    if (initialOutlineOpen) {
      dispatch({ type: 'SET_OUTLINE', open: true });
    }
  }, [initialOutlineOpen, dispatch]);

  useEffect(() => {
    if (initialSplitYamlOpen) {
      dispatch({ type: 'SET_SPLIT_YAML', open: true });
    }
  }, [initialSplitYamlOpen, dispatch]);

  useEffect(() => {
    if (initialHeatmapOpen && !state.layers.heatmap) {
      dispatch({ type: 'TOGGLE_LAYER', layer: 'heatmap' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialHeatmapOpen, dispatch]);

  // Load gallery list when opened without :workflowId
  useEffect(() => {
    if (!showGallery) {
      return;
    }
    let cancelled = false;
    setGalleryLoading(true);
    setGalleryError(null);
    void client
      .listWorkflows()
      .then((res) => {
        if (!cancelled) {
          setGalleryItems(res.workflows ?? []);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setGalleryError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setGalleryLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [showGallery, client]);

  // Clear run-list/detail/overlay/associations/dry-run/pins/AI state whenever `(projectId, workflowId)`
  // or the route mode (`?new=1` <-> existing) changes.
  // Runs BEFORE the source-loading effect so switching existing <-> new always resets before loading.
  useEffect(() => {
    const identityChanged = prevIdentityRef.current !== activeIdentityKey;
    const routeModeChanged = prevIsNewRouteRef.current !== isNewRoute;
    if (!identityChanged && !routeModeChanged) {
      return;
    }
    prevIdentityRef.current = activeIdentityKey;
    prevIsNewRouteRef.current = isNewRoute;
    if (routeModeChanged && !identityChanged) {
      identityEpochRef.current += 1;
    }
    runsAbortRef.current?.abort();
    detailAbortRef.current?.abort();
    detailInFlightKeyRef.current = null;
    if (detailPollTimerRef.current !== null) {
      window.clearTimeout(detailPollTimerRef.current);
      detailPollTimerRef.current = null;
    }
    runsListSeqRef.current += 1;
    startRunSeqRef.current += 1;
    saveSeqRef.current += 1;
    testStepSeqRef.current += 1;
    dryRunSeqRef.current += 1;
    aiProposalSeqRef.current += 1;
    aiApproveSeqRef.current += 1;
    fetchedDetailKeysRef.current.clear();
    invalidateValidation();
    if (initialYaml === undefined) {
      const justSavedThisIdentity =
        !identityChanged &&
        routeModeChanged &&
        !isNewRoute &&
        justSavedNewIdentityRef.current === activeIdentityKey;
      if (justSavedThisIdentity) {
        loadedSourceRouteModeRef.current = 'existing';
        setIsNewWorkflow(false);
      } else {
        rawYamlRef.current = '';
        loadedSourceIdentityRef.current = null;
        loadedSourceRouteModeRef.current = null;
        setLoadedSourceIdentity(null);
        setIsNewWorkflow(isNewRoute);
        dispatch({ type: 'RESET_FOR_SWITCH', workflowId: activeWorkflowId });
      }
    }
    setRunsList([]);
    setRunDetailsByKey({});
    setRunsError(null);
    setRunDetailError(null);
    setStartingRun(false);
    setDryRunError(null);
    setWorkflowTriggers([]);
    setWorkflowCrons([]);
    setAssociationsError(null);
    setPinsByNodeKey(initialPins ? { ...initialPins } : {});
    setTestResultsByNodeId({});
    setTestErrorsByNodeId({});
    setTestingNodeId(null);
    setAiProposals(initialAiProposals ? [...initialAiProposals] : []);
    setActiveAiProposalId(initialAiProposals?.[0]?.proposalId ?? null);
    setAiSubmitting(false);
    setAiError(null);
    setAiDrawerOpen(false);
    setSelectedRunId(initialLiveRunOverlay?.runId ?? null);
    dispatch({ type: 'SET_DRY_RUN_RESULT', result: null });
    if (!initialLiveRunOverlay) {
      dispatch({ type: 'SET_LIVE_RUN_OVERLAY', overlay: null });
    }
  }, [activeIdentityKey, activeWorkflowId, initialYaml, isNewRoute, initialLiveRunOverlay, initialPins, initialAiProposals, invalidateValidation, dispatch]);

  // Fetch initial source (or initialize clean draft for ?new=1 without firing 404 GET)
  useEffect(() => {
    if (showGallery || initialYaml !== undefined) {
      return;
    }
    const reqIdentityKey = activeIdentityKey;
    const reqIdentityEpoch = identityEpochRef.current;
    const reqWorkflowId = activeWorkflowId;
    if (
      justSavedNewIdentityRef.current !== null &&
      justSavedNewIdentityRef.current !== reqIdentityKey
    ) {
      justSavedNewIdentityRef.current = null;
    }
    if (justSavedNewIdentityRef.current === reqIdentityKey && !isNewRoute) {
      justSavedNewIdentityRef.current = null;
      return;
    }
    if (isNewRoute) {
      const pending =
        pendingNewDraftRef.current?.identityKey === reqIdentityKey
          ? pendingNewDraftRef.current.draft
          : null;
      const switchedIntoNew = loadedSourceRouteModeRef.current !== 'new';
      if (pending || loadedSourceIdentityRef.current !== reqIdentityKey || switchedIntoNew || !state.lastValidSpec) {
        const draft = pending ?? buildNewDraftSourceResponse(reqWorkflowId, activeTemplateIdFromUrl, newNameFromUrl);
        if (pending) {
          pendingNewDraftRef.current = null;
        }
        rawYamlRef.current = draft.rawYaml;
        loadedSourceIdentityRef.current = reqIdentityKey;
        loadedSourceRouteModeRef.current = 'new';
        setLoadedSourceIdentity(reqIdentityKey);
        setIsNewWorkflow(true);
        setSourceLoadError(null);
        dispatch({ type: 'LOAD_SOURCE', payload: draft });
      }
      return;
    }

    pendingNewDraftRef.current = null;
    let cancelled = false;
    setIsNewWorkflow(false);
    setSourceLoadError(null);
    setDryRunError(null);
    invalidateValidation();
    if (loadedSourceIdentityRef.current !== reqIdentityKey || loadedSourceRouteModeRef.current !== 'existing') {
      rawYamlRef.current = '';
      loadedSourceIdentityRef.current = null;
      loadedSourceRouteModeRef.current = null;
      setLoadedSourceIdentity(null);
      dispatch({ type: 'RESET_FOR_SWITCH', workflowId: reqWorkflowId });
    }
    void client
      .getSource(reqWorkflowId)
      .then((source) => {
        if (
          !cancelled &&
          reqIdentityKey === activeIdentityRef.current &&
          reqIdentityEpoch === identityEpochRef.current
        ) {
          invalidateValidation();
          rawYamlRef.current = source.rawYaml;
          loadedSourceIdentityRef.current = reqIdentityKey;
          loadedSourceRouteModeRef.current = 'existing';
          setLoadedSourceIdentity(reqIdentityKey);
          setIsNewWorkflow(false);
          setSourceLoadError(null);
          dispatch({ type: 'LOAD_SOURCE', payload: source });
        }
      })
      .catch((err) => {
        if (
          !cancelled &&
          reqIdentityKey === activeIdentityRef.current &&
          reqIdentityEpoch === identityEpochRef.current
        ) {
          loadedSourceIdentityRef.current = null;
          loadedSourceRouteModeRef.current = null;
          setLoadedSourceIdentity(null);
          setSourceLoadError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showGallery, client, activeIdentityKey, activeWorkflowId, initialYaml, isNewRoute, sourceLoadAttempt, invalidateValidation, dispatch]);

  // Load real catalog workflows (plugins & sub-workflows) for StepPalette & Inspector
  useEffect(() => {
    if (showGallery) {
      return;
    }
    let cancelled = false;
    setCatalogLoading(true);
    void client
      .listCatalogWorkflows()
      .then((res) => {
        if (!cancelled && Array.isArray(res?.workflows)) {
          setCatalogItems(res.workflows);
        }
      })
      .catch(() => {
        // Optional offline fallback: builtins remain available
      })
      .finally(() => {
        if (!cancelled) {
          setCatalogLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [showGallery, client, activeWorkflowId]);

  const loadRunsForWorkflow = useCallback(
    async (preferredRunId?: string) => {
      runsAbortRef.current?.abort();
      const controller = new AbortController();
      runsAbortRef.current = controller;
      const requestSeq = ++runsListSeqRef.current;
      const requestWorkflowId = activeWorkflowId;
      const requestIdentityKey = activeIdentityRef.current;

      if (isNewWorkflow) {
        setRunsList([]);
        setRunDetailsByKey({});
        setSelectedRunId(null);
        setRunsLoading(false);
        setRunsError(null);
        setRunDetailError(null);
        dispatch({ type: 'SET_LIVE_RUN_OVERLAY', overlay: null });
        return;
      }

      setRunsLoading(true);
      setRunsError(null);
      try {
        const res = await client.listWorkflowRuns(requestWorkflowId, 20, {
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          requestSeq !== runsListSeqRef.current ||
          requestIdentityKey !== activeIdentityRef.current ||
          requestWorkflowId !== activeWorkflowIdRef.current
        ) {
          return;
        }
        const runs = Array.isArray(res?.runs) ? res.runs : [];
        setRunsList(runs);
        if (preferredRunId) {
          setSelectedRunId(preferredRunId);
        } else if (runs.length === 0) {
          setSelectedRunId(null);
          dispatch({ type: 'SET_LIVE_RUN_OVERLAY', overlay: null });
        } else {
          setSelectedRunId((prev) =>
            prev && runs.some((r) => r.id === prev) ? prev : runs[0]!.id,
          );
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          requestSeq !== runsListSeqRef.current ||
          requestIdentityKey !== activeIdentityRef.current ||
          requestWorkflowId !== activeWorkflowIdRef.current
        ) {
          return;
        }
        setRunsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (
          !controller.signal.aborted &&
          requestSeq === runsListSeqRef.current &&
          requestIdentityKey === activeIdentityRef.current &&
          requestWorkflowId === activeWorkflowIdRef.current
        ) {
          setRunsLoading(false);
        }
      }
    },
    [client, isNewWorkflow, activeWorkflowId, dispatch],
  );

  // Fetch real workflow runs when entering Live Run mode (unless test injected overlay)
  useEffect(() => {
    if (showGallery || state.mode !== 'live-run' || initialLiveRunOverlay) {
      return;
    }
    void loadRunsForWorkflow();
  }, [showGallery, state.mode, activeWorkflowId, initialLiveRunOverlay, loadRunsForWorkflow]);

  const selectedRunSummary = useMemo(
    () => runsList.find((r) => r.id === selectedRunId) ?? null,
    [runsList, selectedRunId],
  );

  const selectedDetailKey = selectedRunId ? `${activeIdentityKey}\0${selectedRunId}` : null;
  const selectedRunDetail = selectedDetailKey ? runDetailsByKey[selectedDetailKey] ?? null : null;
  const selectedSummaryHasJobs = Boolean(selectedRunSummary?.jobs && selectedRunSummary.jobs.length > 0);
  const selectedExecutionStatus: WorkflowRun['status'] | null =
    selectedRunDetail?.executionStatus ??
    (selectedRunSummary && isRunState(selectedRunSummary.status)
      ? selectedRunSummary.status
      : null);
  const isSelectedRunActive =
    selectedExecutionStatus !== null && !TERMINAL_RUN_STATUSES.has(selectedExecutionStatus);
  const isSelectedRunActiveRef = useRef(isSelectedRunActive);
  isSelectedRunActiveRef.current = isSelectedRunActive;

  useEffect(() => {
    setRunDetailError(null);
  }, [selectedRunId]);

  // Merge fetched detail display statuses into the dropdown list without mutating `runsList`
  // or overwriting canonical executionStatus used for polling terminality.
  const displayRunsList = useMemo<WorkflowRunSummary[]>(
    () =>
      runsList.map((item) => {
        const detail = runDetailsByKey[`${activeIdentityKey}\0${item.id}`];
        if (!detail) {
          return item;
        }
        return {
          ...item,
          status: detail.displayStatus,
          version: detail.run.version ?? item.version,
        };
      }),
    [runsList, runDetailsByKey, activeIdentityKey],
  );

  // Pure overlay projection effect (never triggers network requests or mutates `runsList`)
  useEffect(() => {
    if (initialLiveRunOverlay) {
      return;
    }
    if (!selectedRunId) {
      dispatch({ type: 'SET_LIVE_RUN_OVERLAY', overlay: null });
      return;
    }
    const candidate = selectedRunDetail?.run ?? selectedRunSummary;
    if (!candidate) {
      dispatch({ type: 'SET_LIVE_RUN_OVERLAY', overlay: null });
      return;
    }
    dispatch({
      type: 'SET_LIVE_RUN_OVERLAY',
      overlay: mapRunToLiveOverlay(
        candidate,
        state.lastValidProjection,
        state.lastValidSpec?.version,
      ),
    });
  }, [
    initialLiveRunOverlay,
    selectedRunId,
    selectedRunDetail,
    selectedRunSummary,
    state.lastValidProjection,
    state.lastValidSpec?.version,
    dispatch,
  ]);

  // Controlled detail fetching + non-overlapping 2000ms setTimeout polling
  // ONLY after the previous request settles and while the selected run is active.
  useEffect(() => {
    if (
      showGallery ||
      state.mode !== 'live-run' ||
      initialLiveRunOverlay ||
      !selectedRunId
    ) {
      return;
    }

    const requestIdentityKey = activeIdentityRef.current;
    const requestIdentityEpoch = identityEpochRef.current;
    const requestWorkflowId = activeWorkflowId;
    const requestRunId = selectedRunId;
    const cacheKey = `${requestIdentityKey}\0${requestRunId}`;
    let cancelled = false;

    const scheduleNextPoll = () => {
      if (cancelled || detailPollTimerRef.current !== null) {
        return;
      }
      detailPollTimerRef.current = window.setTimeout(() => {
        detailPollTimerRef.current = null;
        if (!cancelled && isSelectedRunActiveRef.current) {
          fetchDetail();
        }
      }, 2000);
    };

    const fetchDetail = () => {
      if (cancelled || detailInFlightKeyRef.current === cacheKey) {
        return;
      }
      if (detailPollTimerRef.current !== null) {
        window.clearTimeout(detailPollTimerRef.current);
        detailPollTimerRef.current = null;
      }
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      detailInFlightKeyRef.current = cacheKey;

      void client
        .getRunDetail(requestRunId, { signal: controller.signal })
        .then((detail) => {
          if (
            cancelled ||
            controller.signal.aborted ||
            requestIdentityKey !== activeIdentityRef.current ||
            requestIdentityEpoch !== identityEpochRef.current ||
            requestWorkflowId !== activeWorkflowIdRef.current
          ) {
            return;
          }
          const full = extractRunSummary(detail);
          if (!full) {
            throw new Error('Malformed workflow run detail response.');
          }
          const executionStatus = parseRunStatus(full.status);
          const parsedJobs = (full.jobs ?? []).map((job) => {
            const hasJobId = typeof job.id === 'string' && job.id.trim().length > 0;
            const hasJobName = typeof job.jobName === 'string' && job.jobName.trim().length > 0;
            if (!hasJobId && !hasJobName) {
              throw new Error('Malformed workflow run job identifier.');
            }
            const jobId = hasJobId ? job.id : `job:${job.jobName}`;
            const jobName = hasJobName ? job.jobName : jobId.split(':').slice(1).join(':') || jobId;
            return {
              id: jobId,
              runId: full.id,
              jobName,
              status: parseJobStatus(job.status),
              ...(job.metadata ? { metadata: job.metadata } : {}),
              steps: (job.steps ?? []).map((step) => {
                if (typeof step.id !== 'string' || step.id.trim().length === 0) {
                  throw new Error('Malformed workflow run step identifier.');
                }
                return {
                  id: step.id,
                  jobId,
                  runId: full.id,
                  name: step.name ?? step.id,
                  status: parseStepStatus(step.status),
                  ...(step.metadata ? { metadata: step.metadata } : {}),
                  spec: { id: step.spec?.id ?? step.id, name: step.name ?? step.id },
                };
              }),
            };
          });
          const displayStatus = deriveEffectiveRunStatus({
            status: executionStatus,
            jobs: parsedJobs,
          });
          const cachedDetail: CachedRunDetail = {
            run: {
              ...full,
              status: executionStatus,
            },
            executionStatus,
            displayStatus,
          };
          fetchedDetailKeysRef.current.add(cacheKey);
          setRunDetailError(null);
          setRunDetailsByKey((prev) => ({
            ...prev,
            [cacheKey]: cachedDetail,
          }));
          if (!TERMINAL_RUN_STATUSES.has(executionStatus)) {
            scheduleNextPoll();
          }
        })
        .catch((err) => {
          if (
            cancelled ||
            controller.signal.aborted ||
            requestIdentityKey !== activeIdentityRef.current ||
            requestIdentityEpoch !== identityEpochRef.current ||
            requestWorkflowId !== activeWorkflowIdRef.current
          ) {
            return;
          }
          // Leave cacheKey uncached on failure so terminal runs remain retryable.
          setRunDetailError(err instanceof Error ? err.message : String(err));
          if (isSelectedRunActiveRef.current) {
            scheduleNextPoll();
          }
        })
        .finally(() => {
          if (detailInFlightKeyRef.current === cacheKey) {
            detailInFlightKeyRef.current = null;
          }
          if (detailAbortRef.current === controller) {
            detailAbortRef.current = null;
          }
        });
    };

    const shouldFetchInitial =
      !fetchedDetailKeysRef.current.has(cacheKey) &&
      (!selectedSummaryHasJobs || isSelectedRunActive);

    if (shouldFetchInitial) {
      fetchDetail();
    } else if (isSelectedRunActive) {
      scheduleNextPoll();
    }

    return () => {
      cancelled = true;
      if (detailPollTimerRef.current !== null) {
        window.clearTimeout(detailPollTimerRef.current);
        detailPollTimerRef.current = null;
      }
      if (detailInFlightKeyRef.current === cacheKey) {
        detailAbortRef.current?.abort();
        detailInFlightKeyRef.current = null;
      }
    };
  }, [
    showGallery,
    state.mode,
    activeIdentityKey,
    activeWorkflowId,
    initialLiveRunOverlay,
    selectedRunId,
    selectedSummaryHasJobs,
    isSelectedRunActive,
    runDetailRetryAttempt,
    client,
  ]);

  const handleRetryRunDetail = useCallback(() => {
    if (!selectedRunId) {
      return;
    }
    fetchedDetailKeysRef.current.delete(`${activeIdentityKey}\0${selectedRunId}`);
    setRunDetailError(null);
    setRunDetailRetryAttempt((prev) => prev + 1);
  }, [activeIdentityKey, selectedRunId]);

  const handleStartLiveRun = useCallback(async () => {
    if (!isSourceReady || (initialYaml === undefined && loadedSourceIdentityRef.current !== activeIdentityRef.current)) {
      return;
    }
    if (isNewWorkflow) {
      setRunsError(t('liveRun.saveFirst'));
      return;
    }
    const reqProjectId = effectiveProjectId;
    const reqWorkflowId = activeWorkflowId;
    const reqIdentityKey = activeIdentityRef.current;
    const reqIdentityEpoch = identityEpochRef.current;
    const reqStartSeq = ++startRunSeqRef.current;
    setStartingRun(true);
    setRunsError(null);
    try {
      const res = await client.startWorkflowRun(reqWorkflowId);
      if (
        activeIdentityRef.current !== reqIdentityKey ||
        identityEpochRef.current !== reqIdentityEpoch ||
        startRunSeqRef.current !== reqStartSeq ||
        activeProjectIdRef.current !== reqProjectId ||
        activeWorkflowIdRef.current !== reqWorkflowId
      ) {
        return;
      }
      if (typeof res?.runId !== 'string' || res.runId.trim().length === 0) {
        throw new Error('Workflow run dispatch returned an invalid runId.');
      }
      setSelectedRunId(res.runId);
      await loadRunsForWorkflow(res.runId);
    } catch (err) {
      if (
        activeIdentityRef.current !== reqIdentityKey ||
        identityEpochRef.current !== reqIdentityEpoch ||
        startRunSeqRef.current !== reqStartSeq ||
        activeProjectIdRef.current !== reqProjectId ||
        activeWorkflowIdRef.current !== reqWorkflowId
      ) {
        return;
      }
      setRunsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (
        activeIdentityRef.current === reqIdentityKey &&
        identityEpochRef.current === reqIdentityEpoch &&
        startRunSeqRef.current === reqStartSeq &&
        activeProjectIdRef.current === reqProjectId &&
        activeWorkflowIdRef.current === reqWorkflowId
      ) {
        setStartingRun(false);
      }
    }
  }, [client, isSourceReady, initialYaml, isNewWorkflow, effectiveProjectId, activeWorkflowId, loadRunsForWorkflow, t]);

  // Load pins & AI proposals silently when entering a workflow
  useEffect(() => {
    if (showGallery) {
      return;
    }
    let cancelled = false;
    const reqIdentityKey = activeIdentityRef.current;
    const reqIdentityEpoch = identityEpochRef.current;
    if (!initialPins) {
      const loadStartSeq = pinMutationSeqRef.current;
      void client
        .getPins(activeWorkflowId)
        .then((res) => {
          if (
            cancelled ||
            reqIdentityKey !== activeIdentityRef.current ||
            reqIdentityEpoch !== identityEpochRef.current ||
            !Array.isArray(res?.pins)
          ) {
            return;
          }
          setPinsByNodeKey((prev) => {
            const next = { ...prev };
            for (const pin of res.pins) {
              const nodeSeqKey = `${reqIdentityEpoch}\0${pin.nodeKey}`;
              const lastNodeMutSeq = nodePinMutationSeqRef.current.get(nodeSeqKey) ?? 0;
              if (lastNodeMutSeq <= loadStartSeq) {
                next[pin.nodeKey] = pin;
              }
            }
            return next;
          });
        })
        .catch(() => {
          // Non-fatal if Wave 2 pins endpoint is unavailable offline
        });
    }
    if (!initialAiProposals) {
      void client
        .listAiProposals(activeWorkflowId)
        .then((res) => {
          if (
            !cancelled &&
            reqIdentityKey === activeIdentityRef.current &&
            reqIdentityEpoch === identityEpochRef.current &&
            Array.isArray(res?.proposals)
          ) {
            setAiProposals(res.proposals);
            setActiveAiProposalId(res.proposals[0]?.proposalId ?? null);
          }
        })
        .catch(() => {
          // Non-fatal if Wave 3 AI proposals endpoint is unavailable offline
        });
    }
    return () => {
      cancelled = true;
    };
  }, [showGallery, client, effectiveProjectId, activeWorkflowId, initialPins, initialAiProposals]);

  const refreshAiProposals = useCallback(
    async (expected?: {
      workflowId: string;
      identityKey: string;
      epoch: number;
      aiSeq: number;
    }) => {
      const req = expected ?? {
        workflowId: activeWorkflowIdRef.current,
        identityKey: activeIdentityRef.current,
        epoch: identityEpochRef.current,
        aiSeq: aiProposalSeqRef.current,
      };
      if (
        req.workflowId !== activeWorkflowIdRef.current ||
        req.identityKey !== activeIdentityRef.current ||
        req.epoch !== identityEpochRef.current ||
        req.aiSeq !== aiProposalSeqRef.current
      ) {
        return;
      }
      try {
        const res = await client.listAiProposals(req.workflowId);
        if (
          req.workflowId !== activeWorkflowIdRef.current ||
          req.identityKey !== activeIdentityRef.current ||
          req.epoch !== identityEpochRef.current ||
          req.aiSeq !== aiProposalSeqRef.current
        ) {
          return;
        }
        setAiProposals(res.proposals);
        if (res.proposals.length > 0 && !res.proposals.some((p) => p.proposalId === activeAiProposalId)) {
          setActiveAiProposalId(res.proposals[0]!.proposalId);
        }
      } catch {
        // Preserve current state if refresh fails
      }
    },
    [client, activeAiProposalId],
  );

  const handleOpenWorkflow = useCallback(
    (id: string) => {
      invalidateValidation();
      identityEpochRef.current += 1;
      loadedSourceIdentityRef.current = null;
      setLoadedSourceIdentity(null);
      rawYamlRef.current = '';
      setSourceLoadError(null);
      setDryRunError(null);
      setIsNewWorkflow(false);
      setGallerySelectedId(id);
      if (!workflowIdProp) {
        navigate(`/p/workflows/studio/${encodeURIComponent(id)}`);
      }
    },
    [invalidateValidation, navigate, workflowIdProp],
  );

  // Load connected platform triggers & cron schedules matching this workflow
  useEffect(() => {
    if (showGallery) {
      return;
    }
    let cancelled = false;
    const reqIdentityKey = activeIdentityRef.current;
    const errors: string[] = [];
    setAssociationsError(null);
    const updateErrors = () => {
      if (!cancelled && reqIdentityKey === activeIdentityRef.current) {
        setAssociationsError(errors.length > 0 ? errors.join(' · ') : null);
      }
    };
    if (client.listProjectTriggers) {
      void client
        .listProjectTriggers()
        .then((res) => {
          if (cancelled || reqIdentityKey !== activeIdentityRef.current || !Array.isArray(res?.triggers)) {
            return;
          }
          const matching = res.triggers.filter(
            (tr) => tr.workflowRef === activeWorkflowId,
          );
          setWorkflowTriggers(matching);
        })
        .catch((err) => {
          if (cancelled || reqIdentityKey !== activeIdentityRef.current) {
            return;
          }
          setWorkflowTriggers([]);
          errors.push(err instanceof Error ? err.message : String(err));
          updateErrors();
        });
    }
    if (client.listProjectCrons) {
      void client
        .listProjectCrons()
        .then((res) => {
          if (cancelled || reqIdentityKey !== activeIdentityRef.current || !Array.isArray(res?.crons)) {
            return;
          }
          const matching = res.crons.filter(
            (cr) => 'workflow' in cr.target && cr.target.workflow === activeWorkflowId,
          );
          setWorkflowCrons(matching);
        })
        .catch((err) => {
          if (cancelled || reqIdentityKey !== activeIdentityRef.current) {
            return;
          }
          setWorkflowCrons([]);
          errors.push(err instanceof Error ? err.message : String(err));
          updateErrors();
        });
    }
    return () => {
      cancelled = true;
    };
  }, [showGallery, client, effectiveProjectId, activeWorkflowId]);

  const handleConfirmCreateWorkflow = useCallback(
    (payload: { workflowId: string; name: string; templateId: StarterTemplateId }) => {
      invalidateValidation();
      const nextIdentityKey = `${effectiveProjectId ?? ''}\0${payload.workflowId}`;
      const draft = buildNewDraftSourceResponse(payload.workflowId, payload.templateId, payload.name);
      pendingNewDraftRef.current = { identityKey: nextIdentityKey, draft };
      setNewModalOpen(false);
      setSourceLoadError(null);
      setDryRunError(null);
      loadedSourceIdentityRef.current = nextIdentityKey;
      loadedSourceRouteModeRef.current = 'new';
      setLoadedSourceIdentity(nextIdentityKey);
      rawYamlRef.current = draft.rawYaml;
      setIsNewWorkflow(true);
      setGallerySelectedId(payload.workflowId);
      dispatch({
        type: 'LOAD_SOURCE',
        payload: draft,
      });
      if (!workflowIdProp) {
        const trimmedName = payload.name.trim();
        const nameParam = trimmedName ? `&name=${encodeURIComponent(trimmedName)}` : '';
        navigate(
          `/p/workflows/studio/${encodeURIComponent(payload.workflowId)}?new=1&tpl=${encodeURIComponent(payload.templateId)}${nameParam}`,
        );
      }
    },
    [invalidateValidation, effectiveProjectId, dispatch, navigate, workflowIdProp],
  );

  const handleCreateWorkflow = useCallback(() => {
    setNewModalOpen(true);
  }, []);

  const handleBackToGallery = useCallback(() => {
    invalidateValidation();
    identityEpochRef.current += 1;
    runsAbortRef.current?.abort();
    detailAbortRef.current?.abort();
    detailInFlightKeyRef.current = null;
    if (detailPollTimerRef.current !== null) {
      window.clearTimeout(detailPollTimerRef.current);
      detailPollTimerRef.current = null;
    }
    runsListSeqRef.current += 1;
    startRunSeqRef.current += 1;
    saveSeqRef.current += 1;
    testStepSeqRef.current += 1;
    dryRunSeqRef.current += 1;
    fetchedDetailKeysRef.current.clear();
    loadedSourceIdentityRef.current = null;
    setLoadedSourceIdentity(null);
    rawYamlRef.current = '';
    setIsFullscreen(false);
    setMobileOutlineOpen(false);
    setMobileInspectorOpen(false);
    setSourceLoadError(null);
    setDryRunError(null);
    setRunDetailError(null);
    setWorkflowTriggers([]);
    setWorkflowCrons([]);
    setAssociationsError(null);
    setGallerySelectedId(null);
    setIsNewWorkflow(false);
    setSelectedRunId(null);
    setRunsList([]);
    setRunDetailsByKey({});
    dispatch({ type: 'SET_DRY_RUN_RESULT', result: null });
    dispatch({ type: 'SET_LIVE_RUN_OVERLAY', overlay: null });
    if (!workflowIdProp) {
      navigate('/p/workflows/studio');
    }
  }, [invalidateValidation, dispatch, navigate, workflowIdProp]);

  const handleUndo = useCallback(() => {
    invalidateValidation();
    dispatch({ type: 'UNDO' });
  }, [invalidateValidation, dispatch]);

  const handleRedo = useCallback(() => {
    invalidateValidation();
    dispatch({ type: 'REDO' });
  }, [invalidateValidation, dispatch]);

  useShellBack(
    !showGallery && !workflowIdProp
      ? {
          onBack: handleBackToGallery,
          label: t('header.backToGallery'),
        }
      : null,
  );

  const runServerValidation = useCallback(
    async (
      nextRawYaml: string,
      patchesForServer: readonly WorkflowSourcePatch[] | null,
      seq: number,
      baseRawYamlForPatch: string,
      targetWorkflowId: string,
      targetIdentityKey: string,
      targetIdentityEpoch: number,
    ) => {
      try {
        const preview = await client.patchPreview(targetWorkflowId, {
          rawYaml: patchesForServer ? baseRawYamlForPatch : nextRawYaml,
          // Always pin baseDocumentHash to the last known disk hash, never the draft hash.
          ...(!isNewWorkflow && state.baseDocumentHash && state.baseDocumentHash !== 'new-draft'
            ? { baseDocumentHash: state.baseDocumentHash }
            : {}),
          patches: patchesForServer ? [...patchesForServer] : [],
        });
        // Discard stale responses if a newer edit or workflow/project switch has already occurred.
        if (
          seq !== validationSeqRef.current ||
          targetIdentityKey !== activeIdentityRef.current ||
          targetIdentityEpoch !== identityEpochRef.current ||
          targetWorkflowId !== activeWorkflowIdRef.current
        ) {
          return;
        }
        dispatch({
          type: 'SYNC_SERVER_ANALYSIS',
          serverIssues: preview.validationIssues.map((i) => ({
            ...i,
            code: i.code as typeof state.validationIssues[number]['code'],
          })),
          serverPermissions: preview.derivedPermissions,
          serverSyntaxErrors: preview.syntaxErrors.map((e) => ({
            message: e.message,
            line: e.range.startLine,
            column: e.range.startCol,
            offset: e.range.startOffset,
            endOffset: e.range.endOffset,
          })),
          serverUnsupportedConstructs: preview.unsupportedConstructs.map((c) => ({
            kind: c.kind,
            message: c.detail,
            line: c.range.startLine,
            column: c.range.startCol,
            offset: c.range.startOffset,
            endOffset: c.range.endOffset,
            path: c.path.join('.'),
          })),
        });
      } catch (err) {
        if (
          seq !== validationSeqRef.current ||
          targetIdentityKey !== activeIdentityRef.current ||
          targetIdentityEpoch !== identityEpochRef.current ||
          targetWorkflowId !== activeWorkflowIdRef.current
        ) {
          return;
        }
        if (err instanceof AuthoringApiError && err.status === 409) {
          dispatch({
            type: 'SAVE_CONFLICT',
            conflict: err.conflict ?? {
              currentDocumentHash: 'external',
              currentRawYaml: state.savedRawYaml,
              reason: err.message,
            },
          });
          return;
        }
        if (err instanceof AuthoringApiError && err.status === 422) {
          dispatch({
            type: 'SAVE_ERROR',
            errorMessage: err.message,
          });
        }
      }
    },
    [client, isNewWorkflow, state.baseDocumentHash, state.savedRawYaml, dispatch],
  );

  const applyPatches = useCallback(
    (
      patches: readonly WorkflowSourcePatch[],
      options?: { coalesce?: boolean; immediateValidate?: boolean },
    ) => {
      if (
        isVisualReadOnly ||
        !isSourceReady ||
        (initialYaml === undefined && loadedSourceIdentityRef.current !== activeIdentityRef.current) ||
        patches.length === 0
      ) {
        return;
      }

      const targetWorkflowId = state.workflowId;
      const targetIdentityKey = activeIdentityRef.current;
      const targetIdentityEpoch = identityEpochRef.current;
      const prevYaml = rawYamlRef.current;
      const localPatched = applyClientYamlPatches(prevYaml, patches);
      if (!localPatched.ok) {
        // Fallback to server patchPreview when client AST refuses (e.g. non-standard structure)
        const seq = invalidateValidation();
        void runServerValidation(
          prevYaml,
          patches,
          seq,
          prevYaml,
          targetWorkflowId,
          targetIdentityKey,
          targetIdentityEpoch,
        );
        return;
      }

      // 1. Apply synchronously locally (0ms latency, zero dropped chars, zero caret jumps!)
      rawYamlRef.current = localPatched.rawYaml;
      dispatch({
        type: 'APPLY_DRAFT_YAML',
        rawYaml: localPatched.rawYaml,
        coalesce: options?.coalesce,
      });

      // 2. Sync server analysis monotonically (never overwrites rawYaml!)
      const seq = invalidateValidation();

      if (options?.immediateValidate) {
        void runServerValidation(
          localPatched.rawYaml,
          patches,
          seq,
          prevYaml,
          targetWorkflowId,
          targetIdentityKey,
          targetIdentityEpoch,
        );
      } else {
        validationTimerRef.current = window.setTimeout(() => {
          validationTimerRef.current = null;
          void runServerValidation(
            localPatched.rawYaml,
            null,
            seq,
            localPatched.rawYaml,
            targetWorkflowId,
            targetIdentityKey,
            targetIdentityEpoch,
          );
        }, 450);
      }
    },
    [isVisualReadOnly, isSourceReady, initialYaml, state.workflowId, invalidateValidation, dispatch, runServerValidation],
  );

  const handleSelectBuiltin = useCallback(
    (schema: BuiltinStepSchema) => {
      const targetJobKey =
        state.paletteTarget?.jobKey ??
        state.lastValidProjection?.jobs[0]?.jobKey ??
        'main';
      const targetJobSteps = state.lastValidSpec?.jobs[targetJobKey]?.steps ?? [];
      const insertIndex = state.paletteTarget?.insertIndex ?? targetJobSteps.length;
      const step = buildDefaultStepForBuiltin(schema, targetJobSteps.length);

      dispatch({ type: 'CLOSE_PALETTE' });
      applyPatches(
        [
          {
            op: 'upsert_step',
            jobId: targetJobKey,
            step,
            index: insertIndex,
          },
        ],
        { immediateValidate: true },
      );
    },
    [state.paletteTarget, state.lastValidProjection, state.lastValidSpec, dispatch, applyPatches],
  );

  const handleSelectCatalogItem = useCallback(
    (item: CatalogWorkflowEntry) => {
      const targetJobKey =
        state.paletteTarget?.jobKey ??
        state.lastValidProjection?.jobs[0]?.jobKey ??
        'main';
      const targetJobSteps = state.lastValidSpec?.jobs[targetJobKey]?.steps ?? [];
      const insertIndex = state.paletteTarget?.insertIndex ?? targetJobSteps.length;
      const step = buildDefaultStepForCatalogItem(item, targetJobSteps.length);

      dispatch({ type: 'CLOSE_PALETTE' });
      applyPatches(
        [
          {
            op: 'upsert_step',
            jobId: targetJobKey,
            step,
            index: insertIndex,
          },
        ],
        { immediateValidate: true },
      );
    },
    [state.paletteTarget, state.lastValidProjection, state.lastValidSpec, dispatch, applyPatches],
  );

  const handleAddJob = useCallback(
    (afterJobKey?: string) => {
      if (isVisualReadOnly) {
        return;
      }
      const existingKeys = new Set(Object.keys(state.lastValidSpec?.jobs ?? {}));
      let idx = existingKeys.size + 1;
      let jobId = `job-${idx}`;
      while (existingKeys.has(jobId)) {
        idx += 1;
        jobId = `job-${idx}`;
      }
      const job: Record<string, unknown> = {
        runsOn: 'sandbox',
        ...(afterJobKey && existingKeys.has(afterJobKey) ? { needs: [afterJobKey] } : {}),
        steps: [
          {
            id: `step-${idx}`,
            name: 'New step',
            uses: 'builtin:shell',
            with: {
              command: 'echo "hello"',
            },
          },
        ],
      };
      applyPatches([{ op: 'add_job', jobId, job }], { immediateValidate: true });
      selectNode(`job:${jobId}`);
    },
    [isVisualReadOnly, state.lastValidSpec, applyPatches, selectNode],
  );

  const handleRemoveJob = useCallback(
    (jobKey: string) => {
      if (isVisualReadOnly) {
        return;
      }
      const jobs = Object.keys(state.lastValidSpec?.jobs ?? {});
      if (jobs.length <= 1) {
        setCanvasNotice(t('canvas.cannotRemoveLastJob'));
        return;
      }
      applyPatches([{ op: 'remove_job', jobId: jobKey }], { immediateValidate: true });
      if (state.selectedNodeId === `job:${jobKey}` || state.selectedNodeId?.startsWith(`step:${jobKey}:`)) {
        selectNode(null);
      }
    },
    [isVisualReadOnly, state.lastValidSpec, state.selectedNodeId, applyPatches, selectNode, t],
  );

  const handleToggleJobEdge = useCallback(
    (sourceJobKey: string, targetJobKey: string) => {
      if (isVisualReadOnly || !state.lastValidSpec) {
        return;
      }
      const targetJob = state.lastValidSpec.jobs[targetJobKey];
      if (!targetJob || sourceJobKey === targetJobKey) {
        return;
      }
      const currentNeeds = targetJob.needs ?? [];
      if (currentNeeds.includes(sourceJobKey)) {
        const nextNeeds = currentNeeds.filter((dep) => dep !== sourceJobKey);
        setCanvasNotice(null);
        applyPatches(
          [{ op: 'set_job_needs', jobId: targetJobKey, needs: nextNeeds }],
          { immediateValidate: true },
        );
        return;
      }
      if (hasJobCycle(state.lastValidSpec.jobs, targetJobKey, sourceJobKey)) {
        setCanvasNotice(t('canvas.cycleBlocked', { from: sourceJobKey, to: targetJobKey }));
        if (canvasNoticeTimerRef.current !== null) {
          window.clearTimeout(canvasNoticeTimerRef.current);
        }
        canvasNoticeTimerRef.current = window.setTimeout(() => {
          canvasNoticeTimerRef.current = null;
          setCanvasNotice(null);
        }, 3500);
        return;
      }
      setCanvasNotice(null);
      applyPatches(
        [{ op: 'set_job_needs', jobId: targetJobKey, needs: [...currentNeeds, sourceJobKey] }],
        { immediateValidate: true },
      );
    },
    [isVisualReadOnly, state.lastValidSpec, applyPatches, t],
  );

  const handleConfirmSave = useCallback(
    async (options?: { forceOverwrite?: boolean; retryPlanId?: string }) => {
      if (
        !isSourceReady ||
        (initialYaml === undefined && loadedSourceIdentityRef.current !== activeIdentityRef.current)
      ) {
        return;
      }
      const reqIdentityKey = activeIdentityRef.current;
      const reqIdentityEpoch = identityEpochRef.current;
      const reqWorkflowId = state.workflowId;
      const submittedRawYaml = rawYamlRef.current;
      const reqSaveSeq = ++saveSeqRef.current;
      dispatch({ type: 'SAVE_START' });
      try {
        const result = await client.savePlan(reqWorkflowId, {
          rawYaml: submittedRawYaml,
          ...(isNewWorkflow
            ? { createNew: true }
            : state.baseDocumentHash
              ? { baseDocumentHash: state.baseDocumentHash }
              : {}),
          ...(options?.forceOverwrite !== undefined ? { forceOverwrite: options.forceOverwrite } : {}),
          ...(options?.retryPlanId !== undefined ? { retryPlanId: options.retryPlanId } : {}),
        });
        if (
          reqIdentityKey !== activeIdentityRef.current ||
          reqIdentityEpoch !== identityEpochRef.current ||
          reqSaveSeq !== saveSeqRef.current
        ) {
          return;
        }
        const hasFailedStep = result.plan.steps.some((s) => s.status === 'failed');
        if (hasFailedStep || result.plan.status === 'failed') {
          dispatch({
            type: 'SAVE_PARTIAL_ERROR',
            plan: result.plan,
            errorMessage: 'Some save steps failed. Retry to complete activation.',
          });
          return;
        }
        setIsNewWorkflow(false);
        if (isNewFromUrl && !workflowIdProp) {
          justSavedNewIdentityRef.current = reqIdentityKey;
        }
        dispatch({
          type: 'SAVE_COMMITTED',
          savedRawYaml: submittedRawYaml,
          documentHash: result.documentHash,
          revision: result.plan.trustedRevision,
          plan: result.plan,
        });
        if (isNewFromUrl && !workflowIdProp) {
          navigate(`/p/workflows/studio/${encodeURIComponent(reqWorkflowId)}`, { replace: true });
        }
      } catch (err) {
        if (
          reqIdentityKey !== activeIdentityRef.current ||
          reqIdentityEpoch !== identityEpochRef.current ||
          reqSaveSeq !== saveSeqRef.current
        ) {
          return;
        }
        if (err instanceof AuthoringApiError) {
          if (err.status === 409) {
            dispatch({
              type: 'SAVE_CONFLICT',
              conflict: err.conflict ?? {
                currentDocumentHash: 'external',
                currentRawYaml: state.savedRawYaml,
                reason: err.message,
              },
              plan: err.plan,
            });
            return;
          }
          if (err.plan) {
            dispatch({
              type: 'SAVE_PARTIAL_ERROR',
              plan: err.plan,
              errorMessage: err.message,
            });
            return;
          }
          dispatch({ type: 'SAVE_ERROR', errorMessage: err.message });
          return;
        }
        dispatch({
          type: 'SAVE_ERROR',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [client, isSourceReady, initialYaml, isNewWorkflow, isNewFromUrl, workflowIdProp, navigate, state.workflowId, state.baseDocumentHash, state.savedRawYaml, dispatch],
  );

  const handleReloadFromConflict = useCallback(async () => {
    const reqIdentityKey = activeIdentityRef.current;
    const reqIdentityEpoch = identityEpochRef.current;
    const reqWorkflowId = state.workflowId;
    const reqConflict = state.conflict;
    const reqFilePath = state.filePath;
    const reqDerivedPermissions = state.derivedPermissions;
    try {
      const fresh = await client.getSource(reqWorkflowId);
      if (
        reqIdentityKey !== activeIdentityRef.current ||
        reqIdentityEpoch !== identityEpochRef.current
      ) {
        return;
      }
      invalidateValidation();
      setSourceLoadError(null);
      setIsNewWorkflow(false);
      dispatch({ type: 'LOAD_SOURCE', payload: fresh });
      dispatch({ type: 'SET_SAVE_DRAWER', open: false });
    } catch {
      if (
        reqIdentityKey !== activeIdentityRef.current ||
        reqIdentityEpoch !== identityEpochRef.current
      ) {
        return;
      }
      if (reqConflict?.currentRawYaml) {
        invalidateValidation();
        setSourceLoadError(null);
        setIsNewWorkflow(false);
        dispatch({
          type: 'LOAD_SOURCE',
          payload: {
            ok: true,
            workflowId: reqWorkflowId,
            filePath: reqFilePath ?? `.kb/workflows/${reqWorkflowId}.yaml`,
            rawYaml: reqConflict.currentRawYaml,
            documentHash: reqConflict.currentDocumentHash,
            parseStatus: 'valid',
            syntaxErrors: [],
            unsupportedConstructs: [],
            validationIssues: [],
            graphProjection: null,
            derivedPermissions: reqDerivedPermissions,
          },
        });
        dispatch({ type: 'SET_SAVE_DRAWER', open: false });
      }
    }
  }, [client, invalidateValidation, state, dispatch]);

  const handleRunDryRun = useCallback(async () => {
    if (
      !isSourceReady ||
      (initialYaml === undefined && loadedSourceIdentityRef.current !== activeIdentityRef.current)
    ) {
      return;
    }
    const reqIdentityKey = activeIdentityRef.current;
    const reqIdentityEpoch = identityEpochRef.current;
    const reqWorkflowId = activeWorkflowId;
    const reqDocRevision = docRevisionRef.current;
    const reqSeq = ++dryRunSeqRef.current;
    dispatch({ type: 'SET_DRY_RUN_RESULT', result: null });
    setDryRunError(null);
    try {
      const result = await client.dryRun(reqWorkflowId, {
        rawYaml: rawYamlRef.current,
      });
      if (
        reqSeq !== dryRunSeqRef.current ||
        reqIdentityKey !== activeIdentityRef.current ||
        reqIdentityEpoch !== identityEpochRef.current ||
        reqWorkflowId !== activeWorkflowIdRef.current ||
        reqDocRevision !== docRevisionRef.current
      ) {
        return;
      }
      dispatch({ type: 'SET_DRY_RUN_RESULT', result });
    } catch (err) {
      if (
        reqSeq !== dryRunSeqRef.current ||
        reqIdentityKey !== activeIdentityRef.current ||
        reqIdentityEpoch !== identityEpochRef.current ||
        reqWorkflowId !== activeWorkflowIdRef.current ||
        reqDocRevision !== docRevisionRef.current
      ) {
        return;
      }
      dispatch({ type: 'SET_DRY_RUN_RESULT', result: null });
      setDryRunError(err instanceof Error ? err.message : String(err));
    }
  }, [client, isSourceReady, initialYaml, activeWorkflowId, dispatch]);

  const handleSavePin = useCallback(
    async (nodeKey: string, payload: Record<string, unknown>, ttl: PinDataTtl) => {
      const reqIdentityKey = activeIdentityRef.current;
      const reqIdentityEpoch = identityEpochRef.current;
      const reqWorkflowId = activeWorkflowId;
      const nodeSeqKey = `${reqIdentityEpoch}\0${nodeKey}`;
      const reqSeq = ++pinMutationSeqRef.current;
      nodePinMutationSeqRef.current.set(nodeSeqKey, reqSeq);
      try {
        const saved = await client.putPin(reqWorkflowId, nodeKey, {
          sourceKind: nodeKey === 'trigger' ? 'delivery' : 'step_output',
          scope: 'private',
          ttl,
          payload,
        });
        if (
          reqIdentityKey !== activeIdentityRef.current ||
          reqIdentityEpoch !== identityEpochRef.current ||
          reqWorkflowId !== activeWorkflowIdRef.current ||
          nodePinMutationSeqRef.current.get(nodeSeqKey) !== reqSeq
        ) {
          return;
        }
        setPinsByNodeKey((prev) => ({ ...prev, [nodeKey]: saved.pin }));
      } catch (err) {
        if (
          reqIdentityKey !== activeIdentityRef.current ||
          reqIdentityEpoch !== identityEpochRef.current ||
          reqWorkflowId !== activeWorkflowIdRef.current ||
          nodePinMutationSeqRef.current.get(nodeSeqKey) !== reqSeq
        ) {
          return;
        }
        throw err;
      }
    },
    [client, activeWorkflowId],
  );

  const handleDeletePin = useCallback(
    async (nodeKey: string) => {
      const reqIdentityKey = activeIdentityRef.current;
      const reqIdentityEpoch = identityEpochRef.current;
      const reqWorkflowId = activeWorkflowId;
      const nodeSeqKey = `${reqIdentityEpoch}\0${nodeKey}`;
      const reqSeq = ++pinMutationSeqRef.current;
      nodePinMutationSeqRef.current.set(nodeSeqKey, reqSeq);
      try {
        await client.deletePin(reqWorkflowId, nodeKey);
        if (
          reqIdentityKey !== activeIdentityRef.current ||
          reqIdentityEpoch !== identityEpochRef.current ||
          reqWorkflowId !== activeWorkflowIdRef.current ||
          nodePinMutationSeqRef.current.get(nodeSeqKey) !== reqSeq
        ) {
          return;
        }
        setPinsByNodeKey((prev) => {
          const next = { ...prev };
          delete next[nodeKey];
          return next;
        });
      } catch (err) {
        if (
          reqIdentityKey !== activeIdentityRef.current ||
          reqIdentityEpoch !== identityEpochRef.current ||
          reqWorkflowId !== activeWorkflowIdRef.current ||
          nodePinMutationSeqRef.current.get(nodeSeqKey) !== reqSeq
        ) {
          return;
        }
        throw err;
      }
    },
    [client, activeWorkflowId],
  );

  const handleTestStep = useCallback(
    async (params: {
      jobKey: string;
      stepKey: string;
      stepIndex: number;
      nodeId: string;
      pinnedPayload?: Record<string, unknown>;
      syntheticApproval?: 'approved' | 'rejected';
      syntheticEvent?: Record<string, unknown>;
    }) => {
      if (
        !isSourceReady ||
        (initialYaml === undefined && loadedSourceIdentityRef.current !== activeIdentityRef.current)
      ) {
        return;
      }
      const reqIdentityKey = activeIdentityRef.current;
      const reqIdentityEpoch = identityEpochRef.current;
      const reqRawYaml = rawYamlRef.current;
      const reqTestSeq = ++testStepSeqRef.current;
      setTestingNodeId(params.nodeId);
      setTestErrorsByNodeId((prev) => {
        if (!(params.nodeId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[params.nodeId];
        return next;
      });
      try {
        const syntheticDecision =
          params.syntheticApproval !== undefined
            ? params.syntheticApproval
            : params.syntheticEvent !== undefined
              ? params.syntheticEvent
              : undefined;
        const res = await client.testStep(state.workflowId, {
          rawYaml: reqRawYaml,
          jobKey: params.jobKey,
          stepKey: params.stepKey,
          stepIndex: params.stepIndex,
          nodeId: params.nodeId,
          ...(params.pinnedPayload ? { pinnedPayload: params.pinnedPayload } : {}),
          ...(syntheticDecision !== undefined ? { syntheticDecision } : {}),
        });
        if (
          reqIdentityKey !== activeIdentityRef.current ||
          reqIdentityEpoch !== identityEpochRef.current ||
          reqRawYaml !== rawYamlRef.current ||
          reqTestSeq !== testStepSeqRef.current
        ) {
          return;
        }
        setTestResultsByNodeId((prev) => ({ ...prev, [params.nodeId]: res }));
      } catch (err) {
        if (
          reqIdentityKey !== activeIdentityRef.current ||
          reqIdentityEpoch !== identityEpochRef.current ||
          reqRawYaml !== rawYamlRef.current ||
          reqTestSeq !== testStepSeqRef.current
        ) {
          return;
        }
        setTestErrorsByNodeId((prev) => ({
          ...prev,
          [params.nodeId]: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        if (
          reqIdentityKey === activeIdentityRef.current &&
          reqIdentityEpoch === identityEpochRef.current &&
          reqTestSeq === testStepSeqRef.current
        ) {
          setTestingNodeId(null);
        }
      }
    },
    [client, isSourceReady, initialYaml, state.workflowId],
  );

  const handleCheckRerunMode = useCallback(
    async (mode: RerunMode) => {
      if (!state.liveRunOverlay) {
        return;
      }
      setRerunLoading(true);
      setRerunError(null);
      setRerunSuccessMessage(null);
      try {
        const selectedStep = state.lastValidProjection?.steps.find(
          (s) => s.id === state.selectedNodeId,
        );
        const res = await client.checkRerunCompatibility(state.workflowId, {
          sourceRunId: state.liveRunOverlay.runId,
          mode,
          rawYaml: state.rawYaml,
          ...(state.liveRunOverlay.sourceHash
            ? { sourceDocumentHash: state.liveRunOverlay.sourceHash }
            : {}),
          ...(selectedStep
            ? { targetJobKey: selectedStep.jobKey, targetStepKey: selectedStep.stepKey }
            : {}),
        });
        setRerunCompatibility(res);
      } catch (err) {
        setRerunError(err instanceof Error ? err.message : String(err));
      } finally {
        setRerunLoading(false);
      }
    },
    [client, state.workflowId, state.liveRunOverlay, state.rawYaml, state.lastValidProjection, state.selectedNodeId],
  );

  const handleConfirmRerun = useCallback(
    async (mode: RerunMode) => {
      if (!state.liveRunOverlay) {
        return;
      }
      setRerunSubmitting(true);
      setRerunError(null);
      setRerunSuccessMessage(null);
      try {
        const selectedStep = state.lastValidProjection?.steps.find(
          (s) => s.id === state.selectedNodeId,
        );
        const result =
          mode === 'run_again'
            ? await client.rerunRun(state.liveRunOverlay.runId, { failedOnly: false })
            : await client.restartRun(
                state.liveRunOverlay.runId,
                mode === 'rerun_from_here' && selectedStep
                  ? { fromStepId: selectedStep.stepKey }
                  : {},
              );
        if (typeof result?.runId !== 'string' || result.runId.trim().length === 0) {
          throw new Error('Workflow rerun dispatch returned an invalid runId.');
        }
        setRerunSuccessMessage(t('rerun.started', { runId: result.runId }));
      } catch (err) {
        setRerunError(err instanceof Error ? err.message : String(err));
      } finally {
        setRerunSubmitting(false);
      }
    },
    [client, state.liveRunOverlay, state.lastValidProjection, state.selectedNodeId, t],
  );

  const handleOpenPublishReview = useCallback(async () => {
    setPublishDrawerOpen(true);
    setPublishLoading(true);
    setPublishError(null);
    setPublishStatusMessage(null);
    try {
      const preview = await client.publishPreview(state.workflowId, {
        rawYaml: state.rawYaml,
      });
      setPublishPreview(preview);
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : String(err));
    } finally {
      setPublishLoading(false);
    }
  }, [client, state.workflowId, state.rawYaml]);

  const handlePublishCandidate = useCallback(
    (artifactDigest: string) => {
      setPublishStatusMessage(
        t('publish.awaitingRegistry', { digest: artifactDigest.slice(0, 14) }),
      );
    },
    [t],
  );

  const handleReviewAiChange = useCallback(
    (payload: {
      proposalId: string;
      expectedRevision: number;
      expectedDigest: string;
      acceptNodeIds: string[];
      rejectNodeIds: string[];
      tweaks: Record<string, Record<string, unknown>>;
    }) => {
      const req = {
        workflowId: activeWorkflowIdRef.current,
        identityKey: activeIdentityRef.current,
        epoch: identityEpochRef.current,
        aiSeq: ++aiProposalSeqRef.current,
      };
      void client
        .reviewAiProposal(req.workflowId, payload.proposalId, {
          expectedRevision: payload.expectedRevision,
          expectedDigest: payload.expectedDigest,
          acceptNodeIds: payload.acceptNodeIds,
          rejectNodeIds: payload.rejectNodeIds,
          tweaks: payload.tweaks,
        })
        .then((res) => {
          if (
            req.workflowId !== activeWorkflowIdRef.current ||
            req.identityKey !== activeIdentityRef.current ||
            req.epoch !== identityEpochRef.current ||
            req.aiSeq !== aiProposalSeqRef.current
          ) {
            return;
          }
          setAiProposals((prev) =>
            prev.map((p) => (p.proposalId === res.proposal.proposalId ? res.proposal : p)),
          );
        })
        .catch((err) => {
          if (
            req.workflowId !== activeWorkflowIdRef.current ||
            req.identityKey !== activeIdentityRef.current ||
            req.epoch !== identityEpochRef.current ||
            req.aiSeq !== aiProposalSeqRef.current
          ) {
            return;
          }
          if (
            err instanceof AuthoringApiError &&
            (err.status === 409 || err.code === 'PROPOSAL_CONFLICT')
          ) {
            setAiError(t('ai.conflictReloaded'));
            void refreshAiProposals(req);
            return;
          }
          // Non-fatal offline keep-local behavior
        });
    },
    [client, isNewWorkflow, t, refreshAiProposals, dispatch],
  );

  const handleApproveAiProposal = useCallback(
    async (payload: {
      proposalId: string;
      expectedDigest: string;
      expectedRevision: number;
    }) => {
      const approveSeq = ++aiApproveSeqRef.current;
      const req = {
        workflowId: activeWorkflowIdRef.current,
        identityKey: activeIdentityRef.current,
        epoch: identityEpochRef.current,
        aiSeq: ++aiProposalSeqRef.current,
      };
      const preApproveYaml = rawYamlRef.current;
      const preApproveDocRevision = docRevisionRef.current;
      const preApproveHadChanges = state.changeCount > 0;
      setAiSubmitting(true);
      setAiError(null);
      try {
        const res = await client.approveAiProposal(req.workflowId, payload.proposalId, {
          expectedDigest: payload.expectedDigest,
          expectedRevision: payload.expectedRevision,
        });
        if (
          req.workflowId !== activeWorkflowIdRef.current ||
          req.identityKey !== activeIdentityRef.current ||
          req.epoch !== identityEpochRef.current ||
          approveSeq !== aiApproveSeqRef.current
        ) {
          return;
        }
        // Invalidate any earlier in-flight list/review refresh so it cannot revert this approval.
        req.aiSeq = ++aiProposalSeqRef.current;
        setAiProposals((prev) =>
          prev.map((p) => (p.proposalId === res.proposal.proposalId ? res.proposal : p)),
        );
        setAiDrawerOpen(false);
        if (!isNewWorkflow) {
          try {
            const refreshed = await client.getSource(req.workflowId);
            if (
              req.workflowId !== activeWorkflowIdRef.current ||
              req.identityKey !== activeIdentityRef.current ||
              req.epoch !== identityEpochRef.current ||
              approveSeq !== aiApproveSeqRef.current
            ) {
              return;
            }
            if (
              docRevisionRef.current !== preApproveDocRevision ||
              rawYamlRef.current !== preApproveYaml ||
              preApproveHadChanges
            ) {
              dispatch({
                type: 'SAVE_CONFLICT',
                conflict: {
                  currentDocumentHash: refreshed.documentHash,
                  currentRawYaml: refreshed.rawYaml,
                  reason: t('ai.conflictReloaded'),
                },
              });
              return;
            }
            rawYamlRef.current = refreshed.rawYaml;
            invalidateValidation();
            dispatch({ type: 'LOAD_SOURCE', payload: refreshed });
          } catch {
            // Keep existing draft if refresh fails
          }
        }
      } catch (err) {
        if (
          req.workflowId !== activeWorkflowIdRef.current ||
          req.identityKey !== activeIdentityRef.current ||
          req.epoch !== identityEpochRef.current ||
          approveSeq !== aiApproveSeqRef.current
        ) {
          return;
        }
        if (
          err instanceof AuthoringApiError &&
          (err.status === 409 || err.code === 'PROPOSAL_CONFLICT')
        ) {
          setAiError(t('ai.conflictReloaded'));
          await refreshAiProposals(req);
          return;
        }
        setAiError(err instanceof Error ? err.message : String(err));
      } finally {
        if (
          req.workflowId === activeWorkflowIdRef.current &&
          req.identityKey === activeIdentityRef.current &&
          req.epoch === identityEpochRef.current &&
          approveSeq === aiApproveSeqRef.current
        ) {
          setAiSubmitting(false);
        }
      }
    },
    [client, isNewWorkflow, state.changeCount, t, refreshAiProposals, invalidateValidation, dispatch],
  );

  const handleCursorLineChange = useCallback(
    (line: number) => {
      const ranges = state.lastValidProjection?.nodeLineRanges;
      if (!ranges) {
        return;
      }
      let bestId: string | null = null;
      let bestSpan = Number.POSITIVE_INFINITY;
      for (const [nodeId, range] of Object.entries(ranges)) {
        if (line >= range.startLine && line <= range.endLine) {
          const span = range.endLine - range.startLine;
          if (span < bestSpan) {
            bestSpan = span;
            bestId = nodeId;
          }
        }
      }
      if (bestId && bestId !== state.selectedNodeId) {
        selectNode(bestId);
      }
    },
    [state.lastValidProjection, state.selectedNodeId, selectNode],
  );

  // Global studio keyboard shortcuts (⌘K, ⌘Z / ⌘⇧Z, ⌘\, Esc)
  useEffect(() => {
    if (showGallery) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const editable = isEditableEventTarget(event.target);
      const meta = event.metaKey || event.ctrlKey;
      if (meta && event.key.toLowerCase() === 'k') {
        if (editable) {
          return;
        }
        event.preventDefault();
        if (!isVisualReadOnly && state.mode === 'edit') {
          const defaultJob = state.lastValidProjection?.jobs[0]?.jobKey ?? 'main';
          dispatch({ type: 'OPEN_PALETTE', target: { jobKey: defaultJob } });
        }
      } else if (meta && event.key === '\\') {
        event.preventDefault();
        dispatch({ type: 'SET_SPLIT_YAML', open: !state.splitYamlOpen });
      } else if (meta && event.key.toLowerCase() === 'z') {
        if (editable) {
          return;
        }
        if (event.shiftKey) {
          if (canRedo) {
            event.preventDefault();
            handleRedo();
          }
        } else if (canUndo) {
          event.preventDefault();
          handleUndo();
        }
      } else if (!meta && !event.altKey && !event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'f') {
        if (editable) {
          return;
        }
        event.preventDefault();
        setIsFullscreen((prev) => !prev);
      } else if (event.key === 'Escape') {
        if (editable) {
          return;
        }
        if (state.paletteOpen) {
          dispatch({ type: 'CLOSE_PALETTE' });
        } else if (state.saveDrawerOpen) {
          dispatch({ type: 'SET_SAVE_DRAWER', open: false });
        } else if (aiDrawerOpen) {
          setAiDrawerOpen(false);
        } else if (publishDrawerOpen) {
          setPublishDrawerOpen(false);
        } else if (rerunModalOpen) {
          setRerunModalOpen(false);
        } else if (isFullscreen) {
          setIsFullscreen(false);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    showGallery,
    isVisualReadOnly,
    isFullscreen,
    state.mode,
    state.lastValidProjection,
    state.splitYamlOpen,
    state.paletteOpen,
    state.saveDrawerOpen,
    aiDrawerOpen,
    publishDrawerOpen,
    rerunModalOpen,
    canUndo,
    canRedo,
    handleUndo,
    handleRedo,
    dispatch,
  ]);

  const pendingAiProposalCount = useMemo(
    () => aiProposals.filter((p) => p.status === 'pending').length,
    [aiProposals],
  );

  const aiDiffByNodeId = useMemo<Record<string, AiDiffBadgeKind>>(() => {
    if (!aiDrawerOpen) {
      return {};
    }
    const active =
      aiProposals.find((p) => p.proposalId === activeAiProposalId) ??
      aiProposals.find((p) => p.status === 'pending');
    if (!active) {
      return {};
    }
    const map: Record<string, AiDiffBadgeKind> = {};
    for (const op of active.ops) {
      map[op.targetNodeId] = classifyOpDiffKind(op);
    }
    return map;
  }, [aiDrawerOpen, aiProposals, activeAiProposalId]);

  if (showGallery) {
    return (
      <div className={styles.studioRoot} data-testid="workflow-studio-page">
        <WorkflowGallery
          workflows={galleryItems}
          loading={galleryLoading}
          error={galleryError}
          locale={locale}
          t={t}
          onOpenWorkflow={handleOpenWorkflow}
          onCreateWorkflow={handleCreateWorkflow}
        />
        <NewWorkflowModal
          open={newModalOpen}
          t={t}
          onClose={() => setNewModalOpen(false)}
          onConfirm={handleConfirmCreateWorkflow}
        />
      </div>
    );
  }

  const selectedRange =
    state.selectedNodeId && state.lastValidProjection
      ? state.lastValidProjection.nodeLineRanges[state.selectedNodeId]
      : undefined;

  const targetJobKey =
    state.paletteTarget?.jobKey ??
    state.lastValidProjection?.jobs[0]?.jobKey ??
    'main';

  return (
    <UIFullscreenContainer
      fullscreen={isFullscreen}
      className={styles.studioRoot}
      testId="workflow-studio-page"
    >
      <StudioHeader
        workflowId={state.workflowId}
        filePath={state.filePath}
        revision={state.revision}
        documentHash={state.documentHash}
        liveRunSourceHash={state.liveRunOverlay?.sourceHash}
        mode={state.mode}
        layers={state.layers}
        isDirty={isDirty}
        changeCount={state.changeCount}
        canUndo={canUndo}
        canRedo={canRedo}
        splitYamlOpen={state.splitYamlOpen}
        outlineOpen={isMobileViewport ? mobileOutlineOpen : state.outlineOpen}
        inspectorOpen={isMobileViewport ? mobileInspectorOpen : inspectorOpen}
        isFullscreen={isFullscreen}
        isVisualReadOnly={isAuthoringBlocked}
        pendingAiProposalCount={pendingAiProposalCount}
        t={t}
        onModeChange={(mode) => dispatch({ type: 'SET_MODE', mode })}
        onToggleLayer={(layer) => dispatch({ type: 'TOGGLE_LAYER', layer })}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onToggleSplitYaml={() =>
          dispatch({ type: 'SET_SPLIT_YAML', open: !state.splitYamlOpen })
        }
        onToggleOutline={() => {
          if (isMobileViewport) {
            setMobileOutlineOpen((prev) => {
              const next = !prev;
              if (next) {
                setMobileInspectorOpen(false);
              }
              return next;
            });
            return;
          }
          const nextOpen = !state.outlineOpen;
          if (nextOpen && typeof window !== 'undefined' && window.innerWidth < 1120) {
            setInspectorOpen(false);
          }
          dispatch({ type: 'SET_OUTLINE', open: nextOpen });
        }}
        onToggleInspector={() => {
          if (isMobileViewport) {
            setMobileInspectorOpen((prev) => {
              const next = !prev;
              if (next) {
                setMobileOutlineOpen(false);
              }
              return next;
            });
            return;
          }
          const nextOpen = !inspectorOpen;
          setInspectorOpen(nextOpen);
          if (nextOpen && typeof window !== 'undefined' && window.innerWidth < 1120) {
            dispatch({ type: 'SET_OUTLINE', open: false });
          }
        }}
        onToggleFullscreen={() => setIsFullscreen((prev) => !prev)}
        onOpenPalette={() => {
          if (isAuthoringBlocked) {
            return;
          }
          dispatch({ type: 'OPEN_PALETTE', target: { jobKey: targetJobKey } });
        }}
        onOpenSaveDrawer={() => {
          if (!isSourceReady) {
            return;
          }
          dispatch({ type: 'SET_SAVE_DRAWER', open: true });
        }}
        onOpenAiReview={() => setAiDrawerOpen(true)}
        onOpenPublishReview={() => void handleOpenPublishReview()}
        onBackToGallery={isFullscreen && !workflowIdProp ? handleBackToGallery : undefined}
        onRunDryRun={() => void handleRunDryRun()}
        onRunLive={() => void handleStartLiveRun()}
        onCompareWithRun={() => setCompareWithRunOpen((prev) => !prev)}
        isStartingRun={startingRun}
      />

      <div className={styles.workspace}>
        <div className={styles.canvasColumn}>
          <WorkflowCanvas
            projection={state.lastValidProjection}
            parseStatus={state.parseStatus}
            syntaxErrors={state.syntaxErrors}
            unsupportedConstructs={state.unsupportedConstructs}
            validationIssues={state.validationIssues}
            mode={state.mode}
            layers={state.layers}
            selectedNodeId={state.selectedNodeId}
            outlineOpen={state.outlineOpen}
            mobileOutlineOpen={mobileOutlineOpen}
            splitYamlOpen={state.splitYamlOpen}
            inspectorOpen={inspectorOpen}
            onOpenMobileInspector={() => {
              setMobileOutlineOpen(false);
              setMobileInspectorOpen(true);
            }}
            externalTriggerCount={workflowTriggers.length + workflowCrons.length || state.externalTriggerCount}
            dryRunResult={state.dryRunResult}
            dryRunError={dryRunError}
            sourceLoadError={sourceLoadError}
            liveRunOverlay={state.liveRunOverlay}
            runsList={displayRunsList}
            runsLoading={runsLoading}
            runsError={runsError}
            runDetailError={runDetailError}
            selectedRunId={selectedRunId}
            startingRun={startingRun}
            isNewWorkflow={isNewWorkflow}
            canvasNotice={canvasNotice}
            compareWithRunOpen={compareWithRunOpen}
            aiDiffByNodeId={aiDiffByNodeId}
            locale={locale}
            t={t}
            onSelectNode={(nodeId) => {
              selectNode(nodeId);
              if (nodeId) {
                if (typeof window !== 'undefined' && window.innerWidth < 1120) {
                  dispatch({ type: 'SET_OUTLINE', open: false });
                }
                setInspectorOpen(true);
                if (isMobileViewport) {
                  setMobileOutlineOpen(false);
                  setMobileInspectorOpen(true);
                }
              }
            }}
            onCloseOutline={() => {
              setMobileOutlineOpen(false);
              dispatch({ type: 'SET_OUTLINE', open: false });
            }}
            onRequestInsertStep={(jobKey, insertIndex) =>
              dispatch({ type: 'OPEN_PALETTE', target: { jobKey, insertIndex } })
            }
            onAddJob={handleAddJob}
            onToggleJobEdge={handleToggleJobEdge}
            onOpenYamlEditor={() => dispatch({ type: 'SET_SPLIT_YAML', open: true })}
            onToggleCompareWithRun={() => setCompareWithRunOpen((prev) => !prev)}
            onOpenRerun={() => setRerunModalOpen(true)}
            onSelectRun={(runId) => setSelectedRunId(runId)}
            onStartLiveRun={() => void handleStartLiveRun()}
            onRefreshRuns={() => void loadRunsForWorkflow()}
            onRetryRunDetail={handleRetryRunDetail}
            onRetryLoadSource={() => setSourceLoadAttempt((prev) => prev + 1)}
            onDismissNotice={() => setCanvasNotice(null)}
          />

          <YamlEditorPane
            open={state.splitYamlOpen}
            rawYaml={state.rawYaml}
            parseStatus={state.parseStatus}
            syntaxErrors={state.syntaxErrors}
            unsupportedConstructs={state.unsupportedConstructs}
            selectedRange={selectedRange}
            expanded={!state.lastValidProjection && state.parseStatus === 'invalid'}
            t={t}
            onChangeYaml={(nextYaml) => {
              if (!isSourceReady) {
                return;
              }
              invalidateValidation();
              rawYamlRef.current = nextYaml;
              dispatch({ type: 'APPLY_DRAFT_YAML', rawYaml: nextYaml, coalesce: true });
            }}
            onCursorLineChange={handleCursorLineChange}
          />
        </div>

        <NodeInspector
          spec={state.lastValidSpec}
          rawYaml={state.rawYaml}
          projection={state.lastValidProjection}
          selectedNodeId={state.selectedNodeId}
          validationIssues={state.validationIssues}
          derivedPermissions={state.derivedPermissions}
          externalTriggerCount={workflowTriggers.length + workflowCrons.length || state.externalTriggerCount}
          workflowTriggers={workflowTriggers}
          workflowCrons={workflowCrons}
          associationsError={associationsError}
          isVisualReadOnly={isAuthoringBlocked}
          catalogItems={catalogItems}
          pinsByNodeKey={pinsByNodeKey}
          workflowScopeKey={activeIdentityKey}
          testResultsByNodeId={testResultsByNodeId}
          testErrorsByNodeId={testErrorsByNodeId}
          testingNodeId={testingNodeId}
          sourceProvenance={t('header.sourceProvenance', {
            revision: state.revision ?? 'local',
            hash: state.documentHash ? state.documentHash.slice(0, 7) : 'draft',
          })}
          inspectorOpen={inspectorOpen}
          mobileOpen={mobileInspectorOpen}
          t={t}
          onClose={() => {
            setInspectorOpen(false);
            setMobileInspectorOpen(false);
            selectNode(null);
          }}
          onCloseMobile={() => setMobileInspectorOpen(false)}
          onSelectNode={selectNode}
          onRequestInsertStep={(jobKey, insertIndex) =>
            dispatch({ type: 'OPEN_PALETTE', target: { jobKey, insertIndex } })
          }
          onNavigateTriggers={() => navigate('/p/workflows/triggers')}
          onApplyPatches={(patches, opts) => applyPatches(patches, opts)}
          onRemoveJob={handleRemoveJob}
          onSavePin={handleSavePin}
          onDeletePin={handleDeletePin}
          onTestStep={handleTestStep}
        />
      </div>

      <StepPalette
        open={state.paletteOpen}
        targetJobKey={targetJobKey}
        catalogItems={catalogItems}
        catalogLoading={catalogLoading}
        t={t}
        onSelectBuiltin={handleSelectBuiltin}
        onSelectCatalogItem={handleSelectCatalogItem}
        onClose={() => dispatch({ type: 'CLOSE_PALETTE' })}
      />

      <SaveSummaryDrawer
        open={state.saveDrawerOpen}
        savedRawYaml={state.savedRawYaml}
        draftRawYaml={state.rawYaml}
        derivedPermissions={state.derivedPermissions}
        validationIssues={state.validationIssues}
        parseStatus={state.parseStatus}
        saveState={state.saveState}
        conflict={state.conflict}
        isNewWorkflow={isNewWorkflow}
        t={t}
        onClose={() => dispatch({ type: 'SET_SAVE_DRAWER', open: false })}
        onConfirmSave={(opts) => void handleConfirmSave(opts)}
        onReloadFromConflict={() => void handleReloadFromConflict()}
      />

      <AiProposalDrawer
        open={aiDrawerOpen}
        proposals={aiProposals}
        activeProposalId={activeAiProposalId}
        basePermissions={state.derivedPermissions}
        submitting={aiSubmitting}
        error={aiError}
        t={t}
        onSelectProposal={setActiveAiProposalId}
        onClose={() => setAiDrawerOpen(false)}
        onReviewChange={handleReviewAiChange}
        onApproveAndApply={(payload) => void handleApproveAiProposal(payload)}
      />

      <PublishReviewDrawer
        open={publishDrawerOpen}
        preview={publishPreview}
        loading={publishLoading}
        error={publishError}
        statusMessage={publishStatusMessage}
        t={t}
        onClose={() => setPublishDrawerOpen(false)}
        onPublishCandidate={handlePublishCandidate}
      />

      {state.liveRunOverlay && (
        <RerunModal
          open={rerunModalOpen}
          runId={state.liveRunOverlay.runId}
          selectedNodeId={state.selectedNodeId}
          compatibility={rerunCompatibility}
          loading={rerunLoading}
          submitting={rerunSubmitting}
          error={rerunError}
          successMessage={rerunSuccessMessage}
          t={t}
          onSelectMode={(mode) => void handleCheckRerunMode(mode)}
          onConfirm={(mode) => void handleConfirmRerun(mode)}
          onClose={() => setRerunModalOpen(false)}
        />
      )}
    </UIFullscreenContainer>
  );
}
