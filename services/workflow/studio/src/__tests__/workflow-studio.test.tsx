import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listBuiltinSchemas,
  type AiGraphPatchProposal,
} from '@kb-labs/workflow-contracts';
import {
  AuthoringApiError,
  createWorkflowAuthoringClient,
  type WorkflowAuthoringClient,
  type WorkflowPinRecord,
} from '../api/authoring-client';
import { analyzeWorkflowSourceClient, applyClientYamlPatches } from '../graph/layout';
import WorkflowStudioPage, { type WorkflowStudioPageProps } from '../pages/WorkflowStudioPage';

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

function createMockClient(overrides: Partial<WorkflowAuthoringClient> = {}): WorkflowAuthoringClient {
  return {
    listWorkflows: vi.fn(async () => ({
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
          externalTriggerCount: 1,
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
        workflowId,
        filePath: `.kb/workflows/${workflowId}.yaml`,
        revision: 'master',
        rawYaml: DIAMOND_DAG_YAML,
        documentHash: 'hash-initial-01',
        parseStatus: analysis.parseStatus,
        syntaxErrors: analysis.syntaxErrors,
        unsupportedConstructs: analysis.unsupportedConstructs,
        validationIssues: analysis.validationIssues,
        derivedPermissions: analysis.derivedPermissions,
      };
    }),
    patchPreview: vi.fn(async (workflowId, req) => {
      const patched = applyClientYamlPatches(req.rawYaml, req.patches);
      if (!patched.ok) {
        throw new AuthoringApiError({
          status: 422,
          code: 'PATCH_FAILED',
          message: patched.error,
        });
      }
      const analysis = analyzeWorkflowSourceClient(patched.rawYaml, workflowId);
      return {
        rawYaml: patched.rawYaml,
        documentHash: 'hash-patched-02',
        changed: patched.rawYaml !== req.rawYaml,
        parseStatus: analysis.parseStatus,
        syntaxErrors: analysis.syntaxErrors,
        unsupportedConstructs: analysis.unsupportedConstructs,
        validationIssues: analysis.validationIssues,
        derivedPermissions: analysis.derivedPermissions,
      };
    }),
    savePlan: vi.fn(async (workflowId: string, req) => ({
      documentHash: 'hash-saved-03',
      revision: 'master',
      plan: {
        planId: 'plan-1',
        projectId: 'proj-1',
        workflowKey: workflowId,
        baseDocumentHash: req.baseDocumentHash,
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
    dryRun: vi.fn(async () => ({
      ok: true,
      steps: [],
      warnings: [],
    })),
    getPins: vi.fn(async () => ({ pins: [] })),
    putPin: vi.fn(async (_workflowId, nodeKey, body) => ({
      nodeKey,
      sampleId: 'sample-1',
      sourceKind: body.sourceKind ?? 'step_output',
      scope: body.scope ?? 'private',
      ttl: body.ttl,
      payload: body.payload,
      redactedFieldCount: 0,
      createdAt: new Date().toISOString(),
    })),
    deletePin: vi.fn(async (_workflowId, nodeKey) => ({ ok: true, nodeKey })),
    testStep: vi.fn(async (_workflowId, req) => ({
      ok: true,
      nodeId: req.nodeId,
      containment: 'simulated' as const,
      upstreamStepsExecuted: 0,
      sideEffectsExecuted: 0,
      output: { ok: true, stdout: 'simulated output' },
      durationMs: 18,
    })),
    listAiProposals: vi.fn(async () => ({ proposals: [] })),
    reviewAiProposal: vi.fn(async (_workflowId, proposalId, body) => ({
      proposal: {
        proposalId,
        projectId: 'proj-1',
        workflowKey: 'release-pipeline',
        sourceRevision: 'master',
        baseDocumentHash: body.baseDocumentHash,
        proposalDigest: 'digest-abc123456789',
        status: 'pending' as const,
        operations: [
          {
            opId: 'op-1',
            kind: 'add_step' as const,
            targetNodeId: 'step:prepare:scan',
            dependsOnOpIds: [],
            summary: 'Add security scan step',
          },
        ],
        acceptedOpIds: body.acceptedOpIds,
        rejectedOpIds: body.rejectedOpIds,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      recalculatedPermissions: {
        secrets: [],
        plugins: [],
        commands: [],
        subWorkflows: [],
        usesShell: false,
        usesWorkspacePatch: false,
        usesApproval: false,
        usesWaitEvent: false,
        isolationProfiles: [],
      },
      approvalInvalidated: Boolean(body.invalidateApproval),
    })),
    approveAiProposal: vi.fn(async (_workflowId, proposalId, body) => ({
      proposal: {
        proposalId,
        projectId: 'proj-1',
        workflowKey: 'release-pipeline',
        sourceRevision: 'master',
        baseDocumentHash: body.baseDocumentHash,
        proposalDigest: body.proposalDigest,
        status: 'applied' as const,
        operations: [
          {
            opId: 'op-1',
            kind: 'add_step' as const,
            targetNodeId: 'step:prepare:scan',
            dependsOnOpIds: [],
            summary: 'Add security scan step',
          },
        ],
        acceptedOpIds: body.acceptedOpIds,
        rejectedOpIds: body.rejectedOpIds,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      draftRawYaml: DIAMOND_DAG_YAML,
      draftDocumentHash: 'hash-ai-applied-99',
      derivedPermissions: analyzeWorkflowSourceClient(DIAMOND_DAG_YAML, 'release-pipeline').derivedPermissions,
    })),
    checkRerunCompatibility: vi.fn(async (_workflowId, body) => ({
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
    publishPreview: vi.fn(async () => ({
      artifactDigest: 'sha256:clean-artifact-001',
      packageName: 'release-pipeline',
      version: '1.0.0',
      channel: 'candidate',
      triggersForcedDisabled: true,
      strippedFields: ['pinData', 'connectionId'],
      findings: [],
      permissionDiff: [
        {
          capability: 'DEPLOY_TOKEN',
          kind: 'secret' as const,
          declared: true,
          derived: true,
          mismatch: false,
        },
      ],
      hasBlockingFindings: false,
      hasPermissionMismatch: false,
    })),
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
    expect((screen.getByTestId('insert-after-step:prepare:checkout') as HTMLButtonElement).disabled).toBe(true);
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

  it('5. Save Summary shows derived Permissions required and surfaces 409 Conflict with Reload action', async () => {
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
          workflowId,
          filePath: `.kb/workflows/${workflowId}.yaml`,
          revision: 'master',
          rawYaml: freshRemoteYaml,
          documentHash: 'hash-remote-99',
          parseStatus: analysis.parseStatus,
          syntaxErrors: analysis.syntaxErrors,
          unsupportedConstructs: analysis.unsupportedConstructs,
          validationIssues: analysis.validationIssues,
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
      calls.push({ url: String(input), init });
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
    expect((calls[0]?.init?.headers as Record<string, string>)['x-csrf-token']).toBeUndefined();

    await client.putPin('release-pipeline', 'trigger', {
      ttl: '24h',
      payload: { ok: true },
    });
    expect(calls[1]?.init?.credentials).toBe('include');
    expect(calls[1]?.init?.method).toBe('PUT');
    expect((calls[1]?.init?.headers as Record<string, string>)['x-csrf-token']).toBe('tok-kb-123');

    // Switch to fallback cookie name csrf-token
    document.cookie = 'kb_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    document.cookie = 'csrf-token=tok-alt-456; path=/';

    await client.deletePin('release-pipeline', 'trigger');
    expect(calls[2]?.init?.credentials).toBe('include');
    expect(calls[2]?.init?.method).toBe('DELETE');
    expect((calls[2]?.init?.headers as Record<string, string>)['x-csrf-token']).toBe('tok-alt-456');

    await client.publishPreview('release-pipeline', { rawYaml: DIAMOND_DAG_YAML });
    expect(calls[3]?.init?.method).toBe('POST');
    expect((calls[3]?.init?.headers as Record<string, string>)['x-csrf-token']).toBe('tok-alt-456');
  });

  it('8. Workflow Gallery renders project workflows when no :workflowId is present and New workflow opens a draft', async () => {
    const client = createMockClient();
    renderStudio({ authoringClient: client }, '/p/workflows/studio');

    await waitFor(() => {
      expect(screen.getByTestId('workflow-gallery')).toBeTruthy();
      expect(screen.getByTestId('gallery-card-release-pipeline')).toBeTruthy();
    });

    expect(screen.getByTestId('gallery-card-release-pipeline').textContent).toContain('4 jobs · 4 steps');
    fireEvent.click(screen.getByTestId('new-workflow-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('workflow-canvas')).toBeTruthy();
    });
  });

  it('9. Pin Data tab shows server-redacted pills with original types, TTL selector, drift warning, and Delete', async () => {
    const client = createMockClient();
    const initialPins: Record<string, WorkflowPinRecord> = {
      trigger: {
        nodeKey: 'trigger',
        sampleId: 'smp-1',
        sourceKind: 'delivery',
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
        drift: {
          stale: true,
          addedFields: ['ref'],
          removedFields: ['legacy'],
        },
        createdAt: '2026-12-26T00:00:00.000Z',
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

    const ttlSelect = screen.getByTestId('pin-ttl-select') as HTMLSelectElement;
    expect(ttlSelect.value).toBe('24h');
    fireEvent.change(ttlSelect, { target: { value: '7d' } });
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

  it('10. Test this step shows containment badge, 0 upstream steps executed, synthetic event input, and output preview', async () => {
    const client = createMockClient({
      testStep: vi.fn(async (_id, req) => ({
        ok: true,
        nodeId: req.nodeId,
        containment: 'synthetic_decision' as const,
        upstreamStepsExecuted: 0,
        sideEffectsExecuted: 0,
        output: { matched: true, conclusion: req.syntheticEvent?.conclusion },
        durationMs: 9,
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
      expect(client.testStep).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('test-step-output').textContent).toContain('"matched": true');
    });

    // Shell step reports sandbox_required
    fireEvent.click(screen.getByTestId('step-node-step:prepare:checkout'));
    expect(screen.getByTestId('test-containment-badge').getAttribute('data-containment')).toBe(
      'sandbox_required',
    );
  });

  it('11. AI Visual Graph Diff blocks accepting node with rejected dependency and warns on Tweak invalidation', async () => {
    const proposal: AiGraphPatchProposal = {
      proposalId: 'prop-1',
      projectId: 'proj-1',
      workflowKey: 'release-pipeline',
      sourceRevision: 'master',
      baseDocumentHash: 'hash-initial-01',
      proposalDigest: 'sha256:prop-digest-1234',
      status: 'pending',
      operations: [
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
      acceptedOpIds: [],
      rejectedOpIds: [],
      permissionDiffSummary: {
        addedSecrets: ['AUDIT_TOKEN'],
        removedSecrets: [],
        addedCapabilities: ['approval'],
        removedCapabilities: [],
        expandsPermissions: true,
      },
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };

    const client = createMockClient();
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

    // Accept dependency, then Tweak -> approval invalidation warning + live recalculated permissions
    fireEvent.click(screen.getByTestId('ai-accept-op-dep'));
    fireEvent.click(screen.getByTestId('ai-tweak-op-dep'));
    fireEvent.change(screen.getByTestId('ai-tweak-input-op-dep'), {
      target: { value: '{"uses":"builtin:shell","command":"echo tweaked"}' },
    });
    fireEvent.click(screen.getByTestId('ai-tweak-save-op-dep'));

    expect(screen.getByTestId('ai-tweak-invalidated-warning')).toBeTruthy();
    expect(screen.getByTestId('ai-recalculated-permissions').textContent).toContain('AUDIT_TOKEN');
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

  it('13. 3-mode Rerun modal checks compatibility and previews reusableNodeIds vs invalidatedNodeIds', async () => {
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
      expect(screen.getByTestId('rerun-mode-replay_original')).toBeTruthy();
      expect(screen.getByTestId('rerun-mode-run_again')).toBeTruthy();
      expect(screen.getByTestId('rerun-mode-rerun_from_here')).toBeTruthy();
      expect(screen.getByTestId('rerun-reusable-list').textContent).toContain('step:prepare:checkout');
      expect(screen.getByTestId('rerun-invalidated-list').textContent).toContain('step:deploy:publish');
    });
  });

  it('14. Publish Review Drawer disables Publish candidate when secret or local-path blocking findings exist', async () => {
    const client = createMockClient({
      publishPreview: vi.fn(async () => ({
        artifactDigest: 'sha256:blocked-001',
        packageName: 'release-pipeline',
        version: '1.0.0',
        channel: 'candidate',
        triggersForcedDisabled: true,
        strippedFields: ['pinData'],
        findings: [
          {
            id: 'f-1',
            severity: 'blocking' as const,
            category: 'secret' as const,
            file: 'workflow.yaml',
            line: 12,
            message: 'Hardcoded API token detected',
          },
          {
            id: 'f-2',
            severity: 'blocking' as const,
            category: 'local_path' as const,
            file: 'README.md',
            line: 4,
            message: 'Local path /Users/dev/project detected',
          },
        ],
        permissionDiff: [
          {
            capability: 'builtin:shell',
            kind: 'shell' as const,
            declared: false,
            derived: true,
            mismatch: true,
          },
        ],
        hasBlockingFindings: true,
        hasPermissionMismatch: true,
      })),
    });

    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      authoringClient: client,
    });

    fireEvent.click(screen.getByTestId('open-publish-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('publish-review-drawer')).toBeTruthy();
      expect(screen.getByTestId('publish-blocked-banner')).toBeTruthy();
      expect(screen.getByTestId('publish-finding-secret')).toBeTruthy();
      expect(screen.getByTestId('publish-finding-local_path')).toBeTruthy();
      expect(screen.getByTestId('publish-permission-diff').textContent).toContain('Mismatch');
      expect((screen.getByTestId('publish-candidate-btn') as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it('15. Russian locale renders natural copy with Нет данных instead of $0.00', () => {
    const client = createMockClient();
    renderStudio({
      workflowId: 'release-pipeline',
      initialYaml: DIAMOND_DAG_YAML,
      initialMode: 'live-run',
      initialHeatmapOpen: true,
      locale: 'ru',
      authoringClient: client,
      initialLiveRunOverlay: {
        runId: 'run-ru',
        totalCostUsd: null,
        nodeStatuses: {},
      },
    });

    expect(screen.getByTestId('open-ai-review-btn').textContent).toContain('Ревью изменений ИИ');
    expect(screen.getByTestId('open-publish-btn').textContent).toContain('Публикация в маркетплейс');
    expect(screen.getByTestId('heatmap-total-cost').textContent).toContain('Нет данных');
    expect(screen.getByTestId('heatmap-total-cost').textContent).not.toContain('$0.00');
  });
});
