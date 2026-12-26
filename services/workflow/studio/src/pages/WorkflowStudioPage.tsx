import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useProjectScope, useShellBack } from '@kb-labs/sdk/studio';
import type {
  AiProposalWire,
  BuiltinStepSchema,
  PinDataTtl,
  RerunMode,
} from '@kb-labs/workflow-contracts/authoring';
import { SlidersHorizontal } from 'lucide-react';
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

function mapRunToLiveOverlay(
  run: WorkflowRunSummary,
  projection: ReturnType<typeof useStudioStore>['state']['lastValidProjection'],
): LiveRunOverlay {
  const nodeStatuses: Record<string, LiveRunOverlay['nodeStatuses'][string]> = {};
  let computeMs = 0;

  for (const job of run.jobs ?? []) {
    const jobKey = job.jobName || job.id.split(':').slice(1).join(':') || 'main';
    const projSteps = projection?.steps.filter((s) => s.jobKey === jobKey) ?? [];
    (job.steps ?? []).forEach((step, idx) => {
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
      const statusEntry = {
        status: step.status,
        durationMs,
        computeMs: durationMs,
        costUsd: null,
        error:
          typeof step.error === 'string'
            ? step.error
            : step.error && typeof step.error === 'object' && 'message' in step.error
              ? String((step.error as { message: unknown }).message)
              : undefined,
      };
      const tailId = step.id.split(':').pop() ?? String(idx);
      nodeStatuses[`step:${jobKey}:${tailId}`] = statusEntry;
      nodeStatuses[`step:${jobKey}:${idx}`] = statusEntry;
      const matchedProj = projSteps[idx];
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
    revision: run.version,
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

  // Guided starter template modal, collapsible desktop inspector & fullscreen focus mode
  const [newModalOpen, setNewModalOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const activeTemplateIdFromUrl = searchParams.get('tpl');

  useEffect(() => {
    if (!isFullscreen) {
      return;
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isFullscreen]);

  useEffect(() => {
    if (showGallery) {
      setIsFullscreen(false);
    }
  }, [showGallery]);

  // Real Live-Run history state (when no initialLiveRunOverlay prop is injected)
  const [runsList, setRunsList] = useState<WorkflowRunSummary[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    initialLiveRunOverlay?.runId ?? null,
  );
  const [startingRun, setStartingRun] = useState(false);
  const [canvasNotice, setCanvasNotice] = useState<string | null>(null);

  // Refs for local-first typing & monotonic debounced server validation
  const rawYamlRef = useRef(state.rawYaml);
  rawYamlRef.current = state.rawYaml;
  const validationSeqRef = useRef(0);
  const validationTimerRef = useRef<number | null>(null);
  const loadedWorkflowIdRef = useRef<string | null>(
    initialYaml !== undefined ? activeWorkflowId : null,
  );
  const justSavedNewIdRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (validationTimerRef.current !== null) {
        window.clearTimeout(validationTimerRef.current);
      }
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

  // Fetch initial source (or initialize clean draft for ?new=1 without firing 404 GET)
  useEffect(() => {
    if (showGallery || initialYaml !== undefined) {
      return;
    }
    const windowHasNew =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('new') === '1';
    if (
      isNewFromUrl ||
      windowHasNew ||
      isNewWorkflow ||
      justSavedNewIdRef.current === activeWorkflowId
    ) {
      const treatAsNew = isNewFromUrl || windowHasNew || isNewWorkflow;
      if (loadedWorkflowIdRef.current !== activeWorkflowId || !state.lastValidSpec) {
        loadedWorkflowIdRef.current = activeWorkflowId;
        if (treatAsNew) {
          setIsNewWorkflow(true);
          dispatch({
            type: 'LOAD_SOURCE',
            payload: buildNewDraftSourceResponse(activeWorkflowId, activeTemplateIdFromUrl),
          });
        }
      }
      if (justSavedNewIdRef.current === activeWorkflowId && !isNewFromUrl && !windowHasNew) {
        justSavedNewIdRef.current = null;
      }
      return;
    }

    let cancelled = false;
    if (loadedWorkflowIdRef.current !== activeWorkflowId) {
      dispatch({ type: 'RESET_FOR_SWITCH', workflowId: activeWorkflowId });
    }
    void client
      .getSource(activeWorkflowId)
      .then((source) => {
        if (!cancelled) {
          loadedWorkflowIdRef.current = activeWorkflowId;
          setIsNewWorkflow(false);
          dispatch({ type: 'LOAD_SOURCE', payload: source });
        }
      })
      .catch(() => {
        // Standalone / offline view remains stable without crashing.
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showGallery, client, activeWorkflowId, initialYaml, isNewFromUrl, dispatch]);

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

  const loadRunsForWorkflow = useCallback(async () => {
    if (isNewWorkflow) {
      setRunsList([]);
      return;
    }
    setRunsLoading(true);
    setRunsError(null);
    try {
      const res = await client.listWorkflowRuns(state.workflowId, 20);
      const runs = Array.isArray(res?.runs) ? res.runs : [];
      setRunsList(runs);
      if (runs.length > 0 && (!selectedRunId || !runs.some((r) => r.id === selectedRunId))) {
        setSelectedRunId(runs[0]!.id);
      }
    } catch (err) {
      setRunsError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunsLoading(false);
    }
  }, [client, isNewWorkflow, state.workflowId, selectedRunId]);

  // Fetch real workflow runs when entering Live Run mode (unless test injected overlay)
  useEffect(() => {
    if (showGallery || state.mode !== 'live-run' || initialLiveRunOverlay) {
      return;
    }
    void loadRunsForWorkflow();
  }, [showGallery, state.mode, state.workflowId, initialLiveRunOverlay, loadRunsForWorkflow]);

  // Map the selected real run onto the canvas overlay
  useEffect(() => {
    if (initialLiveRunOverlay) {
      return;
    }
    if (!selectedRunId) {
      dispatch({ type: 'SET_LIVE_RUN_OVERLAY', overlay: null });
      return;
    }
    const found = runsList.find((r) => r.id === selectedRunId);
    if (found) {
      dispatch({
        type: 'SET_LIVE_RUN_OVERLAY',
        overlay: mapRunToLiveOverlay(found, state.lastValidProjection),
      });
    }
  }, [initialLiveRunOverlay, selectedRunId, runsList, state.lastValidProjection, dispatch]);

  // Poll active runs in Live Run mode
  useEffect(() => {
    if (showGallery || state.mode !== 'live-run' || initialLiveRunOverlay) {
      return;
    }
    const selectedRun = runsList.find((r) => r.id === selectedRunId);
    const isActive =
      selectedRun &&
      ['queued', 'pending', 'running', 'waiting_approval', 'waiting_event', 'waiting_child'].includes(
        selectedRun.status,
      );
    if (!isActive) {
      return;
    }
    const timer = window.setInterval(() => {
      void loadRunsForWorkflow();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [showGallery, state.mode, initialLiveRunOverlay, runsList, selectedRunId, loadRunsForWorkflow]);

  const handleStartLiveRun = useCallback(async () => {
    if (isNewWorkflow) {
      setRunsError(t('liveRun.saveFirst'));
      return;
    }
    setStartingRun(true);
    setRunsError(null);
    try {
      const res = await client.startWorkflowRun(state.workflowId);
      setSelectedRunId(res.runId);
      await loadRunsForWorkflow();
    } catch (err) {
      setRunsError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingRun(false);
    }
  }, [client, isNewWorkflow, state.workflowId, loadRunsForWorkflow, t]);

  // Load pins & AI proposals silently when entering a workflow
  useEffect(() => {
    if (showGallery) {
      return;
    }
    let cancelled = false;
    if (!initialPins) {
      void client
        .getPins(activeWorkflowId)
        .then((res) => {
          if (!cancelled && Array.isArray(res?.pins)) {
            const map: Record<string, PinDataRecordWire> = {};
            for (const pin of res.pins) {
              map[pin.nodeKey] = pin;
            }
            setPinsByNodeKey(map);
          }
        })
        .catch(() => {
          // Non-fatal if Wave 2 pins endpoint is unavailable offline
        });
    }
    if (!initialAiProposals) {
      void client
        .listAiProposals(activeWorkflowId)
        .then((res) => {
          if (!cancelled && Array.isArray(res?.proposals)) {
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
  }, [showGallery, client, activeWorkflowId, initialPins, initialAiProposals]);

  const refreshAiProposals = useCallback(async () => {
    try {
      const res = await client.listAiProposals(state.workflowId);
      setAiProposals(res.proposals);
      if (res.proposals.length > 0 && !res.proposals.some((p) => p.proposalId === activeAiProposalId)) {
        setActiveAiProposalId(res.proposals[0]!.proposalId);
      }
    } catch {
      // Preserve current state if refresh fails
    }
  }, [client, state.workflowId, activeAiProposalId]);

  const handleOpenWorkflow = useCallback(
    (id: string) => {
      loadedWorkflowIdRef.current = null;
      setIsNewWorkflow(false);
      setGallerySelectedId(id);
      if (!workflowIdProp) {
        navigate(`/p/workflows/studio/${encodeURIComponent(id)}`);
      }
    },
    [navigate, workflowIdProp],
  );

  // Load connected platform triggers & cron schedules matching this workflow
  useEffect(() => {
    if (showGallery) {
      return;
    }
    let cancelled = false;
    if (client.listProjectTriggers) {
      void client
        .listProjectTriggers()
        .then((res) => {
          if (cancelled || !Array.isArray(res?.triggers)) return;
          const matching = res.triggers.filter(
            (tr) =>
              tr.workflowId === activeWorkflowId || tr.targetWorkflowId === activeWorkflowId,
          );
          setWorkflowTriggers(matching);
        })
        .catch(() => {
          // Non-fatal offline
        });
    }
    if (client.listProjectCrons) {
      void client
        .listProjectCrons()
        .then((res) => {
          if (cancelled || !Array.isArray(res?.crons)) return;
          const matching = res.crons.filter(
            (cr) => cr.target?.workflowId === activeWorkflowId,
          );
          setWorkflowCrons(matching);
        })
        .catch(() => {
          // Non-fatal offline
        });
    }
    return () => {
      cancelled = true;
    };
  }, [showGallery, client, activeWorkflowId]);

  const handleConfirmCreateWorkflow = useCallback(
    (payload: { workflowId: string; name: string; templateId: StarterTemplateId }) => {
      setNewModalOpen(false);
      loadedWorkflowIdRef.current = payload.workflowId;
      setIsNewWorkflow(true);
      setGallerySelectedId(payload.workflowId);
      dispatch({
        type: 'LOAD_SOURCE',
        payload: buildNewDraftSourceResponse(payload.workflowId, payload.templateId, payload.name),
      });
      if (!workflowIdProp) {
        navigate(
          `/p/workflows/studio/${encodeURIComponent(payload.workflowId)}?new=1&tpl=${encodeURIComponent(payload.templateId)}`,
        );
      }
    },
    [dispatch, navigate, workflowIdProp],
  );

  const handleCreateWorkflow = useCallback(() => {
    setNewModalOpen(true);
  }, []);

  const handleBackToGallery = useCallback(() => {
    loadedWorkflowIdRef.current = null;
    setIsFullscreen(false);
    setGallerySelectedId(null);
    setIsNewWorkflow(false);
    setSelectedRunId(null);
    setRunsList([]);
    if (!workflowIdProp) {
      navigate('/p/workflows/studio');
    }
  }, [navigate, workflowIdProp]);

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
    ) => {
      try {
        const preview = await client.patchPreview(state.workflowId, {
          rawYaml: patchesForServer ? baseRawYamlForPatch : nextRawYaml,
          // Always pin baseDocumentHash to the last known disk hash, never the draft hash.
          ...(!isNewWorkflow && state.baseDocumentHash && state.baseDocumentHash !== 'new-draft'
            ? { baseDocumentHash: state.baseDocumentHash }
            : {}),
          patches: patchesForServer ? [...patchesForServer] : [],
        });
        // Discard stale responses if a newer edit has already occurred.
        if (seq !== validationSeqRef.current) {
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
        if (seq !== validationSeqRef.current) {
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
    [client, isNewWorkflow, state.workflowId, state.baseDocumentHash, state.savedRawYaml, dispatch],
  );

  const applyPatches = useCallback(
    (
      patches: readonly WorkflowSourcePatch[],
      options?: { coalesce?: boolean; immediateValidate?: boolean },
    ) => {
      if (isVisualReadOnly || patches.length === 0) {
        return;
      }

      const prevYaml = rawYamlRef.current;
      const localPatched = applyClientYamlPatches(prevYaml, patches);
      if (!localPatched.ok) {
        // Fallback to server patchPreview when client AST refuses (e.g. non-standard structure)
        const seq = validationSeqRef.current + 1;
        validationSeqRef.current = seq;
        void runServerValidation(prevYaml, patches, seq, prevYaml);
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
      const seq = validationSeqRef.current + 1;
      validationSeqRef.current = seq;
      if (validationTimerRef.current !== null) {
        window.clearTimeout(validationTimerRef.current);
        validationTimerRef.current = null;
      }

      if (options?.immediateValidate) {
        void runServerValidation(localPatched.rawYaml, patches, seq, prevYaml);
      } else {
        validationTimerRef.current = window.setTimeout(() => {
          validationTimerRef.current = null;
          void runServerValidation(localPatched.rawYaml, null, seq, localPatched.rawYaml);
        }, 450);
      }
    },
    [isVisualReadOnly, dispatch, runServerValidation],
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
        window.setTimeout(() => setCanvasNotice(null), 3500);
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
      dispatch({ type: 'SAVE_START' });
      try {
        const result = await client.savePlan(state.workflowId, {
          rawYaml: state.rawYaml,
          ...(isNewWorkflow
            ? { createNew: true }
            : state.baseDocumentHash
              ? { baseDocumentHash: state.baseDocumentHash }
              : {}),
          ...(options?.forceOverwrite !== undefined ? { forceOverwrite: options.forceOverwrite } : {}),
          ...(options?.retryPlanId !== undefined ? { retryPlanId: options.retryPlanId } : {}),
        });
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
        justSavedNewIdRef.current = state.workflowId;
        dispatch({
          type: 'SAVE_COMMITTED',
          documentHash: result.documentHash,
          revision: result.plan.trustedRevision,
          plan: result.plan,
        });
        if (isNewFromUrl && !workflowIdProp) {
          navigate(`/p/workflows/studio/${encodeURIComponent(state.workflowId)}`, { replace: true });
        }
      } catch (err) {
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
    [client, isNewWorkflow, isNewFromUrl, workflowIdProp, navigate, state.workflowId, state.rawYaml, state.baseDocumentHash, state.savedRawYaml, dispatch],
  );

  const handleReloadFromConflict = useCallback(async () => {
    try {
      const fresh = await client.getSource(state.workflowId);
      setIsNewWorkflow(false);
      dispatch({ type: 'LOAD_SOURCE', payload: fresh });
      dispatch({ type: 'SET_SAVE_DRAWER', open: false });
    } catch {
      if (state.conflict?.currentRawYaml) {
        setIsNewWorkflow(false);
        dispatch({
          type: 'LOAD_SOURCE',
          payload: {
            ok: true,
            workflowId: state.workflowId,
            filePath: state.filePath ?? `.kb/workflows/${state.workflowId}.yaml`,
            rawYaml: state.conflict.currentRawYaml,
            documentHash: state.conflict.currentDocumentHash,
            parseStatus: 'valid',
            syntaxErrors: [],
            unsupportedConstructs: [],
            validationIssues: [],
            graphProjection: null,
            derivedPermissions: state.derivedPermissions,
          },
        });
        dispatch({ type: 'SET_SAVE_DRAWER', open: false });
      }
    }
  }, [client, state, dispatch]);

  const handleRunDryRun = useCallback(async () => {
    try {
      const result = await client.dryRun(state.workflowId, {
        rawYaml: state.rawYaml,
      });
      dispatch({ type: 'SET_DRY_RUN_RESULT', result });
    } catch {
      // Non-fatal in offline mode
    }
  }, [client, state.workflowId, state.rawYaml, dispatch]);

  const handleSavePin = useCallback(
    async (nodeKey: string, payload: Record<string, unknown>, ttl: PinDataTtl) => {
      const saved = await client.putPin(state.workflowId, nodeKey, {
        sourceKind: nodeKey === 'trigger' ? 'delivery' : 'step_output',
        scope: 'private',
        ttl,
        payload,
      });
      setPinsByNodeKey((prev) => ({ ...prev, [nodeKey]: saved.pin }));
    },
    [client, state.workflowId],
  );

  const handleDeletePin = useCallback(
    async (nodeKey: string) => {
      await client.deletePin(state.workflowId, nodeKey);
      setPinsByNodeKey((prev) => {
        const next = { ...prev };
        delete next[nodeKey];
        return next;
      });
    },
    [client, state.workflowId],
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
          rawYaml: state.rawYaml,
          jobKey: params.jobKey,
          stepKey: params.stepKey,
          stepIndex: params.stepIndex,
          nodeId: params.nodeId,
          ...(params.pinnedPayload ? { pinnedPayload: params.pinnedPayload } : {}),
          ...(syntheticDecision !== undefined ? { syntheticDecision } : {}),
        });
        setTestResultsByNodeId((prev) => ({ ...prev, [params.nodeId]: res }));
      } catch (err) {
        setTestErrorsByNodeId((prev) => ({
          ...prev,
          [params.nodeId]: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        setTestingNodeId(null);
      }
    },
    [client, state.workflowId, state.rawYaml],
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
      void client
        .reviewAiProposal(state.workflowId, payload.proposalId, {
          expectedRevision: payload.expectedRevision,
          expectedDigest: payload.expectedDigest,
          acceptNodeIds: payload.acceptNodeIds,
          rejectNodeIds: payload.rejectNodeIds,
          tweaks: payload.tweaks,
        })
        .then((res) => {
          setAiProposals((prev) =>
            prev.map((p) => (p.proposalId === res.proposal.proposalId ? res.proposal : p)),
          );
        })
        .catch((err) => {
          if (
            err instanceof AuthoringApiError &&
            (err.status === 409 || err.code === 'PROPOSAL_CONFLICT')
          ) {
            setAiError(t('ai.conflictReloaded'));
            void refreshAiProposals();
            return;
          }
          // Non-fatal offline keep-local behavior
        });
    },
    [client, isNewWorkflow, state.workflowId, t, refreshAiProposals, dispatch],
  );

  const handleApproveAiProposal = useCallback(
    async (payload: {
      proposalId: string;
      expectedDigest: string;
      expectedRevision: number;
    }) => {
      setAiSubmitting(true);
      setAiError(null);
      try {
        const res = await client.approveAiProposal(state.workflowId, payload.proposalId, {
          expectedDigest: payload.expectedDigest,
          expectedRevision: payload.expectedRevision,
        });
        setAiProposals((prev) =>
          prev.map((p) => (p.proposalId === res.proposal.proposalId ? res.proposal : p)),
        );
        setAiDrawerOpen(false);
        if (!isNewWorkflow) {
          try {
            const refreshed = await client.getSource(state.workflowId);
            dispatch({ type: 'LOAD_SOURCE', payload: refreshed });
          } catch {
            // Keep existing draft if refresh fails
          }
        }
      } catch (err) {
        if (
          err instanceof AuthoringApiError &&
          (err.status === 409 || err.code === 'PROPOSAL_CONFLICT')
        ) {
          setAiError(t('ai.conflictReloaded'));
          await refreshAiProposals();
          return;
        }
        setAiError(err instanceof Error ? err.message : String(err));
      } finally {
        setAiSubmitting(false);
      }
    },
    [client, isNewWorkflow, state.workflowId, t, refreshAiProposals, dispatch],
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
            dispatch({ type: 'REDO' });
          }
        } else if (canUndo) {
          event.preventDefault();
          dispatch({ type: 'UNDO' });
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
    <div
      className={`${styles.studioRoot} ${isFullscreen ? styles.studioRootFullscreen : ''}`}
      data-testid="workflow-studio-page"
      data-fullscreen={isFullscreen ? 'true' : 'false'}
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
        outlineOpen={state.outlineOpen}
        inspectorOpen={inspectorOpen}
        isFullscreen={isFullscreen}
        isVisualReadOnly={isVisualReadOnly}
        pendingAiProposalCount={pendingAiProposalCount}
        t={t}
        onModeChange={(mode) => dispatch({ type: 'SET_MODE', mode })}
        onToggleLayer={(layer) => dispatch({ type: 'TOGGLE_LAYER', layer })}
        onUndo={() => dispatch({ type: 'UNDO' })}
        onRedo={() => dispatch({ type: 'REDO' })}
        onToggleSplitYaml={() =>
          dispatch({ type: 'SET_SPLIT_YAML', open: !state.splitYamlOpen })
        }
        onToggleOutline={() =>
          dispatch({ type: 'SET_OUTLINE', open: !state.outlineOpen })
        }
        onToggleInspector={() => setInspectorOpen((prev) => !prev)}
        onToggleFullscreen={() => setIsFullscreen((prev) => !prev)}
        onOpenPalette={() =>
          dispatch({ type: 'OPEN_PALETTE', target: { jobKey: targetJobKey } })
        }
        onOpenSaveDrawer={() => dispatch({ type: 'SET_SAVE_DRAWER', open: true })}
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
            splitYamlOpen={state.splitYamlOpen}
            externalTriggerCount={workflowTriggers.length + workflowCrons.length || state.externalTriggerCount}
            dryRunResult={state.dryRunResult}
            liveRunOverlay={state.liveRunOverlay}
            runsList={runsList}
            runsLoading={runsLoading}
            runsError={runsError}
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
                setMobileInspectorOpen(true);
              }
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
          isVisualReadOnly={isVisualReadOnly}
          catalogItems={catalogItems}
          pinsByNodeKey={pinsByNodeKey}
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
          onCloseMobile={() => setMobileInspectorOpen(false)}
          onSelectNode={selectNode}
          onNavigateTriggers={() => navigate('/p/workflows/triggers')}
          onApplyPatches={(patches, opts) => applyPatches(patches, opts)}
          onRemoveJob={handleRemoveJob}
          onSavePin={handleSavePin}
          onDeletePin={handleDeletePin}
          onTestStep={handleTestStep}
        />

        <button
          type="button"
          className={styles.mobileInspectorFab}
          onClick={() => setMobileInspectorOpen(true)}
          data-testid="mobile-inspector-toggle"
        >
          <SlidersHorizontal size={14} aria-hidden="true" />
          {t('inspector.title')}
        </button>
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
    </div>
  );
}
