import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import type { BaseDocument } from '@kb-labs/core-platform';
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
import { JobBroker } from '../job-broker.js';
import { createServer } from '../server.js';

const INTERNAL_SECRET = 's454-authoring-test-secret';
const PROJECT_ID = 'proj-s454';
const TENANT_ID = 'tenant-s454';

const DIAMOND_WORKFLOW_YAML = `# Top-level workflow comment (must survive surgical edits)
name: Release Diamond Pipeline
version: "1.2.0"
description: Multi-job diamond DAG with comments, multiline blocks, and unknown fields
x-future-meta:
  owner: platform-team
  flag: preserve-me
on:
  manual: true
inputs:
  environment:
    type: string
    default: staging
  skipDeploy:
    type: boolean
    default: false
secrets:
  - GITHUB_TOKEN
jobs:
  # Job 1: prepare workspace and compute version
  prepare:
    runsOn: sandbox
    isolation: strict
    steps:
      - id: init
        name: Prepare workspace
        timeoutMs: 30000
        # Inline shorthand shell step with multiline literal block
        run: |
          echo "preparing workspace"
          echo "version=1.2.0"
    outputs:
      version:
        source: \${{ steps.init.outputs.stdout }}

  lint:
    needs: [prepare]
    runsOn: sandbox
    steps:
      - id: lint_code
        name: Lint repository
        uses: plugin:@kb-labs/github/fetch-issue
        with:
          token: \${{ secrets.DEPLOY_KEY }}
          version: \${{ jobs.prepare.outputs.version }}

  test:
    needs: [prepare]
    runsOn: sandbox
    steps:
      - id: run_tests
        name: Run test suite
        uses: builtin:shell
        with:
          command: pnpm test
      - id: report_issue
        name: Report failure to tracker
        if: \${{ steps.run_tests.outputs.ok == false }}
        uses: mcp:linear/create-issue
        with:
          title: Test failed
    outputs:
      passed:
        source: \${{ steps.run_tests.outputs.ok }}

  deploy:
    needs: [lint, test]
    runsOn: sandbox
    if: \${{ inputs.skipDeploy != true }}
    steps:
      - id: wait_ci
        name: Wait for CI signal
        uses: builtin:wait-event
        with:
          event: ci.completed
          correlationKey: \${{ trigger.data.commitSha }}
          timeoutMs: 60000
      - id: approve_release
        name: Operator release approval
        uses: builtin:approval
        with:
          title: Approve deployment
      - id: create_pr
        name: Publish release PR
        if: \${{ inputs.environment == 'production' }}
        uses: plugin:@kb-labs/github/create-pr
        with:
          passed: \${{ jobs.test.outputs.passed }}
`;

const ANCHOR_WORKFLOW_YAML = `name: Anchored Workflow
version: "1.0.0"
on:
  manual: true
x-defaults: &shared_defaults
  timeoutMs: 15000
jobs:
  build:
    runsOn: sandbox
    steps:
      - id: step_a
        name: Build with anchor
        <<: *shared_defaults
        run: echo hello
`;

const INVALID_SYNTAX_YAML = `name: Broken YAML
version: "1.0.0"
jobs:
  build: [unclosed
`;

