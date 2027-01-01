import {
  ActivityHost,
  ActivityService,
  InMemoryDocumentDatabase,
  bindPluginActivity,
  issueActivityScope,
  serialize,
  type ActivityContext,
} from '@kb-labs/sdk/testing';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorizeTool, type ToolAuthorityRequest } from '../../src/core/tools/tool-authority.js';
import { createToolConfirmation } from '../../src/core/tools/tool-policy-runtime.js';
import { createCoreToolPack } from '../../src/core/tools/core-tool-pack.js';
import { PLAN_READ_ONLY_TOOL_NAMES } from '../../src/tools/config.js';

const write: ToolAuthorityRequest = {
  name: 'fs_write', readOnly: false, capability: 'filesystem', input: { path: 'file.txt' },
};
describe('tool authority', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  // case: S-369.19
  it('does not use a model to decide MCP execution when confirmation is missing or forbidden', async () => {
    const remote = { name: 'record_lookup', capability: 'mcp', isMcp: true, readOnly: false, input: {} };
    const classify = vi.fn(async () => ({ risk: 'low' as const, tokens: 1 }));
    const confirm = vi.fn(async () => true);
    expect(await authorizeTool(remote, 'auto', { classify })).toMatchObject({
      allowed: false, reason: 'Confirmation unavailable',
    });
    for (const mode of ['ask', 'auto', 'full'] as const) {
      expect((await authorizeTool({ ...remote, accessProfile: 'read-only' }, mode, { classify, confirm })).allowed).toBe(false);
    }
    expect((await authorizeTool({ ...remote, readOnly: true }, 'auto', { classify, confirm })).allowed).toBe(true);
    expect((await authorizeTool(remote, 'full', { classify, confirm })).allowed).toBe(true);
    expect(classify).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  // case: S-369.12
  it('distinguishes failed delivery from a decline and hides transport details', async () => {
    const confirm = async () => { throw new Error('sensitive detail'); };
    expect(await authorizeTool(write, 'ask', { confirm })).toEqual({ allowed: false, reason: 'Confirmation unavailable' });
    expect(await authorizeTool(write, 'ask', { confirm: async () => false })).toEqual({ allowed: false, reason: 'Confirmation declined' });
  });

  // case: S-369.5
  it('asks once for each write or command without using a classifier and checks cancellation again', async () => {
    const classify = vi.fn();
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const command = { name: 'shell_exec', readOnly: false, capability: 'shell', input: { command: 'git status' } };
    expect((await authorizeTool(write, 'ask', { classify, confirm })).allowed).toBe(false);
    expect((await authorizeTool(command, 'ask', { classify, confirm })).allowed).toBe(true);
    expect((await authorizeTool(command, 'full', { classify, confirm })).allowed).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(classify).not.toHaveBeenCalled();
    const stop = new AbortController();
    expect((await authorizeTool({ ...write, signal: stop.signal }, 'ask', {
      confirm: async () => { stop.abort(); return true; },
    })).allowed).toBe(false);
  });

  // case: S-369.6
  it('clears bounded read-only shell without LLM calls, requires 1-click session trust for Tier 1 dev commands, and never executes destructive/compound commands', async () => {
    const classify = vi.fn(async () => ({ risk: 'low' as const, tokens: 10 }));
    const confirm = vi.fn(async () => false);
    const shell = (command: string, services?: Parameters<typeof authorizeTool>[2]) => authorizeTool({
      name: 'shell_exec', readOnly: false, capability: 'shell', input: { command },
    }, 'auto', services ?? { classify, confirm });

    await authorizeTool({ ...write, readOnly: true }, 'auto', { classify, confirm });
    await authorizeTool(write, 'auto', { classify, confirm });
    // Tier 0 read-only shell runs deterministically with zero LLM call and directExec argv
    const roRes = await shell('git status --short');
    expect(roRes).toMatchObject({ allowed: true, reason: 'Read-only shell command' });
    expect(roRes.directExec?.length).toBe(1);
    expect(classify).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();

    // Tier 1 dev/test command asks for explicit 1-click session trust first even when classifier returns low
    const firstDev = await shell('pnpm test');
    expect(firstDev.allowed).toBe(false);
    expect(classify).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'shell_exec' }),
      expect.objectContaining({ risk: 'low' }),
      expect.objectContaining({ allowedDecisions: ['approve', 'approve_session_dev_commands', 'decline'], devTrustNote: true }),
    );

    // Once session dev trust is granted, Tier 1 low-risk runs via direct argv
    const trustedDev = await shell('pnpm test', {
      classify,
      confirm,
      isDevCommandApproved: async () => true,
    });
    expect(trustedDev).toMatchObject({ allowed: true, reason: 'Approved dev command in session' });
    expect(trustedDev.directExec).toEqual([{ executable: 'pnpm', args: ['test'] }]);

    // High risk ALWAYS overrides session dev trust
    const highOverride = await shell('pnpm test', {
      classify: async () => ({ risk: 'high' as const, tokens: 5 }),
      confirm,
      isDevCommandApproved: async () => true,
    });
    expect(highOverride.allowed).toBe(false);
    expect(confirm).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ risk: 'high' }),
      expect.objectContaining({ allowedDecisions: ['approve', 'decline'] }),
    );

    // Null/invalid classifier escalates interactively in chat, fails closed headless
    const escalated = await shell('pnpm test', {
      classify: async () => null,
      confirm,
      isDevCommandApproved: async () => true,
    });
    expect(escalated.allowed).toBe(false);
    expect(escalated.assessment?.risk).toBe('uncertain');
    const headlessDenied = await shell('pnpm test', {
      classify: async () => null,
      isDevCommandApproved: async () => true,
    });
    expect(headlessDenied).toMatchObject({ allowed: false, reason: 'Risk assessment unavailable or invalid' });

    // Destructive/compound/network commands always ask and never auto-run
    for (const command of ['rm -rf tmp', 'git status; rm tmp', 'git reset --hard', 'node -e "process.exit()"']) {
      expect((await shell(command)).allowed).toBe(false);
    }
  });

  // case: S-369.21, S-369.22
  it('supports Codex Auto without Native classifier via Tier 0 + 1-click session trust, and protects sensitive writes under Accept edits in chat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'policy-edits-'));
    try {
      const confirm = vi.fn(async () => false);
      // Codex Auto (no classify provided): Tier 0 runs automatically
      expect((await authorizeTool({
        name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: dir, input: { command: 'git diff --stat' },
      }, 'auto', { confirm })).allowed).toBe(true);
      // Tier 1 asks for 1-click session trust without calling any classifier
      expect((await authorizeTool({
        name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: dir, input: { command: 'pnpm test' },
      }, 'auto', { confirm })).allowed).toBe(false);
      expect(confirm).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
        expect.objectContaining({ allowedDecisions: ['approve', 'approve_session_dev_commands', 'decline'], devTrustNote: true }),
      );
      // Once granted, Tier 1 runs without classifier
      expect((await authorizeTool({
        name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: dir, input: { command: 'pnpm test' },
      }, 'auto', { confirm, isDevCommandApproved: async () => true })).allowed).toBe(true);

      // Initial confirmed bounded commands MUST also execute via directExec (shell: false)
      const approveOnce = vi.fn(async () => true);
      const initialAskRo = await authorizeTool({
        name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: dir, input: { command: 'git diff --stat' },
      }, 'ask', { confirm: approveOnce });
      expect(initialAskRo.allowed).toBe(true);
      expect(initialAskRo.directExec?.[0]?.executable).toBe('git');

      const initialAutoDev = await authorizeTool({
        name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: dir, input: { command: 'pnpm test' },
      }, 'auto', { confirm: approveOnce });
      expect(initialAutoDev.allowed).toBe(true);
      expect(initialAutoDev.directExec?.[0]?.executable).toBe('pnpm');

      // Accept edits in chat (Ask mode) permits ordinary edits but ALWAYS asks for sensitive paths
      const ordinaryWrite = { name: 'fs_write', capability: 'filesystem', readOnly: false, workingDir: dir, input: { path: 'src/app.ts' } };
      const sensitiveWrite = { name: 'fs_write', capability: 'filesystem', readOnly: false, workingDir: dir, input: { path: '.env' } };
      expect((await authorizeTool(ordinaryWrite, 'ask', { isEditApproved: async () => true, confirm })).allowed).toBe(true);
      expect((await authorizeTool(sensitiveWrite, 'ask', { isEditApproved: async () => true, confirm })).allowed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-369.23
  it('rejects cross-user Activity approval receipts in secured mode before persisting any grant', async () => {
    const docs = new InMemoryDocumentDatabase();
    const host = new ActivityHost(docs);
    const scope = issueActivityScope({
      tenantId: 'tenant', projectId: 'project', pluginId: 'agents',
      permissions: ['activity.read', 'activity.publish', 'activity.update'],
    });
    const activity = bindPluginActivity(host, scope);
    const root = await activity.create({ title: 'Run', requestKey: 'root-actor' });
    const service = new ActivityService(docs);
    const bob: ActivityContext = {
      tenantId: 'tenant', projectId: 'project', actorId: 'user-bob', actorType: 'human',
      permissions: ['activity.read', 'activity.answer'],
    };
    const open = activity.openInteraction.bind(activity);
    vi.spyOn(activity, 'openInteraction').mockImplementation(async input => {
      const request = await open(input);
      await service.execute(bob, 'activity.interaction.answer', {
        id: request.id, expectedVersion: 1, answer: 'approve', requestKey: 'bob-hijack',
      });
      return request;
    });
    const result = await authorizeTool({
      name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: process.cwd(), input: { command: 'pwd' },
    }, 'ask', {
      confirm: createToolConfirmation(activity, async () => root.id, {
        projectId: 'project',
        runId: 'run-actor',
        securedMode: true,
        expectedActorId: 'user-alice',
        projectRoot: process.cwd(),
      }),
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('Confirmation declined');
  });

  // case: S-369.6
  it('requires every part of a read-only command chain to stay inside the working directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'policy-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{}');
      const command = 'git status --short --branch && git branch --show-current && cat package.json';
      const check = (text: string, cwd = '.') => authorizeTool({
        name: 'shell_exec', capability: 'shell', readOnly: false, input: { command: text, cwd }, workingDir: dir,
      }, 'auto', { classify: async () => ({ risk: 'low', tokens: 1 }) });
      expect((await check(command)).allowed).toBe(true);
      expect((await check(command, '..')).allowed).toBe(false);
      expect((await check(command + ' && rm package.json')).allowed).toBe(false);
      expect((await check('cat .env')).allowed).toBe(false);
      rmSync(join(dir, 'package.json'));
      symlinkSync('other.json', join(dir, 'package.json'));
      expect((await check(command)).allowed).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // case: S-369.1
  it('denies writes when no confirmation service is available under Ask', async () => {
    expect((await authorizeTool({ ...write, readOnly: true }, 'ask')).allowed).toBe(true);
    expect((await authorizeTool(write, 'ask')).allowed).toBe(false);
    expect((await authorizeTool(write, 'auto')).allowed).toBe(true);
    expect((await authorizeTool(write, 'full')).allowed).toBe(true);
  });

  // case: S-369.6
  it('escalates sensitive writes (.git/**, .kb/**, .env*, .github/workflows/**) in auto mode without consulting the LLM classifier', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'policy-sensitive-'));
    try {
      const symlinkTarget = join(dir, 'config-link');
      symlinkSync(join(dir, '.git', 'config'), symlinkTarget);
      const classify = vi.fn(async () => ({ risk: 'low' as const, tokens: 1 }));
      const confirm = vi.fn(async () => false);

      for (const req of [
        { name: 'fs_write', readOnly: false, capability: 'filesystem', workingDir: dir, input: { path: '.git/config' } },
        { name: 'fs_patch', readOnly: false, capability: 'filesystem', workingDir: dir, input: { path: '.GIT/CONFIG' } },
        { name: 'fs_replace', readOnly: false, capability: 'filesystem', workingDir: dir, input: { path: 'config-link' } },
        { name: 'fs_write', readOnly: false, capability: 'filesystem', workingDir: dir, input: { path: '.kb/state.json' } },
        { name: 'fs_write', readOnly: false, capability: 'filesystem', workingDir: dir, input: { path: '.env' } },
        { name: 'fs_write', readOnly: false, capability: 'filesystem', workingDir: dir, input: { path: 'apps/web/.env.local' } },
        { name: 'fs_write', readOnly: false, capability: 'filesystem', workingDir: dir, input: { path: '.github/workflows/ci.yml' } },
        { name: 'mass_replace', readOnly: false, capability: 'filesystem', workingDir: dir, input: { scope: '.github/workflows', files: '*.yml' } },
        { name: 'mass_replace', readOnly: false, capability: 'filesystem', workingDir: dir, input: { scope: '.', files: '**/.env*' } },
        { name: 'fs_write', readOnly: false, capability: 'filesystem', workingDir: dir, input: {} },
      ]) {
        const result = await authorizeTool(req, 'auto', { classify, confirm });
        expect(result.allowed, `${req.name} ${JSON.stringify(req.input)}`).toBe(false);
        expect(result.assessment?.risk).toBe('high');
      }
      expect(classify).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledTimes(10);

      // Without a confirmation service, auto mode denies sensitive writes outright.
      expect((await authorizeTool({
        name: 'fs_write', readOnly: false, capability: 'filesystem', workingDir: dir, input: { path: '.git/config' },
      }, 'auto')).allowed).toBe(false);

      // With live human approval, an explicitly confirmed non-hard-blocked workflow edit proceeds.
      expect((await authorizeTool({
        name: 'fs_write', readOnly: false, capability: 'filesystem', workingDir: dir, input: { path: '.github/workflows/ci.yml' },
      }, 'auto', { classify, confirm: async () => true })).allowed).toBe(true);
      expect(classify).not.toHaveBeenCalled();

      // Normal workspace source edits and safe env templates continue to work smoothly in auto mode (UX-04).
      for (const path of ['src/index.ts', 'packages/app/README.md', '.env.example', '.env.sample']) {
        expect((await authorizeTool({
          name: 'fs_write', readOnly: false, capability: 'filesystem', workingDir: dir, input: { path },
        }, 'auto', { classify, confirm })).allowed, path).toBe(true);
      }
      expect(classify).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledTimes(10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-369.1
  it('permits session-scoped planning under Ask while retaining hard denials', async () => {
    for (const name of ['plan_write', 'plan_validate']) {
      const request = { ...write, name, capability: 'planning', withinGrantedScope: true };
      expect((await authorizeTool(request, 'ask')).allowed).toBe(true);
      expect((await authorizeTool({ ...request, hardDenied: true }, 'ask')).allowed).toBe(false);
    }
    expect((await authorizeTool({ ...write, name: 'other', capability: 'planning' }, 'ask')).allowed).toBe(false);
  });

  // case: S-369.1
  it('removes discretionary prompts only inside a granted scope in Full', async () => {
    const classify = vi.fn(async () => ({ risk: 'high' as const, tokens: 2 }));
    const confirm = vi.fn(async () => false);
    const scoped = { ...write, name: 'memory_correction', capability: 'memory', withinGrantedScope: true };
    expect((await authorizeTool(scoped, 'auto', { classify, confirm })).allowed).toBe(false);
    expect((await authorizeTool(scoped, 'full', { classify, confirm })).allowed).toBe(true);
    expect((await authorizeTool({ ...scoped, hardDenied: true }, 'full', { classify, confirm })).allowed).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  // case: S-369.2
  it('never lets a classifier or confirmation override a hard denial', async () => {
    const classify = vi.fn(async () => ({ risk: 'low' as const, tokens: 1 }));
    const confirm = vi.fn(async () => true);
    for (const mode of ['ask', 'auto', 'full'] as const) {
      expect((await authorizeTool({ ...write, hardDenied: true }, mode, { classify, confirm })).allowed).toBe(false);
    }
    expect(classify).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  // case: S-369.2
  it('does not mark persistent memory mutations as read-only', async () => {
    const names = ['memory_get', 'memory_preference', 'memory_constraint', 'memory_finding', 'memory_blocker'];
    const pack = createCoreToolPack({
      getDefinitions: () => names.map(name => ({ type: 'function', function: { name, description: '', parameters: {} } })),
      getToolNames: () => names,
      execute: async () => ({ success: true, output: '' }),
    });
    for (const tool of pack.tools) {
      const name = tool.definition.function.name;
      expect(tool.readOnly).toBe(name === 'memory_get');
      expect((await authorizeTool({ name, capability: 'memory', readOnly: tool.readOnly === true, input: {} }, 'ask')).allowed)
        .toBe(name === 'memory_get');
      if (name !== 'memory_get') { expect(PLAN_READ_ONLY_TOOL_NAMES.has(name)).toBe(false); }
    }
  });

  // case: S-369.3
  it('records assessment usage and requires confirmation for uncertain operations', async () => {
    const classify = vi.fn(async () => ({ risk: 'uncertain' as const, tokens: 12 }));
    const confirm = vi.fn(async () => false);
    const result = await authorizeTool({ ...write, name: 'other', capability: 'unknown' }, 'auto', { classify, confirm });
    expect(result).toMatchObject({ allowed: false, assessment: { risk: 'uncertain', tokens: 12 } });
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  // case: S-369.4
  it('fails closed when assessment is invalid or confirmation is unavailable', async () => {
    const request = { ...write, name: 'other', capability: 'unknown' };
    expect((await authorizeTool(request, 'auto', { classify: async () => null })).allowed).toBe(false);
    expect((await authorizeTool(request, 'auto', {
      classify: async () => ({ risk: 'uncertain', tokens: 0 }),
      confirm: async () => { throw new Error('expired'); },
    })).allowed).toBe(false);
  });

  // case: S-369.3
  // case: S-369.4
  // case: S-369.16
  it.each(['approve', 'decline', 'expire', 'transient', 'interrupted', 'offline'] as const)('executes only after a live human approval (%s)', async decision => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const docs = new InMemoryDocumentDatabase();
    const host = new ActivityHost(docs);
    const scope = issueActivityScope({ tenantId: 'tenant', projectId: 'project', pluginId: 'agents',
      permissions: ['activity.read', 'activity.publish', 'activity.update'] });
    const activity = bindPluginActivity(host, scope);
    const root = await activity.create({ title: 'Run', requestKey: 'root' });
    const service = new ActivityService(docs);
    const human: ActivityContext = { tenantId: 'tenant', projectId: 'project', actorId: 'user', actorType: 'human',
      permissions: ['activity.read', 'activity.answer'] };
    const open = activity.openInteraction.bind(activity);
    vi.spyOn(activity, 'openInteraction').mockImplementation(async input => {
      serialize(input); // The worker IPC boundary rejects repeated references.
      const request = await open(input);
      if (decision === 'expire') {
        now += 61_000;
        await expect(service.execute(human, 'activity.interaction.answer', {
          id: request.id, expectedVersion: 1, answer: 'approve', requestKey: 'late',
        })).rejects.toMatchObject({ code: 'EXPIRED' });
      } else {
        await service.execute(human, 'activity.interaction.answer', {
          id: request.id, expectedVersion: 1, answer: decision === 'decline' ? 'decline' : 'approve', requestKey: 'answer',
        });
      }
      return request;
    });
    const pull = vi.spyOn(activity, 'pullAnswers');
    const timeout = Object.assign(new Error('IPC timeout'), { code: 'ETIMEDOUT' });
    if (decision === 'interrupted') { pull.mockRejectedValueOnce(new Error('Read interrupted')); }
    if (decision === 'transient') { pull.mockRejectedValueOnce(timeout); }
    if (decision === 'offline') { pull.mockRejectedValue(timeout); }
    const execute = vi.fn();
    const onChange = vi.fn();
    const cwd = decision === 'decline' ? join(process.cwd(), 'src') : process.cwd();
    const result = await authorizeTool({ name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: process.cwd(), input: { command: 'vitest run --maxWorkers=1 --reporter=verbose && node --input-type=module --token private', cwd, value: 'private' } }, 'auto', {
      classify: async () => ({ risk: 'uncertain', tokens: 4 }),
      confirm: createToolConfirmation(activity, async () => root.id, { projectId: 'project', runId: 'run', projectRoot: process.cwd() }, onChange),
    });
    expect(onChange.mock.calls.map(call => call[1])).toEqual([true, false]);
    expect(onChange.mock.calls[0]![0].prompt).toContain('vitest run --maxWorkers=1 --reporter=verbose');
    expect(onChange.mock.calls[0]![0]).toMatchObject({
      toolName: 'shell_exec', command: 'vitest run --maxWorkers=1 --reporter=verbose && node --input-type=module --[REDACTED]', risk: 'uncertain',
    });
    expect(onChange.mock.calls[0]![0].cwd).toBe(decision === 'decline' ? cwd : undefined);
    expect(JSON.stringify(onChange.mock.calls)).not.toContain('private');
    expect(vi.mocked(activity.openInteraction).mock.calls[0]![0].prompt)
      .toBe('Allow a shell command? Review the command in the agent chat. Risk: uncertain.');
    if (result.allowed) { execute(); }
    const accepted = decision === 'approve' || decision === 'transient' || decision === 'interrupted';
    expect(execute).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(result.allowed).toBe(accepted);
    expect(activity.openInteraction).toHaveBeenCalledTimes(1);
    if (decision === 'transient' || decision === 'interrupted' || decision === 'offline') {
      expect(pull).toHaveBeenCalledTimes(2);
      expect(pull.mock.calls[0]).toEqual(pull.mock.calls[1]);
    }
    if (decision === 'offline') { expect(result.reason).toContain('could not read the answer'); }
    if (decision === 'expire') { expect(result.reason).toBe('Confirmation expired'); }
  });
});

// case: S-491.14
it('explains unavailable shell confirmation without leaking input or changing the decision', async () => {
  const { ConfirmationError } = await import('../../src/core/tools/tool-authority.js');
  const shell = { name: 'shell_exec', readOnly: false, capability: 'shell', input: {command: 'private-input'} };
  const denial = await authorizeTool(shell, 'ask', {
    confirm: async () => { throw new ConfirmationError('unavailable for this run'); },
  });
  expect(denial.allowed).toBe(false);
  expect(denial.reason).toContain('shell_exec did not run');
  expect(denial.reason).toContain('permitted');
  expect(denial.reason).not.toContain('private-input');
  expect((await authorizeTool(shell, 'ask', {confirm: async () => false})).reason).toBe('Confirmation declined');
});

// case: S-491.15
it('limits offline test permission to the scoped verifier and respects ask and hard denials', async () => {
  const request = { name: 'verify_go', capability: 'verification', input: {}, readOnly: false, scopedVerification: true };
  expect((await authorizeTool(request, 'auto')).allowed).toBe(true);
  expect((await authorizeTool({ ...request, scopedVerification: false }, 'auto')).allowed).toBe(false);
  expect((await authorizeTool({ ...request, hardDenied: true }, 'full')).allowed).toBe(false);
  expect((await authorizeTool(request, 'ask', { confirm: async () => false })).allowed).toBe(false);
  expect((await authorizeTool({ ...request, name: 'shell_exec', capability: 'shell' }, 'auto')).allowed).toBe(false);
});

// case: S-473.32
it('uses the trusted scope of a fixed offline check and never a model-selected name or argument', async () => {
  const request = { name: 'inspect_output', capability: 'verification', input: {}, readOnly: false, scopedVerification: true };
  expect((await authorizeTool(request, 'auto')).allowed).toBe(true);
  expect((await authorizeTool({...request, input: {target: 'other'}}, 'auto')).allowed).toBe(false);
  expect((await authorizeTool({...request, isMcp: true}, 'auto')).allowed).toBe(false);
  expect((await authorizeTool({...request, scopedVerification: false}, 'auto')).allowed).toBe(false);
  expect((await authorizeTool(request, 'ask', {confirm: async () => false})).allowed).toBe(false);
});
