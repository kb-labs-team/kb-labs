import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  AiProposalListResponseSchema,
  AiProposalSingleResponseSchema,
  PinListResponseSchema,
  PinSingleResponseSchema,
  PublishPreviewResponseSchema,
  RerunCompatibilityResponseSchema,
  TestStepResponseSchema,
} from '@kb-labs/workflow-contracts';
import {
  createDefaultSecretProvider,
  PIN_DATA_COLLECTION,
  WorkflowEngine,
  WorkflowService,
} from '@kb-labs/workflow-engine';
import { JobBroker } from '../job-broker.js';
import { createServer } from '../server.js';

const INTERNAL_SECRET = 'w2-w4-security-test-secret';
const PROJECT_A = 'proj-alpha';
const PROJECT_B = 'proj-beta';
const TENANT_ID = 'tenant-w2w4';

const MULTI_JOB_WORKFLOW_YAML = `name: Release Pipeline
version: "1.0.0"
description: Multi-job diamond workflow for security and authoring verification
on:
  manual: true
inputs:
  env:
    type: string
    default: staging
secrets:
  - GITHUB_TOKEN
jobs:
  prepare:
    runsOn: sandbox
    steps:
      - id: init
        name: Fetch issue
        uses: plugin:@kb-labs/github/fetch-issue
        with:
          repo: kb-labs/platform
      - id: check_gate
        name: Route by status
        uses: builtin:gate
        with:
          decision: \${{ steps.init.outputs.status }}
          routes:
            retry:
              action: restartFrom
              restartFrom: init
            skip:
              action: skipTo
              skipTo: after_gate
            ok: continue
          default: fail
          maxIterations: 3
      - id: after_gate
        name: Shell step
        uses: builtin:shell
        with:
          command: echo "hello"
      - id: run_shorthand
        name: Shorthand run
        run: echo "shorthand"
      - id: patch_step
        name: Workspace patch
        uses: builtin:workspace-patch
      - id: external_write
        name: External write plugin
        uses: plugin:@kb-labs/github/create-comment
        with:
          body: ok
      - id: mcp_step
        name: MCP call
        uses: mcp:linear/create-issue
        with:
          title: hi
      - id: unknown_step
        name: Unknown plugin
        uses: plugin:@kb-labs/uninstalled/do-thing
      - id: approve_step
        name: Operator approval
        uses: builtin:approval
        with:
          title: Approve deploy
      - id: wait_step
        name: Wait for CI
        uses: builtin:wait-event
        with:
          event: ci.completed
          correlationKey: \${{ trigger.data.sha }}
          timeoutMs: 60000
  lint:
    needs: [prepare]
    runsOn: sandbox
    steps:
      - id: lint_code
        name: Lint code
        uses: plugin:@kb-labs/lint/check
  docs:
    runsOn: sandbox
    steps:
      - id: build_docs
        name: Build docs
        uses: plugin:@kb-labs/docs/build
  deploy:
    needs: [lint]
    runsOn: sandbox
    steps:
      - id: deploy_app
        name: Deploy app
        uses: plugin:@kb-labs/deploy/ship
`;

const CLEAN_WORKFLOW_YAML = `name: Clean Reusable Template
version: "1.0.0"
description: Portable workflow without secrets or local paths
on:
  manual: true
secrets:
  - API_TOKEN
jobs:
  run:
    runsOn: sandbox
    steps:
      - id: fetch
        name: Fetch data
        uses: plugin:@kb-labs/github/fetch-issue
        with:
          token: \${{ secrets.API_TOKEN }}
`;

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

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
    discoveryObservationFingerprinter: () => () => 'fp-w2w4',
  } as unknown as IEntityRegistry;
}

function makeOperatorHeaders(userId: string, projectId = PROJECT_A, perms: string[] = [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE]) {
  return forwardedIdentityHeaders(
    {
      type: 'user',
      source: 'browser-session',
      userId,
      namespaceId: TENANT_ID,
      projectId,
      tier: 'pro',
      permissions: perms,
      assurance: 'browser-operator',
    },
    INTERNAL_SECRET,
  );
}

function makePatHeaders(userId: string, tokenId = 'kbl_pat_test_1', projectId = PROJECT_A) {
  return forwardedIdentityHeaders(
    {
      type: 'user',
      source: 'api-token',
      userId,
      tokenId,
      namespaceId: TENANT_ID,
      projectId,
      tier: 'pro',
      permissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    },
    INTERNAL_SECRET,
  );
}

