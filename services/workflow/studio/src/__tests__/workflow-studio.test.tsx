import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const restoreFns: Array<() => void> = [];

function restoreDescriptor(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor);
  } else {
    delete (target as Record<PropertyKey, unknown>)[key];
  }
}

beforeAll(() => {
  if (typeof window !== 'undefined' && !window.matchMedia) {
    const origMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    restoreFns.push(() => restoreDescriptor(window, 'matchMedia', origMatchMedia));
  }
  if (typeof globalThis.ResizeObserver === 'undefined') {
    const origResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: class {
        private cb: ResizeObserverCallback;
        constructor(cb: ResizeObserverCallback) {
          this.cb = cb;
        }
        observe(target: Element) {
          this.cb(
            [
              {
                target,
                contentRect: { x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1200, width: 1200, height: 800, toJSON: () => ({}) } as DOMRectReadOnly,
                borderBoxSize: [{ blockSize: 800, inlineSize: 1200 }],
                contentBoxSize: [{ blockSize: 800, inlineSize: 1200 }],
                devicePixelContentBoxSize: [{ blockSize: 800, inlineSize: 1200 }],
              },
            ],
            this as unknown as ResizeObserver,
          );
        }
        unobserve() {}
        disconnect() {}
      },
    });
    restoreFns.push(() => restoreDescriptor(globalThis, 'ResizeObserver', origResizeObserver));
  }
  if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
    const origDOMMatrixReadOnly = Object.getOwnPropertyDescriptor(globalThis, 'DOMMatrixReadOnly');
    Object.defineProperty(globalThis, 'DOMMatrixReadOnly', {
      configurable: true,
      writable: true,
      value: class {
        m22 = 1;
        constructor() {}
      },
    });
    restoreFns.push(() => restoreDescriptor(globalThis, 'DOMMatrixReadOnly', origDOMMatrixReadOnly));
  }
  // Standard @xyflow/react jsdom geometry stub so handleBounds computes and SVG edges render
  if (typeof HTMLElement !== 'undefined') {
    const origOffsetHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    const origOffsetWidthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    const origClientHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const origClientWidthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const origOffsetHeight = origOffsetHeightDesc?.get;
    const origOffsetWidth = origOffsetWidthDesc?.get;
    const origClientHeight = origClientHeightDesc?.get;
    const origClientWidth = origClientWidthDesc?.get;
    Object.defineProperties(HTMLElement.prototype, {
      offsetHeight: {
        configurable: true,
        get() {
          if (this.classList?.contains('react-flow')) return 800;
          if (this.classList?.contains('react-flow__node')) return 160;
          if (this.classList?.contains('react-flow__handle')) return 28;
          return origOffsetHeight?.call(this) ?? 0;
        },
      },
      offsetWidth: {
        configurable: true,
        get() {
          if (this.classList?.contains('react-flow')) return 1200;
          if (this.classList?.contains('react-flow__node')) return 292;
          if (this.classList?.contains('react-flow__handle')) return 28;
          return origOffsetWidth?.call(this) ?? 0;
        },
      },
      clientWidth: {
        configurable: true,
        get() {
          if (this.classList?.contains('react-flow')) return 1200;
          return origClientWidth?.call(this) ?? 0;
        },
      },
      clientHeight: {
        configurable: true,
        get() {
          if (this.classList?.contains('react-flow')) return 800;
          return origClientHeight?.call(this) ?? 0;
        },
      },
    });
    const origGetRectDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'getBoundingClientRect');
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      writable: true,
      value: function getBoundingClientRect(this: HTMLElement) {
        if (this.classList?.contains('react-flow')) {
          return { x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1200, width: 1200, height: 800, toJSON: () => ({}) } as DOMRect;
        }
        if (this.classList?.contains('react-flow__node')) {
          return { x: 0, y: 0, top: 0, left: 0, bottom: 160, right: 292, width: 292, height: 160, toJSON: () => ({}) } as DOMRect;
        }
        if (this.classList?.contains('react-flow__handle')) {
          return { x: 140, y: 0, top: 0, left: 140, bottom: 28, right: 168, width: 28, height: 28, toJSON: () => ({}) } as DOMRect;
        }
        return origGetRect.call(this);
      },
    });
    restoreFns.push(() => {
      restoreDescriptor(HTMLElement.prototype, 'offsetHeight', origOffsetHeightDesc);
      restoreDescriptor(HTMLElement.prototype, 'offsetWidth', origOffsetWidthDesc);
      restoreDescriptor(HTMLElement.prototype, 'clientHeight', origClientHeightDesc);
      restoreDescriptor(HTMLElement.prototype, 'clientWidth', origClientWidthDesc);
      restoreDescriptor(HTMLElement.prototype, 'getBoundingClientRect', origGetRectDesc);
    });
  }
});

afterAll(() => {
  for (const restore of restoreFns.reverse()) {
    restore();
  }
  restoreFns.length = 0;
});
import {
  listBuiltinSchemas,
  type AiProposalWire,
} from '@kb-labs/workflow-contracts/authoring';
import {
  AuthoringApiError,
  createWorkflowAuthoringClient,
  type PinDataRecordWire,
  type WorkflowAuthoringClient,
} from '../api/authoring-client';
import { buildWorkflowGraphEdges } from '../components/WorkflowCanvas';
import {
  analyzeWorkflowSourceClient,
  applyClientYamlPatches,
  projectWorkflowGraphClient,
} from '../graph/layout';
import WorkflowStudioPage, { type WorkflowStudioPageProps } from '../pages/WorkflowStudioPage';
import {
  createInitialStudioState,
  studioReducer,
} from '../state/use-studio-store';

const DIAMOND_DAG_YAML = `name: release-pipeline
version: 1.0.0
on:
  manual: true
jobs:
  prepare:
    runsOn: sandbox
    steps:
      - id: checkout
        name: Checkout source
        uses: builtin:shell
        with:
          command: git status
    outputs:
      sha:
        source: \${{ steps.checkout.outputs.stdout }}
  lint:
    needs: [prepare]
    runsOn: sandbox
    steps:
      - id: run-lint
        name: Run lint
        uses: plugin:linter
        with:
          ref: \${{ jobs.prepare.outputs.sha }}
  test:
    needs: [prepare]
    runsOn: sandbox
    steps:
      - id: wait-ci
        name: Wait for CI event
        uses: builtin:wait-event
        with:
          event: github.check_suite.completed
          correlationKey: \${{ jobs.prepare.outputs.sha }}
          timeoutMs: 60000
  deploy:
    needs: [lint, test]
    runsOn: sandbox
    secrets: [DEPLOY_TOKEN]
    steps:
      - id: publish
        name: Publish build
        uses: builtin:shell
        with:
          command: echo "\${{ secrets.DEPLOY_TOKEN }}"
`;

const WAIT_EVENT_INVALID_YAML = `name: wait-event-check
version: 1.0.0
on:
  manual: true
jobs:
  listen:
    runsOn: sandbox
    steps:
      - id: await-webhook
        name: Await external webhook
        uses: builtin:wait-event
        with:
          event: github.pull_request.opened
          timeoutMs: 30000
`;

const EMPTY_PERMISSIONS = {
  secrets: [] as string[],
  plugins: [] as string[],
  commands: [] as string[],
  subWorkflows: [] as string[],
  usesShell: false,
  usesWorkspacePatch: false,
  usesApproval: false,
  usesWaitEvent: false,
  isolationProfiles: [] as Array<'strict' | 'balanced' | 'relaxed'>,
};

function makeEmptyPermissionDiff() {
  return {
    addedSecrets: [] as string[],
    removedSecrets: [] as string[],
    addedPlugins: [] as string[],
    removedPlugins: [] as string[],
    addedCommands: [] as string[],
    removedCommands: [] as string[],
    addedSubWorkflows: [] as string[],
    removedSubWorkflows: [] as string[],
    addedCapabilities: [] as string[],
    removedCapabilities: [] as string[],
    expandsPermissions: false,
  };
}

