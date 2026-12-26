import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useProjectScope } from '@kb-labs/sdk/studio';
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
  type PinDataRecordWire,
  type PublishPreviewResponse,
  type RerunCompatibilityResponse,
  type TestStepResponse,
  type WorkflowAuthoringClient,
  type WorkflowSourcePatch,
} from '../api/authoring-client';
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

const NEW_WORKFLOW_DRAFT_YAML = `name: new-workflow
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
  const navigate = useNavigate();
  const scopedProjectId = useProjectScope();
  const effectiveProjectId = projectId ?? scopedProjectId ?? undefined;

  const [gallerySelectedId, setGallerySelectedId] = useState<string | null>(null);
  const [galleryItems, setGalleryItems] = useState<AuthoringWorkflowSummaryWire[]>([]);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [galleryError, setGalleryError] = useState<string | null>(null);
  const [createdDraftYaml, setCreatedDraftYaml] = useState<string | undefined>(undefined);
  const [isNewWorkflow, setIsNewWorkflow] = useState(false);

  const explicitWorkflowId = workflowIdProp ?? routeParams.workflowId ?? gallerySelectedId;
  const showGallery = !explicitWorkflowId && initialYaml === undefined;
  const activeWorkflowId = explicitWorkflowId ?? 'new-workflow';

  const { t, locale } = useWorkflowStudioI18n(localeOverride);

  const client = useMemo(
    () => injectedClient ?? createWorkflowAuthoringClient({ projectId: effectiveProjectId }),
    [injectedClient, effectiveProjectId],
  );

  const {
    state,
    dispatch,
    isVisualReadOnly,
    isDirty,
    canUndo,
    canRedo,
    selectNode,
  } = useStudioStore(activeWorkflowId, initialYaml ?? createdDraftYaml, initialLiveRunOverlay);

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

  // Fetch initial source when opening a workflow without initialYaml/createdDraftYaml
  useEffect(() => {
    if (showGallery || initialYaml !== undefined || createdDraftYaml !== undefined) {
      return;
    }
    let cancelled = false;
    void client
      .getSource(activeWorkflowId)
      .then((source) => {
        if (!cancelled) {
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
  }, [showGallery, client, activeWorkflowId, initialYaml, createdDraftYaml, dispatch]);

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
      setCreatedDraftYaml(undefined);
      setIsNewWorkflow(false);
      setGallerySelectedId(id);
      if (!workflowIdProp) {
        navigate(`/p/workflows/studio/${encodeURIComponent(id)}`);
      }
    },
    [navigate, workflowIdProp],
  );

  const handleCreateWorkflow = useCallback(() => {
    const newId = `workflow-${Date.now().toString(36)}`;
    setCreatedDraftYaml(NEW_WORKFLOW_DRAFT_YAML);
    setIsNewWorkflow(true);
    setGallerySelectedId(newId);
    dispatch({
      type: 'LOAD_SOURCE',
      payload: {
        ok: true,
        workflowId: newId,
        filePath: `.kb/workflows/${newId}.yaml`,
        rawYaml: NEW_WORKFLOW_DRAFT_YAML,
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
      },
    });
    if (!workflowIdProp) {
      navigate(`/p/workflows/studio/${encodeURIComponent(newId)}`);
    }
  }, [dispatch, navigate, workflowIdProp]);

  const handleBackToGallery = useCallback(() => {
    setGallerySelectedId(null);
    setCreatedDraftYaml(undefined);
    setIsNewWorkflow(false);
    if (!workflowIdProp) {
      navigate('/p/workflows/studio');
    }
  }, [navigate, workflowIdProp]);

  const applyPatches = useCallback(
    async (patches: readonly WorkflowSourcePatch[]) => {
      if (isVisualReadOnly || patches.length === 0) {
        return;
      }

      try {
        const preview = await client.patchPreview(state.workflowId, {
          rawYaml: state.rawYaml,
          // Always pin baseDocumentHash to the last known disk hash, never the draft hash.
          ...(!isNewWorkflow && state.baseDocumentHash
            ? { baseDocumentHash: state.baseDocumentHash }
            : {}),
          patches: [...patches],
        });
        dispatch({
          type: 'APPLY_DRAFT_YAML',
          rawYaml: preview.rawYaml,
          documentHash: preview.documentHash,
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
          return;
        }
        // Fallback to lossless client-side YAML Document AST patch when daemon is unreachable
        const localPatched = applyClientYamlPatches(state.rawYaml, patches);
        if (localPatched.ok) {
          dispatch({
            type: 'APPLY_DRAFT_YAML',
            rawYaml: localPatched.rawYaml,
          });
        }
      }
    },
    [client, isVisualReadOnly, isNewWorkflow, state.workflowId, state.rawYaml, state.baseDocumentHash, state.savedRawYaml, dispatch],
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
      void applyPatches([
        {
          op: 'upsert_step',
          jobId: targetJobKey,
          step,
          index: insertIndex,
        },
      ]);
    },
    [state.paletteTarget, state.lastValidProjection, state.lastValidSpec, dispatch, applyPatches],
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
        dispatch({
          type: 'SAVE_COMMITTED',
          documentHash: result.documentHash,
          revision: result.plan.trustedRevision,
          plan: result.plan,
        });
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
    [client, isNewWorkflow, state.workflowId, state.rawYaml, state.baseDocumentHash, state.savedRawYaml, dispatch],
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
    [client, state.workflowId, t, refreshAiProposals],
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
    [client, state.workflowId, t, refreshAiProposals],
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
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    showGallery,
    isVisualReadOnly,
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
    <div className={styles.studioRoot} data-testid="workflow-studio-page">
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
        onOpenPalette={() =>
          dispatch({ type: 'OPEN_PALETTE', target: { jobKey: targetJobKey } })
        }
        onOpenSaveDrawer={() => dispatch({ type: 'SET_SAVE_DRAWER', open: true })}
        onOpenAiReview={() => setAiDrawerOpen(true)}
        onOpenPublishReview={() => void handleOpenPublishReview()}
        onBackToGallery={!workflowIdProp ? handleBackToGallery : undefined}
        onRunDryRun={() => void handleRunDryRun()}
        onCompareWithRun={() => setCompareWithRunOpen((prev) => !prev)}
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
            externalTriggerCount={state.externalTriggerCount}
            dryRunResult={state.dryRunResult}
            liveRunOverlay={state.liveRunOverlay}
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
            onOpenYamlEditor={() => dispatch({ type: 'SET_SPLIT_YAML', open: true })}
            onToggleCompareWithRun={() => setCompareWithRunOpen((prev) => !prev)}
            onOpenRerun={() => setRerunModalOpen(true)}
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
            onChangeYaml={(nextYaml) =>
              dispatch({ type: 'APPLY_DRAFT_YAML', rawYaml: nextYaml })
            }
            onCursorLineChange={handleCursorLineChange}
          />
        </div>

        <NodeInspector
          spec={state.lastValidSpec}
          projection={state.lastValidProjection}
          selectedNodeId={state.selectedNodeId}
          validationIssues={state.validationIssues}
          derivedPermissions={state.derivedPermissions}
          externalTriggerCount={state.externalTriggerCount}
          isVisualReadOnly={isVisualReadOnly}
          pinsByNodeKey={pinsByNodeKey}
          testResultsByNodeId={testResultsByNodeId}
          testErrorsByNodeId={testErrorsByNodeId}
          testingNodeId={testingNodeId}
          sourceProvenance={t('header.sourceProvenance', {
            revision: state.revision ?? 'local',
            hash: state.documentHash ? state.documentHash.slice(0, 7) : 'draft',
          })}
          mobileOpen={mobileInspectorOpen}
          t={t}
          onCloseMobile={() => setMobileInspectorOpen(false)}
          onApplyPatches={(patches) => void applyPatches(patches)}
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
        t={t}
        onSelectBuiltin={handleSelectBuiltin}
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
