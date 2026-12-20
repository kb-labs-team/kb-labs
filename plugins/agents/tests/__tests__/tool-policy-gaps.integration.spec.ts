import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityHost, ActivityService, bindPluginActivity, issueActivityScope, type ActivityContext } from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import { authorizeTool, type ToolAuthorityRequest } from '../../src/core/tools/tool-authority.js';
import { assessToolRisk, createToolConfirmation } from '../../src/core/tools/tool-policy-runtime.js';
import { projectToolApprovals } from '../../src/core/tools/project-tool-approvals.js';
import { createCoreToolPack } from '../../src/core/tools/core-tool-pack.js';
import { PLAN_READ_ONLY_TOOL_NAMES } from '../../src/tools/config.js';
import { addToolApproval, listToolApprovals } from '../../src/rest/handlers/tool-approvals-handler.js';

const llm = vi.hoisted(() => ({ chatWithTools: vi.fn() as ReturnType<typeof vi.fn> | undefined, complete: vi.fn() }));
vi.mock('@kb-labs/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useLLM: () => llm };
});

describe('tool policy integration gaps', () => {
  let dir: string;
  let docs: InMemoryDocumentDatabase;
  let ctx: PluginContextV3;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-policy-gaps-'));
    docs = new InMemoryDocumentDatabase();
    llm.chatWithTools = vi.fn();
    llm.complete = vi.fn();
    ctx = {
      cwd: dir,
      tenantId: 'tenant',
      projectId: 'project',
      host: 'rest',
      hostContext: { host: 'rest', canApprove: true },
      platform: { documentDatabase: docs },
    } as unknown as PluginContextV3;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const shellRequest = (command: string, extra: Partial<ToolAuthorityRequest> = {}): ToolAuthorityRequest => ({
    name: 'shell_exec',
    capability: 'shell',
    readOnly: false,
    workingDir: dir,
    input: { command, cwd: '.' },
    ...extra,
  });

  // case: S-369.2
  it('blocks hard-denied operations in every mode even with a saved project grant and permissive classifier, and gates persistent memory writes', async () => {
    await addToolApproval.execute(ctx, { body: { command: 'pwd', cwd: '.' } } as RestInput);
    const isApproved = projectToolApprovals(ctx).allows;
    const classify = vi.fn(async () => ({ risk: 'low' as const, tokens: 3, costUsd: 0.001 }));
    const confirm = vi.fn(async () => true);

    // Control: the saved grant allows the command when not hard-denied.
    expect((await authorizeTool(shellRequest('pwd'), 'ask', { isApproved, classify, confirm })).allowed).toBe(true);

    // Hard denial overrides saved grant, permissive classifier, and confirmation in ask, auto, and full.
    for (const mode of ['ask', 'auto', 'full'] as const) {
      const result = await authorizeTool(shellRequest('pwd', { hardDenied: true }), mode, { isApproved, classify, confirm });
      expect(result).toEqual({ allowed: false, reason: 'Blocked by hard policy' });
    }
    expect(classify).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();

    // Persistent memory write tools require write authority under Ask and are excluded from planning read-only tools.
    const memoryNames = ['memory_get', 'memory_preference', 'memory_constraint', 'memory_finding', 'memory_blocker'];
    const executed: string[] = [];
    const pack = createCoreToolPack({
      getDefinitions: () => memoryNames.map(name => ({ type: 'function', function: { name, description: '', parameters: {} } })),
      getToolNames: () => memoryNames,
      execute: async name => {
        executed.push(name);
        return { success: true, output: 'ok' };
      },
    });
    for (const tool of pack.tools) {
      const name = tool.definition.function.name;
      const decision = await authorizeTool({ name, capability: 'memory', readOnly: tool.readOnly === true, input: {} }, 'ask');
      if (decision.allowed) {
        await tool.execute({});
      }
      if (name === 'memory_get') {
        expect(decision.allowed).toBe(true);
      } else {
        expect(decision.allowed).toBe(false);
        expect(PLAN_READ_ONLY_TOOL_NAMES.has(name)).toBe(false);
      }
    }
    expect(executed).toEqual(['memory_get']);
  });

  // case: S-369.3
  it('classifies uncertain risk via required assess_tool_risk tool, surfaces cost/usage, and persists nothing on decline', async () => {
    llm.chatWithTools!.mockResolvedValue({
      content: '',
      toolCalls: [{ name: 'assess_tool_risk', input: { risk: 'uncertain' } }],
      usage: { promptTokens: 11, completionTokens: 4, cacheReadTokens: 2 },
      costUsd: 0.0025,
    });

    const host = new ActivityHost(docs);
    const activity = bindPluginActivity(host, issueActivityScope({
      tenantId: 'tenant', projectId: 'project', pluginId: 'agents',
      permissions: ['activity.read', 'activity.publish', 'activity.update'],
    }));
    const root = await activity.create({ title: 'Uncertain run', requestKey: 'root-uncertain' });
    const service = new ActivityService(docs);
    const human: ActivityContext = {
      tenantId: 'tenant', projectId: 'project', actorId: 'user-1', actorType: 'human',
      permissions: ['activity.read', 'activity.answer'],
    };
    const open = activity.openInteraction.bind(activity);
    vi.spyOn(activity, 'openInteraction').mockImplementation(async input => {
      expect(input.choices).toEqual(['approve', 'decline']);
      const interaction = await open(input);
      await service.execute(human, 'activity.interaction.answer', {
        id: interaction.id, expectedVersion: 1, answer: 'decline', requestKey: 'decline-uncertain',
      });
      return interaction;
    });

    const execute = vi.fn();
    const observed: Array<{ risk?: string; rememberable?: boolean; pending: boolean }> = [];
    const result = await authorizeTool(shellRequest('git status --short'), 'auto', {
      classify: req => assessToolRisk(req, { runId: 'run-1', sessionId: 'sess-1' }),
      confirm: createToolConfirmation(activity, async () => root.id, {
        projectId: 'project', runId: 'run-1', projectRoot: dir, approvals: projectToolApprovals(ctx),
      }, (view, pending) => { observed.push({ risk: view.risk, rememberable: view.rememberable, pending }); }),
    });
    if (result.allowed) { execute(); }

    expect(llm.chatWithTools).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        toolChoice: { type: 'function', function: { name: 'assess_tool_risk' } },
        metadata: { usageCategory: 'safety', runId: 'run-1', sessionId: 'sess-1' },
      }),
    );
    expect(llm.complete).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      allowed: false,
      reason: 'Confirmation declined',
      assessment: { risk: 'uncertain', tokens: 15, inputTokens: 11, outputTokens: 4, cachedTokens: 2, costUsd: 0.0025 },
    });
    expect(observed[0]).toMatchObject({ risk: 'uncertain', pending: true });
    expect(observed[0]?.rememberable).toBeUndefined();
    expect(observed[1]).toMatchObject({ pending: false });
    expect(execute).not.toHaveBeenCalled();
    expect(await listToolApprovals.execute(ctx, {} as RestInput)).toEqual({ approvals: [] });
  });

  // case: S-369.4
  it('fails closed when native tool calling is unavailable, returns plain text, multiple calls, invalid risk, or expires', async () => {
    const request = shellRequest('git status --short');

    // (a) Native tool calling unavailable.
    llm.chatWithTools = undefined;
    expect((await authorizeTool(request, 'auto', { classify: assessToolRisk })).allowed).toBe(false);

    // (b) Plain text JSON without tool calls, multiple assessments, or invalid risk value.
    const invalidResponses = [
      { content: '{"risk":"low"}', toolCalls: [] },
      { content: '', toolCalls: [
        { name: 'assess_tool_risk', input: { risk: 'low' } },
        { name: 'assess_tool_risk', input: { risk: 'low' } },
      ] },
      { content: '', toolCalls: [{ name: 'assess_tool_risk', input: { risk: 'safe' } }] },
    ];
    for (const response of invalidResponses) {
      llm.chatWithTools = vi.fn().mockResolvedValue({
        ...response,
        usage: { promptTokens: 5, completionTokens: 1 },
        costUsd: 0.001,
      });
      const result = await authorizeTool(request, 'auto', { classify: assessToolRisk });
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('Risk assessment unavailable or invalid');
      expect(llm.complete).not.toHaveBeenCalled();
    }

    // (c) Expired confirmation cannot execute the tool and rejects late human answer.
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    llm.chatWithTools = vi.fn().mockResolvedValue({
      content: '',
      toolCalls: [{ name: 'assess_tool_risk', input: { risk: 'uncertain' } }],
      usage: { promptTokens: 4, completionTokens: 2 },
      costUsd: 0.001,
    });
    const host = new ActivityHost(docs);
    const activity = bindPluginActivity(host, issueActivityScope({
      tenantId: 'tenant', projectId: 'project', pluginId: 'agents',
      permissions: ['activity.read', 'activity.publish', 'activity.update'],
    }));
    const root = await activity.create({ title: 'Expiring run', requestKey: 'root-expire' });
    const service = new ActivityService(docs);
    const human: ActivityContext = {
      tenantId: 'tenant', projectId: 'project', actorId: 'user-1', actorType: 'human',
      permissions: ['activity.read', 'activity.answer'],
    };
    const open = activity.openInteraction.bind(activity);
    vi.spyOn(activity, 'openInteraction').mockImplementation(async input => {
      const interaction = await open(input);
      now += 61_000;
      await expect(service.execute(human, 'activity.interaction.answer', {
        id: interaction.id, expectedVersion: 1, answer: 'approve', requestKey: 'late-approve',
      })).rejects.toMatchObject({ code: 'EXPIRED' });
      return interaction;
    });

    const execute = vi.fn();
    const expiredResult = await authorizeTool(request, 'auto', {
      classify: assessToolRisk,
      confirm: createToolConfirmation(activity, async () => root.id, {
        projectId: 'project', runId: 'run-expire', projectRoot: dir,
      }),
    });
    if (expiredResult.allowed) { execute(); }
    expect(expiredResult).toMatchObject({ allowed: false, reason: 'Confirmation expired' });
    expect(execute).not.toHaveBeenCalled();
  });
});
