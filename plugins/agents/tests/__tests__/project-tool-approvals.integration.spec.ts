import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ActivityHost,
  ActivityService,
  InMemoryDocumentDatabase,
  bindPluginActivity,
  deserialize,
  issueActivityScope,
  serialize,
  type ActivityContext,
} from '@kb-labs/sdk/testing';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import { authorizeTool, type ToolAuthorityRequest } from '../../src/core/tools/tool-authority.js';
import { createToolConfirmation } from '../../src/core/tools/tool-policy-runtime.js';
import { projectToolApprovals } from '../../src/core/tools/project-tool-approvals.js';
import { listToolApprovals, addToolApproval, removeToolApproval } from '../../src/rest/handlers/tool-approvals-handler.js';

describe('project tool approvals', () => {
  let dir: string;
  let docs: InMemoryDocumentDatabase;
  let ctx: PluginContextV3;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-grants-'));
    mkdirSync(join(dir, 'src'));
    docs = new InMemoryDocumentDatabase();
    ctx = { cwd: dir, tenantId: 'tenant', projectId: 'project', host: 'rest', hostContext: { host: 'rest', canApprove: true },
      platform: { documentDatabase: docs } } as unknown as PluginContextV3;
  });
  afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });
  const list = () => listToolApprovals.execute(ctx, {} as RestInput);
  const add = (command: string, cwd?: string) => addToolApproval.execute(ctx, { body: { command, cwd } } as RestInput);
  const remove = (id: string, context = ctx) => removeToolApproval.execute(context, { params: { id } } as RestInput);
  const shell = (command: string, cwd = '.'): ToolAuthorityRequest => ({
    name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: dir, input: { command, cwd },
  });
  const check = async (request: ToolAuthorityRequest, context = ctx) => authorizeTool(request, 'ask', {
    isApproved: projectToolApprovals(context).allows,
    confirm: createToolConfirmation(undefined, async () => undefined, {
      projectId: 'project', runId: 'other-chat', approvals: projectToolApprovals(context),
    }),
  });

  // case: S-369.11
  it('prevents a non-operator from managing project grants', async () => {
    const machine = { ...ctx, hostContext: { ...ctx.hostContext, canApprove: false } };
    await expect(addToolApproval.execute(machine, { body: { command: 'pwd' } } as RestInput)).rejects.toThrow(/operator/);
    await expect(remove('other', machine)).rejects.toThrow(/operator/);
  });

  // case: S-369.7
  // case: S-369.8
  // case: S-369.12
  it.each(['approve', 'decline', 'approve_project'])('only persists explicit human consent (%s)', async answer => {
    const host = new ActivityHost(docs);
    // Exercise the worker serializer both ways, including approve_project in
    // choices and inputSchema.enum. The IPC contract rejects shared references.
    const activity = bindPluginActivity({
      async call(scope, operation, input) {
        const result = await host.call(scope, operation, deserialize(serialize(input)));
        return deserialize(serialize(result));
      },
    }, issueActivityScope({
      tenantId: 'tenant', projectId: 'project', pluginId: 'agents',
      permissions: ['activity.read', 'activity.publish', 'activity.update'],
    }));
    const root = await activity.create({ title: 'Run', requestKey: 'root' });
    const service = new ActivityService(docs);
    const human: ActivityContext = { tenantId: 'tenant', projectId: 'project', actorId: 'user', actorType: 'human',
      permissions: ['activity.read', 'activity.answer'] };
    const open = activity.openInteraction.bind(activity);
    vi.spyOn(activity, 'openInteraction').mockImplementation(async input => {
      expect(input.choices).toContain('approve_project');
      const interaction = await open(input);
      await service.execute(human, 'activity.interaction.answer', {
        id: interaction.id, expectedVersion: 1, answer, requestKey: 'answer',
      });
      return interaction;
    });
    const update = vi.fn();
    const request = shell('git status --short');
    const result = await authorizeTool(request, 'ask', {
      confirm: createToolConfirmation(activity, async () => root.id, {
        projectId: 'project', runId: 'first', approvals: projectToolApprovals(ctx),
      }, update),
    });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ allowedDecisions: ['approve', 'approve_project', 'decline'] }), true);
    expect(result.allowed).toBe(answer !== 'decline');
    expect((await check(request)).allowed).toBe(answer === 'approve_project');
    const { approvals } = await list();
    if (answer !== 'approve_project') { expect(approvals).toEqual([]); return; }
    expect(approvals).toEqual([{ command: 'git status --short', cwd: '.', id: expect.any(String), grantedAt: expect.any(String) }]);
    expect((await check(shell('git status'))).allowed).toBe(false);
    expect((await check(shell('git status --short', 'src'))).allowed).toBe(false);
    expect((await check(request, { ...ctx, projectId: 'other' })).allowed).toBe(false);
    expect((await check(request, { ...ctx, tenantId: 'other' })).allowed).toBe(false);
    expect((await check(request, { ...ctx, cwd: join(dir, 'src') })).allowed).toBe(false);
    expect((await check({ ...request, hardDenied: true })).allowed).toBe(false);
    const id = approvals[0]!.id;
    expect(await remove(id, { ...ctx, tenantId: 'other' })).toEqual({ removed: false });
    expect(await remove(id)).toEqual({ removed: true });
    expect((await check(request)).allowed).toBe(false);
  });

  // case: S-369.9
  it('validates manual grants, deduplicates them and refuses paths outside the real project', async () => {
    symlinkSync(tmpdir(), join(dir, 'outside'), 'dir');
    for (const command of ['git status*', 'git status && rm file', 'pwd\nls', 'echo private', 'cat .env']) {
      await expect(add(command)).rejects.toThrow();
    }
    for (const cwd of ['..', '/tmp', 'outside', 'missing']) { await expect(add('pwd', cwd)).rejects.toThrow(); }
    expect(await list()).toEqual({ approvals: [] });
    const { approval } = await add('pwd', 'src');
    expect(approval).toMatchObject({ command: 'pwd', cwd: 'src', id: expect.any(String), grantedAt: expect.any(String) });
    expect(await add('pwd', 'src')).toMatchObject({ approval: { command: 'pwd', cwd: 'src', id: approval.id } });
    expect((await check(shell('pwd', 'src'))).allowed).toBe(true);
    expect((await check(shell('pwd'))).allowed).toBe(false);
    expect((await check(shell('pwd', join(dir, 'src')))).allowed).toBe(true);
    await expect(add('pwd', join(dir, 'src'))).rejects.toThrow();
    const classify = vi.fn();
    const isApproved = projectToolApprovals(ctx).allows;
    expect((await authorizeTool(shell('pwd', 'src'), 'auto', { classify, isApproved })).allowed).toBe(true);
    expect(classify).not.toHaveBeenCalled();
    expect((await authorizeTool({ ...shell('pwd', 'src'), hardDenied: true }, 'auto', { classify, isApproved })).allowed).toBe(false);
    vi.spyOn(docs, 'find').mockRejectedValue(new Error('unavailable'));
    expect((await check(shell('pwd', 'src'))).allowed).toBe(false);
  });
});