function createMockClient(overrides: Partial<WorkflowAuthoringClient> = {}): WorkflowAuthoringClient {
  return {
    listWorkflows: vi.fn(async () => ({
      ok: true as const,
      workflows: [
        {
          workflowId: 'release-pipeline',
          fileName: 'release-pipeline.yaml',
          filePath: '.kb/workflows/release-pipeline.yaml',
          name: 'Release Pipeline',
          version: '1.0.0',
          description: 'Build, verify, and ship artifacts.',
          documentHash: 'hash-initial-01',
          parseStatus: 'valid' as const,
          syntaxErrorCount: 0,
          unsupportedConstructCount: 0,
          validationErrorCount: 0,
          jobCount: 4,
          stepCount: 4,
          manualEnabled: true,
          derivedPermissions: {
            secrets: ['DEPLOY_TOKEN'],
            plugins: ['linter'],
            commands: [],
            subWorkflows: [],
            usesShell: true,
            usesWorkspacePatch: false,
            usesApproval: false,
            usesWaitEvent: true,
            isolationProfiles: [],
          },
          updatedAt: '2026-12-26T00:00:00.000Z',
        },
      ],
    })),
    getSource: vi.fn(async (workflowId: string) => {
      const analysis = analyzeWorkflowSourceClient(DIAMOND_DAG_YAML, workflowId);
      return {
        ok: true as const,
        workflowId,
        filePath: `.kb/workflows/${workflowId}.yaml`,
        rawYaml: DIAMOND_DAG_YAML,
        documentHash: 'hash-initial-01',
        parseStatus: analysis.parseStatus,
        syntaxErrors: [],
        unsupportedConstructs: [],
        validationIssues: analysis.validationIssues,
        graphProjection: null,
        derivedPermissions: analysis.derivedPermissions,
      };
    }),
    patchPreview: vi.fn(async (workflowId, req) => {
      const patched = applyClientYamlPatches(req.rawYaml ?? DIAMOND_DAG_YAML, req.patches ?? []);
      if (!patched.ok) {
        throw new AuthoringApiError({
          status: 422,
          code: 'PATCH_FAILED',
          message: patched.error,
        });
      }
      const analysis = analyzeWorkflowSourceClient(patched.rawYaml, workflowId);
      return {
        ok: true as const,
        rawYaml: patched.rawYaml,
        documentHash: `hash-patched-${Math.random().toString(36).slice(2, 8)}`,
        changed: patched.rawYaml !== req.rawYaml,
        changedRanges: [],
        parseStatus: analysis.parseStatus,
        syntaxErrors: [],
        unsupportedConstructs: [],
        validationIssues: analysis.validationIssues,
        graphProjection: null,
        derivedPermissions: analysis.derivedPermissions,
      };
    }),
    savePlan: vi.fn(async (workflowId: string, req) => ({
      ok: true as const,
      changed: true,
      documentHash: 'hash-saved-03',
      derivedPermissions: EMPTY_PERMISSIONS,
      graphProjection: null,
      plan: {
        planId: 'plan-1',
        projectId: 'proj-1',
        workflowKey: workflowId,
        baseDocumentHash: req.baseDocumentHash ?? 'none',
        targetDocumentHash: 'hash-saved-03',
        status: 'committed' as const,
        steps: [
          {
            id: 'step-yaml',
            kind: 'yaml' as const,
            entityId: workflowId,
            status: 'succeeded' as const,
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    })),
    dryRun: vi.fn(async (workflowId: string) => ({
      ok: true as const,
      workflowId,
      documentHash: 'hash-initial-01',
      persistedRuns: 0 as const,
      sideEffectsExecuted: 0 as const,
      validationIssues: [],
      derivedPermissions: EMPTY_PERMISSIONS,
      jobs: [],
      steps: [],
      summary: {
        totalJobs: 0,
        totalSteps: 0,
        unknownSteps: 0,
        skippedSteps: 0,
        simulatedSteps: 0,
        sandboxRequiredSteps: 0,
      },
    })),
    getPins: vi.fn(async (workflowId: string) => ({ ok: true as const, workflowId, pins: [] })),
    putPin: vi.fn(async (workflowId, nodeKey, body) => ({
      ok: true as const,
      pin: {
        pinId: 'pin-1',
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        workflowId,
        nodeKey,
        ownerId: 'user-1',
        sourceKind: body.sourceKind ?? 'step_output',
        sourceId: body.sourceId ?? 'manual',
        scope: body.scope ?? 'private',
        ttl: body.ttl ?? 'session',
        payload: (body.payload ?? {}) as Record<string, unknown>,
        redactedFieldCount: 0,
        truncated: false,
        byteLength: 2,
        maxDepth: 1,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      },
    })),
    deletePin: vi.fn(async (workflowId, nodeKey) => ({
      ok: true as const,
      deleted: true,
      workflowId,
      nodeKey,
    })),
    testStep: vi.fn(async (workflowId, req) => ({
      ok: true as const,
      workflowId,
      jobKey: req.jobKey,
      stepIndex: req.stepIndex ?? 0,
      stepKey: req.stepKey ?? 'step-0',
      nodeId: req.nodeId ?? `step:${req.jobKey}:${req.stepKey ?? 'step-0'}`,
      status: 'simulated' as const,
      containment: 'simulated' as const,
      executed: true,
      upstreamExecutedCount: 0 as const,
      sideEffectsExecuted: 0 as const,
      skippedUpstreamSteps: [],
      durationMs: 18,
      output: { ok: true, stdout: 'simulated output' },
      logs: [],
    })),
    listAiProposals: vi.fn(async (workflowId: string) => ({
      ok: true as const,
      workflowId,
      proposals: [],
    })),
    createAiProposal: vi.fn(async (_workflowId, body) => ({
      ok: true as const,
      proposal: {
        proposalId: 'prop-new',
        projectId: 'proj-1',
        workflowKey: 'release-pipeline',
        sourceRevision: body.sourceRevision ?? 'master',
        baseDocumentHash: body.baseDocumentHash ?? 'hash-initial-01',
        proposedBy: body.proposedBy ?? 'agent',
        revision: 1,
        proposalDigest: 'digest-new-1234',
        status: 'pending' as const,
        ops: body.ops,
        acceptedNodeIds: [],
        rejectedNodeIds: [],
        tweaks: {},
        basePermissions: EMPTY_PERMISSIONS,
        derivedPermissions: EMPTY_PERMISSIONS,
        permissionDiff: makeEmptyPermissionDiff(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    })),
    reviewAiProposal: vi.fn(async (_workflowId, proposalId, body) => ({
      ok: true as const,
      proposal: {
        proposalId,
        projectId: 'proj-1',
        workflowKey: 'release-pipeline',
        sourceRevision: 'master',
        baseDocumentHash: 'hash-initial-01',
        proposedBy: 'agent',
        revision: (body.expectedRevision ?? 1) + 1,
        proposalDigest: 'digest-abc123456789',
        status: 'pending' as const,
        ops: [
          {
            opId: 'op-1',
            kind: 'add_step' as const,
            targetNodeId: 'step:prepare:scan',
            dependsOnOpIds: [],
            summary: 'Add security scan step',
          },
        ],
        acceptedNodeIds: body.acceptNodeIds ?? [],
        rejectedNodeIds: body.rejectNodeIds ?? [],
        tweaks: body.tweaks ?? {},
        basePermissions: EMPTY_PERMISSIONS,
        derivedPermissions: EMPTY_PERMISSIONS,
        permissionDiff: makeEmptyPermissionDiff(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      approvalInvalidated: false,
    })),
    approveAiProposal: vi.fn(async (_workflowId, proposalId, body) => ({
      ok: true as const,
      proposal: {
        proposalId,
        projectId: 'proj-1',
        workflowKey: 'release-pipeline',
        sourceRevision: 'master',
        baseDocumentHash: 'hash-initial-01',
        proposedBy: 'agent',
        revision: (body.expectedRevision ?? 1) + 1,
        proposalDigest: body.expectedDigest,
        status: 'approved' as const,
        ops: [
          {
            opId: 'op-1',
            kind: 'add_step' as const,
            targetNodeId: 'step:prepare:scan',
            dependsOnOpIds: [],
            summary: 'Add security scan step',
          },
        ],
        acceptedNodeIds: ['step:prepare:scan'],
        rejectedNodeIds: [],
        tweaks: {},
        basePermissions: EMPTY_PERMISSIONS,
        derivedPermissions: EMPTY_PERMISSIONS,
        permissionDiff: makeEmptyPermissionDiff(),
        approvedBy: 'operator-1',
        approvedAt: new Date().toISOString(),
        draftPatchPath: '.kb/drafts/prop-1.yaml',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      approvalReceipt: {
        approvedBy: 'operator-1',
        approvedAt: new Date().toISOString(),
        proposalDigest: body.expectedDigest,
        baseDocumentHash: 'hash-initial-01',
        draftPatchPath: '.kb/drafts/prop-1.yaml',
      },
      draftPatchPath: '.kb/drafts/prop-1.yaml',
    })),
    checkRerunCompatibility: vi.fn(async (_workflowId, body) => ({
      ok: true as const,
      mode: body.mode,
      compatible: true,
      reusableJobIds: ['prepare', 'lint'],
      invalidatedJobIds: ['deploy'],
      reusableStepIds: ['checkout', 'run-lint'],
      invalidatedStepIds: ['publish'],
      reusableNodeIds: ['step:prepare:checkout', 'step:lint:run-lint'],
      invalidatedNodeIds: ['step:deploy:publish'],
      reasons: ['Downstream deploy depends on edited step.'],
      checkedChecks: {
        upstreamDependencies: true,
        inputsMatch: true,
        pluginVersionsMatch: true,
        artifactIntegrityMatch: true,
        executionScopeMatch: true,
        authorizationValid: true,
      },
    })),
    publishPreview: vi.fn(async (workflowId: string) => ({
      ok: true as const,
      workflowId,
      documentHash: 'hash-initial-01',
      artifactDigest: 'sha256:clean-artifact-001',
      canPublish: true,
      findings: [],
      permissionDiff: {
        hasMismatch: false,
        added: [],
        removed: [],
        declared: ['DEPLOY_TOKEN'],
        derived: ['DEPLOY_TOKEN'],
        missingDeclaredSecrets: [],
        missingDeclaredPlugins: [],
        missingDeclaredCommands: [],
        missingDeclaredSubWorkflows: [],
        missingDeclaredCapabilities: [],
        extraDeclaredSecrets: [],
        extraDeclaredPlugins: [],
        extraDeclaredCommands: [],
        extraDeclaredSubWorkflows: [],
      },
      derivedPermissions: EMPTY_PERMISSIONS,
      declaredPermissions: { secrets: ['DEPLOY_TOKEN'] },
      triggerTemplate: {},
      artifact: {
        files: ['workflow.yaml'],
        metadata: {
          name: 'release-pipeline',
          version: '1.0.0',
          channel: 'candidate',
          strippedFields: ['pinData', 'connectionId'],
        },
        enabled: false as const,
        hasReadme: true,
      },
    })),
    rerunRun: vi.fn(async (runId: string) => ({
      runId: `${runId}-rerun-1`,
      status: 'queued',
    })),
    restartRun: vi.fn(async (runId: string, body) => ({
      runId: `${runId}-restart-1`,
      status: 'queued',
      ...(body?.fromStepId ? { fromStepId: body.fromStepId } : {}),
    })),
    listCatalogWorkflows: vi.fn(async () => ({
      workflows: [
        {
          id: '@kb-labs/github/create-pr',
          name: 'Create a pull request',
          description: 'Opens a pull request on GitHub.',
          source: 'manifest',
          pluginId: '@kb-labs/github',
          inputs: {
            title: { type: 'string', required: true, description: 'PR title' },
          },
        },
        {
          id: 'nightly-audit',
          name: 'Nightly audit workflow',
          description: 'Runs repository audit.',
          source: 'standalone',
        },
      ],
    })),
    listWorkflowRuns: vi.fn(async () => ({ runs: [] })),
    getRunDetail: vi.fn(async (runId: string) => ({
      run: { id: runId, name: 'release-pipeline', status: 'success', jobs: [] },
    })),
    startWorkflowRun: vi.fn(async () => ({ runId: 'run-started-1', status: 'queued' })),
    ...overrides,
  };
}

function renderStudio(props: WorkflowStudioPageProps, initialPath = '/p/workflows/studio/release-pipeline') {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <WorkflowStudioPage locale="en" {...props} />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  document.cookie = 'kb_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  document.cookie = 'csrf-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
});

describe('@kb-labs/workflow-studio — Wave 1–4 Visual Workflow Studio', () => {
  it('1. renders multi-job diamond DAG with stable logical IDs, needs edges, and canonical status presentation', () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialMode: 'live-run',
      authoringClient: client,
      initialLiveRunOverlay: {
        runId: 'run-42',
        sourceHash: 'hash-run-42',
        nodeStatuses: {
          'step:prepare:checkout': { status: 'running', durationMs: 120 },
          'step:test:wait-ci': {
            status: 'waiting_child',
            metadata: { waitReason: 'wait-event' },
          },
          'step:lint:run-lint': {
            status: 'waiting_child',
            metadata: {},
          },
        },
      },
    });

    expect(screen.getByTestId('job-node-job:prepare').getAttribute('data-level')).toBe('0');
    expect(screen.getByTestId('job-node-job:lint').getAttribute('data-level')).toBe('1');
    expect(screen.getByTestId('job-node-job:test').getAttribute('data-level')).toBe('1');
    expect(screen.getByTestId('job-node-job:deploy').getAttribute('data-level')).toBe('2');

    expect(screen.getByTestId('edge-edge:needs:prepare->lint')).toBeTruthy();
    expect(screen.getByTestId('edge-edge:needs:prepare->test')).toBeTruthy();
    expect(screen.getByTestId('edge-edge:needs:lint->deploy')).toBeTruthy();
    expect(screen.getByTestId('edge-edge:needs:test->deploy')).toBeTruthy();

    const checkoutStep = screen.getByTestId('step-node-step:prepare:checkout');
    expect(checkoutStep.getAttribute('data-status')).toBe('running');
    expect(checkoutStep.getAttribute('data-status-css-var')).toBe('--link');

    expect(screen.getByTestId('step-status-step:test:wait-ci').textContent).toContain('Waiting for event');
    expect(screen.getByTestId('step-status-step:lint:run-lint').textContent).toContain('Waiting for child');
  });

  it('2. marks canvas visibly stale & read-only on invalid YAML and blocks visual mutations', () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialSplitYamlOpen: true,
      authoringClient: client,
    });

    fireEvent.change(screen.getByTestId('yaml-textarea'), {
      target: { value: 'name: broken\njobs:\n  prepare:\n    steps: [\n' },
    });

    expect(screen.getByTestId('stale-graph-banner')).toBeTruthy();
    const canvas = screen.getByTestId('workflow-canvas');
    expect(canvas.getAttribute('data-stale')).toBe('true');
    expect(canvas.getAttribute('data-readonly')).toBe('true');
    expect((screen.getByTestId('open-step-palette-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('job-out-port-prepare')).toBeNull();
  });

  it('3. Step Palette lists all 5 canonical builtins and inserts a step via patch preview', async () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      authoringClient: client,
    });

    fireEvent.click(screen.getByTestId('open-step-palette-btn'));
    const canonicalBuiltins = listBuiltinSchemas();
    expect(canonicalBuiltins).toHaveLength(5);
    for (const schema of canonicalBuiltins) {
      expect(screen.getByTestId(`palette-item-${schema.uses}`)).toBeTruthy();
    }

    fireEvent.click(screen.getByTestId('palette-item-builtin:approval'));

    await waitFor(() => {
      expect(client.patchPreview).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('step-node-step:prepare:approval-2')).toBeTruthy();
    });
  });

  it('4. Inspector highlights blocking error when wait-event lacks correlationKey and toggles on.manual', async () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'wait-event-check',
      initialYaml: WAIT_EVENT_INVALID_YAML,
      authoringClient: client,
    });

    fireEvent.click(screen.getByTestId('step-node-step:listen:await-webhook'));
    const errorBox = screen.getByTestId('step-validation-errors');
    expect(errorBox.querySelector('[data-issue-code="WAIT_EVENT_MISSING_CORRELATION_KEY"]')).toBeTruthy();

    fireEvent.click(screen.getByTestId('trigger-node'));
    const manualToggle = screen.getByTestId('trigger-manual-toggle') as HTMLInputElement;
    fireEvent.click(manualToggle);

    await waitFor(() => {
      expect(screen.getByTestId('no-active-triggers-notice')).toBeTruthy();
    });
  });

  it('5. Save Summary shows derived Permissions required and surfaces 409 Conflict with Reload action', { timeout: 15000 }, async () => {
    const freshRemoteYaml = DIAMOND_DAG_YAML.replace('echo "${{ secrets.DEPLOY_TOKEN }}"', 'echo "reloaded"');
    const client = createMockClient({
      savePlan: vi.fn(async () => {
        throw new AuthoringApiError({
          status: 409,
          code: 'WORKFLOW_SOURCE_CONFLICT',
          message: 'Remote commit updated workflow file',
          conflict: {
            currentDocumentHash: 'hash-remote-99',
            currentRawYaml: freshRemoteYaml,
            reason: 'Remote commit updated workflow file',
          },
        });
      }),
      getSource: vi.fn(async (workflowId: string) => {
        const analysis = analyzeWorkflowSourceClient(freshRemoteYaml, workflowId);
        return {
          ok: true as const,
          workflowId,
          filePath: `.kb/workflows/${workflowId}.yaml`,
          rawYaml: freshRemoteYaml,
          documentHash: 'hash-remote-99',
          parseStatus: analysis.parseStatus,
          syntaxErrors: [],
          unsupportedConstructs: [],
          validationIssues: analysis.validationIssues,
          graphProjection: null,
          derivedPermissions: analysis.derivedPermissions,
        };
      }),
    });

    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialSplitYamlOpen: true,
      authoringClient: client,
    });

    fireEvent.change(screen.getByTestId('yaml-textarea'), {
      target: { value: DIAMOND_DAG_YAML.replace('version: 1.0.0', 'version: 1.0.1') },
    });
    fireEvent.click(screen.getByTestId('open-save-drawer-btn'));
    expect(screen.getByTestId('save-permissions-section').textContent).toContain('DEPLOY_TOKEN');

    fireEvent.click(screen.getByTestId('confirm-save-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('save-conflict-banner')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('conflict-reload-btn'));
    await waitFor(() => {
      expect((screen.getByTestId('yaml-textarea') as HTMLTextAreaElement).value).toContain('echo "reloaded"');
    });
  });

  it('6. Keyboard outline navigates and selects steps without a mouse', () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialOutlineOpen: true,
      authoringClient: client,
    });

    const triggerOutlineBtn = screen.getByTestId('outline-item-trigger');
    triggerOutlineBtn.focus();
    fireEvent.keyDown(triggerOutlineBtn, { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByTestId('outline-item-job:prepare'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByTestId('outline-item-step:prepare:checkout'), { key: 'Enter' });

    expect(screen.getByTestId('node-inspector').textContent).toContain('step:prepare:checkout');
  });

  it('7. CSRF client forwards credentials: include and x-csrf-token from kb_csrf/csrf-token on mutations', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/pins/trigger') && init?.method === 'PUT') {
        return new Response(
          JSON.stringify({
            ok: true,
            pin: {
              pinId: 'pin-1',
              tenantId: 't1',
              projectId: 'proj-alpha',
              workflowId: 'release-pipeline',
              nodeKey: 'trigger',
              ownerId: 'u1',
              scope: 'private',
              ttl: '24h',
              sourceKind: 'delivery',
              sourceId: 'manual',
              payload: { ok: true },
              redactedFieldCount: 0,
              truncated: false,
              byteLength: 11,
              maxDepth: 1,
              createdAt: '2026-12-26T00:00:00.000Z',
              expiresAt: '2026-12-27T00:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/pins/trigger') && init?.method === 'DELETE') {
        return new Response(
          JSON.stringify({
            ok: true,
            deleted: true,
            workflowId: 'release-pipeline',
            nodeKey: 'trigger',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/publish-preview')) {
        return new Response(
          JSON.stringify({
            ok: true,
            workflowId: 'release-pipeline',
            documentHash: 'h1',
            artifactDigest: 'd1',
            canPublish: true,
            findings: [],
            permissionDiff: {
              hasMismatch: false,
              added: [],
              removed: [],
              declared: [],
              derived: [],
              missingDeclaredSecrets: [],
              missingDeclaredPlugins: [],
              missingDeclaredCommands: [],
              missingDeclaredSubWorkflows: [],
              missingDeclaredCapabilities: [],
              extraDeclaredSecrets: [],
              extraDeclaredPlugins: [],
              extraDeclaredCommands: [],
              extraDeclaredSubWorkflows: [],
            },
            derivedPermissions: EMPTY_PERMISSIONS,
            declaredPermissions: null,
            triggerTemplate: {},
            artifact: { files: ['workflow.yaml'], metadata: {}, enabled: false, hasReadme: false },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, workflows: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    document.cookie = 'kb_csrf=tok-kb-123; path=/';
    const client = createWorkflowAuthoringClient({
      projectId: 'proj-alpha',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await client.listWorkflows();
    expect(calls[0]?.init?.credentials).toBe('include');
    const h0 = calls[0]?.init?.headers as Record<string, string>;
    expect(h0['X-CSRF-Token'] ?? h0['x-csrf-token']).toBeUndefined();

    await client.putPin('release-pipeline', 'trigger', {
      ttl: '24h',
      payload: { ok: true },
    });
    expect(calls[1]?.init?.credentials).toBe('include');
    expect(calls[1]?.init?.method).toBe('PUT');
    const h1 = calls[1]?.init?.headers as Record<string, string>;
    expect(h1['X-CSRF-Token'] ?? h1['x-csrf-token']).toBe('tok-kb-123');

    // Switch to fallback cookie name csrf-token
    document.cookie = 'kb_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    document.cookie = 'csrf-token=tok-alt-456; path=/';

    await client.deletePin('release-pipeline', 'trigger');
    expect(calls[2]?.init?.credentials).toBe('include');
    expect(calls[2]?.init?.method).toBe('DELETE');
    const h2 = calls[2]?.init?.headers as Record<string, string>;
    expect(h2['X-CSRF-Token'] ?? h2['x-csrf-token']).toBe('tok-alt-456');

    await client.publishPreview('release-pipeline', { rawYaml: DIAMOND_DAG_YAML });
    expect(calls[3]?.init?.method).toBe('POST');
    const h3 = calls[3]?.init?.headers as Record<string, string>;
    expect(h3['X-CSRF-Token'] ?? h3['x-csrf-token']).toBe('tok-alt-456');
  });

  it('8. Workflow Gallery renders project workflows when no :workflowId is present and New workflow sends createNew: true on first save', async () => {
    const client = createMockClient();
    renderStudio({ authoringClient: client }, '/p/workflows/studio');

    await waitFor(() => {
      expect(screen.getByTestId('workflow-gallery')).toBeTruthy();
      expect(screen.getByTestId('gallery-card-release-pipeline')).toBeTruthy();
    });

    expect(screen.getByTestId('gallery-card-release-pipeline').textContent).toContain('4 jobs · 4 steps');
    fireEvent.click(screen.getByTestId('new-workflow-btn'));
    fireEvent.click(screen.getByTestId('create-workflow-confirm-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('workflow-canvas')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('open-save-drawer-btn'));
    fireEvent.click(screen.getByTestId('confirm-save-btn'));

    await waitFor(() => {
      expect(client.savePlan).toHaveBeenCalledWith(
        expect.stringMatching(/^(workflow|blank)-/),
        expect.objectContaining({ createNew: true }),
      );
    });
    const saveArg = vi.mocked(client.savePlan).mock.calls[0]![1];
    expect(saveArg.baseDocumentHash).toBeUndefined();
  });

  it('9. Pin Data tab shows server-redacted pills with original types, TTL selector, drift warning, and Delete', async () => {
    const client = createMockClient();
    const initialPins: Record<string, PinDataRecordWire> = {
      trigger: {
        pinId: 'smp-1',
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        workflowId: 'release-pipeline',
        nodeKey: 'trigger',
        ownerId: 'user-1',
        sourceKind: 'delivery',
        sourceId: 'del-1',
        scope: 'private',
        ttl: '24h',
        payload: {
          repository: { full_name: 'kb-labs/core' },
          token: {
            __redacted: true,
            sentinel: '[REDACTED · secret]',
            kind: 'secret',
            originalType: 'string',
          },
          authorEmail: {
            __redacted: true,
            sentinel: '[REDACTED · pii]',
            kind: 'pii',
            originalType: 'string',
          },
        },
        redactedFieldCount: 2,
        truncated: false,
        byteLength: 120,
        maxDepth: 2,
        stale: true,
        createdAt: '2026-12-26T00:00:00.000Z',
        expiresAt: '2026-12-27T00:00:00.000Z',
      },
    };

    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialPins,
      authoringClient: client,
    });

    fireEvent.click(screen.getByTestId('trigger-node'));
    fireEvent.click(screen.getByTestId('inspector-tab-pin'));

    expect(screen.getByTestId('pin-data-tab')).toBeTruthy();
    expect(screen.getByTestId('pin-drift-warning')).toBeTruthy();
    expect(screen.getByTestId('pin-scope-badge').textContent).toContain('Private');
    expect(screen.getByTestId('redacted-pill-secret').textContent).toContain('[REDACTED · secret]');
    expect(screen.getByTestId('redacted-pill-secret').textContent).toContain('string');
    expect(screen.getByTestId('redacted-pill-pii').textContent).toContain('[REDACTED · pii]');
    expect(screen.getByTestId('pin-chip-repository.full_name').textContent).toContain(
      '${{ trigger.data.repository.full_name }}',
    );

    const ttlSelect = screen.getByTestId('pin-ttl-select');
    expect(ttlSelect.textContent).toContain('24h');
    const ttlCombobox = ttlSelect.querySelector('[role="combobox"]') ?? ttlSelect;
    fireEvent.mouseDown(ttlCombobox);
    await waitFor(() => expect(screen.getByText('7d')).toBeTruthy());
    fireEvent.click(screen.getByText('7d'));
    fireEvent.click(screen.getByTestId('pin-save-btn'));

    await waitFor(() => {
      expect(client.putPin).toHaveBeenCalledWith(
        'release-pipeline',
        'trigger',
        expect.objectContaining({ ttl: '7d' }),
      );
    });

    fireEvent.click(screen.getByTestId('pin-delete-btn'));
    await waitFor(() => {
      expect(client.deletePin).toHaveBeenCalledWith('release-pipeline', 'trigger');
    });
  });

  it('10. Test this step sends stepKey + stepIndex and shows containment badge, 0 upstream steps executed, and output preview', async () => {
    const client = createMockClient({
      testStep: vi.fn(async (workflowId, req) => ({
        ok: true as const,
        workflowId,
        jobKey: req.jobKey,
        stepIndex: req.stepIndex ?? 0,
        stepKey: req.stepKey ?? 'wait-ci',
        nodeId: req.nodeId ?? 'step:test:wait-ci',
        status: 'synthetic_decision' as const,
        containment: 'synthetic_decision' as const,
        executed: true,
        upstreamExecutedCount: 0 as const,
        sideEffectsExecuted: 0 as const,
        skippedUpstreamSteps: [],
        output: {
          matched: true,
          conclusion: (req.syntheticDecision as { conclusion?: string } | undefined)?.conclusion,
        },
        durationMs: 9,
        logs: [],
      })),
    });

    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      authoringClient: client,
    });

    fireEvent.click(screen.getByTestId('step-node-step:test:wait-ci'));
    fireEvent.click(screen.getByTestId('inspector-tab-test'));

    expect(screen.getByTestId('test-upstream-zero').textContent).toContain('0 upstream steps executed');
    expect(screen.getByTestId('test-containment-badge').getAttribute('data-containment')).toBe(
      'synthetic_decision',
    );
    expect(screen.getByTestId('test-synthetic-event-input')).toBeTruthy();

    fireEvent.click(screen.getByTestId('test-this-step-btn'));

    await waitFor(() => {
      expect(client.testStep).toHaveBeenCalledWith(
        'release-pipeline',
        expect.objectContaining({
          jobKey: 'test',
          stepKey: 'wait-ci',
          stepIndex: 0,
        }),
      );
      expect(screen.getByTestId('test-step-output').textContent).toContain('"matched": true');
    });

    // Shell step reports sandbox_required
    fireEvent.click(screen.getByTestId('step-node-step:prepare:checkout'));
    expect(screen.getByTestId('test-containment-badge').getAttribute('data-containment')).toBe(
      'sandbox_required',
    );
  });

  it('11. AI Visual Graph Diff uses canonical wire fields, blocks rejected dependency, warns on Tweak, and handles 409 PROPOSAL_CONFLICT', async () => {
    const proposal: AiProposalWire = {
      proposalId: 'prop-1',
      projectId: 'proj-1',
      workflowKey: 'release-pipeline',
      sourceRevision: 'master',
      baseDocumentHash: 'hash-initial-01',
      proposedBy: 'agent',
      revision: 2,
      proposalDigest: 'sha256:prop-digest-1234',
      status: 'pending',
      ops: [
        {
          opId: 'op-dep',
          kind: 'add_step',
          targetNodeId: 'step:prepare:checkout',
          dependsOnOpIds: [],
          after: { uses: 'builtin:shell', command: 'npm test' },
          summary: 'Add pre-check command',
        },
        {
          opId: 'op-child',
          kind: 'update_step',
          targetNodeId: 'step:deploy:publish',
          dependsOnOpIds: ['op-dep'],
          after: { uses: 'builtin:approval', title: 'Approve deploy' },
          summary: 'Gate deploy on approval',
        },
      ],
      acceptedNodeIds: [],
      rejectedNodeIds: [],
      tweaks: {},
      basePermissions: EMPTY_PERMISSIONS,
      derivedPermissions: EMPTY_PERMISSIONS,
      permissionDiff: {
        ...makeEmptyPermissionDiff(),
        addedSecrets: ['AUDIT_TOKEN'],
        addedCapabilities: ['approval'],
        expandsPermissions: true,
      },
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };

    const client = createMockClient({
      approveAiProposal: vi.fn(async () => {
        throw new AuthoringApiError({
          status: 409,
          code: 'PROPOSAL_CONFLICT',
          message: 'Proposal changed concurrently',
        });
      }),
    });
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialAiProposals: [proposal],
      authoringClient: client,
    });

    expect(screen.getByTestId('ai-proposal-count-badge').textContent).toBe('1');
    fireEvent.click(screen.getByTestId('open-ai-review-btn'));
    expect(screen.getByTestId('ai-proposal-drawer')).toBeTruthy();

    // Spatial diff badge shown on canvas
    expect(screen.getByTestId('ai-canvas-badge-step:prepare:checkout')).toBeTruthy();

    // Reject required dependency, then attempt to accept downstream node -> blocked
    fireEvent.click(screen.getByTestId('ai-reject-op-dep'));
    fireEvent.click(screen.getByTestId('ai-accept-op-child'));
    expect(screen.getByTestId('ai-dependency-block-error')).toBeTruthy();

    // Accept dependency, verify canonical CAS fields sent
    fireEvent.click(screen.getByTestId('ai-accept-op-dep'));
    expect(client.reviewAiProposal).toHaveBeenLastCalledWith(
      'release-pipeline',
      'prop-1',
      expect.objectContaining({
        expectedRevision: 2,
        expectedDigest: 'sha256:prop-digest-1234',
        acceptNodeIds: ['step:prepare:checkout'],
      }),
    );

    // Tweak -> approval invalidation warning + live recalculated permissions
    fireEvent.click(screen.getByTestId('ai-tweak-op-dep'));
    fireEvent.change(screen.getByTestId('ai-tweak-input-op-dep'), {
      target: { value: '{"uses":"builtin:shell","command":"echo tweaked"}' },
    });
    fireEvent.click(screen.getByTestId('ai-tweak-save-op-dep'));

    expect(screen.getByTestId('ai-tweak-invalidated-warning')).toBeTruthy();
    expect(screen.getByTestId('ai-recalculated-permissions').textContent).toContain('AUDIT_TOKEN');

    // Approve hitting 409 PROPOSAL_CONFLICT surfaces honest error & reloads
    fireEvent.click(screen.getByTestId('ai-approve-apply-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('ai-proposal-error').textContent).toContain('updated concurrently');
      expect(client.listAiProposals).toHaveBeenCalledWith('release-pipeline');
    });
  });

  it('12. Honest Parallel DAG Heatmap renders N/A instead of $0.00 when metering is missing and marks critical path', () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialMode: 'live-run',
      initialHeatmapOpen: true,
      authoringClient: client,
      initialLiveRunOverlay: {
        runId: 'run-99',
        sourceHash: 'abc1234def5678',
        wallClockMs: 5000,
        computeMs: 8200,
        queueWaitMs: 1200,
        approvalWaitMs: 3000,
        totalCostUsd: null,
        comparableSampleCount: 2,
        minComparableSamples: 10,
        nodeStatuses: {
          'step:prepare:checkout': {
            status: 'done',
            durationMs: 2200,
            criticalPath: true,
            costUsd: null,
          },
        },
      },
    });

    const heatmap = screen.getByTestId('heatmap-overlay');
    expect(heatmap.textContent).toContain('N/A');
    expect(heatmap.textContent).not.toContain('$0.00');
    expect(screen.getByTestId('heatmap-anomaly-suppressed')).toBeTruthy();
    expect(screen.getByTestId('critical-path-step:prepare:checkout')).toBeTruthy();
    expect(screen.getByTestId('live-run-banner').textContent).toContain('run-99');
  });

  it('13. 3-mode Rerun modal checks canonical compatibility route and invokes real restart/rerun endpoints on confirm', async () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialMode: 'live-run',
      authoringClient: client,
      initialLiveRunOverlay: {
        runId: 'run-77',
        sourceHash: 'rev7777',
        nodeStatuses: {
          'step:prepare:checkout': { status: 'done' },
        },
      },
    });

    fireEvent.click(screen.getByTestId('open-rerun-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('rerun-modal')).toBeTruthy();
      expect(screen.getByTestId('rerun-reusable-list').textContent).toContain('step:prepare:checkout');
      expect(screen.getByTestId('rerun-invalidated-list').textContent).toContain('step:deploy:publish');
    });

    fireEvent.click(screen.getByTestId('rerun-confirm-btn'));
    await waitFor(() => {
      expect(client.restartRun).toHaveBeenCalledWith('run-77', {});
      expect(screen.getByTestId('rerun-success-notice').textContent).toContain('run-77-restart-1');
    });

    fireEvent.click(screen.getByTestId('rerun-mode-run_again'));
    await waitFor(() => {
      expect((screen.getByTestId('rerun-confirm-btn') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('rerun-confirm-btn'));
    await waitFor(() => {
      expect(client.rerunRun).toHaveBeenCalledWith('run-77', { failedOnly: false });
      expect(screen.getByTestId('rerun-success-notice').textContent).toContain('run-77-rerun-1');
    });
  });

  it('14. Publish Review Drawer consumes canonical permissionDiff object, blocks on mismatches, and shows honest awaiting-registry notice when clean', { timeout: 15000 }, async () => {
    const blockedClient = createMockClient({
      publishPreview: vi.fn(async (workflowId) => ({
        ok: true as const,
        workflowId,
        documentHash: 'h1',
        artifactDigest: 'sha256:blocked-001',
        canPublish: false,
        findings: [
          {
            code: 'HARDCODED_SECRET',
            severity: 'blocking' as const,
            file: 'workflow.yaml',
            line: 12,
            message: 'Hardcoded API token detected',
            snippet: 'token: ***',
          },
          {
            code: 'LOCAL_ABSOLUTE_PATH',
            severity: 'blocking' as const,
            file: 'README.md',
            line: 4,
            message: 'Local path /Users/dev/project detected',
            snippet: '/Users/dev/project',
          },
        ],
        permissionDiff: {
          hasMismatch: true,
          added: ['builtin:shell'],
          removed: [],
          declared: [],
          derived: ['builtin:shell'],
          missingDeclaredSecrets: [],
          missingDeclaredPlugins: [],
          missingDeclaredCommands: [],
          missingDeclaredSubWorkflows: [],
          missingDeclaredCapabilities: ['builtin:shell'],
          extraDeclaredSecrets: [],
          extraDeclaredPlugins: [],
          extraDeclaredCommands: [],
          extraDeclaredSubWorkflows: [],
        },
        derivedPermissions: EMPTY_PERMISSIONS,
        declaredPermissions: null,
        triggerTemplate: {},
        artifact: {
          files: ['workflow.yaml'],
          metadata: { name: 'release-pipeline', version: '1.0.0', channel: 'candidate' },
          enabled: false as const,
          hasReadme: true,
        },
      })),
    });

    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      authoringClient: blockedClient,
    });

    fireEvent.click(screen.getByTestId('header-more-btn'));
    fireEvent.click(screen.getByTestId('open-publish-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('publish-review-drawer')).toBeTruthy();
      expect(screen.getByTestId('publish-blocked-banner')).toBeTruthy();
      expect(screen.getByTestId('publish-finding-secret')).toBeTruthy();
      expect(screen.getByTestId('publish-finding-local_path')).toBeTruthy();
      expect(screen.getByTestId('publish-permission-diff').textContent).toContain('Mismatch');
      expect((screen.getByTestId('publish-candidate-btn') as HTMLButtonElement).disabled).toBe(true);
    });

    cleanup();

    const cleanClient = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      authoringClient: cleanClient,
    });

    fireEvent.click(screen.getByTestId('header-more-btn'));
    fireEvent.click(screen.getByTestId('open-publish-btn'));
    await waitFor(() => {
      expect((screen.getByTestId('publish-candidate-btn') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('publish-candidate-btn'));
    expect(screen.getByTestId('publish-status-notice').textContent).toContain('Marketplace registry');
    expect(screen.getByTestId('publish-review-drawer')).toBeTruthy();
  });

  it('15. Russian locale renders natural copy with Нет данных instead of $0.00', () => {
    const client = createMockClient();
    const pendingProposal: AiProposalWire = {
      proposalId: 'prop-ru-1',
      projectId: 'proj-1',
      workflowKey: 'release-pipeline',
      sourceRevision: 'master',
      baseDocumentHash: 'hash-initial-01',
      proposedBy: 'agent',
      proposalDigest: 'digest-ru-0001',
      revision: 1,
      status: 'pending',
      ops: [],
      acceptedNodeIds: [],
      rejectedNodeIds: [],
      tweaks: {},
      basePermissions: EMPTY_PERMISSIONS,
      derivedPermissions: EMPTY_PERMISSIONS,
      permissionDiff: makeEmptyPermissionDiff(),
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialMode: 'live-run',
      initialHeatmapOpen: true,
      initialAiProposals: [pendingProposal],
      locale: 'ru',
      authoringClient: client,
      initialLiveRunOverlay: {
        runId: 'run-ru',
        totalCostUsd: null,
        nodeStatuses: {},
      },
    });

    expect(screen.getByTestId('open-ai-review-btn').textContent).toContain('Ревью изменений ИИ');
    expect(screen.getByTestId('heatmap-total-cost').textContent).toContain('Нет данных');
    expect(screen.getByTestId('heatmap-total-cost').textContent).not.toContain('$0.00');
  });

  it('26. shows workflow readiness checklist, localized outline labels, and anchored layers switches', () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      locale: 'ru',
      authoringClient: client,
    });

    // Existing workflows open with the right inspector collapsed so the canvas gets full width.
    expect(screen.getByTestId('toggle-inspector-btn').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByTestId('toggle-inspector-btn'));
    expect(screen.getByTestId('toggle-inspector-btn').getAttribute('aria-pressed')).toBe('true');

    expect(screen.getByTestId('workflow-readiness-checklist')).toBeTruthy();
    expect(screen.getByTestId('workflow-readiness-checklist').textContent).toContain('Готовность сценария');

    fireEvent.click(screen.getByTestId('layers-popover-btn'));
    expect(screen.getByTestId('layers-popover')).toBeTruthy();
    const hmSwitch = screen.getByTestId('layer-switch-heatmap');
    expect(hmSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(hmSwitch);
    expect(hmSwitch.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByTestId('toggle-inspector-btn'));
    expect(screen.getByTestId('toggle-inspector-btn').getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(screen.getByTestId('toggle-outline-btn'));
    const outlineText = screen.getByTestId('structured-outline').textContent ?? '';
    expect(outlineText).not.toContain('BUILTIN:SHELL');
    expect(outlineText).not.toContain('SANDBOX');
  });

  it('16. pins baseDocumentHash to the last known disk hash across consecutive visual edits', async () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      authoringClient: client,
    });

    await waitFor(() => {
      expect(screen.getByTestId('step-node-step:prepare:checkout')).toBeTruthy();
    });

    // Edit 1: insert approval step
    fireEvent.click(screen.getByTestId('open-step-palette-btn'));
    fireEvent.click(screen.getByTestId('palette-item-builtin:approval'));
    await waitFor(() => expect(client.patchPreview).toHaveBeenCalledTimes(1));

    // Edit 2: insert gate step — baseDocumentHash MUST remain 'hash-initial-01', NOT the draft hash!
    fireEvent.click(screen.getByTestId('open-step-palette-btn'));
    fireEvent.click(screen.getByTestId('palette-item-builtin:gate'));
    await waitFor(() => expect(client.patchPreview).toHaveBeenCalledTimes(2));

    const firstReq = vi.mocked(client.patchPreview).mock.calls[0]![1];
    const secondReq = vi.mocked(client.patchPreview).mock.calls[1]![1];
    expect(firstReq.baseDocumentHash).toBe('hash-initial-01');
    expect(secondReq.baseDocumentHash).toBe('hash-initial-01');
  });

  it('17. ignores global ⌘Z / ⌘K / Esc shortcuts inside editable inputs and restores dialog focus on Escape', async () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialSplitYamlOpen: true,
      authoringClient: client,
    });

    // Select a step so an input is focused
    fireEvent.click(screen.getByTestId('step-node-step:prepare:checkout'));
    const nameInput = screen.getByTestId('step-name-input');
    nameInput.focus();

    fireEvent.keyDown(nameInput, { key: 'k', metaKey: true });
    expect(screen.queryByTestId('step-palette')).toBeNull();

    // Open Save drawer via trigger button, then close with Escape -> focus returns to trigger!
    const triggerBtn = screen.getByTestId('open-save-drawer-btn');
    triggerBtn.focus();
    fireEvent.click(triggerBtn);
    await waitFor(() => expect(screen.getByTestId('save-summary-drawer')).toBeTruthy());

    fireEvent.keyDown(screen.getByTestId('save-summary-drawer'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('save-summary-drawer')).toBeNull());
    expect(document.activeElement).toBe(triggerBtn);
  });

  it('18. formats singular/plural EN & RU labels cleanly across Gallery and Canvas', async () => {
    const pluralClient = createMockClient({
      listWorkflows: vi.fn(async () => ({
        ok: true as const,
        workflows: [
          {
            workflowId: 'single-job',
            fileName: 'single-job.yaml',
            filePath: '.kb/workflows/single-job.yaml',
            name: 'single-job',
            version: '1.0.0',
            documentHash: 'h-single',
            parseStatus: 'valid' as const,
            syntaxErrorCount: 0,
            unsupportedConstructCount: 0,
            validationErrorCount: 1,
            jobCount: 1,
            stepCount: 1,
            manualEnabled: true,
            derivedPermissions: {
              ...EMPTY_PERMISSIONS,
              usesShell: true,
            },
            updatedAt: '2026-12-26T00:00:00.000Z',
          },
        ],
      })),
    });

    renderStudio({ authoringClient: pluralClient, locale: 'en' }, '/p/workflows/studio');
    await waitFor(() => expect(screen.getByTestId('gallery-card-single-job')).toBeTruthy());
    const enCard = screen.getByTestId('gallery-card-single-job').textContent ?? '';
    expect(enCard).toContain('1 job · 1 step');
    expect(enCard).toContain('1 permission');
    expect(enCard).toContain('1 validation issue');
    cleanup();

    renderStudio({ authoringClient: pluralClient, locale: 'ru' }, '/p/workflows/studio');
    await waitFor(() => expect(screen.getByTestId('gallery-card-single-job')).toBeTruthy());
    const ruCard = screen.getByTestId('gallery-card-single-job').textContent ?? '';
    expect(ruCard).toContain('1 задача · 1 шаг');
    expect(ruCard).toContain('1 право');
    expect(ruCard).toContain('1 ошибка проверки');
    cleanup();

    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      locale: 'en',
      authoringClient: pluralClient,
    });
    expect(screen.getByTestId('job-node-job:prepare').textContent).toContain('1 output');
    expect(screen.getByTestId('job-node-job:prepare').textContent).not.toMatch(/\b1 outputs\b/);
    expect(screen.getByTestId('studio-header').textContent).not.toContain('Workflows /');
  });

  it('19. auto-opens YAML editor and shows diagnostic card when invalid YAML has no prior projection', () => {
    const brokenYaml = 'name: legacy-broken\njobs:\n  broken:\n    steps: [\n';
    const client = createMockClient();
    renderStudio({
      workflowId: 'legacy-broken',
      initialYaml: brokenYaml,
      authoringClient: client,
    });

    expect(screen.getByTestId('invalid-yaml-diagnostic')).toBeTruthy();
    expect(screen.getByTestId('invalid-yaml-error-list')).toBeTruthy();
    expect(screen.getByTestId('yaml-editor-pane')).toBeTruthy();

    // Closing YAML pane shows primary CTA to reopen it
    fireEvent.click(screen.getByTestId('toggle-yaml-btn'));
    expect(screen.queryByTestId('yaml-editor-pane')).toBeNull();
    fireEvent.click(screen.getByTestId('open-yaml-from-empty-btn'));
    expect(screen.getByTestId('yaml-editor-pane')).toBeTruthy();
  });

  it('20. creates new workflow via ?new=1 without 404 getSource and saves with createNew: true', async () => {
    const client = createMockClient();
    renderStudio(
      { workflowId: 'my-fresh-flow', authoringClient: client },
      '/p/workflows/studio/my-fresh-flow?new=1',
    );

    await waitFor(() => expect(screen.getByTestId('job-node-job:main')).toBeTruthy());
    expect(client.getSource).not.toHaveBeenCalled();

    // Clearing workflow name input must NEVER lock the editor into read-only invalid YAML!
    const wfNameInput = screen.getByTestId('workflow-name-input') as HTMLInputElement;
    fireEvent.change(wfNameInput, { target: { value: '' } });
    expect(screen.queryByTestId('stale-graph-banner')).toBeNull();
    expect(wfNameInput.disabled).toBe(false);
    fireEvent.change(wfNameInput, { target: { value: 'renamed-fresh-flow' } });
    expect(wfNameInput.value).toBe('renamed-fresh-flow');

    fireEvent.click(screen.getByTestId('open-save-drawer-btn'));
    fireEvent.click(screen.getByTestId('confirm-save-btn'));
    await waitFor(() => expect(client.savePlan).toHaveBeenCalledTimes(1));
    expect(vi.mocked(client.savePlan).mock.calls[0]?.[1]?.createNew).toBe(true);
  });

  it('21. edits step name and run: | shorthand synchronously without dropping chars', async () => {
    const runShorthandYaml = `name: shorthand-flow
version: 1.0.0
on:
  manual: true
jobs:
  build:
    runsOn: sandbox
    steps:
      - id: bundle
        name: Build
        run: |
          echo "one"
          echo "two"
`;
    const client = createMockClient();
    renderStudio({
      workflowId: 'shorthand-flow',
      initialYaml: runShorthandYaml,
      authoringClient: client,
    });

    fireEvent.click(screen.getByTestId('step-node-step:build:bundle'));
    const nameInput = screen.getByTestId('step-name-input') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: 'Build Fast' } });
    fireEvent.change(nameInput, { target: { value: 'Build Fast ABCD' } });
    expect(nameInput.value).toBe('Build Fast ABCD');

    const runInput = screen.getByTestId('step-run-input') as HTMLTextAreaElement;
    expect(screen.queryByTestId('step-with-command')).toBeNull();
    fireEvent.change(runInput, { target: { value: 'echo "one"\necho "three"' } });
    expect(runInput.value).toBe('echo "one"\necho "three"');
  });

  it('22. adds jobs, connects needs visually, and removes jobs cleanly', async () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      authoringClient: client,
    });

    fireEvent.click(screen.getByTestId('canvas-add-job-btn'));
    await waitFor(() => expect(screen.getByTestId('job-node-job:job-5')).toBeTruthy());

    fireEvent.click(screen.getByTestId('job-out-port-deploy'));
    expect(screen.getByTestId('connect-mode-banner')).toBeTruthy();
    fireEvent.click(screen.getByTestId('job-in-port-job-5'));
    await waitFor(() =>
      expect(screen.getByTestId('edge-edge:needs:deploy->job-5')).toBeTruthy(),
    );

    fireEvent.click(screen.getByTestId('job-node-job:job-5').querySelector('[role="button"]')!);
    fireEvent.click(screen.getByTestId('remove-job-btn'));
    await waitFor(() => expect(screen.queryByTestId('job-node-job:job-5')).toBeNull());
  });

  it('23. undo after Split YAML edit never reverts to empty/null', () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialSplitYamlOpen: true,
      authoringClient: client,
    });

    const yamlArea = screen.getByTestId('yaml-textarea') as HTMLTextAreaElement;
    const edited = DIAMOND_DAG_YAML.replace('name: release-pipeline', 'name: edited-pipeline');
    fireEvent.change(yamlArea, { target: { value: edited } });
    expect(yamlArea.value).toContain('edited-pipeline');

    fireEvent.click(screen.getByLabelText('Undo'));
    expect(yamlArea.value).toContain('name: release-pipeline');
    expect(screen.queryByTestId('invalid-yaml-diagnostic')).toBeNull();
  });

  it('24. StepPalette shows real plugin and workflow catalog items and inserts them', async () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      authoringClient: client,
    });

    fireEvent.click(screen.getByTestId('open-step-palette-btn'));
    await waitFor(() => expect(screen.getByTestId('palette-tab-plugins')).toBeTruthy());
    fireEvent.click(screen.getByTestId('palette-tab-plugins'));
    await waitFor(() =>
      expect(screen.getByTestId('palette-item-@kb-labs/github/create-pr')).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('palette-item-@kb-labs/github/create-pr'));
    await waitFor(() =>
      expect(screen.getByTestId('workflow-canvas').textContent).toContain('@kb-labs/github/create-pr'),
    );
  });

  it('25. Live Run mode loads real runs dropdown and renders step status durations', async () => {
    const client = createMockClient({
      listWorkflowRuns: vi.fn(async () => ({
        runs: [
          {
            id: 'run-live-42',
            name: 'release-pipeline',
            status: 'failed',
            createdAt: '2026-12-26T12:00:00.000Z',
            jobs: [
              {
                id: 'run-live-42:prepare',
                jobName: 'prepare',
                status: 'failed',
                steps: [
                  {
                    id: 'run-live-42:prepare:checkout',
                    name: 'Checkout source',
                    status: 'failed',
                    durationMs: 120,
                  },
                ],
              },
            ],
          },
        ],
      })),
    });

    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialMode: 'live-run',
      authoringClient: client,
    });

    await waitFor(() => expect(screen.getByTestId('live-run-select')).toBeTruthy());
    await waitFor(() =>
      expect(screen.getByTestId('step-status-step:prepare:checkout').textContent).toContain('120ms'),
    );
  });

  it('27. toggles fullscreen mode via button, Shift+F, and Escape without blocking modals', async () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      authoringClient: client,
    });

    const page = screen.getByTestId('workflow-studio-page');
    const fsBtn = screen.getByTestId('toggle-fullscreen-btn');
    expect(page.getAttribute('data-fullscreen')).toBe('false');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('back-to-gallery-btn')).toBeNull();

    fireEvent.click(fsBtn);
    expect(page.getAttribute('data-fullscreen')).toBe('true');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.style.overflow).toBe('hidden');

    // Escape closes Step Palette first without leaving fullscreen
    fireEvent.click(screen.getByTestId('open-step-palette-btn'));
    await waitFor(() => expect(screen.getByTestId('step-palette')).toBeTruthy());
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('step-palette')).toBeNull();
    expect(page.getAttribute('data-fullscreen')).toBe('true');

    // Next Escape exits fullscreen and restores body overflow
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(page.getAttribute('data-fullscreen')).toBe('false');
    expect(document.body.style.overflow).toBe('');

    // Shift+F re-enters fullscreen
    fireEvent.keyDown(window, { key: 'F', shiftKey: true });
    expect(page.getAttribute('data-fullscreen')).toBe('true');

    // Exit cleanly
    fireEvent.keyDown(window, { key: 'F', shiftKey: true });
    expect(page.getAttribute('data-fullscreen')).toBe('false');
    expect(document.body.style.overflow).toBe('');
  });

  it('28. UIGraphCanvas renders trigger edge and toggles TB/LR layout direction', async () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      authoringClient: client,
    });

    await waitFor(() => expect(screen.getByTestId('trigger-node')).toBeTruthy());
    const dirBtn = screen.getByTestId('canvas-direction-btn');
    const canvasRoot = screen.getByTestId('workflow-canvas').querySelector('[data-direction]');
    expect(canvasRoot?.getAttribute('data-direction')).toBe('TB');

    fireEvent.click(dirBtn);
    await waitFor(() => expect(canvasRoot?.getAttribute('data-direction')).toBe('LR'));
  });

  it('29. inspector auto-opens on node click and disables cyclic job dependency pills', async () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      locale: 'ru',
      authoringClient: client,
    });

    await waitFor(() => expect(screen.getByTestId('job-node-job:prepare')).toBeTruthy());
    expect(screen.getByTestId('toggle-inspector-btn').getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(screen.getByTestId('job-node-job:prepare').querySelector('[role="button"]')!);
    await waitFor(() =>
      expect(screen.getByTestId('toggle-inspector-btn').getAttribute('aria-pressed')).toBe('true'),
    );

    const deployChip = screen
      .getByTestId('job-need-checkbox-deploy')
      .querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(deployChip.disabled).toBe(true);
    expect(screen.getByTestId('node-inspector-back-btn')).toBeTruthy();
    fireEvent.click(screen.getByTestId('node-inspector-close-btn'));
    expect(screen.getByTestId('toggle-inspector-btn').getAttribute('aria-pressed')).toBe('false');
  });

  it('30. active run summary without jobs polls getRunDetail bounded every 2s and stops on terminal status (no infinite loop)', async () => {
    vi.useFakeTimers();
    try {
      const flushMicrotasks = async () => {
        await act(async () => {
          for (let i = 0; i < 8; i += 1) {
            await Promise.resolve();
          }
        });
      };

      const getRunDetail = vi
        .fn()
        .mockResolvedValueOnce({
          run: {
            id: 'run-active-1',
            name: 'release-pipeline',
            status: 'running',
            jobs: [
              {
                id: 'run-active-1:prepare',
                jobName: 'prepare',
                status: 'running',
                steps: [
                  {
                    id: 'run-active-1:prepare:checkout',
                    name: 'Checkout source',
                    status: 'running',
                    durationMs: 250,
                  },
                ],
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          run: {
            id: 'run-active-1',
            name: 'release-pipeline',
            status: 'success',
            jobs: [
              {
                id: 'run-active-1:prepare',
                jobName: 'prepare',
                status: 'success',
                steps: [
                  {
                    id: 'run-active-1:prepare:checkout',
                    name: 'Checkout source',
                    status: 'success',
                    durationMs: 900,
                  },
                ],
              },
            ],
          },
        });

      const listWorkflowRuns = vi.fn(async () => ({
        runs: [
          {
            id: 'run-active-1',
            name: 'release-pipeline',
            status: 'running',
          },
        ],
      }));

      const client = createMockClient({ listWorkflowRuns, getRunDetail });
      renderStudio({
        workflowId: 'release-pipeline',
        initialYaml: DIAMOND_DAG_YAML,
        initialMode: 'live-run',
        authoringClient: client,
      });

      await flushMicrotasks();
      expect(listWorkflowRuns).toHaveBeenCalledTimes(1);
      expect(getRunDetail).toHaveBeenCalledTimes(1);

      // No runaway re-fetches before the 2s interval ticks
      await vi.advanceTimersByTimeAsync(1500);
      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(1);

      // First 2s poll fetches terminal status
      await vi.advanceTimersByTimeAsync(500);
      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(2);

      // Polling stops once terminal
      await vi.advanceTimersByTimeAsync(6000);
      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('31. rapid workflow switch and empty runs list ignore stale responses and clear stale overlay', async () => {
    let resolveWf1Runs!: (v: { runs: Array<{ id: string; name: string; status: string }> }) => void;
    const listWorkflowRuns = vi.fn((wfId: string) => {
      if (wfId === 'wf-one') {
        return new Promise<{ runs: Array<{ id: string; name: string; status: string }> }>((resolve) => {
          resolveWf1Runs = resolve;
        });
      }
      return Promise.resolve({ runs: [] });
    });

    const client = createMockClient({ listWorkflowRuns });
    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-one']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-one"
          initialYaml={DIAMOND_DAG_YAML}
          initialMode="live-run"
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-two']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-two"
          initialYaml={DIAMOND_DAG_YAML}
          initialMode="live-run"
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    // Now resolve stale wf-one runs AFTER switching to wf-two (which has 0 runs)
    resolveWf1Runs({
      runs: [{ id: 'stale-run-from-wf-one', name: 'wf-one', status: 'running' }],
    });

    await waitFor(() => {
      expect(screen.queryByTestId('live-run-select')).toBeNull();
      expect(screen.getByTestId('live-run-banner').textContent).not.toContain('stale-run');
    });
    expect(client.getRunDetail).not.toHaveBeenCalledWith('stale-run-from-wf-one');
  });

  it('32. ignores delayed patchPreview response after direct YAML edit and workflow switch', async () => {
    let resolvePreview!: (v: Awaited<ReturnType<WorkflowAuthoringClient['patchPreview']>>) => void;
    const patchPreview = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<WorkflowAuthoringClient['patchPreview']>>>((resolve) => {
          resolvePreview = resolve;
        }),
    );

    const client = createMockClient({ patchPreview });
    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/release-pipeline']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="release-pipeline"
          initialYaml={DIAMOND_DAG_YAML}
          initialSplitYamlOpen
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    // Trigger immediate patchPreview by inserting a step
    fireEvent.click(screen.getByTestId('open-step-palette-btn'));
    fireEvent.click(screen.getByTestId('palette-item-builtin:approval'));
    await waitFor(() => expect(patchPreview).toHaveBeenCalledTimes(1));

    // Edit YAML directly while patchPreview is still in flight
    fireEvent.change(screen.getByTestId('yaml-textarea'), {
      target: { value: DIAMOND_DAG_YAML.replace('version: 1.0.0', 'version: 2.0.0') },
    });

    // Resolve stale patchPreview with a fake blocking error
    resolvePreview({
      ok: true,
      rawYaml: DIAMOND_DAG_YAML,
      documentHash: 'stale-hash',
      changed: false,
      changedRanges: [],
      parseStatus: 'valid',
      syntaxErrors: [],
      unsupportedConstructs: [],
      validationIssues: [
        {
          code: 'WAIT_EVENT_MISSING_CORRELATION_KEY',
          severity: 'error',
          message: 'STALE_VALIDATION_ERROR_SHOULD_BE_IGNORED',
          nodeId: 'step:prepare:checkout',
        },
      ],
      graphProjection: null,
      derivedPermissions: EMPTY_PERMISSIONS,
    });

    // Switch workflow too — stale error must never appear
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/other-pipeline']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="other-pipeline"
          initialYaml={DIAMOND_DAG_YAML}
          initialSplitYamlOpen
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('workflow-studio-page').textContent).not.toContain(
        'STALE_VALIDATION_ERROR_SHOULD_BE_IGNORED',
      );
    });
  });

  it('33. preserves intra-job gate restartFrom and skipTo edges on the canvas', async () => {
    const gateYaml = `name: gate-intra-job
version: 1.0.0
on:
  manual: true
jobs:
  build:
    runsOn: sandbox
    steps:
      - id: prepare
        name: Prepare
        uses: builtin:shell
        with:
          command: echo prep
      - id: check
        name: Check gate
        uses: builtin:gate
        with:
          decision: \${{ steps.prepare.outputs.status }}
          routes:
            retry:
              restartFrom: prepare
            bypass:
              skipTo: done
      - id: done
        name: Done
        uses: builtin:shell
        with:
          command: echo done
`;
    const client = createMockClient();
    renderStudio({
      workflowId: 'gate-intra-job',
      initialYaml: gateYaml,
      authoringClient: client,
    });

    await waitFor(() => {
      expect(
        screen.getByTestId('edge-edge:gate_restart:step:build:check:retry->step:build:prepare'),
      ).toBeTruthy();
      expect(
        screen.getByTestId('edge-edge:gate_skip:step:build:check:bypass->step:build:done'),
      ).toBeTruthy();
    });
  });

  it('34. failed pin save surfaces inline error without unhandled rejection', async () => {
    const client = createMockClient({
      putPin: vi.fn(async () => {
        throw new Error('Pin storage unavailable');
      }),
    });

    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      authoringClient: client,
    });

    fireEvent.click(screen.getByTestId('trigger-node'));
    fireEvent.click(screen.getByTestId('inspector-tab-pin'));
    fireEvent.change(screen.getByTestId('pin-json-textarea'), {
      target: { value: '{"foo": "bar"}' },
    });
    fireEvent.click(screen.getByTestId('pin-save-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('pin-error-alert').textContent).toContain('Pin storage unavailable');
    });
  });

  it('35. failed dry-run clears stale summary and displays error, and aggregates duplicate status labels', async () => {
    const dryRun = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        workflowId: 'release-pipeline',
        documentHash: 'h1',
        persistedRuns: 0 as const,
        sideEffectsExecuted: 0 as const,
        validationIssues: [],
        derivedPermissions: EMPTY_PERMISSIONS,
        jobs: [],
        steps: [
          { nodeId: 'step:prepare:checkout', jobKey: 'prepare', stepKey: 'checkout', stepIndex: 0, status: 'sandbox_required', executed: false, reason: 'sandbox' },
          { nodeId: 'step:lint:run-lint', jobKey: 'lint', stepKey: 'run-lint', stepIndex: 0, status: 'simulated', executed: true, reason: 'sim' },
          { nodeId: 'step:test:wait-ci', jobKey: 'test', stepKey: 'wait-ci', stepIndex: 0, status: 'synthetic_decision', executed: true, reason: 'synth' },
          { nodeId: 'step:deploy:publish', jobKey: 'deploy', stepKey: 'publish', stepIndex: 0, status: 'skipped', executed: false, reason: 'skip' },
        ],
        summary: {
          totalJobs: 4,
          totalSteps: 4,
          unknownSteps: 0,
          skippedSteps: 1,
          simulatedSteps: 2,
          sandboxRequiredSteps: 1,
        },
      })
      .mockRejectedValueOnce(new Error('Dry-run backend crashed'));

    const client = createMockClient({ dryRun });
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialMode: 'dry-run',
      authoringClient: client,
    });

    fireEvent.click(screen.getByTestId('run-dry-run-btn'));
    await waitFor(() => {
      const banner = screen.getByTestId('dry-run-summary-banner').textContent ?? '';
      expect(banner).toContain('Sandbox required: 1');
      expect(banner).toContain('Simulated: 2');
      expect(banner).toContain('Skipped: 1');
    });

    fireEvent.click(screen.getByTestId('run-dry-run-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('dry-run-summary-banner')).toBeNull();
      expect(screen.getByTestId('dry-run-error-banner').textContent).toContain('Dry-run backend crashed');
    });
  });

  it('36. clipboard rejection does not show copied state and displays error feedback', async () => {
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async () => {
          throw new Error('Permission denied');
        }),
      },
    });
    try {
      const client = createMockClient();
      const initialPins: Record<string, PinDataRecordWire> = {
        trigger: {
          pinId: 'pin-clip-1',
          tenantId: 't1',
          projectId: 'p1',
          workflowId: 'release-pipeline',
          nodeKey: 'trigger',
          ownerId: 'u1',
          sourceKind: 'delivery',
          sourceId: 'd1',
          scope: 'private',
          ttl: '24h',
          payload: { repo: { name: 'core' } },
          redactedFieldCount: 0,
          truncated: false,
          byteLength: 24,
          maxDepth: 2,
          createdAt: '2026-12-26T00:00:00.000Z',
          expiresAt: '2026-12-27T00:00:00.000Z',
        },
      };

      renderStudio({
        workflowId: 'release-pipeline',
        initialYaml: DIAMOND_DAG_YAML,
        initialPins,
        authoringClient: client,
      });

      fireEvent.click(screen.getByTestId('trigger-node'));
      fireEvent.click(screen.getByTestId('inspector-tab-pin'));
      fireEvent.click(screen.getByTestId('pin-chip-repo.name'));

      await waitFor(() => {
        expect(screen.getByTestId('pin-copy-error').textContent).toContain('Could not copy');
      });
    } finally {
      if (origClipboard) {
        Object.defineProperty(navigator, 'clipboard', origClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it('37. slow (>2s) getRunDetail response is not starved, failed terminal fetch is retryable, and skipped runs stop polling immediately', { timeout: 15000 }, async () => {
    vi.useFakeTimers();
    try {
      const flushMicrotasks = async () => {
        await act(async () => {
          for (let i = 0; i < 10; i += 1) {
            await Promise.resolve();
          }
        });
      };

      let resolveSlow!: (v: {
        run: {
          id: string;
          name: string;
          status: string;
          jobs: Array<{
            id: string;
            jobName: string;
            status: string;
            steps: Array<{ id: string; name: string; status: string; durationMs: number }>;
          }>;
        };
      }) => void;

      const getRunDetail = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSlow = resolve;
            }),
        )
        .mockResolvedValueOnce({
          run: {
            id: 'run-slow-1',
            name: 'release-pipeline',
            status: 'skipped',
            jobs: [
              {
                id: 'run-slow-1:prepare',
                jobName: 'prepare',
                status: 'skipped',
                steps: [
                  {
                    id: 'run-slow-1:prepare:checkout',
                    name: 'Checkout source',
                    status: 'skipped',
                    durationMs: 0,
                  },
                ],
              },
            ],
          },
        });

      const listWorkflowRuns = vi.fn(async () => ({
        runs: [{ id: 'run-slow-1', name: 'release-pipeline', status: 'running' }],
      }));

      const client = createMockClient({ listWorkflowRuns, getRunDetail });
      renderStudio({
        workflowId: 'release-pipeline',
        initialYaml: DIAMOND_DAG_YAML,
        initialMode: 'live-run',
        authoringClient: client,
      });

      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(1);

      // Even after 5 seconds while request 1 is still in flight, no overlapping request fires!
      await vi.advanceTimersByTimeAsync(5000);
      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(1);

      // Resolve slow running response — it MUST be accepted, not discarded!
      resolveSlow({
        run: {
          id: 'run-slow-1',
          name: 'release-pipeline',
          status: 'running',
          jobs: [
            {
              id: 'run-slow-1:prepare',
              jobName: 'prepare',
              status: 'running',
              steps: [
                {
                  id: 'run-slow-1:prepare:checkout',
                  name: 'Checkout source',
                  status: 'running',
                  durationMs: 3210,
                },
              ],
            },
          ],
        },
      });
      await flushMicrotasks();
      expect(screen.getByTestId('step-status-step:prepare:checkout').textContent).toContain('3210ms');

      // Next poll fires 2s after settlement and returns terminal `skipped`
      await vi.advanceTimersByTimeAsync(2000);
      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('live-run-select').textContent).toContain('Skipped');

      // Polling stops immediately on `skipped`
      await vi.advanceTimersByTimeAsync(6000);
      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(2);

      // Now verify failed terminal fetch is NOT cache-poisoned and can be retried
      cleanup();
      const termDetail = vi
        .fn()
        .mockRejectedValueOnce(new Error('Transient 503'))
        .mockResolvedValueOnce({
          run: {
            id: 'run-term-1',
            name: 'release-pipeline',
            status: 'skipped',
            jobs: [
              {
                id: 'run-term-1:prepare',
                jobName: 'prepare',
                status: 'skipped',
                steps: [
                  {
                    id: 'run-term-1:prepare:checkout',
                    name: 'Checkout source',
                    status: 'skipped',
                    durationMs: 42,
                  },
                ],
              },
            ],
          },
        });
      const termClient = createMockClient({
        listWorkflowRuns: vi.fn(async () => ({
          runs: [{ id: 'run-term-1', name: 'release-pipeline', status: 'skipped' }],
        })),
        getRunDetail: termDetail,
      });

      renderStudio({
        workflowId: 'release-pipeline',
        initialYaml: DIAMOND_DAG_YAML,
        initialMode: 'live-run',
        authoringClient: termClient,
      });

      await flushMicrotasks();
      expect(termDetail).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('run-detail-error-banner').textContent).toContain('Transient 503');

      // Retry succeeds and clears the error banner
      fireEvent.click(screen.getByTestId('retry-run-detail-btn'));
      await flushMicrotasks();
      expect(termDetail).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('run-detail-error-banner')).toBeNull();
      expect(screen.getByTestId('step-status-step:prepare:checkout').textContent).toContain('42ms');
    } finally {
      vi.useRealTimers();
    }
  });

  it('38. late startWorkflowRun completion is discarded after workflow switch and AbortSignal is forwarded', { timeout: 15000 }, async () => {
    let resolveStart!: (v: { runId: string; status: string }) => void;
    const startWorkflowRun = vi.fn(
      () =>
        new Promise<{ runId: string; status: string }>((resolve) => {
          resolveStart = resolve;
        }),
    );
    const listWorkflowRuns = vi.fn<WorkflowAuthoringClient['listWorkflowRuns']>(async () => ({
      runs: [],
    }));
    const getRunDetail = vi.fn(async (runId: string) => ({
      run: { id: runId, name: 'release-pipeline', status: 'success', jobs: [] },
    }));

    const client = createMockClient({ startWorkflowRun, listWorkflowRuns, getRunDetail });
    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-alpha']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-alpha"
          initialYaml={DIAMOND_DAG_YAML}
          initialMode="live-run"
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(listWorkflowRuns).toHaveBeenCalledTimes(1));
    expect(listWorkflowRuns.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);

    fireEvent.click(screen.getByTestId('header-run-live-btn'));
    expect(startWorkflowRun).toHaveBeenCalledWith('wf-alpha');

    // Switch workflow while startWorkflowRun is still pending
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-beta']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-beta"
          initialYaml={DIAMOND_DAG_YAML}
          initialMode="live-run"
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(listWorkflowRuns).toHaveBeenCalledWith('wf-beta', 20, expect.anything()));
    const callsBeforeResolve = listWorkflowRuns.mock.calls.length;

    // Resolve stale startWorkflowRun from wf-alpha
    resolveStart({ runId: 'stale-started-run', status: 'queued' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listWorkflowRuns).toHaveBeenCalledTimes(callsBeforeResolve);
    expect(getRunDetail).not.toHaveBeenCalledWith('stale-started-run', expect.anything());
  });

  it('39. authoring-client relies on studioFetch envelope decoding and preserves non-envelope data keys', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: { nested: 'value' },
          runs: [{ id: 'run-flat-1', name: 'pipe', status: 'success' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = createWorkflowAuthoringClient({
      projectId: 'proj-env',
      fetchImpl: fetchMock as typeof fetch,
    });

    const result = await client.listWorkflowRuns('pipe');
    expect(result.runs).toEqual([{ id: 'run-flat-1', name: 'pipe', status: 'success' }]);
    expect(result).toHaveProperty('data', { nested: 'value' });
  });

  it('40. buildWorkflowGraphEdges emits exact step sourceHandle/targetHandle for gate and multi-consumer data edges and renders matching DOM handles', () => {
    const multiEdgeYaml = `name: multi-handles
version: 1.0.0
on:
  manual: true
jobs:
  prep:
    runsOn: sandbox
    outputs:
      sha:
        source: \${{ steps.gen.outputs.stdout }}
    steps:
      - id: gen
        name: Gen
        uses: builtin:shell
        with:
          command: echo sha
  work:
    needs: [prep]
    runsOn: sandbox
    steps:
      - id: step_a
        name: Step A
        uses: builtin:shell
        with:
          command: echo "\${{ jobs.prep.outputs.sha }}"
      - id: step_b
        name: Step B
        uses: builtin:shell
        with:
          command: echo "\${{ jobs.prep.outputs.sha }}"
      - id: gate_1
        name: Gate
        uses: builtin:gate
        with:
          decision: \${{ steps.step_a.outputs.status }}
          routes:
            retry:
              restartFrom: step_a
            bypass:
              skipTo: step_b
`;
    const analysis = analyzeWorkflowSourceClient(multiEdgeYaml, 'multi-handles');
    expect(analysis.spec).not.toBeNull();
    const projection = projectWorkflowGraphClient(
      analysis.spec!,
      'multi-handles',
      analysis.nodeLineRanges,
    );

    const edges = buildWorkflowGraphEdges({
      projection,
      mode: 'edit',
      layers: {
        controlFlow: true,
        dataFlow: true,
        artifacts: false,
        trustBoundaries: true,
        heatmap: false,
      },
      selectedNodeId: 'job:work',
      hoveredNodeId: null,
      isReadOnly: false,
      animatePulse: false,
      disconnectLabel: 'Disconnect',
    });

    const restartEdge = edges.find((e) => e.variant === 'loop');
    expect(restartEdge).toMatchObject({
      source: 'job:work',
      target: 'job:work',
      sourceHandle: 'step-out:gate_1',
      targetHandle: 'step-in:step_a',
    });

    const skipEdge = edges.find((e) => e.variant === 'skip');
    expect(skipEdge).toMatchObject({
      source: 'job:work',
      target: 'job:work',
      sourceHandle: 'step-out:gate_1',
      targetHandle: 'step-in:step_b',
    });

    const dataEdges = edges.filter((e) => e.variant === 'data');
    expect(dataEdges).toHaveLength(2);
    expect(dataEdges.map((e) => e.targetHandle).sort()).toEqual([
      'step-in:step_a',
      'step-in:step_b',
    ]);

    renderStudio({
      workflowId: 'multi-handles',
      initialYaml: multiEdgeYaml,
      authoringClient: createMockClient(),
    });
    const workNode = screen.getByTestId('job-node-job:work');
    expect(workNode.querySelector('[data-handleid="step-in:step_a"]')).toBeTruthy();
    expect(workNode.querySelector('[data-handleid="step-in:step_b"]')).toBeTruthy();
    expect(workNode.querySelector('[data-handleid="step-out:gate_1"]')).toBeTruthy();
  });

  it('41. workflow switch clears associations/dry-run/pins, surfaces trigger load failure, and discards late dry-run and pin completions', async () => {
    let resolveDryRun!: (v: Awaited<ReturnType<WorkflowAuthoringClient['dryRun']>>) => void;
    let resolvePinSave!: (v: Awaited<ReturnType<WorkflowAuthoringClient['putPin']>>) => void;
    let resolveGetPinsWf1!: (v: Awaited<ReturnType<WorkflowAuthoringClient['getPins']>>) => void;

    const dryRun = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<WorkflowAuthoringClient['dryRun']>>>((resolve) => {
          resolveDryRun = resolve;
        }),
    );
    const putPin = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<WorkflowAuthoringClient['putPin']>>>((resolve) => {
          resolvePinSave = resolve;
        }),
    );
    const getPins = vi.fn((wfId: string) => {
      if (wfId === 'wf-one') {
        return new Promise<Awaited<ReturnType<WorkflowAuthoringClient['getPins']>>>((resolve) => {
          resolveGetPinsWf1 = resolve;
        });
      }
      return Promise.resolve({ ok: true as const, workflowId: wfId, pins: [] });
    });

    const client = createMockClient({
      dryRun,
      putPin,
      getPins,
      listProjectTriggers: vi.fn(async () => {
        throw new Error('Triggers endpoint down');
      }),
    });

    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-one']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-one"
          initialYaml={DIAMOND_DAG_YAML}
          initialMode="dry-run"
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    // Start dry-run and pin save on wf-one
    fireEvent.click(screen.getByTestId('run-dry-run-btn'));
    fireEvent.click(screen.getByTestId('trigger-node'));
    await waitFor(() => {
      expect(screen.getByTestId('trigger-associations-error').textContent).toContain(
        'Triggers endpoint down',
      );
    });
    fireEvent.click(screen.getByTestId('inspector-tab-pin'));
    fireEvent.change(screen.getByTestId('pin-json-textarea'), {
      target: { value: '{"stale": true}' },
    });
    fireEvent.click(screen.getByTestId('pin-save-btn'));

    // Switch to wf-two BEFORE dry-run, getPins, and putPin settle
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-two']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-two"
          initialYaml={DIAMOND_DAG_YAML}
          initialMode="dry-run"
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    resolveDryRun({
      ok: true,
      workflowId: 'wf-one',
      documentHash: 'h1',
      persistedRuns: 0,
      sideEffectsExecuted: 0,
      validationIssues: [],
      derivedPermissions: EMPTY_PERMISSIONS,
      jobs: [],
      steps: [
        {
          nodeId: 'step:prepare:checkout',
          jobKey: 'prepare',
          stepKey: 'checkout',
          index: 0,
          name: 'Checkout source',
          conditionResult: 'true',
          outcome: 'run',
          classification: 'simulated',
          status: 'simulated',
          reason: 'stale',
          unresolvedInputs: [],
        },
      ],
      summary: {
        totalJobs: 1,
        totalSteps: 1,
        unknownSteps: 0,
        skippedSteps: 0,
        simulatedSteps: 1,
        sandboxRequiredSteps: 0,
      },
    });
    resolveGetPinsWf1({
      ok: true,
      workflowId: 'wf-one',
      pins: [
        {
          pinId: 'pin-stale-load',
          tenantId: 't1',
          projectId: 'p1',
          workflowId: 'wf-one',
          nodeKey: 'trigger',
          ownerId: 'u1',
          sourceKind: 'delivery',
          sourceId: 's1',
          scope: 'private',
          ttl: '24h',
          payload: { fromStaleLoad: true },
          redactedFieldCount: 0,
          truncated: false,
          byteLength: 22,
          maxDepth: 1,
          createdAt: '2026-12-26T00:00:00.000Z',
          expiresAt: '2026-12-27T00:00:00.000Z',
        },
      ],
    });
    resolvePinSave({
      ok: true,
      pin: {
        pinId: 'pin-stale-save',
        tenantId: 't1',
        projectId: 'p1',
        workflowId: 'wf-one',
        nodeKey: 'trigger',
        ownerId: 'u1',
        sourceKind: 'delivery',
        sourceId: 's1',
        scope: 'private',
        ttl: '24h',
        payload: { stale: true },
        redactedFieldCount: 0,
        truncated: false,
        byteLength: 14,
        maxDepth: 1,
        createdAt: '2026-12-26T00:00:00.000Z',
        expiresAt: '2026-12-27T00:00:00.000Z',
      },
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByTestId('dry-run-summary-banner')).toBeNull();
    fireEvent.click(screen.getByTestId('trigger-node'));
    fireEvent.click(screen.getByTestId('inspector-tab-pin'));
    expect((screen.getByTestId('pin-json-textarea') as HTMLTextAreaElement).value).toBe('{}');
  });

  it('42. preserves wait-event metadata through deriveEffectiveRunStatus in live-run detail', async () => {
    const client = createMockClient({
      listWorkflowRuns: vi.fn(async () => ({
        runs: [{ id: 'run-wait-1', name: 'release-pipeline', status: 'running' }],
      })),
      getRunDetail: vi.fn(async () => ({
        run: {
          id: 'run-wait-1',
          name: 'release-pipeline',
          status: 'running',
          jobs: [
            {
              id: 'run-wait-1:test',
              jobName: 'test',
              status: 'waiting_child',
              metadata: { waitReason: 'wait-event' },
              steps: [
                {
                  id: 'run-wait-1:test:wait-ci',
                  name: 'Wait for CI event',
                  status: 'waiting_child',
                  metadata: { waitReason: 'wait-event' },
                },
              ],
            },
          ],
        },
      })),
    });

    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialMode: 'live-run',
      authoringClient: client,
    });

    await waitFor(() => {
      expect(screen.getByTestId('live-run-select').textContent).toContain('Waiting for event');
      expect(screen.getByTestId('step-status-step:test:wait-ci').textContent).toContain(
        'Waiting for event',
      );
    });
  });

  it('43. mobile Outline opens, closes, and mutually excludes mobile Inspector', async () => {
    const origMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('max-width: 767.98px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      renderStudio({
        workflowId: 'release-pipeline',
        initialYaml: DIAMOND_DAG_YAML,
        authoringClient: createMockClient(),
      });

      const outline = screen.getByTestId('structured-outline');
      const inspector = screen.getByTestId('node-inspector');
      expect(outline.getAttribute('data-mobile-open')).toBe('false');
      expect(inspector.getAttribute('data-mobile-open')).toBe('false');

      fireEvent.click(screen.getByTestId('toggle-outline-btn'));
      expect(outline.getAttribute('data-mobile-open')).toBe('true');
      expect(inspector.getAttribute('data-mobile-open')).toBe('false');

      fireEvent.click(screen.getByTestId('toggle-inspector-btn'));
      expect(outline.getAttribute('data-mobile-open')).toBe('false');
      expect(inspector.getAttribute('data-mobile-open')).toBe('true');

      fireEvent.click(screen.getByTestId('toggle-outline-btn'));
      expect(outline.getAttribute('data-mobile-open')).toBe('true');
      expect(inspector.getAttribute('data-mobile-open')).toBe('false');

      fireEvent.click(screen.getByTestId('structured-outline-close-btn'));
      expect(outline.getAttribute('data-mobile-open')).toBe('false');
    } finally {
      restoreDescriptor(window, 'matchMedia', origMatchMedia);
    }
  });

  it('44. mounts job-in/job-out handles before step anchors on outer borders and routes job edges explicitly', () => {
    const artifactYaml = `name: routing-check
version: 1.0.0
on:
  manual: true
jobs:
  build:
    runsOn: sandbox
    artifacts:
      produce: [bundle]
    steps:
      - id: compile
        name: Compile
        uses: builtin:shell
        with:
          command: echo build
  deploy:
    needs: [build]
    runsOn: sandbox
    artifacts:
      consume: [bundle]
    steps:
      - id: push
        name: Push
        uses: builtin:shell
        with:
          command: echo deploy
`;
    const analysis = analyzeWorkflowSourceClient(artifactYaml, 'routing-check');
    expect(analysis.spec).not.toBeNull();
    const projection = projectWorkflowGraphClient(
      analysis.spec!,
      'routing-check',
      analysis.nodeLineRanges,
    );

    const edges = buildWorkflowGraphEdges({
      projection,
      mode: 'edit',
      layers: {
        controlFlow: true,
        dataFlow: false,
        artifacts: true,
        trustBoundaries: true,
        heatmap: false,
      },
      selectedNodeId: null,
      hoveredNodeId: null,
      isReadOnly: false,
      animatePulse: false,
      disconnectLabel: 'Disconnect',
    });

    expect(edges.find((e) => e.variant === 'trigger')).toMatchObject({
      source: 'trigger',
      target: 'job:build',
      targetHandle: 'job-in',
    });
    expect(edges.find((e) => e.variant === 'primary')).toMatchObject({
      source: 'job:build',
      target: 'job:deploy',
      sourceHandle: 'job-out',
      targetHandle: 'job-in',
    });
    expect(edges.find((e) => e.variant === 'artifact')).toMatchObject({
      source: 'job:build',
      target: 'job:deploy',
      sourceHandle: 'job-out',
      targetHandle: 'job-in',
    });

    renderStudio({
      workflowId: 'routing-check',
      initialYaml: artifactYaml,
      authoringClient: createMockClient(),
    });

    const buildNode = screen.getByTestId('job-node-job:build');
    const handles = Array.from(buildNode.querySelectorAll('[data-handleid]'));
    const handleIds = handles.map((el) => el.getAttribute('data-handleid'));
    expect(handleIds.slice(0, 2)).toEqual(['job-in', 'job-out']);
    expect(handleIds.slice(2)).toEqual(['step-in:compile', 'step-out:compile']);

    const stepInWrapper = buildNode.querySelector('[data-handleid="step-in:compile"]')?.parentElement as HTMLElement;
    const stepOutWrapper = buildNode.querySelector('[data-handleid="step-out:compile"]')?.parentElement as HTMLElement;
    const stepMeta = projection.steps.find((s) => s.stepKey === 'compile')!;
    const expectedTop = `${stepMeta.relativeY + stepMeta.height / 2}px`;

    expect(stepInWrapper.style.left).toBe('0px');
    expect(stepInWrapper.style.top).toBe(expectedTop);
    expect(stepInWrapper.style.opacity).toBe('0');
    expect(stepInWrapper.style.pointerEvents).toBe('none');

    expect(stepOutWrapper.style.right).toBe('0px');
    expect(stepOutWrapper.style.top).toBe(expectedTop);
    expect(stepOutWrapper.style.opacity).toBe('0');
    expect(stepOutWrapper.style.pointerEvents).toBe('none');
  });

  it('45. switching project with same workflowId clears previous project YAML and blocks saves/dry-runs until loaded', async () => {
    const projectAYaml = `name: project-a-release
version: 1.0.0
on:
  manual: true
jobs:
  alpha:
    runsOn: sandbox
    steps:
      - id: s1
        name: Alpha Step
        uses: builtin:shell
        with:
          command: echo alpha
`;
    const savePlanB = vi.fn(async () => {
      throw new Error('must not be called while project-b is unloaded');
    });
    const dryRunB = vi.fn(async () => {
      throw new Error('must not be called while project-b is unloaded');
    });
    const patchPreviewB = vi.fn(async () => {
      throw new Error('must not be called while project-b is unloaded');
    });

    const clientA = createMockClient({
      getSource: vi.fn(async () => ({
        ok: true as const,
        workflowId: 'release',
        filePath: '.kb/workflows/release.yaml',
        rawYaml: projectAYaml,
        documentHash: 'hash-a',
        parseStatus: 'valid' as const,
        syntaxErrors: [],
        unsupportedConstructs: [],
        validationIssues: [],
        graphProjection: null,
        derivedPermissions: EMPTY_PERMISSIONS,
      })),
    });

    let rejectProjectB!: (err: Error) => void;
    const clientB = createMockClient({
      getSource: vi.fn(
        () =>
          new Promise<Awaited<ReturnType<WorkflowAuthoringClient['getSource']>>>(
            (_, reject) => {
              rejectProjectB = reject;
            },
          ),
      ),
      savePlan: savePlanB,
      dryRun: dryRunB,
      patchPreview: patchPreviewB,
    });

    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/release']}>
        <WorkflowStudioPage
          locale="en"
          projectId="project-a"
          workflowId="release"
          authoringClient={clientA}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('job-node-job:alpha')).toBeTruthy();
    });

    // Switch to project-b with the exact same workflowId ("release")
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/release']}>
        <WorkflowStudioPage
          locale="en"
          projectId="project-b"
          workflowId="release"
          authoringClient={clientB}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('job-node-job:alpha')).toBeNull();
      expect(screen.getByTestId('workflow-canvas-empty')).toBeTruthy();
    });

    // Attempt to open save drawer or add step while B source is still loading
    fireEvent.click(screen.getByTestId('open-save-drawer-btn'));
    expect(screen.queryByTestId('confirm-save-btn')).toBeNull();
    expect(savePlanB).not.toHaveBeenCalled();
    expect(dryRunB).not.toHaveBeenCalled();
    expect(patchPreviewB).not.toHaveBeenCalled();

    // Fail project-b load; project-a YAML must remain quarantined/cleared
    rejectProjectB(new Error('Project B source unavailable'));
    await waitFor(() => {
      expect(screen.getByTestId('source-load-error-banner').textContent).toContain(
        'Project B source unavailable',
      );
    });
    expect(screen.queryByTestId('job-node-job:alpha')).toBeNull();
    expect(savePlanB).not.toHaveBeenCalled();
  });

  it('46. SAVE_COMMITTED preserves changeCount on concurrent edit, and discards late savePlan/testStep after switch', async () => {
    const initial = createInitialStudioState('wf-save', DIAMOND_DAG_YAML);
    const edited1 = DIAMOND_DAG_YAML.replace('Checkout source', 'Checkout v1');
    const edited2 = DIAMOND_DAG_YAML.replace('Checkout source', 'Checkout v2');

    let state = studioReducer(initial, { type: 'APPLY_DRAFT_YAML', rawYaml: edited1 });
    expect(state.changeCount).toBe(1);
    // Simulate user editing further while save of edited1 is in flight
    state = studioReducer(state, { type: 'APPLY_DRAFT_YAML', rawYaml: edited2 });
    expect(state.changeCount).toBe(2);

    const committedPlan = {
      planId: 'plan-1',
      projectId: 'proj-1',
      workflowKey: 'wf-save',
      baseDocumentHash: 'h1',
      targetDocumentHash: 'h2',
      status: 'committed' as const,
      trustedRevision: 'rev-2',
      steps: [],
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };
    const afterCommit = studioReducer(state, {
      type: 'SAVE_COMMITTED',
      savedRawYaml: edited1,
      documentHash: 'h2',
      revision: 'rev-2',
      plan: committedPlan,
    });
    expect(afterCommit.savedRawYaml).toBe(edited1);
    expect(afterCommit.baseDocumentHash).toBe('h2');
    expect(afterCommit.documentHash).toBe(state.documentHash);
    expect(afterCommit.changeCount).toBeGreaterThan(0);

    // Matching draft clears changeCount to 0
    const afterExactCommit = studioReducer(
      studioReducer(initial, { type: 'APPLY_DRAFT_YAML', rawYaml: edited1 }),
      {
        type: 'SAVE_COMMITTED',
        savedRawYaml: edited1,
        documentHash: 'h2',
        revision: 'rev-2',
        plan: committedPlan,
      },
    );
    expect(afterExactCommit.changeCount).toBe(0);

    // Late savePlan and testStep after workflow switch must be discarded
    let resolveSave!: (v: Awaited<ReturnType<WorkflowAuthoringClient['savePlan']>>) => void;
    let resolveTestStep!: (v: Awaited<ReturnType<WorkflowAuthoringClient['testStep']>>) => void;
    const savePlan = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<WorkflowAuthoringClient['savePlan']>>>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const testStep = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<WorkflowAuthoringClient['testStep']>>>((resolve) => {
          resolveTestStep = resolve;
        }),
    );
    const client = createMockClient({ savePlan, testStep });

    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-one']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-one"
          initialYaml={DIAMOND_DAG_YAML}
          initialSplitYamlOpen
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    // Make a draft edit so Save is enabled
    fireEvent.change(screen.getByTestId('yaml-textarea'), {
      target: { value: DIAMOND_DAG_YAML.replace('version: 1.0.0', 'version: 1.0.1') },
    });

    // Start testStep on wf-one
    fireEvent.click(screen.getByTestId('step-node-step:prepare:checkout'));
    fireEvent.click(screen.getByTestId('inspector-tab-test'));
    fireEvent.click(screen.getByTestId('test-this-step-btn'));
    expect(testStep).toHaveBeenCalledTimes(1);

    // Start savePlan on wf-one
    fireEvent.click(screen.getByTestId('open-save-drawer-btn'));
    fireEvent.click(screen.getByTestId('confirm-save-btn'));
    expect(savePlan).toHaveBeenCalledTimes(1);

    // Switch to wf-two before either settles
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-two']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-two"
          initialYaml={DIAMOND_DAG_YAML}
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    resolveSave({
      ok: true,
      changed: true,
      documentHash: 'stale-hash',
      derivedPermissions: EMPTY_PERMISSIONS,
      graphProjection: null,
      plan: committedPlan,
    });
    resolveTestStep({
      ok: true,
      workflowId: 'wf-one',
      jobKey: 'prepare',
      stepIndex: 0,
      stepKey: 'checkout',
      nodeId: 'step:prepare:checkout',
      status: 'simulated',
      containment: 'simulated',
      executed: true,
      upstreamExecutedCount: 0,
      sideEffectsExecuted: 0,
      skippedUpstreamSteps: [],
      output: { stale: true },
      durationMs: 10,
      logs: [],
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId('step-node-step:prepare:checkout'));
    fireEvent.click(screen.getByTestId('inspector-tab-test'));
    expect(screen.queryByTestId('test-step-output')).toBeNull();
    expect(screen.queryByTestId('save-progress-section')).toBeNull();
  });

  it('47. malformed getRunDetail payload ({} / { run: null }) routes to retryable runDetailError instead of freezing', async () => {
    vi.useFakeTimers();
    const flushMicrotasks = async () => {
      await act(async () => {
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
      });
    };

    try {
      const getRunDetail = vi
        .fn()
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ run: null })
        .mockResolvedValueOnce({
          run: {
            id: 'run-malformed-1',
            name: 'release-pipeline',
            status: 'success',
            jobs: [],
          },
        });

      const client = createMockClient({
        listWorkflowRuns: vi.fn(async () => ({
          runs: [{ id: 'run-malformed-1', name: 'release-pipeline', status: 'running' }],
        })),
        getRunDetail,
      });

      renderStudio({
        workflowId: 'release-pipeline',
        initialYaml: DIAMOND_DAG_YAML,
        initialMode: 'live-run',
        authoringClient: client,
      });

      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('run-detail-error-banner').textContent).toContain('Malformed');

      // Polling MUST continue after malformed payload for an active run
      await vi.advanceTimersByTimeAsync(2000);
      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('run-detail-error-banner').textContent).toContain('Malformed');

      // Third attempt returns valid terminal run and clears error
      await vi.advanceTimersByTimeAsync(2000);
      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(3);
      expect(screen.queryByTestId('run-detail-error-banner')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('48. startWorkflowRun A -> B -> A race discards stale A1 start without overwriting A2', { timeout: 15000 }, async () => {
    const startResolvers: Array<(v: { runId: string; status: string }) => void> = [];
    const startWorkflowRun = vi.fn(
      () =>
        new Promise<{ runId: string; status: string }>((resolve) => {
          startResolvers.push(resolve);
        }),
    );
    const listWorkflowRuns = vi.fn<WorkflowAuthoringClient['listWorkflowRuns']>(async () => ({
      runs: [],
    }));
    const getRunDetail = vi.fn(async (runId: string) => ({
      run: { id: runId, name: 'release-pipeline', status: 'success', jobs: [] },
    }));

    const client = createMockClient({ startWorkflowRun, listWorkflowRuns, getRunDetail });
    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-a']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-a"
          initialYaml={DIAMOND_DAG_YAML}
          initialMode="live-run"
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(listWorkflowRuns).toHaveBeenCalledTimes(1));
    // Start A1
    fireEvent.click(screen.getByTestId('header-run-live-btn'));
    expect(startWorkflowRun).toHaveBeenCalledTimes(1);

    // Switch A -> B -> A
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-b']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-b"
          initialYaml={DIAMOND_DAG_YAML}
          initialMode="live-run"
          authoringClient={client}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(listWorkflowRuns).toHaveBeenCalledWith('wf-b', 20, expect.anything()));

    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-a']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-a"
          initialYaml={DIAMOND_DAG_YAML}
          initialMode="live-run"
          authoringClient={client}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(listWorkflowRuns).toHaveBeenCalledTimes(3));

    // Start A2 while A1 is still in flight
    fireEvent.click(screen.getByTestId('header-run-live-btn'));
    expect(startWorkflowRun).toHaveBeenCalledTimes(2);
    const listCallsBeforeStaleResolve = listWorkflowRuns.mock.calls.length;

    // Resolve stale A1 — MUST be discarded and leave A2 starting button disabled
    startResolvers[0]!({ runId: 'run-stale-a1', status: 'queued' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listWorkflowRuns).toHaveBeenCalledTimes(listCallsBeforeStaleResolve);
    expect(getRunDetail).not.toHaveBeenCalledWith('run-stale-a1', expect.anything());
    expect((screen.getByTestId('header-run-live-btn') as HTMLButtonElement).disabled).toBe(true);

    // Resolve A2 — accepted normally
    startResolvers[1]!({ runId: 'run-fresh-a2', status: 'queued' });
    await waitFor(() => {
      expect(getRunDetail).toHaveBeenCalledWith('run-fresh-a2', expect.anything());
    });
  });

  it('49. authoring-client validates nonempty runId on dispatch responses and preserves extra fields', async () => {
    const emptyRunFetch = vi.fn(async () => {
      return new Response(JSON.stringify({ runId: '   ', status: 'queued' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const badClient = createWorkflowAuthoringClient({
      projectId: 'proj-val',
      fetchImpl: emptyRunFetch as typeof fetch,
    });

    await expect(badClient.startWorkflowRun('wf-1')).rejects.toMatchObject({
      name: 'AuthoringApiError',
      code: 'WIRE_CONTRACT_MISMATCH',
    });
    await expect(badClient.rerunRun('run-1')).rejects.toMatchObject({
      name: 'AuthoringApiError',
      code: 'WIRE_CONTRACT_MISMATCH',
    });
    await expect(badClient.restartRun('run-1')).rejects.toMatchObject({
      name: 'AuthoringApiError',
      code: 'WIRE_CONTRACT_MISMATCH',
    });

    const okFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ runId: 'run-ok-1', status: 'queued', extraField: 'preserved' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const okClient = createWorkflowAuthoringClient({
      projectId: 'proj-val',
      fetchImpl: okFetch as typeof fetch,
    });
    const res = await okClient.startWorkflowRun('wf-1');
    expect(res.runId).toBe('run-ok-1');
    expect(res).toHaveProperty('extraField', 'preserved');
  });

  it('50. keeps canonical executionStatus separate from displayStatus and rejects unknown run status', async () => {
    vi.useFakeTimers();
    const flushMicrotasks = async () => {
      await act(async () => {
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
      });
    };

    try {
      const getRunDetail = vi
        .fn()
        .mockResolvedValueOnce({
          run: {
            id: 'run-exec-1',
            name: 'release-pipeline',
            status: 'running',
            jobs: [
              {
                id: 'run-exec-1:test',
                jobName: 'test',
                status: 'waiting_child',
                metadata: { waitReason: 'wait-event' },
                steps: [
                  {
                    id: 'run-exec-1:test:wait-ci',
                    name: 'Wait for CI event',
                    status: 'waiting_child',
                    metadata: { waitReason: 'wait-event' },
                  },
                ],
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          run: {
            id: 'run-exec-1',
            name: 'release-pipeline',
            status: 'mystery_state',
            jobs: [],
          },
        });

      const client = createMockClient({
        listWorkflowRuns: vi.fn(async () => ({
          runs: [{ id: 'run-exec-1', name: 'release-pipeline', status: 'running' }],
        })),
        getRunDetail,
      });

      renderStudio({
        workflowId: 'release-pipeline',
        initialYaml: DIAMOND_DAG_YAML,
        initialMode: 'live-run',
        authoringClient: client,
      });

      await flushMicrotasks();
      expect(screen.getByTestId('live-run-select').textContent).toContain('Waiting for event');

      // Polling continues based on executionStatus === 'running'
      await vi.advanceTimersByTimeAsync(2000);
      await flushMicrotasks();
      expect(getRunDetail).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('run-detail-error-banner').textContent).toContain(
        'Invalid workflow run status',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('51. reconciles concurrent initial getPins per node and prevents A -> B -> A pin sequence collision', async () => {
    const makePin = (wfId: string, nodeKey: string, payload: Record<string, unknown>): PinDataRecordWire => ({
      pinId: `pin-${wfId}-${nodeKey}`,
      tenantId: 't1',
      projectId: 'p1',
      workflowId: wfId,
      nodeKey,
      ownerId: 'u1',
      sourceKind: nodeKey === 'trigger' ? 'delivery' : 'step_output',
      sourceId: 's1',
      scope: 'private',
      ttl: '24h',
      payload,
      redactedFieldCount: 0,
      truncated: false,
      byteLength: JSON.stringify(payload).length,
      maxDepth: 1,
      createdAt: '2026-12-26T00:00:00.000Z',
      expiresAt: '2026-12-27T00:00:00.000Z',
    });

    let resolveInitialPinsA!: (v: Awaited<ReturnType<WorkflowAuthoringClient['getPins']>>) => void;
    const putResolvers: Array<(v: Awaited<ReturnType<WorkflowAuthoringClient['putPin']>>) => void> = [];

    const getPins = vi.fn((wfId: string) => {
      if (wfId === 'wf-a' && !resolveInitialPinsA) {
        return new Promise<Awaited<ReturnType<WorkflowAuthoringClient['getPins']>>>((resolve) => {
          resolveInitialPinsA = resolve;
        });
      }
      return Promise.resolve({ ok: true as const, workflowId: wfId, pins: [] });
    });

    const putPin = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<WorkflowAuthoringClient['putPin']>>>((resolve) => {
          putResolvers.push(resolve);
        }),
    );

    const client = createMockClient({ getPins, putPin });
    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-a']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-a"
          initialYaml={DIAMOND_DAG_YAML}
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    // Save pin on `trigger` while initial getPins() for wf-a is still in flight
    fireEvent.click(screen.getByTestId('trigger-node'));
    fireEvent.click(screen.getByTestId('inspector-tab-pin'));
    fireEvent.change(screen.getByTestId('pin-json-textarea'), {
      target: { value: '{"local": true}' },
    });
    fireEvent.click(screen.getByTestId('pin-save-btn'));
    expect(putPin).toHaveBeenCalledTimes(1);

    // Resolve local trigger save first
    putResolvers[0]!({ ok: true, pin: makePin('wf-a', 'trigger', { local: true }) });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Now initial getPins() resolves with stale trigger + untouched checkout step pin
    resolveInitialPinsA({
      ok: true,
      workflowId: 'wf-a',
      pins: [
        makePin('wf-a', 'trigger', { staleFromLoad: true }),
        makePin('wf-a', 'step:prepare:checkout', { loadedStep: true }),
      ],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Mutated node keeps its local save
    expect((screen.getByTestId('pin-json-textarea') as HTMLTextAreaElement).value).toContain(
      '"local": true',
    );
    // Untouched node received the initial loaded pin
    fireEvent.click(screen.getByTestId('step-node-step:prepare:checkout'));
    fireEvent.click(screen.getByTestId('inspector-tab-pin'));
    expect((screen.getByTestId('pin-json-textarea') as HTMLTextAreaElement).value).toContain(
      '"loadedStep": true',
    );

    // Now test A -> B -> A pin sequence collision
    fireEvent.click(screen.getByTestId('trigger-node'));
    fireEvent.click(screen.getByTestId('inspector-tab-pin'));
    fireEvent.change(screen.getByTestId('pin-json-textarea'), {
      target: { value: '{"staleA1": true}' },
    });
    fireEvent.click(screen.getByTestId('pin-save-btn'));
    expect(putPin).toHaveBeenCalledTimes(2);

    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-b']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-b"
          initialYaml={DIAMOND_DAG_YAML}
          authoringClient={client}
        />
      </MemoryRouter>,
    );
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-a']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-a"
          initialYaml={DIAMOND_DAG_YAML}
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    // Resolve stale A1 putPin after returning to A — must be discarded!
    putResolvers[1]!({ ok: true, pin: makePin('wf-a', 'trigger', { staleA1: true }) });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId('trigger-node'));
    fireEvent.click(screen.getByTestId('inspector-tab-pin'));
    expect((screen.getByTestId('pin-json-textarea') as HTMLTextAreaElement).value).toBe('{}');
  });

  it('52. saving an existing workflow A, switching to B, and returning to A still reloads A source (NEW V4 P1.1)', { timeout: 15000 }, async () => {
    const getSource = vi.fn(async (wfId: string) => ({
      ok: true as const,
      workflowId: wfId,
      filePath: `.kb/workflows/${wfId}.yaml`,
      rawYaml: DIAMOND_DAG_YAML,
      documentHash: `hash-${wfId}`,
      parseStatus: 'valid' as const,
      syntaxErrors: [],
      unsupportedConstructs: [],
      validationIssues: [],
      graphProjection: null,
      derivedPermissions: EMPTY_PERMISSIONS,
    }));
    const savePlan = vi.fn(async (wfId: string) => ({
      ok: true as const,
      changed: true,
      documentHash: 'hash-saved-a',
      derivedPermissions: EMPTY_PERMISSIONS,
      graphProjection: null,
      plan: {
        planId: 'plan-a',
        projectId: 'proj-1',
        workflowKey: wfId,
        baseDocumentHash: 'hash-base',
        targetDocumentHash: 'hash-saved-a',
        status: 'committed' as const,
        trustedRevision: 'rev-a2',
        steps: [],
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    }));
    const client = createMockClient({ getSource, savePlan });

    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-a']}>
        <WorkflowStudioPage locale="en" workflowId="wf-a" authoringClient={client} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(getSource).toHaveBeenCalledWith('wf-a'));
    expect(getSource).toHaveBeenCalledTimes(1);

    // Edit and save existing workflow A
    fireEvent.click(screen.getByTestId('toggle-yaml-btn'));
    fireEvent.change(screen.getByTestId('yaml-textarea'), {
      target: { value: `${DIAMOND_DAG_YAML}\n# edited\n` },
    });
    fireEvent.click(screen.getByTestId('open-save-drawer-btn'));
    fireEvent.click(screen.getByTestId('confirm-save-btn'));
    await waitFor(() => expect(savePlan).toHaveBeenCalledTimes(1));

    // Switch to B and return to A — getSource('wf-a') MUST run again!
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-b']}>
        <WorkflowStudioPage locale="en" workflowId="wf-b" authoringClient={client} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(getSource).toHaveBeenCalledWith('wf-b'));
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-a']}>
        <WorkflowStudioPage locale="en" workflowId="wf-a" authoringClient={client} />
      </MemoryRouter>,
    );
    await waitFor(() => {
      const aCalls = getSource.mock.calls.filter(([id]) => id === 'wf-a');
      expect(aCalls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('53. malformed live-run job/step missing id routes to run-detail-error-banner instead of crashing (NEW V4 P1.2)', async () => {
    const getRunDetail: WorkflowAuthoringClient['getRunDetail'] = vi.fn(async () => ({
      ok: true,
      run: {
        id: 'run-bad-ids',
        name: 'diamond-release-pipeline',
        status: 'running',
        jobs: [
          {
            id: '',
            jobName: '',
            status: 'running',
            steps: [{ id: '', status: 'running' }],
          },
        ],
      },
    }));
    const client = createMockClient({
      listWorkflowRuns: vi.fn(async () => ({
        runs: [
          {
            id: 'run-bad-ids',
            name: 'diamond-release-pipeline',
            status: 'running',
            startedAt: '2026-12-26T00:00:00.000Z',
          },
        ],
      })),
      getRunDetail,
    });

    render(
      <MemoryRouter initialEntries={['/p/workflows/studio/diamond-release-pipeline']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="diamond-release-pipeline"
          initialYaml={DIAMOND_DAG_YAML}
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByText('Runs'));
    await waitFor(() => {
      expect(screen.getByTestId('run-detail-error-banner')).toBeTruthy();
    });
  });

  it('54. switching workflows during AI approval resets aiSubmitting and ignores stale conflict refresh (v6 P1.1 & P1.2)', async () => {
    let rejectApprovalA!: (err: unknown) => void;
    const proposalA: AiProposalWire = {
      proposalId: 'prop-a',
      projectId: 'proj-1',
      workflowKey: 'wf-a',
      sourceRevision: 'master',
      baseDocumentHash: 'hash-a',
      proposedBy: 'agent',
      revision: 1,
      proposalDigest: 'sha256:digest-a',
      status: 'pending',
      ops: [
        {
          opId: 'op-accepted',
          kind: 'add_step',
          targetNodeId: 'step:prepare:checkout',
          dependsOnOpIds: [],
          after: { uses: 'builtin:shell', command: 'echo ok' },
          summary: 'Add check step',
        },
      ],
      acceptedNodeIds: ['step:prepare:checkout'],
      rejectedNodeIds: [],
      tweaks: {},
      basePermissions: EMPTY_PERMISSIONS,
      derivedPermissions: EMPTY_PERMISSIONS,
      permissionDiff: makeEmptyPermissionDiff(),
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };
    const listAiProposals = vi.fn(async (wfId: string) => ({
      ok: true as const,
      workflowId: wfId,
      proposals: wfId === 'wf-a' ? [proposalA] : [],
    }));
    const approveAiProposal = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectApprovalA = reject;
        }),
    );
    const client = createMockClient({ listAiProposals, approveAiProposal });

    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-a']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-a"
          initialYaml={DIAMOND_DAG_YAML}
          initialAiProposals={[proposalA]}
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId('open-ai-review-btn'));
    fireEvent.click(screen.getByTestId('ai-approve-apply-btn'));
    await waitFor(() => expect(approveAiProposal).toHaveBeenCalledTimes(1));

    // Switch to wf-b while wf-a approval is still in-flight
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-b']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-b"
          initialYaml={DIAMOND_DAG_YAML}
          initialAiProposals={[]}
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    const callsBeforeReject = listAiProposals.mock.calls.filter(([id]) => id === 'wf-a').length;
    rejectApprovalA(
      new AuthoringApiError({ status: 409, code: 'PROPOSAL_CONFLICT', message: 'Stale conflict' }),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(listAiProposals.mock.calls.filter(([id]) => id === 'wf-a').length).toBe(callsBeforeReject);
    expect(screen.queryByTestId('ai-proposal-error')).toBeNull();
    expect(screen.queryByTestId('ai-proposal-count-badge')).toBeNull();
  });

  it('55. post-approval source refresh preserves concurrent YAML edits and undo history (v6 P1.3)', async () => {
    let resolveApprove!: (val: { ok: true; proposal: AiProposalWire }) => void;
    const proposal: AiProposalWire = {
      proposalId: 'prop-edit',
      projectId: 'proj-1',
      workflowKey: 'wf-edit',
      sourceRevision: 'master',
      baseDocumentHash: 'hash-initial-01',
      proposedBy: 'agent',
      revision: 1,
      proposalDigest: 'sha256:digest-edit',
      status: 'pending',
      ops: [
        {
          opId: 'op-accepted',
          kind: 'add_step',
          targetNodeId: 'step:prepare:checkout',
          dependsOnOpIds: [],
          after: { uses: 'builtin:shell', command: 'echo ok' },
          summary: 'Add check step',
        },
      ],
      acceptedNodeIds: ['step:prepare:checkout'],
      rejectedNodeIds: [],
      tweaks: {},
      basePermissions: EMPTY_PERMISSIONS,
      derivedPermissions: EMPTY_PERMISSIONS,
      permissionDiff: makeEmptyPermissionDiff(),
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };
    const approvedProposal: AiProposalWire = { ...proposal, status: 'approved', revision: 2 };
    const approveAiProposal = vi.fn(
      () =>
        new Promise<{ ok: true; proposal: AiProposalWire }>((resolve) => {
          resolveApprove = resolve;
        }),
    );
    const getSource = vi.fn(async (id: string) => ({
      ok: true as const,
      workflowId: id,
      filePath: `.kb/workflows/${id}.yaml`,
      rawYaml: `${DIAMOND_DAG_YAML}\n# server approved\n`,
      documentHash: 'hash-server-after-approve',
      parseStatus: 'valid' as const,
      syntaxErrors: [],
      unsupportedConstructs: [],
      validationIssues: [],
      graphProjection: null,
      derivedPermissions: EMPTY_PERMISSIONS,
    }));
    const client = createMockClient({ approveAiProposal, getSource });

    render(
      <MemoryRouter initialEntries={['/p/workflows/studio/wf-edit']}>
        <WorkflowStudioPage
          locale="en"
          workflowId="wf-edit"
          initialYaml={DIAMOND_DAG_YAML}
          initialAiProposals={[proposal]}
          authoringClient={client}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId('open-ai-review-btn'));
    fireEvent.click(screen.getByTestId('ai-approve-apply-btn'));
    await waitFor(() => expect(approveAiProposal).toHaveBeenCalledTimes(1));

    // User makes a concurrent YAML edit and undoes it back to original while approval is in-flight
    const concurrentYaml = `${DIAMOND_DAG_YAML}\n# local concurrent edit\n`;
    fireEvent.click(screen.getByTestId('toggle-yaml-btn'));
    fireEvent.change(screen.getByTestId('yaml-textarea'), {
      target: { value: concurrentYaml },
    });
    // Undo back to original YAML — docRevisionRef guard must still prevent LOAD_SOURCE wiping redo history
    fireEvent.keyDown(window, { key: 'z', metaKey: true });

    resolveApprove({ ok: true, proposal: approvedProposal });
    await waitFor(() => expect(getSource).toHaveBeenCalledWith('wf-edit'));

    // Conflict guard MUST keep local state (original YAML with intact redo stack) instead of loading server YAML
    await waitFor(() => {
      expect((screen.getByTestId('yaml-textarea') as HTMLTextAreaElement).value).not.toContain(
        '# server approved',
      );
    });
  });

  it('56. switching existing -> new?new=1 and new?new=1 -> existing loads cleanly in both directions (v6 P1.4)', { timeout: 15000 }, async () => {
    const getSource = vi.fn(async (id: string) => ({
      ok: true as const,
      workflowId: id,
      filePath: `.kb/workflows/${id}.yaml`,
      rawYaml: DIAMOND_DAG_YAML,
      documentHash: `hash-${id}`,
      parseStatus: 'valid' as const,
      syntaxErrors: [],
      unsupportedConstructs: [],
      validationIssues: [],
      graphProjection: null,
      derivedPermissions: EMPTY_PERMISSIONS,
    }));
    const client = createMockClient({ getSource });

    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/studio/existing-wf']}>
        <WorkflowStudioPage locale="en" workflowId="existing-wf" authoringClient={client} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(getSource).toHaveBeenCalledWith('existing-wf'));

    // Switch existing -> new workflow draft (using ?new=1 on window.location)
    const prevUrl = window.location.href;
    try {
      window.history.replaceState({}, '', '/p/workflows/studio/brand-new-wf?new=1');
      rerender(
        <MemoryRouter initialEntries={['/p/workflows/studio/brand-new-wf?new=1']}>
          <WorkflowStudioPage
            locale="en"
            workflowId="brand-new-wf"
            authoringClient={client}
          />
        </MemoryRouter>,
      );
      fireEvent.click(screen.getByTestId('toggle-yaml-btn'));
      await waitFor(() => {
        const yaml = (screen.getByTestId('yaml-textarea') as HTMLTextAreaElement).value;
        expect(yaml.trim().length).toBeGreaterThan(0);
      });

      // Switch new -> existing workflow (must still fetch getSource)
      window.history.replaceState({}, '', '/p/workflows/studio/second-existing');
      rerender(
        <MemoryRouter initialEntries={['/p/workflows/studio/second-existing']}>
          <WorkflowStudioPage locale="en" workflowId="second-existing" authoringClient={client} />
        </MemoryRouter>,
      );
      await waitFor(() => expect(getSource).toHaveBeenCalledWith('second-existing'));

      // Switch SAME workflowId to ?new=1 (must replace existing YAML with a new draft)
      window.history.replaceState({}, '', '/p/workflows/studio/second-existing?new=1');
      rerender(
        <MemoryRouter initialEntries={['/p/workflows/studio/second-existing?new=1']}>
          <WorkflowStudioPage locale="en" workflowId="second-existing" authoringClient={client} />
        </MemoryRouter>,
      );
      await waitFor(() => {
        const yaml = (screen.getByTestId('yaml-textarea') as HTMLTextAreaElement).value;
        expect(yaml).not.toBe(DIAMOND_DAG_YAML);
        expect(yaml.trim().length).toBeGreaterThan(0);
      });
    } finally {
      window.history.replaceState({}, '', prevUrl);
    }
  });
});
