import { describe, expect, it, vi } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  TRIGGER_PROPOSE_TOOL_NAME,
  executeTriggerProposeToolCall,
  isTriggerProposeToolName,
  listTriggerProposeTools,
} from '../mcp/trigger-propose.js';

describe('kb_trigger_propose (ADR-0071 / S-448.3)', () => {
  // case: S-448.3
  it('exposes the tool only when authenticated, pins projectId, forwards only caller auth headers, and calls trigger-proposals endpoint', async () => {
    expect(listTriggerProposeTools(false)).toEqual([]);
    expect(listTriggerProposeTools(true).map((t) => t.name)).toEqual([TRIGGER_PROPOSE_TOOL_NAME]);
    expect(isTriggerProposeToolName(TRIGGER_PROPOSE_TOOL_NAME)).toBe(true);
    expect(isTriggerProposeToolName('kb_mcp_propose_server')).toBe(false);

    const unauth = await executeTriggerProposeToolCall({
      args: { operation: 'create', reason: 'Need CI repair trigger' },
      authCtx: null,
      projectId: 'prj_1',
      gatewayUrl: 'http://127.0.0.1:4020',
      callerHeaders: {},
      logger: new NoOpLogger(),
    });
    expect(unauth.isError).toBe(true);

    const missingReason = await executeTriggerProposeToolCall({
      args: { operation: 'create', source: 'conn:gh', event: 'github.workflow_run.completed', workflowRef: 'wf/ci.yml' },
      authCtx: { type: 'user', source: 'browser-session', namespaceId: 't1', tier: 'pro', userId: 'u1', permissions: [] },
      projectId: 'prj_1',
      gatewayUrl: 'http://127.0.0.1:4020',
      callerHeaders: {},
      logger: new NoOpLogger(),
    });
    expect(missingReason.isError).toBe(true);

    const extraField = await executeTriggerProposeToolCall({
      args: { operation: 'create', reason: 'ok', unexpected: true },
      authCtx: { type: 'user', source: 'browser-session', namespaceId: 't1', tier: 'pro', userId: 'u1', permissions: [] },
      projectId: 'prj_1',
      gatewayUrl: 'http://127.0.0.1:4020',
      callerHeaders: {},
      logger: new NoOpLogger(),
    });
    expect(extraField.isError).toBe(true);

    const mismatch = await executeTriggerProposeToolCall({
      args: { operation: 'enable', triggerId: 'sub_1', reason: 'Re-enable trigger', projectId: 'prj_other' },
      authCtx: { type: 'user', source: 'browser-session', namespaceId: 't1', tier: 'pro', userId: 'u1', permissions: [] },
      projectId: 'prj_1',
      gatewayUrl: 'http://127.0.0.1:4020',
      callerHeaders: {},
      logger: new NoOpLogger(),
    });
    expect(mismatch.isError).toBe(true);

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, proposal: { proposalId: 'tprop_1', status: 'pending', operatorOnly: true } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const patValue = 'kbl_pat_' + 'demo123';
    const ok = await executeTriggerProposeToolCall({
      args: {
        operation: 'create',
        name: 'CI repair',
        connectionId: 'conn_gh',
        event: 'github.workflow_run.completed',
        workflowRef: 'workflows/ci-repair.yml@master',
        filter: { conclusion: 'failure' },
        inputMapping: { sha: '$event.data.headSha' },
        derivedPermissions: ['repo:read', 'pr:open'],
        reason: 'Automatically propose repairs on failed CI',
      },
      authCtx: { type: 'user', source: 'api-token', namespaceId: 't1', tier: 'pro', userId: 'u1', permissions: [] },
      projectId: 'prj_1',
      gatewayUrl: 'http://127.0.0.1:4020',
      callerHeaders: {
        authorization: `Bearer ${patValue}`,
        cookie: 'kb_session=abc',
        'x-csrf-token': 'csrf-123',
        'x-internal-secret': 'should-never-forward',
      },
      logger: new NoOpLogger(),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(ok.isError).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4020/api/v1/projects/prj_1/trigger-proposals');
    expect(init.method).toBe('POST');

    const sentHeaders = init.headers as Record<string, string>;
    expect(sentHeaders['x-internal-secret']).toBeUndefined();
    expect(sentHeaders.authorization).toBe(`Bearer ${patValue}`);
    expect(sentHeaders.cookie).toBe('kb_session=abc');
    expect(sentHeaders['x-csrf-token']).toBe('csrf-123');
    expect(sentHeaders['content-type']).toBe('application/json');

    const sentBody = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(sentBody.operation).toBe('create');
    expect(sentBody.connectionId).toBe('conn_gh');
    expect(sentBody.derivedPermissions).toEqual(['repo:read', 'pr:open']);
    expect(sentBody.projectId).toBeUndefined();
  });

  // case: S-448.3
  it('propagates 403 and 401 gateway failures cleanly without throwing', async () => {
    const fetch403 = vi.fn(async () => new Response('forbidden', { status: 403 }));
    const res403 = await executeTriggerProposeToolCall({
      args: { operation: 'delete', triggerId: 'sub_1', reason: 'Remove obsolete trigger' },
      authCtx: { type: 'user', source: 'api-token', namespaceId: 't1', tier: 'pro', userId: 'u1', permissions: [] },
      projectId: 'prj_1',
      gatewayUrl: 'http://127.0.0.1:4020',
      callerHeaders: {},
      logger: new NoOpLogger(),
      fetchImpl: fetch403 as unknown as typeof fetch,
    });
    expect(res403.isError).toBe(true);
    expect(res403.content[0]?.type === 'text' ? res403.content[0].text : '').toContain('KB_AUTH_FORBIDDEN');

    const fetch401 = vi.fn(async () => new Response('', { status: 401 }));
    const res401 = await executeTriggerProposeToolCall({
      args: { operation: 'disable', triggerId: 'sub_1', reason: 'Pause trigger' },
      authCtx: { type: 'user', source: 'api-token', namespaceId: 't1', tier: 'pro', userId: 'u1', permissions: [] },
      projectId: 'prj_1',
      gatewayUrl: 'http://127.0.0.1:4020',
      callerHeaders: {},
      logger: new NoOpLogger(),
      fetchImpl: fetch401 as unknown as typeof fetch,
    });
    expect(res401.isError).toBe(true);
    expect(res401.content[0]?.type === 'text' ? res401.content[0].text : '').toContain('KB_AUTH_REQUIRED');
  });
});
