import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/shared-testing-e2e/cli';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import { makeClient } from '../helpers/defaults.js';
import { WorkflowDaemonClient } from '../../http-client.js';
import triggersListCommand from '../../commands/triggers-list.js';
import { triggersDisableCommand, triggersEnableCommand } from '../../commands/triggers-set-enabled.js';
import triggersTestCommand from '../../commands/triggers-test.js';
import triggersImportCommand from '../../commands/triggers-import.js';
import deliveriesListCommand from '../../commands/deliveries-list.js';
import deliveriesReplayCommand from '../../commands/deliveries-replay.js';
import { triggerAndDeliveryCommandDeclarations, triggerAndDeliveryCommands } from '../../manifest.js';

vi.mock('../../http-client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../http-client.js')>(),
  WorkflowDaemonClient: vi.fn(function WorkflowDaemonClientMock() {}),
}));

const MockedClient = vi.mocked(WorkflowDaemonClient);

describe('workflow triggers and deliveries CLI', () => {
  let tempDir: string;

  beforeEach(() => {
    MockedClient.mockReset();
    tempDir = mkdtempSync(join(tmpdir(), 'workflow-triggers-cli-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('registers all 7 trigger and delivery commands in manifest', () => {
    expect(Object.keys(triggerAndDeliveryCommands).sort()).toEqual([
      'deliveriesList',
      'deliveriesReplay',
      'triggersDisable',
      'triggersEnable',
      'triggersImport',
      'triggersList',
      'triggersTest',
    ]);
    expect(Object.keys(triggerAndDeliveryCommandDeclarations).sort()).toEqual([
      'deliveriesList',
      'deliveriesReplay',
      'triggersDisable',
      'triggersEnable',
      'triggersImport',
      'triggersList',
      'triggersTest',
    ]);
  });

  it('lists triggers with optional --enabled filter as JSON and table output', async () => {
    const requests: string[] = [];
    const response = {
      triggers: [
        {
          id: 'trg_ci_repair',
          source: 'conn:gh-main',
          event: 'github.workflow_run.completed',
          workflowRef: 'ci-repair',
          enabled: true,
          revision: 'rev-1',
        },
        {
          id: 'trg_nightly_audit',
          source: 'service:ops',
          event: 'ops.incident.opened',
          workflowRef: 'incident-triage',
          enabled: false,
          pausedReason: 'paused',
          revision: 'rev-2',
        },
      ],
    };
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({
        requestServiceOperation: async (request) => {
          requests.push(`${request.method} ${request.path}`);
          return { ok: true, statusCode: 200, payload: { ok: true, data: response } };
        },
      });
    });

    const { ui, captured } = createCapturedUI();
    const jsonResult = await triggersListCommand.execute(
      createMockContext({ ui }),
      mockCLIInput({ flags: { json: true } }),
    );
    expect(jsonResult).toEqual(response);

    const enabledResult = await triggersListCommand.execute(
      createMockContext({ ui }),
      mockCLIInput({ flags: { enabled: true, json: true } }),
    );
    expect(enabledResult).toEqual(response);

    await triggersListCommand.execute(
      createMockContext({ ui }),
      mockCLIInput({ flags: { enabled: false } }),
    );
    expect(captured.table.length).toBe(1);
    expect(requests).toEqual([
      'GET /triggers',
      'GET /triggers?enabled=true',
      'GET /triggers?enabled=false',
    ]);
  });

  // case: S-437.1
  it('pauses and re-enables a trigger via project-scoped routes and preserves paused state output', async () => {
    const requests: Array<{ method: string; path: string }> = [];
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({
        requestServiceOperation: async (request) => {
          requests.push({ method: request.method, path: request.path });
          const enabled = request.path.endsWith('/enable');
          return {
            ok: true,
            statusCode: 200,
            payload: {
              ok: true,
              data: {
                id: 'trg_ci_repair',
                enabled,
                resumeMode: enabled ? 'skip_missed' : undefined,
                suppressedWhilePaused: enabled ? 3 : 0,
              },
            },
          };
        },
      });
    });

    const context = createMockContext({ ui: createCapturedUI().ui });
    const disabled = await triggersDisableCommand.execute(
      context,
      mockCLIInput({ argv: ['trg_ci_repair'], flags: { json: true } }),
    );
    const enabled = await triggersEnableCommand.execute(
      context,
      mockCLIInput({ argv: ['trg_ci_repair'], flags: { json: true } }),
    );

    expect(disabled).toEqual({
      id: 'trg_ci_repair',
      enabled: false,
      suppressedWhilePaused: 0,
    });
    expect(enabled).toEqual({
      id: 'trg_ci_repair',
      enabled: true,
      resumeMode: 'skip_missed',
      suppressedWhilePaused: 3,
    });
    expect(requests).toEqual([
      { method: 'POST', path: '/triggers/trg_ci_repair/disable' },
      { method: 'POST', path: '/triggers/trg_ci_repair/enable' },
    ]);
  });

  // case: S-437.1
  it('rejects missing or empty trigger ID before dispatch on enable and disable', async () => {
    const requestServiceOperation = vi.fn();
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({ requestServiceOperation });
    });
    const context = createMockContext({ ui: createCapturedUI().ui });

    for (const argv of [[], ['']]) {
      const enabled = await triggersEnableCommand.execute(context, mockCLIInput({ argv, flags: { json: true } }));
      const disabled = await triggersDisableCommand.execute(context, mockCLIInput({ argv, flags: { json: true } }));
      expect(enabled).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', details: { field: 'id' } } });
      expect(disabled).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', details: { field: 'id' } } });
    }
    expect(requestServiceOperation).not.toHaveBeenCalled();
  });

  // case: S-439.2
  it('runs a dry-run trigger test with inline JSON and file payload without creating runs', async () => {
    const capturedRequests: Array<{ method: string; path: string; payload: unknown }> = [];
    const dryRunResponse = {
      matched: true,
      mappedInputs: { repo: 'kb-labs/core', sha: 'abc123' },
      runsCreated: 0,
    };
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({
        requestServiceOperation: async (request) => {
          capturedRequests.push({ method: request.method, path: request.path, payload: request.payload });
          return { ok: true, statusCode: 200, payload: { ok: true, data: dryRunResponse } };
        },
      });
    });

    const payloadPath = join(tempDir, 'github-event.json');
    writeFileSync(payloadPath, JSON.stringify({ repository: { full_name: 'kb-labs/core' }, sha: 'abc123' }), 'utf8');

    const { ui } = createCapturedUI();
    const inlineResult = await triggersTestCommand.execute(
      createMockContext({ ui }),
      mockCLIInput({ argv: ['trg_ci_repair'], flags: { payload: '{"action":"completed"}', json: true } }),
    );
    const fileResult = await triggersTestCommand.execute(
      createMockContext({ ui }),
      mockCLIInput({ argv: ['trg_ci_repair'], flags: { payload: payloadPath, json: true } }),
    );

    expect(inlineResult).toEqual(dryRunResponse);
    expect(fileResult).toEqual(dryRunResponse);
    expect(capturedRequests).toEqual([
      {
        method: 'POST',
        path: '/triggers/trg_ci_repair/test',
        payload: { dryRun: true, payload: { action: 'completed' } },
      },
      {
        method: 'POST',
        path: '/triggers/trg_ci_repair/test',
        payload: { dryRun: true, payload: { repository: { full_name: 'kb-labs/core' }, sha: 'abc123' } },
      },
    ]);
  });

  // case: S-439.2
  it('validates trigger test ID and malformed payload before dispatch', async () => {
    const requestServiceOperation = vi.fn();
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({ requestServiceOperation });
    });
    const context = createMockContext({ ui: createCapturedUI().ui });

    const missingId = await triggersTestCommand.execute(context, mockCLIInput({ argv: [], flags: { json: true } }));
    const badJson = await triggersTestCommand.execute(
      context,
      mockCLIInput({ argv: ['trg_ci_repair'], flags: { payload: '{broken-json', json: true } }),
    );
    const missingFile = await triggersTestCommand.execute(
      context,
      mockCLIInput({ argv: ['trg_ci_repair'], flags: { payload: join(tempDir, 'missing.json'), json: true } }),
    );

    expect(missingId).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', details: { field: 'id' } } });
    expect(badJson).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', details: { field: 'payload' } } });
    expect(missingFile).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', details: { field: 'payload' } } });
    expect(requestServiceOperation).not.toHaveBeenCalled();
  });

  // case: S-437.3
  it('previews YAML trigger import by default and applies with expected CAS revision', async () => {
    const yamlPath = join(tempDir, 'ci.yaml');
    const yamlContent = 'id: trg_ci_repair\nsource: conn:gh-main\nevent: github.workflow_run.completed\n';
    writeFileSync(yamlPath, yamlContent, 'utf8');

    const capturedRequests: Array<{ method: string; path: string; payload: unknown }> = [];
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({
        requestServiceOperation: async (request) => {
          const body = request.payload as Record<string, unknown>;
          capturedRequests.push({ method: request.method, path: request.path, payload: body });
          if (body.apply === false) {
            return {
              ok: true,
              statusCode: 200,
              payload: {
                ok: true,
                data: {
                  mode: 'preview',
                  revision: 'rev-current-7',
                  changes: [{ id: 'trg_ci_repair', action: 'keep_paused' }],
                },
              },
            };
          }
          if (body.expectedRevision === 'rev-stale-1') {
            return {
              ok: false,
              statusCode: 409,
              payload: {
                ok: false,
                error: createErrorEnvelope('KB_RUNTIME_COMMAND_FAILED', {
                  message: 'Trigger import conflict: expected revision rev-stale-1 does not match current rev-current-7.',
                  hint: 'Re-run preview and retry with the latest revision.',
                  details: { command: 'workflow triggers import' },
                  correlationId: 'cas-conflict-1',
                }),
              },
            };
          }
          return {
            ok: true,
            statusCode: 200,
            payload: {
              ok: true,
              data: {
                mode: 'apply',
                revision: 'rev-current-8',
                applied: 1,
                keptPaused: ['trg_ci_repair'],
              },
            },
          };
        },
      });
    });

    const context = createMockContext({ ui: createCapturedUI().ui });

    const preview = await triggersImportCommand.execute(
      context,
      mockCLIInput({ flags: { file: yamlPath, ref: 'master', json: true } }),
    );
    expect(preview).toMatchObject({ mode: 'preview', revision: 'rev-current-7' });

    const stale = await triggersImportCommand.execute(
      context,
      mockCLIInput({ flags: { file: yamlPath, ref: 'master', apply: true, 'expected-revision': 'rev-stale-1', json: true } }),
    );
    expect(stale).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', correlationId: 'cas-conflict-1' },
    });

    const applied = await triggersImportCommand.execute(
      context,
      mockCLIInput({ flags: { file: yamlPath, ref: 'master', apply: true, json: true } }),
    );
    expect(applied).toMatchObject({ mode: 'apply', revision: 'rev-current-8', keptPaused: ['trg_ci_repair'] });

    expect(capturedRequests).toEqual([
      {
        method: 'POST',
        path: '/triggers/import',
        payload: { file: yamlPath, content: yamlContent, ref: 'master', apply: false },
      },
      {
        method: 'POST',
        path: '/triggers/import',
        payload: { file: yamlPath, content: yamlContent, ref: 'master', apply: true, expectedRevision: 'rev-stale-1' },
      },
      {
        method: 'POST',
        path: '/triggers/import',
        payload: { file: yamlPath, content: yamlContent, ref: 'master', apply: false },
      },
      {
        method: 'POST',
        path: '/triggers/import',
        payload: { file: yamlPath, content: yamlContent, ref: 'master', apply: true, expectedRevision: 'rev-current-7' },
      },
    ]);
  });

  // case: S-437.3
  it('fails closed when --apply preview returns no CAS revision', async () => {
    const requests: Array<{ method: string; path: string; payload: unknown }> = [];
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({
        requestServiceOperation: async (request) => {
          requests.push({ method: request.method, path: request.path, payload: request.payload });
          return { ok: true, statusCode: 200, payload: { ok: true, data: { mode: 'preview', changes: [] } } };
        },
      });
    });

    const result = await triggersImportCommand.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      mockCLIInput({ flags: { ref: 'master', apply: true, json: true } }),
    );

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', details: { field: 'expected-revision' } },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.payload).toMatchObject({ apply: false });
  });

  it('lists deliveries with --trigger, --status, and --limit filters', async () => {
    const requests: string[] = [];
    const response = {
      deliveries: [
        {
          deliveryId: 'dlv_001',
          subscriptionId: 'trg_ci_repair',
          status: 'dead_letter',
          attempts: 3,
          reason: 'downstream_timeout',
        },
      ],
    };
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({
        requestServiceOperation: async (request) => {
          requests.push(`${request.method} ${request.path}`);
          return { ok: true, statusCode: 200, payload: { ok: true, data: response } };
        },
      });
    });

    const { ui, captured } = createCapturedUI();
    const jsonResult = await deliveriesListCommand.execute(
      createMockContext({ ui }),
      mockCLIInput({ flags: { trigger: 'trg_ci_repair', status: 'dead_letter', limit: 25, json: true } }),
    );
    expect(jsonResult).toEqual(response);

    await deliveriesListCommand.execute(
      createMockContext({ ui }),
      mockCLIInput({ flags: {} }),
    );
    expect(captured.table.length).toBe(1);
    expect(requests).toEqual([
      'GET /deliveries?triggerId=trg_ci_repair&status=dead_letter&limit=25',
      'GET /deliveries',
    ]);
  });

  // case: S-438.4
  it('replays a dead-letter delivery and preserves forbidden error envelopes for unauthorized callers', async () => {
    const requests: string[] = [];
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({
        requestServiceOperation: async (request) => {
          requests.push(`${request.method} ${request.path}`);
          if (request.path.includes('dlv_forbidden')) {
            return {
              ok: false,
              statusCode: 403,
              payload: {
                ok: false,
                error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                  message: 'Replay requires a verified browser-operator session.',
                  hint: 'Sign in as a project operator and retry.',
                  correlationId: 'replay-auth-403',
                }),
              },
            };
          }
          return {
            ok: true,
            statusCode: 200,
            payload: {
              ok: true,
              data: {
                deliveryId: 'dlv_replay_002',
                replayedFromDeliveryId: 'dlv_dead_001',
                status: 'pending',
                auditEventId: 'aud_99',
              },
            },
          };
        },
      });
    });

    const context = createMockContext({ ui: createCapturedUI().ui });
    const replayed = await deliveriesReplayCommand.execute(
      context,
      mockCLIInput({ argv: ['dlv_dead_001'], flags: { json: true } }),
    );
    expect(replayed).toEqual({
      deliveryId: 'dlv_replay_002',
      replayedFromDeliveryId: 'dlv_dead_001',
      status: 'pending',
      auditEventId: 'aud_99',
    });

    const denied = await deliveriesReplayCommand.execute(
      context,
      mockCLIInput({ argv: ['dlv_forbidden'], flags: { json: true } }),
    );
    expect(denied).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Replay requires a verified browser-operator session.',
        correlationId: 'replay-auth-403',
      },
    });
    expect(requests).toEqual([
      'POST /deliveries/dlv_dead_001/replay',
      'POST /deliveries/dlv_forbidden/replay',
    ]);
  });

  // case: S-438.4
  it('unwraps Gateway nested { ok: true, delivery } replay envelope for JSON and human output', async () => {
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({
        requestServiceOperation: async () => ({
          ok: true,
          statusCode: 202,
          payload: {
            ok: true,
            delivery: {
              deliveryId: 'dlv_replay_gw_002',
              replayedFromDeliveryId: 'dlv_dead_gw_001',
              status: 'pending',
            },
          },
        }),
      });
    });

    const { ui, captured } = createCapturedUI();
    const jsonResult = await deliveriesReplayCommand.execute(
      createMockContext({ ui }),
      mockCLIInput({ argv: ['dlv_dead_gw_001'], flags: { json: true } }),
    );
    expect(jsonResult).toEqual({
      deliveryId: 'dlv_replay_gw_002',
      replayedFromDeliveryId: 'dlv_dead_gw_001',
      status: 'pending',
    });

    const humanResult = await deliveriesReplayCommand.execute(
      createMockContext({ ui }),
      mockCLIInput({ argv: ['dlv_dead_gw_001'], flags: {} }),
    );
    expect(humanResult).toBeUndefined();
    expect(captured.success[0]?.message).toContain(
      'dlv_dead_gw_001 -> dlv_replay_gw_002 (pending)',
    );
  });

  // case: S-438.4
  it('returns the Gateway protocol failure envelope when replay receives malformed non-2xx JSON', async () => {
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({
        requestServiceOperation: async () => ({
          ok: false,
          statusCode: 502,
          payload: { error: 'not a UX result' },
        }),
      });
    });

    const result = await deliveriesReplayCommand.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      mockCLIInput({ argv: ['dlv_dead_001'], flags: { json: true } }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE',
        details: { httpStatus: '502', requestStage: 'Gateway request', gatewayUrl: '<url>' },
        correlationId: expect.any(String),
      },
    });
  });

  it('rejects missing deliveryId before dispatch on replay', async () => {
    const requestServiceOperation = vi.fn();
    MockedClient.mockImplementation(function MockedClientImplementation() {
      return makeClient({ requestServiceOperation });
    });

    const result = await deliveriesReplayCommand.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      mockCLIInput({ argv: [], flags: { json: true } }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', details: { field: 'deliveryId' } },
    });
    expect(requestServiceOperation).not.toHaveBeenCalled();
  });
});
