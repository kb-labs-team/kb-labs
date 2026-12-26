import { useCallback, useReducer } from 'react';
import type {
  DerivedPermissionsSummary,
  GraphValidationIssue,
  SourceSyntaxError,
  StagedSavePlan,
  UnsupportedYamlConstruct,
  WorkflowSpec,
  WorkflowStatusMetadata,
} from '@kb-labs/workflow-contracts/authoring';
import type {
  DryRunResponse,
  SaveConflictDetails,
  WorkflowSourceResponse,
} from '../api/authoring-client';

function normalizeWireSyntaxErrors(
  errors?: WorkflowSourceResponse['syntaxErrors'],
): SourceSyntaxError[] | undefined {
  if (!errors || errors.length === 0) {
    return undefined;
  }
  return errors.map((err) => ({
    message: err.message,
    line: err.range.startLine,
    column: err.range.startCol,
    offset: err.range.startOffset,
    endOffset: err.range.endOffset,
  }));
}

function normalizeWireUnsupportedConstructs(
  constructs?: WorkflowSourceResponse['unsupportedConstructs'],
): UnsupportedYamlConstruct[] | undefined {
  if (!constructs || constructs.length === 0) {
    return undefined;
  }
  return constructs.map((c) => ({
    kind: c.kind,
    message: c.detail,
    line: c.range.startLine,
    column: c.range.startCol,
    offset: c.range.startOffset,
    endOffset: c.range.endOffset,
    path: c.path.join('.'),
  }));
}

function normalizeWireValidationIssues(
  issues?: WorkflowSourceResponse['validationIssues'],
): GraphValidationIssue[] | undefined {
  if (!issues) {
    return undefined;
  }
  return issues.map((i) => ({
    ...i,
    code: i.code as GraphValidationIssue['code'],
  }));
}
import {
  analyzeWorkflowSourceClient,
  computeLocalHash,
  EMPTY_PERMISSIONS,
  projectWorkflowGraphClient,
  type ClientGraphProjection,
} from '../graph/layout';

export type StudioMode = 'edit' | 'dry-run' | 'live-run';

export interface StudioLayers {
  readonly controlFlow: true;
  readonly dataFlow: boolean;
  readonly artifacts: boolean;
  readonly trustBoundaries: boolean;
  readonly heatmap: boolean;
}

export interface PaletteTarget {
  readonly jobKey: string;
  readonly insertIndex?: number;
}

export interface LiveNodeStatus {
  readonly status: string;
  readonly metadata?: WorkflowStatusMetadata | null;
  readonly durationMs?: number;
  readonly computeMs?: number;
  readonly queueWaitMs?: number;
  readonly approvalWaitMs?: number;
  readonly criticalPath?: boolean;
  /** Missing metering must be null or undefined — rendered strictly as N/A, never $0.00. */
  readonly costUsd?: number | null;
  readonly p90DurationMs?: number;
  readonly iteration?: number;
  readonly maxIterations?: number;
  readonly error?: string;
}

export interface LiveRunOverlay {
  readonly runId: string;
  readonly sourceHash?: string;
  readonly revision?: string;
  readonly wallClockMs?: number;
  readonly computeMs?: number;
  readonly queueWaitMs?: number;
  readonly approvalWaitMs?: number;
  readonly totalCostUsd?: number | null;
  readonly comparableSampleCount?: number;
  readonly minComparableSamples?: number;
  readonly nodeStatuses: Readonly<Record<string, LiveNodeStatus>>;
}

export interface SaveState {
  readonly status: 'idle' | 'saving' | 'committed' | 'partial_error' | 'conflict' | 'error';
  readonly plan?: StagedSavePlan;
  readonly errorMessage?: string;
}

export interface HistorySnapshot {
  readonly rawYaml: string;
  readonly documentHash: string;
}

export const MAX_HISTORY_DEPTH = 50;
export const UNDO_COALESCE_MS = 700;

