import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import {
  createInMemoryDocumentDatabase,
  InMemoryCache,
  InMemoryEventBus,
  InMemoryStorage,
} from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { PlatformContainer } from '@kb-labs/core-runtime';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import {
  createDefaultSecretProvider,
  WorkflowEngine,
  WorkflowService,
} from '@kb-labs/workflow-engine';
import {
  AuthoringApiError,
  createWorkflowAuthoringClient,
  type WorkflowAuthoringClient,
} from '../../../studio/src/api/authoring-client.js';
import { JobBroker } from '../job-broker.js';
import { createServer } from '../server.js';

const INTERNAL_SECRET = 'roundtrip-test-secret';
const PROJECT_ID = 'proj-roundtrip';
const TENANT_ID = 'tenant-roundtrip';

const SAMPLE_WORKFLOW_YAML = `name: Roundtrip Pipeline
version: "1.0.0"
on:
  manual: true
jobs:
  prepare:
    runsOn: sandbox
    steps:
      - id: run_shell
        name: Shell step
        uses: builtin:shell
        with:
          command: echo "hi"
      - id: check_gate
        name: Route gate
        uses: builtin:gate
        with:
          decision: "ok"
          routes:
            ok: continue
          default: fail
`;

const NEW_WORKFLOW_YAML = `name: Created Via Client
version: "1.0.0"
on:
  manual: true
jobs:
  main:
    runsOn: sandbox
    steps:
      - id: start
        name: Fetch info
        uses: plugin:@kb-labs/github/fetch-issue
        with:
          repo: kb-labs/platform
`;

function createEmptyEntityRegistry(): IEntityRegistry {
  return {
    getSnapshot: () => ({
      schemaVersion: '1',
      capturedAt: new Date().toISOString(),
      plugins: [],
      cliCommands: [],
      restRoutes: [],
      wsChannels: [],
    }),
    listPlugins: async () => [],
    refresh: async () => undefined,
    onChange: () => () => undefined,
    discoveryObservationFingerprinter: () => () => 'fp-roundtrip',
  } as unknown as IEntityRegistry;
}

function makeOperatorHeaders(): Record<string, string> {
  return forwardedIdentityHeaders(
    {
      type: 'user',
      source: 'browser-session',
      userId: 'operator-1',
      namespaceId: TENANT_ID,
      projectId: PROJECT_ID,
      tier: 'pro',
      permissions: [
        PERMISSIONS.WORKFLOWS_READ,
        PERMISSIONS.WORKFLOWS_WRITE,
        PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
      ],
      assurance: 'browser-operator',
    },
    INTERNAL_SECRET,
  );
}

/**
 * Adapts Fastify `server.inject()` into a standard Fetch API implementation so the
 * real `createWorkflowAuthoringClient` exercises every route, header, Zod schema,
 * and error envelope with zero wire mocks.
 */
function createInjectFetch(server: FastifyInstance, defaultHeaders: Record<string, string>): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const rawHeaders = init?.headers;
    const headers: Record<string, string> = { ...defaultHeaders };
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(rawHeaders)) {
      for (const [k, v] of rawHeaders) {
        headers[k] = v;
      }
    } else if (rawHeaders) {
      Object.assign(headers, rawHeaders);
    }

    const method = (init?.method ?? 'GET') as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
    const payload = typeof init?.body === 'string' ? init.body : undefined;

    const injected = await server.inject({
      method,
      url,
      headers,
      ...(payload !== undefined ? { payload } : {}),
    });

    const contentType = String(injected.headers['content-type'] ?? 'application/json');
    return new Response(injected.body, {
      status: injected.statusCode,
      headers: { 'content-type': contentType },
    });
  };
}