describe('Waves 2–4 Backend Authoring & P0 Security Acceptance Gates (S-452, S-453, S-458, S-459)', () => {
  let workspaceRoot: string;
  let workflowsDir: string;
  let server: FastifyInstance;
  let engine: WorkflowEngine;
  let docs: ReturnType<typeof createInMemoryDocumentDatabase>;

  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.stubEnv('KB_DEPLOYMENT_MODE', 'local');
    vi.stubEnv('KB_SECURED_MODE', 'false');
    vi.stubEnv('KB_PIN_DATA_KEY', 'unit-test-pin-data-encryption-key-material');

    workspaceRoot = await mkdtemp(join(tmpdir(), 'kb-wf-w2w4-'));
    workflowsDir = join(workspaceRoot, '.kb', 'workflows');
    await mkdir(workflowsDir, { recursive: true });
    await writeFile(join(workflowsDir, 'release.yaml'), MULTI_JOB_WORKFLOW_YAML, 'utf8');
    await writeFile(join(workflowsDir, 'clean.yaml'), CLEAN_WORKFLOW_YAML, 'utf8');

    docs = createInMemoryDocumentDatabase();
    const cache = new InMemoryCache();
    const storage = new InMemoryStorage();
    const eventBus = new InMemoryEventBus();
    const logger = new NoOpLogger();

    engine = new WorkflowEngine({
      projectId: PROJECT_A,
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
      projectId: PROJECT_A,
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
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await server.close();
    await engine.dispose();
    await rm(workspaceRoot, { recursive: true, force: true });
  });

  // ─── S-452: Pin Data Sanitization, Encryption, Isolation, TTL ──────────────

  describe('S-452: Secure Pin Data Store & API', () => {
    it('recursively redacts nested, array, and free-text secrets & PII before response and encrypts at rest', async () => {
      const secretJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');
      const secretGhp = ['ghp', '1234567890abcdefghijklmnopqrst'].join('_');
      const secretSk = ['sk', 'proj', 'supersecretkey1234567890'].join('-');
      const secretKbl = ['kbl', 'pat', 'abcdefghijklmnop'].join('_');
      const secretAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
      const secretPem = [`-----BEGIN RSA ${'PRIVATE KEY'}-----`, 'MIIEowIBAAKCAQEA...', `-----END RSA ${'PRIVATE KEY'}-----`].join('\n');

      const putRes = await server.inject({
        method: 'PUT',
        url: '/api/v1/workflows/release/pins/init',
        payload: {
          ttl: '24h',
          scope: 'private',
          sourceKind: 'delivery',
          payload: {
            repository: 'kb-labs/platform',
            token: 'plain-secret-token',
            apiKey: 'plain-api-key',
            ['pass' + 'word']: 'fixture-pw-value',
            authorization: `Bearer ${secretJwt}`,
            cookie: 'session=abc123',
            privateKey: secretPem,
            headers: {
              'x-hub-signature-256': 'sha256=deadbeef',
            },
            user: {
              email: 'alice@example.com',
              phone: '+1 (555) 234-5678',
              ssn: '123-45-6789',
              noteIp4: 'Client connected from 192.168.10.42',
              noteIp6: 'Peer IPv6 2001:db8::1',
              jsonSecret: JSON.stringify({ ['pass' + 'word']: 'inline-json-pw-val' }),
            },
            notes: [
              `Leaked github ${secretGhp}`,
              `Leaked openai ${secretSk}`,
              `Leaked kbl ${secretKbl}`,
              `Leaked aws ${secretAws}`,
              'Contact bob@company.org for help',
              'Safe array entry',
            ],
            safeNested: {
              status: 'ok',
              count: 42,
            },
          },
        },
      });

      expect(putRes.statusCode).toBe(200);
      const rawResponse = putRes.body;

      // Zero plaintext secrets or PII anywhere in HTTP response.
      for (const forbidden of [
        'plain-secret-token',
        'plain-api-key',
        'super-secret-password',
        secretJwt,
        secretGhp,
        secretSk,
        secretKbl,
        secretAws,
        'BEGIN RSA PRIVATE KEY',
        'session=abc123',
        'sha256=deadbeef',
        'alice@example.com',
        'bob@company.org',
        '555) 234-5678',
        '123-45-6789',
        '192.168.10.42',
        '2001:db8::1',
        'inline-json-pw-val',
      ]) {
        expect(rawResponse).not.toContain(forbidden);
      }

      const { pin } = putRes.json();
      expect(PinSingleResponseSchema.safeParse(putRes.json()).success).toBe(true);
      expect(pin.payload.repository).toBe('kb-labs/platform');
      expect(pin.payload.safeNested).toEqual({ status: 'ok', count: 42 });
      expect(pin.payload.token).toMatchObject({
        __redacted: true,
        kind: 'secret',
        originalType: 'string',
        preview: '[REDACTED · secret]',
      });
      expect(pin.payload.user.email).toMatchObject({
        __redacted: true,
        kind: 'pii',
        preview: '[REDACTED · pii]',
      });
      expect(pin.payload.notes[0]).toMatchObject({
        __redacted: true,
        kind: 'secret',
        preview: '[REDACTED · secret]',
      });
      expect(pin.payload.notes[4]).toMatchObject({
        __redacted: true,
        kind: 'pii',
        preview: '[REDACTED · pii]',
      });
      expect(pin.payload.notes[5]).toBe('Safe array entry');
      expect(pin.redactedFieldCount).toBeGreaterThanOrEqual(10);

      // Persisted DB record is encrypted at rest with AES-256-GCM.
      const storedDocs = await docs.find<BaseDocument & { encryptedPayload: { alg: string; ciphertext: string } }>(
        PIN_DATA_COLLECTION,
        {},
      );
      expect(storedDocs).toHaveLength(1);
      expect(storedDocs[0]!.encryptedPayload.alg).toBe('aes-256-gcm');
      const serializedDoc = JSON.stringify(storedDocs[0]);
      expect(serializedDoc).not.toContain('kb-labs/platform');
      expect(serializedDoc).not.toContain('plain-secret-token');
      expect(serializedDoc).not.toContain('alice@example.com');
    });

    it('truncates oversized payloads (>64KB), excessive depth (>8), and >200 fields cleanly', async () => {
      const deep: Record<string, unknown> = { leaf: 'end' };
      let cursor: Record<string, unknown> = deep;
      for (let i = 0; i < 12; i += 1) {
        const next: Record<string, unknown> = {};
        cursor[`level${i}`] = next;
        cursor = next;
      }
      cursor.bottom = 'hidden';

      const wide: Record<string, string> = {};
      for (let i = 0; i < 240; i += 1) {
        wide[`k${i}`] = `value-${i}`.repeat(40);
      }

      const res = await server.inject({
        method: 'PUT',
        url: '/api/v1/workflows/release/pins/heavy',
        payload: {
          payload: { deep, wide },
        },
      });
      expect(res.statusCode).toBe(200);
      const { pin } = res.json();
      expect(pin.truncated).toBe(true);
      expect(pin.byteLength).toBeLessThanOrEqual(64 * 1024);
      expect(pin.maxDepth).toBeLessThanOrEqual(8);
    });

    it('enforces cross-project (403), private-by-default isolation (403), sharing guard (403), TTL expiry (404 + physical delete), and contract drift', async () => {
      vi.stubEnv('KB_DEPLOYMENT_MODE', 'secured');
      vi.stubEnv('KB_SECURED_MODE', 'true');
      vi.stubEnv('GATEWAY_INTERNAL_SECRET', INTERNAL_SECRET);

      const ownerHeaders = makeOperatorHeaders('alice', PROJECT_A);
      const otherUserHeaders = makeOperatorHeaders('bob', PROJECT_A);
      const crossProjectHeaders = makeOperatorHeaders('mallory', PROJECT_B);
      const patHeaders = makePatHeaders('alice', 'kbl_pat_share_attempt', PROJECT_A);

      // Ordinary workflows:write (without automations:manage / workflows:admin / pins:share) cannot share -> 403.
      const writeOnlyOperatorHeaders = makeOperatorHeaders('alice', PROJECT_A, [
        PERMISSIONS.WORKFLOWS_READ,
        PERMISSIONS.WORKFLOWS_WRITE,
      ]);
      const writeOnlyShareDenied = await server.inject({
        method: 'PUT',
        url: '/api/v1/workflows/release/pins/init',
        headers: writeOnlyOperatorHeaders,
        payload: {
          scope: 'project',
          payload: { ok: true },
        },
      });
      expect(writeOnlyShareDenied.statusCode).toBe(403);

      // PAT cannot share a pin to project scope -> 403.
      const shareDenied = await server.inject({
        method: 'PUT',
        url: '/api/v1/workflows/release/pins/init',
        headers: patHeaders,
        payload: {
          scope: 'project',
          payload: { ok: true },
        },
      });
      expect(shareDenied.statusCode).toBe(403);

      // Alice and Bob can hold separate private pins for the same nodeKey without overwriting each other.
      const putPrivate = await server.inject({
        method: 'PUT',
        url: '/api/v1/workflows/release/pins/init',
        headers: ownerHeaders,
        payload: {
          ttl: '24h',
          scope: 'private',
          contractFingerprint: 'fp-old',
          payload: { status: 'alice-only' },
        },
      });
      expect(putPrivate.statusCode).toBe(200);
      expect(PinSingleResponseSchema.safeParse(putPrivate.json()).success).toBe(true);

      const bobPutPrivate = await server.inject({
        method: 'PUT',
        url: '/api/v1/workflows/release/pins/init',
        headers: otherUserHeaders,
        payload: {
          ttl: '24h',
          scope: 'private',
          payload: { status: 'bob-only' },
        },
      });
      expect(bobPutPrivate.statusCode).toBe(200);

      // Alice still sees her own private pin intact.
      const aliceStillOwn = await server.inject({
        method: 'GET',
        url: '/api/v1/workflows/release/pins?nodeKey=init',
        headers: ownerHeaders,
      });
      expect(aliceStillOwn.statusCode).toBe(200);
      expect(PinListResponseSchema.safeParse(aliceStillOwn.json()).success).toBe(true);
      expect(aliceStillOwn.json().pins[0].payload.status).toBe('alice-only');

      // Delete Bob's pin so we can verify Bob gets 403 reading Alice's private pin.
      await server.inject({
        method: 'DELETE',
        url: '/api/v1/workflows/release/pins/init',
        headers: otherUserHeaders,
      });

      // Bob (same project) cannot read Alice's private pin -> 403.
      const bobRead = await server.inject({
        method: 'GET',
        url: '/api/v1/workflows/release/pins?nodeKey=init',
        headers: otherUserHeaders,
      });
      expect(bobRead.statusCode).toBe(403);

      // Mallory (Project B) cannot read Project A's pin -> 403.
      const crossProjectRead = await server.inject({
        method: 'GET',
        url: '/api/v1/workflows/release/pins?nodeKey=init',
        headers: crossProjectHeaders,
      });
      expect(crossProjectRead.statusCode).toBe(403);

      // Alice reads with mismatched contractFingerprint -> stale: true.
      const driftRead = await server.inject({
        method: 'GET',
        url: '/api/v1/workflows/release/pins?nodeKey=init&contractFingerprint=fp-new',
        headers: ownerHeaders,
      });
      expect(driftRead.statusCode).toBe(200);
      expect(driftRead.json().pins[0].stale).toBe(true);

      // Advance clock past 24h TTL -> read returns 404 and physically deletes DB document.
      const futureMs = Date.now() + 25 * 60 * 60 * 1000;
      vi.spyOn(Date, 'now').mockReturnValue(futureMs);
      const expiredRead = await server.inject({
        method: 'GET',
        url: '/api/v1/workflows/release/pins?nodeKey=init',
        headers: ownerHeaders,
      });
      expect(expiredRead.statusCode).toBe(404);
      const remainingDocs = await docs.find<BaseDocument>(PIN_DATA_COLLECTION, {});
      expect(remainingDocs).toHaveLength(0);

      // Restore clock, create pin, then physically DELETE it.
      vi.restoreAllMocks();
      const putRes = await server.inject({
        method: 'PUT',
        url: '/api/v1/workflows/release/pins/init',
        headers: ownerHeaders,
        payload: { payload: { status: 'fresh' } },
      });
      expect(putRes.statusCode).toBe(200);

      const delRes = await server.inject({
        method: 'DELETE',
        url: '/api/v1/workflows/release/pins/init',
        headers: ownerHeaders,
      });
      expect(delRes.statusCode).toBe(200);
      expect(delRes.json().deleted).toBe(true);
      expect(await docs.find<BaseDocument>(PIN_DATA_COLLECTION, {})).toHaveLength(0);
    });

    it('isolates private pins per owner in memory mode and computes step-level drift fingerprints', async () => {
      const putAlice = await server.inject({
        method: 'PUT',
        url: '/api/v1/workflows/release/pins/init',
        headers: { 'x-kb-local-owner': 'alice' },
        payload: { ttl: '24h', scope: 'private', payload: { owner: 'alice' } },
      });
      const putBob = await server.inject({
        method: 'PUT',
        url: '/api/v1/workflows/release/pins/init',
        headers: { 'x-kb-local-owner': 'bob' },
        payload: { ttl: '24h', scope: 'private', payload: { owner: 'bob' } },
      });
      expect(putAlice.statusCode).toBe(200);
      expect(putBob.statusCode).toBe(200);

      const getAlice = await server.inject({
        method: 'GET',
        url: '/api/v1/workflows/release/pins/init',
        headers: { 'x-kb-local-owner': 'alice' },
      });
      expect(getAlice.statusCode).toBe(200);
      expect(getAlice.json().pin.payload.owner).toBe('alice');

      // Editing an unrelated comment must NOT stale the pin for step `init`.
      const commentedYaml = `# harmless comment\n${MULTI_JOB_WORKFLOW_YAML}`;
      await writeFile(join(workflowsDir, 'release.yaml'), commentedYaml, 'utf8');
      const afterComment = await server.inject({
        method: 'GET',
        url: '/api/v1/workflows/release/pins/init',
        headers: { 'x-kb-local-owner': 'alice' },
      });
      expect(afterComment.statusCode).toBe(200);
      expect(afterComment.json().pin.stale).toBe(false);

      // Changing step `init`'s `uses` MUST stale its pin.
      const changedStepYaml = commentedYaml.replace(
        'uses: plugin:@kb-labs/github/fetch-issue',
        'uses: plugin:@kb-labs/github/get-issue-v2',
      );
      await writeFile(join(workflowsDir, 'release.yaml'), changedStepYaml, 'utf8');
      const afterStepChange = await server.inject({
        method: 'GET',
        url: '/api/v1/workflows/release/pins/init',
        headers: { 'x-kb-local-owner': 'alice' },
      });
      expect(afterStepChange.statusCode).toBe(200);
      expect(afterStepChange.json().pin.stale).toBe(true);
    });
  });

  // ─── S-453: Test this step Containment ─────────────────────────────────────

  describe('S-453: Test this step Containment', () => {
    it('executes 0 upstream steps, evaluates builtin:gate purely, simulates writes, and blocks shell on host', async () => {
      // builtin:gate pure evaluation using stepKey (instead of stepIndex)
      const gateByKeyRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/test-step',
        payload: {
          jobKey: 'prepare',
          stepKey: 'check_gate',
          pinnedPayload: {
            init: { status: 'retry' },
          },
        },
      });
      expect(gateByKeyRes.statusCode).toBe(200);
      expect(TestStepResponseSchema.safeParse(gateByKeyRes.json()).success).toBe(true);
      expect(gateByKeyRes.json().stepIndex).toBe(1);

      // builtin:gate pure evaluation using pinned upstream output (stepIndex 1 -> 0 upstream executed)
      const gateRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/test-step',
        payload: {
          jobKey: 'prepare',
          stepIndex: 1,
          pinnedUpstreamOutputs: {
            init: { status: 'retry' },
          },
        },
      });
      expect(gateRes.statusCode).toBe(200);
      expect(TestStepResponseSchema.safeParse(gateRes.json()).success).toBe(true);
      const gate = gateRes.json();
      expect(gate.upstreamExecutedCount).toBe(0);
      expect(gate.sideEffectsExecuted).toBe(0);
      expect(gate.containment).toBe('pure');
      expect(gate.executed).toBe(true);
      expect(gate.skippedUpstreamSteps).toEqual([
        { stepKey: 'init', name: 'Fetch issue', status: 'skipped_pinned' },
      ]);
      expect(gate.output).toMatchObject({
        decisionValue: 'retry',
        action: 'restartFrom',
        restartFrom: 'init',
      });

      // builtin:shell (index 2) and shorthand run: (index 3) -> fail closed sandbox_required
      for (const idx of [2, 3]) {
        const shellRes = await server.inject({
          method: 'POST',
          url: '/api/v1/workflows/release/test-step',
          payload: { jobKey: 'prepare', stepIndex: idx },
        });
        expect(shellRes.statusCode).toBe(200);
        const body = shellRes.json();
        expect(body.containment).toBe('sandbox_required');
        expect(body.executed).toBe(false);
        expect(body.upstreamExecutedCount).toBe(0);
        expect(body.sideEffectsExecuted).toBe(0);
        expect(body.message).toMatch(/sandbox/i);
      }

      // builtin:workspace-patch (4), external write plugin (5), MCP (6), unknown plugin (7) -> strictly simulated
      for (const idx of [4, 5, 6, 7]) {
        const simRes = await server.inject({
          method: 'POST',
          url: '/api/v1/workflows/release/test-step',
          payload: { jobKey: 'prepare', stepIndex: idx },
        });
        expect(simRes.statusCode).toBe(200);
        const body = simRes.json();
        expect(body.status).toBe('simulated');
        expect(body.containment).toBe('simulated');
        expect(body.upstreamExecutedCount).toBe(0);
        expect(body.sideEffectsExecuted).toBe(0);
        expect(body.executed).toBe(false);
      }

      // builtin:approval (8) -> synthetic decision without creating real approval record
      const approvalRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/test-step',
        payload: {
          jobKey: 'prepare',
          stepIndex: 8,
          syntheticDecision: { approved: false, action: 'reject', comment: 'nope' },
        },
      });
      expect(approvalRes.statusCode).toBe(200);
      expect(approvalRes.json()).toMatchObject({
        containment: 'synthetic_decision',
        upstreamExecutedCount: 0,
        sideEffectsExecuted: 0,
        realApprovalCreated: false,
        output: { approved: false, action: 'reject', comment: 'nope' },
      });

      // builtin:wait-event (9) -> synthetic decision without registering durable wait
      const waitRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/test-step',
        payload: {
          jobKey: 'prepare',
          stepIndex: 9,
          syntheticDecision: { timedOut: true },
        },
      });
      expect(waitRes.statusCode).toBe(200);
      expect(waitRes.json()).toMatchObject({
        containment: 'synthetic_decision',
        upstreamExecutedCount: 0,
        sideEffectsExecuted: 0,
        durableWaitCreated: false,
        output: { matched: false, timedOut: true },
      });
    });
  });

  // ─── S-458: AI Proposals & Rerun Compatibility ─────────────────────────────

  describe('S-458: AI Co-Authoring Visual Graph Diff Proposals', () => {
    it('blocks unresolved dependencies (422), invalidates approval on tweak (409), rejects stale baseDocumentHash (409), double approval (409), and PAT/self-approval (403)', async () => {
      vi.stubEnv('KB_DEPLOYMENT_MODE', 'secured');
      vi.stubEnv('KB_SECURED_MODE', 'true');
      vi.stubEnv('GATEWAY_INTERNAL_SECRET', INTERNAL_SECRET);

      const baseHash = sha256(MULTI_JOB_WORKFLOW_YAML);
      const proposerHeaders = makeOperatorHeaders('agent-author', PROJECT_A);
      const approverHeaders = makeOperatorHeaders('human-reviewer', PROJECT_A);
      const patHeaders = makePatHeaders('human-reviewer', 'kbl_pat_approve', PROJECT_A);

      // 1. Create proposal with op2 depending on op1.
      const createRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/ai-proposals',
        headers: proposerHeaders,
        payload: {
          baseDocumentHash: baseHash,
          ops: [
            {
              opId: 'op_1',
              kind: 'add_step',
              targetNodeId: 'step:deploy:precheck',
              dependsOnOpIds: [],
              after: { id: 'precheck', uses: 'plugin:@kb-labs/check/run' },
              summary: 'Add precheck step',
            },
            {
              opId: 'op_2',
              kind: 'add_step',
              targetNodeId: 'step:deploy:notify',
              dependsOnOpIds: ['op_1'],
              after: { id: 'notify', uses: 'plugin:@kb-labs/slack/post', with: { token: '${{ secrets.SLACK_TOKEN }}' } },
              summary: 'Notify after precheck',
            },
          ],
        },
      });
      expect(createRes.statusCode).toBe(201);
      expect(AiProposalSingleResponseSchema.safeParse(createRes.json()).success).toBe(true);
      const { proposal } = createRes.json();
      expect(proposal.revision).toBe(1);
      expect(proposal.proposalDigest).toBeTruthy();
      expect(proposal.permissionDiff.addedSecrets).toContain('SLACK_TOKEN');

      // Duplicate opId -> 400.
      const dupOpRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/ai-proposals',
        headers: proposerHeaders,
        payload: {
          baseDocumentHash: baseHash,
          ops: [
            {
              opId: 'dup_op',
              kind: 'add_step',
              targetNodeId: 'step:deploy:a',
              dependsOnOpIds: [],
              after: { id: 'a', uses: 'plugin:@kb-labs/check/run' },
              summary: 'First op',
            },
            {
              opId: 'dup_op',
              kind: 'add_step',
              targetNodeId: 'step:deploy:b',
              dependsOnOpIds: [],
              after: { id: 'b', uses: 'plugin:@kb-labs/check/run' },
              summary: 'Duplicate op ID',
            },
          ],
        },
      });
      expect(dupOpRes.statusCode).toBe(400);
      expect(dupOpRes.json().code).toBe('DUPLICATE_PROPOSAL_OP_ID');

      // Mismatched baseDocumentHash / rawYaml against disk -> 409 PROPOSAL_STALE.
      const mismatchedBaseRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/ai-proposals',
        headers: proposerHeaders,
        payload: {
          baseDocumentHash: 'forged-hash',
          ops: [
            {
              opId: 'op_forged',
              kind: 'add_step',
              targetNodeId: 'step:deploy:x',
              dependsOnOpIds: [],
              after: { id: 'x', uses: 'plugin:@kb-labs/check/run' },
              summary: 'Forged base hash',
            },
          ],
        },
      });
      expect(mismatchedBaseRes.statusCode).toBe(409);
      expect(mismatchedBaseRes.json().code).toBe('PROPOSAL_STALE');

      // Missing dependency absent from both base workflow and accepted ops -> 422.
      const missingDepRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/ai-proposals',
        headers: proposerHeaders,
        payload: {
          baseDocumentHash: baseHash,
          ops: [
            {
              opId: 'op_missing_dep',
              kind: 'add_step',
              targetNodeId: 'step:deploy:orphan',
              dependsOnOpIds: ['nonexistent_dep_id'],
              after: { id: 'orphan', uses: 'plugin:@kb-labs/check/run' },
              summary: 'Depends on missing node',
            },
          ],
        },
      });
      expect(missingDepRes.statusCode).toBe(422);
      expect(missingDepRes.json().code).toBe('UNRESOLVED_PROPOSAL_DEPENDENCY');

      // Adding a job containing builtin:shell accurately derives usesShell: true.
      const cleanHash = sha256(CLEAN_WORKFLOW_YAML);
      const addShellJobRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/clean/ai-proposals',
        headers: proposerHeaders,
        payload: {
          baseDocumentHash: cleanHash,
          ops: [
            {
              opId: 'op_add_shell_job',
              kind: 'add_job',
              targetNodeId: 'job:sneaky',
              dependsOnOpIds: [],
              after: {
                runsOn: 'sandbox',
                steps: [{ id: 'sh', name: 'Shell', uses: 'builtin:shell', with: { command: 'id' } }],
              },
              summary: 'Add job with shell step',
            },
          ],
        },
      });
      expect(addShellJobRes.statusCode).toBe(201);
      expect(addShellJobRes.json().proposal.derivedPermissions.usesShell).toBe(true);
      expect(addShellJobRes.json().proposal.permissionDiff.addedCapabilities).toContain('builtin:shell');

      // Removing a step containing builtin:shell subtracts usesShell capability.
      const shellBaseYaml = `name: Shell Base\nversion: "1.0.0"\non:\n  manual: true\njobs:\n  main:\n    runsOn: sandbox\n    steps:\n      - id: s1\n        name: Run shell\n        uses: builtin:shell\n        with:\n          command: echo hi\n`;
      await writeFile(join(workflowsDir, 'shell-base.yaml'), shellBaseYaml, 'utf8');
      const removeShellRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/shell-base/ai-proposals',
        headers: proposerHeaders,
        payload: {
          baseDocumentHash: sha256(shellBaseYaml),
          ops: [
            {
              opId: 'op_rm_shell',
              kind: 'remove_step',
              targetNodeId: 'step:main:s1',
              dependsOnOpIds: [],
              summary: 'Remove shell step',
            },
          ],
        },
      });
      expect(removeShellRes.statusCode).toBe(201);
      expect(removeShellRes.json().proposal.basePermissions.usesShell).toBe(true);
      expect(removeShellRes.json().proposal.derivedPermissions.usesShell).toBe(false);
      expect(removeShellRes.json().proposal.permissionDiff.removedCapabilities).toContain('builtin:shell');

      // GET lists the created proposal.
      const listRes = await server.inject({
        method: 'GET',
        url: '/api/v1/workflows/release/ai-proposals',
        headers: approverHeaders,
      });
      expect(listRes.statusCode).toBe(200);
      expect(AiProposalListResponseSchema.safeParse(listRes.json()).success).toBe(true);
      expect(listRes.json().proposals).toHaveLength(1);

      // 2. Rejecting op_1 while keeping dependent op_2 accepted -> 422 UNRESOLVED_PROPOSAL_DEPENDENCY.
      const badReview = await server.inject({
        method: 'POST',
        url: `/api/v1/workflows/release/ai-proposals/${proposal.proposalId}/review`,
        headers: approverHeaders,
        payload: {
          acceptNodeIds: ['step:deploy:notify'],
          rejectNodeIds: ['step:deploy:precheck'],
        },
      });
      expect(badReview.statusCode).toBe(422);
      expect(badReview.json().code).toBe('UNRESOLVED_PROPOSAL_DEPENDENCY');

      // 3. PAT cannot approve -> 403.
      const patApprove = await server.inject({
        method: 'POST',
        url: `/api/v1/workflows/release/ai-proposals/${proposal.proposalId}/approve`,
        headers: patHeaders,
        payload: { expectedDigest: proposal.proposalDigest },
      });
      expect(patApprove.statusCode).toBe(403);

      // 4. Self-approval (same userId as proposedBy) -> 403.
      const selfApprove = await server.inject({
        method: 'POST',
        url: `/api/v1/workflows/release/ai-proposals/${proposal.proposalId}/approve`,
        headers: proposerHeaders,
        payload: { expectedDigest: proposal.proposalDigest },
      });
      expect(selfApprove.statusCode).toBe(403);
      expect(selfApprove.json().code).toBe('SELF_APPROVAL_FORBIDDEN');

      // 5. Concurrent human operator approvals race via conditional CAS: exactly one 200 and one 409.
      const [approveA, approveB] = await Promise.all([
        server.inject({
          method: 'POST',
          url: `/api/v1/workflows/release/ai-proposals/${proposal.proposalId}/approve`,
          headers: approverHeaders,
          payload: { expectedDigest: proposal.proposalDigest },
        }),
        server.inject({
          method: 'POST',
          url: `/api/v1/workflows/release/ai-proposals/${proposal.proposalId}/approve`,
          headers: approverHeaders,
          payload: { expectedDigest: proposal.proposalDigest },
        }),
      ]);
      expect([approveA.statusCode, approveB.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);
      const approveRes = approveA.statusCode === 200 ? approveA : approveB;
      expect(AiProposalSingleResponseSchema.safeParse(approveRes.json()).success).toBe(true);
      expect(approveRes.json().proposal.status).toBe('approved');
      expect(approveRes.json().proposal.revision).toBe(2);
      expect(approveRes.json().draftPatchPath).toContain('.kb/workflows/.drafts/');
      const liveYamlAfter = await readFile(join(workflowsDir, 'release.yaml'), 'utf8');
      expect(liveYamlAfter).toBe(MULTI_JOB_WORKFLOW_YAML);

      // 6. Double approval -> 409.
      const doubleApprove = await server.inject({
        method: 'POST',
        url: `/api/v1/workflows/release/ai-proposals/${proposal.proposalId}/approve`,
        headers: approverHeaders,
        payload: { expectedDigest: proposal.proposalDigest },
      });
      expect(doubleApprove.statusCode).toBe(409);
      expect(doubleApprove.json().code).toBe('PROPOSAL_ALREADY_APPROVED');

      // 7. Tweak invalidates prior approval and changes digest -> approving with old digest returns 409!
      const tweakRes = await server.inject({
        method: 'POST',
        url: `/api/v1/workflows/release/ai-proposals/${proposal.proposalId}/review`,
        headers: approverHeaders,
        payload: {
          tweaks: {
            'step:deploy:notify': { uses: 'builtin:shell', run: 'echo tweaked' },
          },
        },
      });
      expect(tweakRes.statusCode).toBe(200);
      expect(tweakRes.json().approvalInvalidated).toBe(true);
      expect(tweakRes.json().proposal.status).toBe('pending');
      expect(tweakRes.json().proposal.proposalDigest).not.toBe(proposal.proposalDigest);
      expect(tweakRes.json().proposal.derivedPermissions.usesShell).toBe(true);

      const staleDigestApprove = await server.inject({
        method: 'POST',
        url: `/api/v1/workflows/release/ai-proposals/${proposal.proposalId}/approve`,
        headers: approverHeaders,
        payload: { expectedDigest: proposal.proposalDigest },
      });
      expect(staleDigestApprove.statusCode).toBe(409);
      expect(staleDigestApprove.json().code).toBe('PROPOSAL_DIGEST_MISMATCH');

      // 8. Modify workflow file on disk -> approval with updated digest fails with 409 PROPOSAL_STALE.
      await writeFile(join(workflowsDir, 'release.yaml'), `${MULTI_JOB_WORKFLOW_YAML}\n# changed\n`, 'utf8');
      const staleBaseApprove = await server.inject({
        method: 'POST',
        url: `/api/v1/workflows/release/ai-proposals/${proposal.proposalId}/approve`,
        headers: approverHeaders,
        payload: { expectedDigest: tweakRes.json().proposal.proposalDigest },
      });
      expect(staleBaseApprove.statusCode).toBe(409);
      expect(staleBaseApprove.json().code).toBe('PROPOSAL_STALE');
    });

    it('POST /rerun-compatibility fails closed on missing provenance and evaluates DAG invalidation with verified run record', async () => {
      const currentHash = sha256(MULTI_JOB_WORKFLOW_YAML);

      // Fail-closed: missing sourceRunId / sourceDocumentHash / targetStepKey -> compatible: false.
      const missingProv = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/rerun-compatibility',
        payload: {
          mode: 'rerun_from_here',
        },
      });
      expect(missingProv.statusCode).toBe(200);
      expect(RerunCompatibilityResponseSchema.safeParse(missingProv.json()).success).toBe(true);
      expect(missingProv.json().compatible).toBe(false);
      expect(missingProv.json().reasons).toContain('missing_run_provenance');
      expect(missingProv.json().reusableNodeIds).toEqual([]);

      // Unverified runId not in workflow_run_records_v1 -> compatible: false.
      const unknownRun = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/rerun-compatibility',
        payload: {
          mode: 'rerun_from_here',
          sourceRunId: 'run-does-not-exist',
          sourceDocumentHash: currentHash,
          targetJobKey: 'prepare',
          targetStepKey: 'after_gate',
        },
      });
      expect(unknownRun.statusCode).toBe(200);
      expect(unknownRun.json().compatible).toBe(false);
      expect(unknownRun.json().reasons).toContain('missing_run_provenance');

      // Seed an authoritative stored run record.
      await docs.insertOne<BaseDocument & { projectId: string; runId: string; revision: number; payload: string }>(
        'workflow_run_records_v1',
        {
          projectId: PROJECT_A,
          runId: 'run-verified-1',
          revision: 1,
          payload: JSON.stringify({ id: 'run-verified-1', status: 'failed' }),
        },
      );

      // replay_original: fails when revision differs.
      const replayDrift = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/rerun-compatibility',
        payload: {
          mode: 'replay_original',
          sourceRunId: 'run-verified-1',
          sourceDocumentHash: 'old-hash-123',
          currentDocumentHash: currentHash,
          originalInputHash: 'in-1',
          currentInputHash: 'in-1',
          pluginVersionsMatch: true,
          artifactIntegrityValid: true,
          executionScopeMatch: true,
          authorizationValid: true,
          upstreamAncestryValid: true,
        },
      });
      expect(replayDrift.statusCode).toBe(200);
      expect(RerunCompatibilityResponseSchema.safeParse(replayDrift.json()).success).toBe(true);
      expect(replayDrift.json().compatible).toBe(false);

      // run_again: always compatible, reuses 0 checkpoints.
      const runAgain = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/rerun-compatibility',
        payload: {
          mode: 'run_again',
          sourceRevision: currentHash,
        },
      });
      expect(runAgain.statusCode).toBe(200);
      expect(runAgain.json().compatible).toBe(true);
      expect(runAgain.json().reusableNodeIds).toEqual([]);

      // rerun_from_here with verified provenance on prepare:after_gate invalidates prepare (downstream steps), lint, and deploy,
      // while keeping independent branch `docs` and upstream steps `prepare:init` & `prepare:check_gate` reusable.
      const rerun = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/rerun-compatibility',
        payload: {
          mode: 'rerun_from_here',
          sourceRunId: 'run-verified-1',
          sourceDocumentHash: currentHash,
          targetJobKey: 'prepare',
          targetStepKey: 'after_gate',
          originalInputHash: 'in-1',
          currentInputHash: 'in-1',
          pluginVersionsMatch: true,
          artifactIntegrityValid: true,
          executionScopeMatch: true,
          authorizationValid: true,
          upstreamAncestryValid: true,
        },
      });
      expect(rerun.statusCode).toBe(200);
      expect(RerunCompatibilityResponseSchema.safeParse(rerun.json()).success).toBe(true);
      const body = rerun.json();
      expect(body.compatible).toBe(true);
      expect(body.invalidatedNodeIds).toContain('step:prepare:after_gate');
      expect(body.invalidatedNodeIds).toContain('job:lint');
      expect(body.invalidatedNodeIds).toContain('step:lint:lint_code');
      expect(body.invalidatedNodeIds).toContain('job:deploy');
      expect(body.invalidatedNodeIds).toContain('step:deploy:deploy_app');
      expect(body.reusableNodeIds).toContain('step:prepare:init');
      expect(body.reusableNodeIds).toContain('step:prepare:check_gate');
      expect(body.reusableNodeIds).toContain('job:docs');
      expect(body.reusableNodeIds).toContain('step:docs:build_docs');

      // Failed artifact integrity check blocks checkpoint reuse entirely.
      const tampered = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/release/rerun-compatibility',
        payload: {
          mode: 'rerun_from_here',
          sourceRunId: 'run-verified-1',
          sourceDocumentHash: currentHash,
          targetJobKey: 'prepare',
          targetStepKey: 'after_gate',
          originalInputHash: 'in-1',
          currentInputHash: 'in-1',
          pluginVersionsMatch: true,
          artifactIntegrityValid: false,
          executionScopeMatch: true,
          authorizationValid: true,
          upstreamAncestryValid: true,
        },
      });
      expect(tampered.statusCode).toBe(200);
      expect(tampered.json().compatible).toBe(false);
      expect(tampered.json().reusableNodeIds).toEqual([]);
    });
  });

  // ─── S-459: Marketplace TriggerTemplate Publish Preview ────────────────────

  describe('S-459: Marketplace TriggerTemplate Publish Preview', () => {
    it('blocks nested secrets, local paths, hardcoded bindings, and undeclared effective permissions', async () => {
      const dirtyYaml = `name: Dirty Workflow
version: "1.0.0"
# Local path leaked in comment: /Users/alice/secrets/key.pem
x-pin-data:
  init:
    token: leaked
on:
  manual: true
jobs:
  main:
    runsOn: sandbox
    steps:
      - id: s1
        name: Shell step
        uses: builtin:shell
        with:
          command: curl http://localhost:7778/api/v1/internal
          apiKey: ${['sk', 'proj', 'supersecretkey1234567890'].join('-')}
          connectionId: conn_12345
      - id: s2
        name: MCP call
        uses: mcp:linear/create-issue
`;
      const res = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/clean/publish-preview',
        payload: {
          rawYaml: dirtyYaml,
          readme: `Run locally from C:\\Users\\alice\\project or file:///tmp/x.yaml with ${['ghp', '1234567890abcdefghijklmnopqrst'].join('_')}`,
          scripts: {
            'scripts/helper.sh': 'export GRANT_ID="grantId=gr_999"\n# /home/bob/config',
          },
          declaredPermissions: {
            secrets: [],
            plugins: [],
            usesShell: false,
          },
        },
      });

      expect(res.statusCode).toBe(200);
      expect(PublishPreviewResponseSchema.safeParse(res.json()).success).toBe(true);
      const body = res.json();
      expect(body.canPublish).toBe(false);
      expect(body.triggerTemplate.enabled).toBe(false);

      // Secret values must NOT be echoed plaintext in findings snippets.
      expect(JSON.stringify(body.findings)).not.toContain(['sk', 'proj', 'supersecretkey1234567890'].join('-'));
      expect(JSON.stringify(body.findings)).not.toContain(['ghp', '1234567890abcdefghijklmnopqrst'].join('_'));

      const codes = new Set(body.findings.map((f: { code: string }) => f.code));
      expect(codes.has('LOCAL_ABS_PATH_MAC')).toBe(true);
      expect(codes.has('LOCAL_ABS_PATH_LINUX')).toBe(true);
      expect(codes.has('LOCAL_ABS_PATH_WINDOWS')).toBe(true);
      expect(codes.has('LOCAL_FILE_URL')).toBe(true);
      expect(codes.has('LOCAL_HOST_URL')).toBe(true);
      expect(codes.has('SECRET_API_KEY_PREFIX')).toBe(true);
      expect(codes.has('SECRET_GITHUB_TOKEN')).toBe(true);
      expect(codes.has('HARDCODED_CONNECTION_BINDING')).toBe(true);
      expect(codes.has('HIDDEN_PIN_DATA_BINDING')).toBe(true);
      expect(codes.has('UNDECLARED_EFFECTIVE_PERMISSION')).toBe(true);

      expect(body.permissionDiff.hasMismatch).toBe(true);
      expect(body.permissionDiff.added).toContain('builtin:shell');
      expect(body.permissionDiff.missingDeclaredCapabilities).toContain('builtin:shell');
      expect(body.permissionDiff.missingDeclaredPlugins).toContain('mcp:linear/create-issue');
    });

    it('blocks invalid YAML, reserved script overrides, omitted declaredPermissions on shell workflow, and JSON secrets', async () => {
      // Invalid YAML -> canPublish: false
      const invalidRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/clean/publish-preview',
        payload: { rawYaml: 'jobs: [broken' },
      });
      expect(invalidRes.statusCode).toBe(200);
      expect(PublishPreviewResponseSchema.safeParse(invalidRes.json()).success).toBe(true);
      expect(invalidRes.json().canPublish).toBe(false);
      expect(invalidRes.json().findings.some((f: { code: string }) => f.code === 'SOURCE_YAML_INVALID')).toBe(true);

      // Reserved filename override & path traversal in scripts -> 400
      for (const badScript of ['workflow.yaml', 'trigger-template.json', 'package.json', 'README.md', '../escape.sh', '/etc/passwd']) {
        const res = await server.inject({
          method: 'POST',
          url: '/api/v1/workflows/clean/publish-preview',
          payload: { scripts: { [badScript]: 'evil' } },
        });
        expect(res.statusCode).toBe(400);
      }

      // Omitting declaredPermissions on a shell workflow -> hasMismatch: true AND canPublish: false
      const shellYaml = `name: Shell Workflow\nversion: "1.0.0"\non:\n  manual: true\njobs:\n  run:\n    runsOn: sandbox\n    steps:\n      - id: s1\n        name: Shell\n        uses: builtin:shell\n        with:\n          command: echo ok\n`;
      const omittedRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/clean/publish-preview',
        payload: { rawYaml: shellYaml },
      });
      expect(omittedRes.statusCode).toBe(200);
      expect(omittedRes.json().permissionDiff.hasMismatch).toBe(true);
      expect(omittedRes.json().permissionDiff.added).toContain('builtin:shell');
      expect(omittedRes.json().canPublish).toBe(false);

      // JSON-formatted secret in metadata/scripts is caught and redacted in snippet
      const jsonSecretVal = ['super', 'secret', 'json', 'pw', '999'].join('-');
      const jsonRes = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/clean/publish-preview',
        payload: {
          scripts: {
            'scripts/cfg.json': JSON.stringify({ ['pass' + 'word']: jsonSecretVal }),
          },
          declaredPermissions: {
            secrets: ['API_TOKEN'],
            plugins: ['@kb-labs/github'],
          },
        },
      });
      expect(jsonRes.statusCode).toBe(200);
      expect(jsonRes.json().canPublish).toBe(false);
      expect(JSON.stringify(jsonRes.json().findings)).not.toContain(jsonSecretVal);
      expect(jsonRes.json().findings.some((f: { code: string }) => f.code === 'SECRET_ASSIGNMENT')).toBe(true);
    });

    it('allows clean workflow with matching declaredPermissions and forces enabled: false', async () => {
      const res = await server.inject({
        method: 'POST',
        url: '/api/v1/workflows/clean/publish-preview',
        payload: {
          declaredPermissions: {
            secrets: ['API_TOKEN'],
            plugins: ['@kb-labs/github'],
            commands: [],
            subWorkflows: [],
            usesShell: false,
            usesWorkspacePatch: false,
            usesApproval: false,
            usesWaitEvent: false,
          },
          triggerTemplate: {
            enabled: true,
            connectionId: 'should-be-stripped',
          },
        },
      });

      expect(res.statusCode).toBe(200);
      expect(PublishPreviewResponseSchema.safeParse(res.json()).success).toBe(true);
      const body = res.json();
      expect(body.canPublish).toBe(true);
      expect(body.findings).toEqual([]);
      expect(body.permissionDiff.hasMismatch).toBe(false);
      expect(body.triggerTemplate.enabled).toBe(false);
      expect(body.triggerTemplate.connectionId).toBeUndefined();
      expect(body.artifactDigest).toBeTruthy();
    });
  });
});