export interface StudioState {
  readonly workflowId: string;
  readonly filePath?: string;
  readonly revision?: string;
  readonly mode: StudioMode;
  readonly layers: StudioLayers;
  readonly rawYaml: string;
  readonly savedRawYaml: string;
  readonly baseDocumentHash: string;
  readonly documentHash: string;
  readonly parseStatus: 'valid' | 'invalid';
  readonly syntaxErrors: readonly SourceSyntaxError[];
  readonly unsupportedConstructs: readonly UnsupportedYamlConstruct[];
  readonly currentSpec: WorkflowSpec | null;
  readonly lastValidSpec: WorkflowSpec | null;
  readonly lastValidProjection: ClientGraphProjection | null;
  readonly validationIssues: readonly GraphValidationIssue[];
  readonly derivedPermissions: DerivedPermissionsSummary;
  readonly externalTriggerCount: number;
  readonly undoStack: readonly HistorySnapshot[];
  readonly redoStack: readonly HistorySnapshot[];
  readonly lastEditAt: number;
  readonly changeCount: number;
  readonly selectedNodeId: string | null;
  readonly splitYamlOpen: boolean;
  readonly outlineOpen: boolean;
  readonly paletteOpen: boolean;
  readonly paletteTarget: PaletteTarget | null;
  readonly saveDrawerOpen: boolean;
  readonly conflict: SaveConflictDetails | null;
  readonly saveState: SaveState;
  readonly dryRunResult: DryRunResponse | null;
  readonly liveRunOverlay: LiveRunOverlay | null;
}

export type StudioAction =
  | { type: 'LOAD_SOURCE'; payload: WorkflowSourceResponse }
  | {
      type: 'APPLY_DRAFT_YAML';
      rawYaml: string;
      documentHash?: string;
      serverIssues?: readonly GraphValidationIssue[];
      serverPermissions?: DerivedPermissionsSummary;
      serverSyntaxErrors?: readonly SourceSyntaxError[];
      serverUnsupportedConstructs?: readonly UnsupportedYamlConstruct[];
      recordHistory?: boolean;
      coalesce?: boolean;
    }
  | {
      type: 'SYNC_SERVER_ANALYSIS';
      serverIssues?: readonly GraphValidationIssue[];
      serverPermissions?: DerivedPermissionsSummary;
      serverSyntaxErrors?: readonly SourceSyntaxError[];
      serverUnsupportedConstructs?: readonly UnsupportedYamlConstruct[];
    }
  | { type: 'RESET_FOR_SWITCH'; workflowId: string }
  | { type: 'UNDO' }
  | { type: 'REDO' }
  | { type: 'SET_MODE'; mode: StudioMode }
  | { type: 'TOGGLE_LAYER'; layer: Exclude<keyof StudioLayers, 'controlFlow'> }
  | { type: 'SELECT_NODE'; nodeId: string | null }
  | { type: 'SET_SPLIT_YAML'; open: boolean }
  | { type: 'SET_OUTLINE'; open: boolean }
  | { type: 'OPEN_PALETTE'; target: PaletteTarget | null }
  | { type: 'CLOSE_PALETTE' }
  | { type: 'SET_SAVE_DRAWER'; open: boolean }
  | { type: 'SAVE_START' }
  | {
      type: 'SAVE_COMMITTED';
      savedRawYaml: string;
      documentHash: string;
      revision?: string;
      plan: StagedSavePlan;
    }
  | { type: 'SAVE_PARTIAL_ERROR'; plan: StagedSavePlan; errorMessage: string }
  | { type: 'SAVE_CONFLICT'; conflict: SaveConflictDetails; plan?: StagedSavePlan }
  | { type: 'SAVE_ERROR'; errorMessage: string }
  | { type: 'CLEAR_CONFLICT' }
  | { type: 'SET_DRY_RUN_RESULT'; result: DryRunResponse | null }
  | { type: 'SET_LIVE_RUN_OVERLAY'; overlay: LiveRunOverlay | null };

export function createInitialStudioState(
  workflowId: string,
  initialYaml?: string,
  initialLiveRun?: LiveRunOverlay | null,
): StudioState {
  const baseState: StudioState = {
    workflowId,
    mode: 'edit',
    layers: {
      controlFlow: true,
      dataFlow: true,
      artifacts: false,
      trustBoundaries: true,
      heatmap: false,
    },
    rawYaml: '',
    savedRawYaml: '',
    baseDocumentHash: '',
    documentHash: '',
    parseStatus: 'valid',
    syntaxErrors: [],
    unsupportedConstructs: [],
    currentSpec: null,
    lastValidSpec: null,
    lastValidProjection: null,
    validationIssues: [],
    derivedPermissions: EMPTY_PERMISSIONS,
    externalTriggerCount: 0,
    undoStack: [],
    redoStack: [],
    lastEditAt: 0,
    changeCount: 0,
    selectedNodeId: null,
    splitYamlOpen: false,
    outlineOpen: false,
    paletteOpen: false,
    paletteTarget: null,
    saveDrawerOpen: false,
    conflict: null,
    saveState: { status: 'idle' },
    dryRunResult: null,
    liveRunOverlay: initialLiveRun ?? null,
  };

  if (initialYaml !== undefined) {
    const hash = computeLocalHash(initialYaml);
    const analysis = analyzeWorkflowSourceClient(initialYaml, workflowId);
    const projection = analysis.spec
      ? projectWorkflowGraphClient(analysis.spec, workflowId, analysis.nodeLineRanges)
      : null;

    return {
      ...baseState,
      rawYaml: initialYaml,
      savedRawYaml: initialYaml,
      baseDocumentHash: hash,
      documentHash: hash,
      parseStatus: analysis.parseStatus,
      syntaxErrors: analysis.syntaxErrors,
      unsupportedConstructs: analysis.unsupportedConstructs,
      currentSpec: analysis.spec,
      lastValidSpec: analysis.spec,
      lastValidProjection: projection,
      validationIssues: analysis.validationIssues,
      derivedPermissions: analysis.derivedPermissions,
      splitYamlOpen: analysis.parseStatus === 'invalid' && !projection,
    };
  }

  return baseState;
}