describe('Real authoring-client → Fastify server.inject() round-trip (ADR-0072)', () => {
  let workspaceRoot: string;
  let workflowsDir: string;
  let server: FastifyInstance;
  let engine: WorkflowEngine;
  let client: WorkflowAuthoringClient;

  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.stubEnv('KB_DEPLOYMENT_MODE', 'local');
    vi.stubEnv('KB_SECURED_MODE', 'false');
    vi.stubEnv('KB_PIN_DATA_KEY', 'roundtrip-pin-data-encryption-key-material');
    vi.stubEnv('KB_INTERNAL_AUTH_SECRET', INTERNAL_SECRET);

    workspaceRoot = await mkdtemp(join(tmpdir(), 'kb-wf-roundtrip-'));
    workflowsDir = join(workspaceRoot, '.kb', 'workflows');
    await mkdir(workflowsDir, { recursive: true });
    await writeFile(join(workflowsDir, 'sample.yaml'), SAMPLE_WORKFLOW_YAML, 'utf8');

    const docs = createInMemoryDocumentDatabase();
    const cache = new InMemoryCache();
    const storage = new InMemoryStorage();
    const eventBus = new InMemoryEventBus();
    const logger = new NoOpLogger();

    engine = new WorkflowEngine({
      projectId: PROJECT_ID,
      cache,
      storage,
      documentDatabase: docs,
      events: eventBus,
      logger,
      secretProvider: createDefaultSecretProvider(),
      workspaceRoot,
    });

    const container = new PlatformContainer();
    const jobBroker = new JobBroker(engine, logger, container);
    const workflowService = new WorkflowService({
      cliApi: createEmptyEntityRegistry(),
      platform: container,
      workspaceRoot,
    });

    server = await createServer({
      projectId: PROJECT_ID,
      workspaceRoot,
      documentDatabase: docs,
      engine,
      jobBroker,
      workflowService,
      logger,
      waitEventSweepIntervalMs: 0,
    });

    client = createWorkflowAuthoringClient({
      fetchImpl: createInjectFetch(server, makeOperatorHeaders()),
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await server.close();
    await engine.dispose();
    await rm(workspaceRoot, { recursive: true, force: true });
  });

  it('validates every authoring route end-to-end against canonical wire schemas', async () => {
    // 1. LIST
    const listed = await client.listWorkflows();
    expect(listed.ok).toBe(true);
    expect(listed.workflows.some((w) => w.workflowId === 'sample')).toBe(true);

    // 2. SOURCE
    const source = await client.getSource('sample');
    expect(source.ok).toBe(true);
    expect(source.workflowId).toBe('sample');
    const diskHash = source.documentHash;

    // 3. PATCH PREVIEW (consecutive edits keep baseDocumentHash pinned to diskHash)
    const preview1 = await client.patchPreview('sample', {
      baseDocumentHash: diskHash,
      rawYaml: source.rawYaml,
      patches: [{ op: 'set_scalar', path: ['jobs', 'prepare', 'steps', 0, 'name'], value: 'Renamed shell' }],
    });
    expect(preview1.changed).toBe(true);
    expect(preview1.documentHash).not.toBe(diskHash);

    const preview2 = await client.patchPreview('sample', {
      baseDocumentHash: diskHash,
      rawYaml: preview1.rawYaml,
      patches: [{ op: 'set_on_manual', enabled: false }],
    });
    expect(preview2.changed).toBe(true);
    expect(preview2.rawYaml).toContain('Renamed shell');

    // 4. SAVE PLAN — createNew: true for a brand new workflow, then update it using pinned baseDocumentHash
    const createdSave = await client.savePlan('brand-new', {
      createNew: true,
      rawYaml: NEW_WORKFLOW_YAML,
    });
    expect(createdSave.ok).toBe(true);
    expect(createdSave.plan.status).toBe('committed');
    const newDiskHash = createdSave.documentHash;

    const updatedSave = await client.savePlan('brand-new', {
      baseDocumentHash: newDiskHash,
      rawYaml: NEW_WORKFLOW_YAML.replace('Fetch info', 'Fetch updated info'),
    });
    expect(updatedSave.ok).toBe(true);
    expect(updatedSave.documentHash).not.toBe(newDiskHash);

    // 5. DRY RUN
    const dryRun = await client.dryRun('sample', { rawYaml: source.rawYaml });
    expect(dryRun.ok).toBe(true);
    expect(dryRun.persistedRuns).toBe(0);
    expect(dryRun.sideEffectsExecuted).toBe(0);

    // 6. TEST STEP (shell -> sandbox_required, gate -> pure; accepts stepKey & stepIndex)
    const shellTest = await client.testStep('sample', {
      rawYaml: source.rawYaml,
      jobKey: 'prepare',
      stepKey: 'run_shell',
      stepIndex: 0,
    });
    expect(shellTest.containment).toBe('sandbox_required');
    expect(shellTest.executed).toBe(false);
    expect(shellTest.upstreamExecutedCount).toBe(0);

    const gateTest = await client.testStep('sample', {
      rawYaml: source.rawYaml,
      jobKey: 'prepare',
      stepKey: 'check_gate',
      stepIndex: 1,
    });
    expect(gateTest.containment).toBe('pure');
    expect(gateTest.executed).toBe(true);

    // 7. PINS (PUT / GET / DELETE)
    const putPin = await client.putPin('sample', 'step:prepare:run_shell', {
      ttl: '24h',
      scope: 'private',
      sourceKind: 'step_output',
      payload: { stdout: 'hello world' },
    });
    expect(putPin.ok).toBe(true);
    expect(putPin.pin.nodeKey).toBe('step:prepare:run_shell');

    const listPins = await client.getPins('sample');
    expect(listPins.ok).toBe(true);
    expect(listPins.pins).toHaveLength(1);

    const delPin = await client.deletePin('sample', 'step:prepare:run_shell');
    expect(delPin.ok).toBe(true);
    expect(delPin.deleted).toBe(true);

    // 8. AI PROPOSALS (CREATE / LIST / REVIEW / 409 CONFLICT / APPROVE)
    const createdProp = await client.createAiProposal('sample', {
      baseDocumentHash: diskHash,
      rawYaml: source.rawYaml,
      ops: [
        {
          opId: 'op-1',
          kind: 'add_step',
          targetNodeId: 'step:prepare:extra',
          dependsOnOpIds: [],
          after: { id: 'extra', name: 'Extra info', uses: 'plugin:@kb-labs/github/fetch-issue' },
          summary: 'Add extra fetch step',
        },
      ],
    });
    expect(createdProp.ok).toBe(true);
    const prop = createdProp.proposal;

    const listedProps = await client.listAiProposals('sample');
    expect(listedProps.proposals.some((p) => p.proposalId === prop.proposalId)).toBe(true);

    const reviewed = await client.reviewAiProposal('sample', prop.proposalId, {
      expectedRevision: prop.revision,
      expectedDigest: prop.proposalDigest,
      acceptNodeIds: ['step:prepare:extra'],
      rejectNodeIds: [],
    });
    expect(reviewed.ok).toBe(true);
    expect(reviewed.proposal.acceptedNodeIds).toEqual(['step:prepare:extra']);

    // Stale digest triggers 409 PROPOSAL_DIGEST_MISMATCH
    await expect(
      client.approveAiProposal('sample', prop.proposalId, {
        expectedDigest: 'stale-digest-value',
        expectedRevision: reviewed.proposal.revision,
      }),
    ).rejects.toMatchObject({
      name: 'AuthoringApiError',
      status: 409,
      code: 'PROPOSAL_DIGEST_MISMATCH',
    } satisfies Partial<AuthoringApiError>);

    // Stale revision triggers 409 PROPOSAL_CONFLICT
    await expect(
      client.approveAiProposal('sample', prop.proposalId, {
        expectedDigest: reviewed.proposal.proposalDigest,
        expectedRevision: reviewed.proposal.revision + 99,
      }),
    ).rejects.toMatchObject({
      name: 'AuthoringApiError',
      status: 409,
      code: 'PROPOSAL_CONFLICT',
    } satisfies Partial<AuthoringApiError>);

    const approved = await client.approveAiProposal('sample', prop.proposalId, {
      expectedDigest: reviewed.proposal.proposalDigest,
      expectedRevision: reviewed.proposal.revision,
    });
    expect(approved.ok).toBe(true);
    expect(approved.proposal.status).toBe('approved');
    expect(approved.draftPatchPath).toBeTruthy();

    // 9. RERUN COMPATIBILITY (canonical /rerun-compatibility route)
    const rerunCompat = await client.checkRerunCompatibility('sample', {
      mode: 'rerun_from_here',
      sourceRunId: 'missing-run-id',
      rawYaml: source.rawYaml,
      targetJobKey: 'prepare',
      targetStepKey: 'check_gate',
    });
    expect(rerunCompat.ok).toBe(true);
    expect(rerunCompat.compatible).toBe(false);
    expect(rerunCompat.reasons).toContain('missing_run_provenance');

    // 10. PUBLISH PREVIEW (canonical permissionDiff object shape; fail-closed on undeclared shell)
    const blockedPreview = await client.publishPreview('sample', {
      rawYaml: source.rawYaml,
    });
    expect(blockedPreview.ok).toBe(true);
    expect(blockedPreview.canPublish).toBe(false);
    expect(blockedPreview.permissionDiff.hasMismatch).toBe(true);
    expect(Array.isArray(blockedPreview.permissionDiff.derived)).toBe(true);

    const cleanPreview = await client.publishPreview('brand-new', {
      rawYaml: NEW_WORKFLOW_YAML,
      declaredPermissions: { plugins: createdSave.derivedPermissions.plugins },
    });
    expect(cleanPreview.ok).toBe(true);
    expect(cleanPreview.canPublish).toBe(true);
    expect(cleanPreview.permissionDiff.hasMismatch).toBe(false);
  });
});