function sha256(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function createEmptyEntityRegistry(): IEntityRegistry {
  return {
    snapshot: () => ({
      manifests: [],
      diagnostics: [],
      plugins: [],
      commands: [],
      routes: [],
      workflows: [],
      webhooks: [],
      jobs: [],
      crons: [],
      studioWidgets: [],
      studioMenus: [],
      cliCommands: [],
      restRoutes: [],
      wsChannels: [],
    }),
    listPlugins: async () => [],
    refresh: async () => undefined,
    onChange: () => () => undefined,
    discoveryObservationFingerprinter: () => () => 'fp-s454',
  } as unknown as IEntityRegistry;
}

describe('S-454: Workflow Daemon Authoring, Lossless Patching, Staged Save & Pure Dry-Run API', () => {
  let workspaceRoot: string;
  let workflowsDir: string;
  let server: FastifyInstance;
  let engine: WorkflowEngine;
  let docs: ReturnType<typeof createInMemoryDocumentDatabase>;

  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.stubEnv('KB_DEPLOYMENT_MODE', 'local');
    vi.stubEnv('KB_SECURED_MODE', 'false');

    workspaceRoot = await mkdtemp(join(tmpdir(), 'kb-wf-s454-'));
    workflowsDir = join(workspaceRoot, '.kb', 'workflows');
    await mkdir(workflowsDir, { recursive: true });
    await writeFile(join(workflowsDir, 'release-diamond.yaml'), DIAMOND_WORKFLOW_YAML, 'utf8');
    await writeFile(join(workflowsDir, 'anchored.yaml'), ANCHOR_WORKFLOW_YAML, 'utf8');
    await writeFile(join(workflowsDir, 'broken.yml'), INVALID_SYNTAX_YAML, 'utf8');

    docs = createInMemoryDocumentDatabase();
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
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.close();
    await engine.dispose();
    await rm(workspaceRoot, { recursive: true, force: true });
  });

  it('lists project .kb/workflows/*.{yaml,yml} files with authoring metadata', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/workflows/authoring/list',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.workflows).toHaveLength(3);

    const ids = body.workflows.map((w: { workflowId: string }) => w.workflowId);
    expect(ids).toEqual(['anchored', 'broken', 'release-diamond']);

    const diamond = body.workflows.find(
      (w: { workflowId: string }) => w.workflowId === 'release-diamond',
    );
    expect(diamond).toMatchObject({
      workflowId: 'release-diamond',
      fileName: 'release-diamond.yaml',
      filePath: '.kb/workflows/release-diamond.yaml',
      name: 'Release Diamond Pipeline',
      version: '1.2.0',
      parseStatus: 'valid',
      jobCount: 4,
      stepCount: 7,
      manualEnabled: true,
    });

    const broken = body.workflows.find(
      (w: { workflowId: string }) => w.workflowId === 'broken',
    );
    expect(broken.parseStatus).toBe('invalid');
    expect(broken.syntaxErrorCount).toBeGreaterThan(0);
  });

  it('GET /source returns raw YAML, diamond DAG projection, and derived permissions', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/workflows/release-diamond/source',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.workflowId).toBe('release-diamond');
    expect(body.filePath).toBe('.kb/workflows/release-diamond.yaml');
    expect(body.rawYaml).toBe(DIAMOND_WORKFLOW_YAML);
    expect(body.documentHash).toBe(sha256(DIAMOND_WORKFLOW_YAML));
    expect(body.parseStatus).toBe('valid');
    expect(body.syntaxErrors).toEqual([]);
    expect(body.unsupportedConstructs).toEqual([]);
    expect(body.validationIssues).toEqual([]);

    // Diamond DAG projection: prepare (level 0) -> lint, test (level 1) -> deploy (level 2)
    expect(body.graphProjection.jobs).toHaveLength(4);
    const levelByJob = Object.fromEntries(
      body.graphProjection.jobs.map((j: { jobKey: string; level: number }) => [j.jobKey, j.level]),
    );
    expect(levelByJob).toEqual({
      prepare: 0,
      lint: 1,
      test: 1,
      deploy: 2,
    });

    // Derived permissions cover plugins, MCP, builtins, secrets, and isolation
    expect(body.derivedPermissions).toEqual({
      secrets: ['DEPLOY_KEY', 'GITHUB_TOKEN'],
      plugins: ['@kb-labs/github', 'mcp:linear/create-issue'],
      commands: [],
      subWorkflows: [],
      usesShell: true,
      usesWorkspacePatch: false,
      usesApproval: true,
      usesWaitEvent: true,
      isolationProfiles: ['strict'],
    });
  });

  it('POST /patch-preview applies a 1-line surgical diff with zero disk writes and guards anchors/invalid YAML', async () => {
    const diskPath = join(workflowsDir, 'release-diamond.yaml');
    const beforeStat = await stat(diskPath);
    const baseHash = sha256(DIAMOND_WORKFLOW_YAML);

    // 1. Surgical 1-line scalar edit via patch-preview
    const previewRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/release-diamond/patch-preview',
      payload: {
        baseDocumentHash: baseHash,
        patches: [
          {
            op: 'set_scalar',
            path: ['jobs', 'prepare', 'steps', 0, 'timeoutMs'],
            value: 45000,
          },
        ],
      },
    });

    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json();
    expect(preview.ok).toBe(true);
    expect(preview.changed).toBe(true);
    expect(preview.changedRanges).toHaveLength(1);
    expect(preview.parseStatus).toBe('valid');
    expect(preview.rawYaml).toContain('timeoutMs: 45000');

    // Verify ONLY the single timeoutMs line changed — all comments, multiline |, run:, unknown fields preserved byte-for-byte
    const oldLines = DIAMOND_WORKFLOW_YAML.split('\n');
    const newLines = preview.rawYaml.split('\n');
    expect(newLines.length).toBe(oldLines.length);
    const diffLineIndexes = oldLines
      .map((line, idx) => (line !== newLines[idx] ? idx : -1))
      .filter((idx) => idx !== -1);
    expect(diffLineIndexes).toHaveLength(1);
    expect(preview.rawYaml).toContain('# Top-level workflow comment (must survive surgical edits)');
    expect(preview.rawYaml).toContain('x-future-meta:');
    expect(preview.rawYaml).toContain('run: |');

    // Verify ZERO disk writes happened
    const afterDiskRaw = await readFile(diskPath, 'utf8');
    const afterStat = await stat(diskPath);
    expect(afterDiskRaw).toBe(DIAMOND_WORKFLOW_YAML);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);

    // 2. Stale baseDocumentHash returns 409 Conflict with current disk source
    const conflictRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/release-diamond/patch-preview',
      payload: {
        baseDocumentHash: 'stale-hash-000',
        patches: [
          {
            op: 'set_scalar',
            path: ['jobs', 'prepare', 'steps', 0, 'timeoutMs'],
            value: 50000,
          },
        ],
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    const conflictBody = conflictRes.json();
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.code).toBe('KB_RUNTIME_WORKFLOW_CONFLICT');
    expect(conflictBody.currentDocumentHash).toBe(baseHash);
    expect(conflictBody.currentRawYaml).toBe(DIAMOND_WORKFLOW_YAML);

    // 3. Anchor / merge-key guard fails closed with 422 UNSAFE_YAML_PATCH_CONSTRUCT
    const anchorRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/anchored/patch-preview',
      payload: {
        patches: [
          {
            op: 'set_scalar',
            path: ['jobs', 'build', 'steps', 0, 'timeoutMs'],
            value: 99999,
          },
        ],
      },
    });
    expect(anchorRes.statusCode).toBe(422);
    expect(anchorRes.json().code).toBe('UNSAFE_YAML_PATCH_CONSTRUCT');

    // 4. Invalid YAML fails closed with 422 SOURCE_YAML_INVALID when applying patches
    const invalidPatchRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/broken/patch-preview',
      payload: {
        patches: [
          {
            op: 'set_scalar',
            path: ['name'],
            value: 'Fixed?',
          },
        ],
      },
    });
    expect(invalidPatchRes.statusCode).toBe(422);
    expect(invalidPatchRes.json().code).toBe('SOURCE_YAML_INVALID');

    // 5. Live rawYaml preview without patches validates editor buffer without writing to disk
    const livePreviewRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/release-diamond/patch-preview',
      payload: {
        rawYaml: INVALID_SYNTAX_YAML,
      },
    });
    expect(livePreviewRes.statusCode).toBe(200);
    expect(livePreviewRes.json().parseStatus).toBe('invalid');
    expect(livePreviewRes.json().syntaxErrors.length).toBeGreaterThan(0);
    expect(await readFile(diskPath, 'utf8')).toBe(DIAMOND_WORKFLOW_YAML);
  });

  it('POST /save-plan enforces byte-identical no-op, atomic surgical save, durable plan, and 409 CAS conflict', async () => {
    const diskPath = join(workflowsDir, 'release-diamond.yaml');
    const baseHash = sha256(DIAMOND_WORKFLOW_YAML);
    const beforeStat = await stat(diskPath);

    // 1. Byte-identical no-op save does NOT rewrite disk bytes
    const noopRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/release-diamond/save-plan',
      payload: {
        baseDocumentHash: baseHash,
        patches: [
          {
            op: 'set_scalar',
            path: ['jobs', 'prepare', 'steps', 0, 'timeoutMs'],
            value: 30000, // identical to current value
          },
        ],
      },
    });
    expect(noopRes.statusCode).toBe(200);
    const noopBody = noopRes.json();
    expect(noopBody.ok).toBe(true);
    expect(noopBody.changed).toBe(false);
    expect(noopBody.documentHash).toBe(baseHash);
    expect(noopBody.plan.status).toBe('committed');
    expect(noopBody.plan.steps[0].status).toBe('skipped');

    const afterNoopStat = await stat(diskPath);
    expect(afterNoopStat.ino).toBe(beforeStat.ino);
    expect(afterNoopStat.mtimeMs).toBe(beforeStat.mtimeMs);

    // 2. Atomic surgical save preserving comments, multiline |, run:, unknown fields
    const saveRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/release-diamond/save-plan',
      payload: {
        baseDocumentHash: baseHash,
        patches: [
          {
            op: 'set_scalar',
            path: ['jobs', 'prepare', 'steps', 0, 'timeoutMs'],
            value: 60000,
          },
        ],
      },
    });
    expect(saveRes.statusCode).toBe(200);
    const saveBody = saveRes.json();
    expect(saveBody.ok).toBe(true);
    expect(saveBody.changed).toBe(true);
    expect(saveBody.plan.status).toBe('committed');
    expect(saveBody.plan.trustedRevision).toBeUndefined();
    const activateStep = saveBody.plan.steps.find(
      (s: { id: string; status: string }) => s.id === 'activate',
    );
    expect(activateStep?.status).toBe('pending_activation');
    expect(saveBody.derivedPermissions.usesShell).toBe(true);
    expect(saveBody.graphProjection.jobs).toHaveLength(4);

    // Verify disk file updated atomically (no leftover .tmp files) & preserved formatting
    const savedDiskRaw = await readFile(diskPath, 'utf8');
    expect(sha256(savedDiskRaw)).toBe(saveBody.documentHash);
    expect(savedDiskRaw).toContain('timeoutMs: 60000');
    expect(savedDiskRaw).toContain('# Top-level workflow comment (must survive surgical edits)');
    expect(savedDiskRaw).toContain('x-future-meta:');
    expect(savedDiskRaw).toContain('run: |');
    const dirEntries = await readdir(workflowsDir);
    expect(dirEntries.some((f) => f.endsWith('.tmp'))).toBe(false);

    // Verify recoverable StagedSavePlan was persisted in IDocumentDatabase
    const persistedPlans = await docs.find<BaseDocument & { planId: string }>(
      'workflow_save_plans',
      { planId: saveBody.plan.planId },
    );
    expect(persistedPlans).toHaveLength(1);

    // 3. Simulate external Git/VS Code edit on disk -> CAS 409 conflict without overwriting external edit
    const externalEdit = savedDiskRaw.replace('owner: platform-team', 'owner: external-git-edit');
    await writeFile(diskPath, externalEdit, 'utf8');
    const externalHash = sha256(externalEdit);

    const conflictRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/release-diamond/save-plan',
      payload: {
        baseDocumentHash: saveBody.documentHash, // stale pre-external-edit hash
        patches: [
          {
            op: 'set_scalar',
            path: ['jobs', 'prepare', 'steps', 0, 'timeoutMs'],
            value: 90000,
          },
        ],
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    const conflictBody = conflictRes.json();
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.code).toBe('KB_RUNTIME_WORKFLOW_CONFLICT');
    expect(conflictBody.currentDocumentHash).toBe(externalHash);
    expect(conflictBody.currentRawYaml).toBe(externalEdit);

    // Confirm external edit on disk was NOT overwritten
    expect(await readFile(diskPath, 'utf8')).toBe(externalEdit);

    // 4. Blocking validation error (missing wait-event correlationKey) returns 422 and never writes to disk
    const invalidWaitEventYaml = `name: Invalid Wait Event
version: "1.0.0"
on:
  manual: true
jobs:
  wait:
    runsOn: sandbox
    steps:
      - id: w1
        name: Missing correlationKey
        uses: builtin:wait-event
        with:
          event: ci.done
          timeoutMs: 1000
`;
    const invalidSaveRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/release-diamond/save-plan',
      payload: {
        baseDocumentHash: externalHash,
        rawYaml: invalidWaitEventYaml,
      },
    });
    expect(invalidSaveRes.statusCode).toBe(422);
    expect(invalidSaveRes.json().code).toBe('WORKFLOW_VALIDATION_FAILED');
    expect(await readFile(diskPath, 'utf8')).toBe(externalEdit);

    // 5. createNew: true creates a brand-new workflow file, and returns 409 if it already exists
    const newYaml = `name: Brand New Workflow
version: "1.0.0"
on:
  manual: true
jobs:
  hello:
    runsOn: sandbox
    steps:
      - id: greet
        name: Greet
        uses: plugin:@kb-labs/hello/greet
`;
    const createRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/brand-new/save-plan',
      payload: {
        createNew: true,
        rawYaml: newYaml,
      },
    });
    expect(createRes.statusCode).toBe(200);
    expect(createRes.json().changed).toBe(true);
    expect(await readFile(join(workflowsDir, 'brand-new.yaml'), 'utf8')).toBe(newYaml);

    const duplicateCreateRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/brand-new/save-plan',
      payload: {
        createNew: true,
        rawYaml: newYaml,
      },
    });
    expect(duplicateCreateRes.statusCode).toBe(409);
    expect(duplicateCreateRes.json().code).toBe('KB_RUNTIME_WORKFLOW_CONFLICT');

    // 6. forceOverwrite: true explicitly overrides stale hash and records displacedDocumentHash
    const forcedYaml = newYaml.replace('Brand New Workflow', 'Forced Overwrite Workflow');
    const forceRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/brand-new/save-plan',
      payload: {
        baseDocumentHash: 'intentionally-stale-hash',
        forceOverwrite: true,
        rawYaml: forcedYaml,
      },
    });
    expect(forceRes.statusCode).toBe(200);
    expect(forceRes.json().changed).toBe(true);
    expect(forceRes.json().plan.forceOverwrite).toBe(true);
    expect(forceRes.json().plan.displacedDocumentHash).toBe(sha256(newYaml));
    expect(await readFile(join(workflowsDir, 'brand-new.yaml'), 'utf8')).toBe(forcedYaml);

    // 7. retryPlanId against an already-committed plan with matching disk hash returns idempotent success
    const retryRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/brand-new/save-plan',
      payload: {
        retryPlanId: forceRes.json().plan.planId,
      },
    });
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.json().changed).toBe(false);
    expect(retryRes.json().plan.planId).toBe(forceRes.json().plan.planId);

    // 8. Concurrent createNew: true requests allow only one writer (409 for the loser)
    const [raceA, raceB] = await Promise.all([
      server.inject({
        method: 'POST',
        url: '/api/v1/workflows/concurrent-create/save-plan',
        payload: { createNew: true, rawYaml: newYaml },
      }),
      server.inject({
        method: 'POST',
        url: '/api/v1/workflows/concurrent-create/save-plan',
        payload: { createNew: true, rawYaml: forcedYaml },
      }),
    ]);
    const raceStatuses = [raceA.statusCode, raceB.statusCode].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([200, 409]);
  });

  it('POST /save-plan enforces workflows:write and browser-operator guard when widening permissions in secured mode', async () => {
    vi.stubEnv('KB_DEPLOYMENT_MODE', 'secured');
    vi.stubEnv('KB_SECURED_MODE', 'true');
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', INTERNAL_SECRET);

    const baseYaml = `name: Safe Plugin Workflow
version: "1.0.0"
on:
  manual: true
jobs:
  main:
    runsOn: sandbox
    steps:
      - id: read_step
        name: Read step
        uses: plugin:@kb-labs/github/fetch-issue
`;
    await writeFile(join(workflowsDir, 'secured-wf.yaml'), baseYaml, 'utf8');
    const baseHash = sha256(baseYaml);

    const widenedYaml = `name: Safe Plugin Workflow
version: "1.0.0"
on:
  manual: true
jobs:
  main:
    runsOn: sandbox
    steps:
      - id: read_step
        name: Read step
        uses: plugin:@kb-labs/github/fetch-issue
      - id: shell_step
        name: Shell step
        uses: builtin:shell
        with:
          command: echo widened
`;

    // Unauthenticated -> 401
    const unauthRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/secured-wf/save-plan',
      payload: { baseDocumentHash: baseHash, rawYaml: widenedYaml },
    });
    expect(unauthRes.statusCode).toBe(401);

    // Read-only caller -> 403
    const readOnlyHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        source: 'browser-session',
        userId: 'user-ro',
        namespaceId: TENANT_ID,
        projectId: PROJECT_ID,
        tier: 'pro',
        permissions: [PERMISSIONS.WORKFLOWS_READ],
      },
      INTERNAL_SECRET,
    );
    const readOnlyRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/secured-wf/save-plan',
      headers: readOnlyHeaders,
      payload: { baseDocumentHash: baseHash, rawYaml: widenedYaml },
    });
    expect(readOnlyRes.statusCode).toBe(403);

    // PAT (api-token) attempting to widen permissions (adding builtin:shell) -> 403
    const patHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        source: 'api-token',
        userId: 'user-pat',
        tokenId: 'kbl_pat_123',
        namespaceId: TENANT_ID,
        projectId: PROJECT_ID,
        tier: 'pro',
        permissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      },
      INTERNAL_SECRET,
    );
    const patWidenRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/secured-wf/save-plan',
      headers: patHeaders,
      payload: { baseDocumentHash: baseHash, rawYaml: widenedYaml },
    });
    expect(patWidenRes.statusCode).toBe(403);

    // Browser operator session with workflows:write -> 200
    const operatorHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        source: 'browser-session',
        userId: 'user-admin',
        namespaceId: TENANT_ID,
        projectId: PROJECT_ID,
        tier: 'pro',
        assurance: 'browser-operator',
        permissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      },
      INTERNAL_SECRET,
    );
    const operatorRes = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/secured-wf/save-plan',
      headers: operatorHeaders,
      payload: { baseDocumentHash: baseHash, rawYaml: widenedYaml },
    });
    expect(operatorRes.statusCode).toBe(200);
    expect(operatorRes.json().changed).toBe(true);
  });

  it('POST /dry-run performs pure simulation with 0 persisted runs, unknown step branches, and simulated/sandbox_required classification', async () => {
    const runsBefore = await engine.listRuns();
    expect(runsBefore).toHaveLength(0);

    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/release-diamond/dry-run',
      payload: {
        triggerData: { commitSha: 'abc1234' },
        inputs: { environment: 'staging', skipDeploy: false },
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.persistedRuns).toBe(0);
    expect(body.sideEffectsExecuted).toBe(0);

    // Verify 0 runs persisted in the real WorkflowEngine
    const runsAfter = await engine.listRuns();
    expect(runsAfter).toHaveLength(0);

    const stepById = new Map<
      string,
      {
        status: string;
        classification: string;
        conditionResult: string;
        outcome: string;
      }
    >(
      body.steps.map(
        (s: {
          stepKey: string;
          status: string;
          classification: string;
          conditionResult: string;
          outcome: string;
        }) => [s.stepKey, s],
      ),
    );

    // run: shorthand and builtin:shell -> sandbox_required
    expect(stepById.get('init')).toMatchObject({
      classification: 'sandbox_required',
      status: 'sandbox_required',
      outcome: 'run',
    });
    expect(stepById.get('run_tests')).toMatchObject({
      classification: 'sandbox_required',
      status: 'sandbox_required',
      outcome: 'run',
    });

    // External plugin step with no condition -> simulated
    expect(stepById.get('lint_code')).toMatchObject({
      classification: 'simulated',
      status: 'simulated',
      outcome: 'run',
    });

    // Step depending on unexecuted step output -> unknown branch, intrinsic classification simulated
    expect(stepById.get('report_issue')).toMatchObject({
      conditionResult: 'unknown',
      outcome: 'unknown',
      status: 'unknown',
      classification: 'simulated',
    });

    // builtin:wait-event and builtin:approval -> synthetic_decision
    expect(stepById.get('wait_ci')).toMatchObject({
      classification: 'synthetic_decision',
      status: 'synthetic_decision',
    });
    expect(stepById.get('approve_release')).toMatchObject({
      classification: 'synthetic_decision',
      status: 'synthetic_decision',
    });

    // Step with inputs.environment == 'production' when input is 'staging' -> skipped
    expect(stepById.get('create_pr')).toMatchObject({
      conditionResult: 'false',
      outcome: 'skipped',
      status: 'skipped',
      classification: 'simulated',
    });
  });

  it('rejects path traversal and symlink escapes with 400 / 403', async () => {
    // Encoded traversal attempts across all authoring endpoints
    const traversalEndpoints = [
      { method: 'GET' as const, url: '/api/v1/workflows/..%2Fetc%2Fpasswd/source' },
      { method: 'POST' as const, url: '/api/v1/workflows/..%2Fetc%2Fpasswd/patch-preview', payload: {} },
      {
        method: 'POST' as const,
        url: '/api/v1/workflows/..%2Fetc%2Fpasswd/save-plan',
        payload: { baseDocumentHash: 'abc', rawYaml: DIAMOND_WORKFLOW_YAML },
      },
      { method: 'POST' as const, url: '/api/v1/workflows/..%2Fetc%2Fpasswd/dry-run', payload: {} },
    ];

    for (const req of traversalEndpoints) {
      const res = await server.inject(req);
      expect([400, 403]).toContain(res.statusCode);
    }

    // Symlink inside .kb/workflows pointing outside workspace -> 403
    const outsideFile = join(workspaceRoot, 'outside-secret.yaml');
    await writeFile(outsideFile, DIAMOND_WORKFLOW_YAML, 'utf8');
    await symlink(outsideFile, join(workflowsDir, 'escaped-link.yaml'));

    const symlinkRes = await server.inject({
      method: 'GET',
      url: '/api/v1/workflows/escaped-link/source',
    });
    expect(symlinkRes.statusCode).toBe(403);
  });
});