function deriveNextDraftState(
  state: StudioState,
  rawYaml: string,
  documentHash: string,
  overrides?: {
    serverIssues?: readonly GraphValidationIssue[];
    serverPermissions?: DerivedPermissionsSummary;
    serverSyntaxErrors?: readonly SourceSyntaxError[];
    serverUnsupportedConstructs?: readonly UnsupportedYamlConstruct[];
  },
): Pick<
  StudioState,
  | 'rawYaml'
  | 'documentHash'
  | 'parseStatus'
  | 'syntaxErrors'
  | 'unsupportedConstructs'
  | 'currentSpec'
  | 'lastValidSpec'
  | 'lastValidProjection'
  | 'validationIssues'
  | 'derivedPermissions'
> {
  const analysis = analyzeWorkflowSourceClient(rawYaml, state.workflowId);
  const syntaxErrors =
    overrides?.serverSyntaxErrors && overrides.serverSyntaxErrors.length > 0
      ? overrides.serverSyntaxErrors
      : analysis.syntaxErrors;
  const unsupportedConstructs =
    overrides?.serverUnsupportedConstructs && overrides.serverUnsupportedConstructs.length > 0
      ? overrides.serverUnsupportedConstructs
      : analysis.unsupportedConstructs;
  const parseStatus: 'valid' | 'invalid' =
    syntaxErrors.length > 0 || analysis.parseStatus === 'invalid' ? 'invalid' : 'valid';

  if (parseStatus === 'valid' && analysis.spec) {
    const projection = projectWorkflowGraphClient(
      analysis.spec,
      state.workflowId,
      analysis.nodeLineRanges,
    );
    return {
      rawYaml,
      documentHash,
      parseStatus: 'valid',
      syntaxErrors: [],
      unsupportedConstructs,
      currentSpec: analysis.spec,
      lastValidSpec: analysis.spec,
      lastValidProjection: projection,
      validationIssues: overrides?.serverIssues ?? analysis.validationIssues,
      derivedPermissions: overrides?.serverPermissions ?? analysis.derivedPermissions,
    };
  }

  return {
    rawYaml,
    documentHash,
    parseStatus: 'invalid',
    syntaxErrors,
    unsupportedConstructs,
    currentSpec: null,
    // Keep last valid spec & graph projection visible (marked stale & read-only in UI).
    lastValidSpec: state.lastValidSpec,
    lastValidProjection: state.lastValidProjection,
    validationIssues: overrides?.serverIssues ?? state.validationIssues,
    derivedPermissions: overrides?.serverPermissions ?? state.derivedPermissions,
  };
}

export function studioReducer(state: StudioState, action: StudioAction): StudioState {
  switch (action.type) {
    case 'LOAD_SOURCE': {
      const { payload } = action;
      const derived = deriveNextDraftState(state, payload.rawYaml, payload.documentHash, {
        serverIssues: normalizeWireValidationIssues(payload.validationIssues),
        serverPermissions: payload.derivedPermissions,
        serverSyntaxErrors: normalizeWireSyntaxErrors(payload.syntaxErrors),
        serverUnsupportedConstructs: normalizeWireUnsupportedConstructs(
          payload.unsupportedConstructs,
        ),
      });
      const shouldAutoOpenYaml =
        derived.parseStatus === 'invalid' && !derived.lastValidProjection;
      return {
        ...state,
        ...derived,
        workflowId: payload.workflowId,
        filePath: payload.filePath,
        revision: undefined,
        savedRawYaml: payload.rawYaml,
        baseDocumentHash: payload.documentHash,
        externalTriggerCount: 0,
        undoStack: [],
        redoStack: [],
        lastEditAt: 0,
        changeCount: 0,
        selectedNodeId: state.workflowId === payload.workflowId ? state.selectedNodeId : null,
        conflict: null,
        saveState: { status: 'idle' },
        splitYamlOpen: shouldAutoOpenYaml ? true : state.splitYamlOpen,
      };
    }

    case 'RESET_FOR_SWITCH':
      return {
        ...state,
        workflowId: action.workflowId,
        filePath: undefined,
        revision: undefined,
        rawYaml: '',
        savedRawYaml: '',
        baseDocumentHash: '',
        documentHash: '',
        parseStatus: 'valid',
        syntaxErrors: [],
        unsupportedConstructs: [],
        currentSpec: null,
        lastValidSpec: null,
        lastValidProjection: null,
        validationIssues: [],
        derivedPermissions: EMPTY_PERMISSIONS,
        externalTriggerCount: 0,
        undoStack: [],
        redoStack: [],
        lastEditAt: 0,
        changeCount: 0,
        selectedNodeId: null,
        saveDrawerOpen: false,
        conflict: null,
        saveState: { status: 'idle' },
        dryRunResult: null,
      };

    case 'SYNC_SERVER_ANALYSIS': {
      const nextSyntax =
        action.serverSyntaxErrors !== undefined
          ? action.serverSyntaxErrors
          : state.syntaxErrors;
      const nextUnsupported =
        action.serverUnsupportedConstructs !== undefined
          ? action.serverUnsupportedConstructs
          : state.unsupportedConstructs;
      return {
        ...state,
        syntaxErrors: nextSyntax,
        unsupportedConstructs: nextUnsupported,
        validationIssues: action.serverIssues ?? state.validationIssues,
        derivedPermissions: action.serverPermissions ?? state.derivedPermissions,
      };
    }

    case 'APPLY_DRAFT_YAML': {
      if (action.rawYaml === state.rawYaml) {
        return state;
      }
      const now = Date.now();
      const nextHash = action.documentHash ?? computeLocalHash(action.rawYaml);
      const recordHistory = action.recordHistory ?? true;
      const shouldCoalesce =
        Boolean(action.coalesce) &&
        state.undoStack.length > 0 &&
        state.lastEditAt > 0 &&
        now - state.lastEditAt < UNDO_COALESCE_MS;
      // Never push an empty initial string onto the undo stack (fixes undo-to-null bug).
      const canPushUndo =
        recordHistory && !shouldCoalesce && state.rawYaml.trim().length > 0;
      const nextUndo = canPushUndo
        ? [...state.undoStack, { rawYaml: state.rawYaml, documentHash: state.documentHash }].slice(
            -MAX_HISTORY_DEPTH,
          )
        : state.undoStack;
      const derived = deriveNextDraftState(state, action.rawYaml, nextHash, {
        serverIssues: action.serverIssues,
        serverPermissions: action.serverPermissions,
        serverSyntaxErrors: action.serverSyntaxErrors,
        serverUnsupportedConstructs: action.serverUnsupportedConstructs,
      });

      const nextChangeCount =
        action.rawYaml === state.savedRawYaml
          ? 0
          : shouldCoalesce
            ? Math.max(1, state.changeCount)
            : state.changeCount + 1;

      return {
        ...state,
        ...derived,
        undoStack: nextUndo,
        redoStack: recordHistory ? [] : state.redoStack,
        lastEditAt: recordHistory ? now : state.lastEditAt,
        changeCount: nextChangeCount,
        saveState: state.saveState.status === 'committed' ? { status: 'idle' } : state.saveState,
      };
    }

    case 'UNDO': {
      if (state.undoStack.length === 0) {
        return state;
      }
      const previous = state.undoStack[state.undoStack.length - 1]!;
      const nextUndo = state.undoStack.slice(0, -1);
      const nextRedo =
        state.rawYaml.trim().length > 0
          ? [
              ...state.redoStack,
              { rawYaml: state.rawYaml, documentHash: state.documentHash },
            ].slice(-MAX_HISTORY_DEPTH)
          : state.redoStack;
      const derived = deriveNextDraftState(state, previous.rawYaml, previous.documentHash);
      return {
        ...state,
        ...derived,
        undoStack: nextUndo,
        redoStack: nextRedo,
        lastEditAt: 0,
        changeCount: previous.rawYaml === state.savedRawYaml ? 0 : Math.max(1, state.changeCount - 1),
      };
    }

    case 'REDO': {
      if (state.redoStack.length === 0) {
        return state;
      }
      const next = state.redoStack[state.redoStack.length - 1]!;
      const nextRedo = state.redoStack.slice(0, -1);
      const nextUndo =
        state.rawYaml.trim().length > 0
          ? [
              ...state.undoStack,
              { rawYaml: state.rawYaml, documentHash: state.documentHash },
            ].slice(-MAX_HISTORY_DEPTH)
          : state.undoStack;
      const derived = deriveNextDraftState(state, next.rawYaml, next.documentHash);
      return {
        ...state,
        ...derived,
        undoStack: nextUndo,
        redoStack: nextRedo,
        lastEditAt: 0,
        changeCount: next.rawYaml === state.savedRawYaml ? 0 : state.changeCount + 1,
      };
    }

    case 'SET_MODE':
      return { ...state, mode: action.mode };

    case 'TOGGLE_LAYER':
      return {
        ...state,
        layers: {
          ...state.layers,
          [action.layer]: !state.layers[action.layer],
        },
      };

    case 'SELECT_NODE':
      return { ...state, selectedNodeId: action.nodeId };

    case 'SET_SPLIT_YAML':
      return { ...state, splitYamlOpen: action.open };

    case 'SET_OUTLINE':
      return { ...state, outlineOpen: action.open };

    case 'OPEN_PALETTE':
      return { ...state, paletteOpen: true, paletteTarget: action.target };

    case 'CLOSE_PALETTE':
      return { ...state, paletteOpen: false };

    case 'SET_SAVE_DRAWER':
      return { ...state, saveDrawerOpen: action.open };

    case 'SAVE_START':
      return { ...state, saveState: { status: 'saving' } };

    case 'SAVE_COMMITTED': {
      const matchesCurrentDraft = state.rawYaml === action.savedRawYaml;
      return {
        ...state,
        savedRawYaml: action.savedRawYaml,
        baseDocumentHash: action.documentHash,
        documentHash: matchesCurrentDraft ? action.documentHash : state.documentHash,
        revision: action.revision ?? state.revision,
        changeCount: matchesCurrentDraft ? 0 : Math.max(1, state.changeCount),
        conflict: null,
        saveState: { status: 'committed', plan: action.plan },
      };
    }

    case 'SAVE_PARTIAL_ERROR':
      return {
        ...state,
        saveState: {
          status: 'partial_error',
          plan: action.plan,
          errorMessage: action.errorMessage,
        },
      };

    case 'SAVE_CONFLICT':
      return {
        ...state,
        conflict: action.conflict,
        saveDrawerOpen: true,
        saveState: {
          status: 'conflict',
          plan: action.plan,
          errorMessage: action.conflict.reason,
        },
      };

    case 'SAVE_ERROR':
      return {
        ...state,
        saveState: {
          status: 'error',
          errorMessage: action.errorMessage,
        },
      };

    case 'CLEAR_CONFLICT':
      return {
        ...state,
        conflict: null,
        saveState: { status: 'idle' },
      };

    case 'SET_DRY_RUN_RESULT':
      return { ...state, dryRunResult: action.result };

    case 'SET_LIVE_RUN_OVERLAY':
      return { ...state, liveRunOverlay: action.overlay };

    default:
      return state;
  }
}

export function useStudioStore(
  workflowId: string,
  initialYaml?: string,
  initialLiveRun?: LiveRunOverlay | null,
) {
  const [state, dispatch] = useReducer(
    studioReducer,
    { workflowId, initialYaml, initialLiveRun },
    (init) => createInitialStudioState(init.workflowId, init.initialYaml, init.initialLiveRun),
  );

  const isVisualReadOnly =
    state.parseStatus === 'invalid' || state.unsupportedConstructs.length > 0;
  const isDirty = state.rawYaml !== state.savedRawYaml;
  const canUndo = state.undoStack.length > 0;
  const canRedo = state.redoStack.length > 0;
  const blockingErrorCount = state.validationIssues.filter((i) => i.severity === 'error').length;

  const selectNode = useCallback((nodeId: string | null) => {
    dispatch({ type: 'SELECT_NODE', nodeId });
  }, []);

  return {
    state,
    dispatch,
    isVisualReadOnly,
    isDirty,
    canUndo,
    canRedo,
    blockingErrorCount,
    selectNode,
  };
}
