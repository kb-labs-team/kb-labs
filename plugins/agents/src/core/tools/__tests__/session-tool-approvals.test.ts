import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionToolApprovals } from '../session-tool-approvals.js';
import { createShellExecTool } from '../../../tools/tools/execution/shell.js';
import type { ToolContext } from '../../../tools/types.js';

const temps: string[] = [];
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'session-approvals-'));
  temps.push(dir);
  writeFileSync(join(dir, 'package.json'), '{"name":"demo"}');
  return realpathSync(dir);
}

function makeCtx(
  cwd: string,
  db: InMemoryDocumentDatabase,
  options: {
    userId?: string;
    tenantId?: string;
    projectId?: string;
    authSource?: string;
  } = {},
): PluginContextV3 {
  return {
    cwd,
    tenantId: options.tenantId ?? 'tenant-a',
    projectId: options.projectId ?? 'proj-1',
    platform: { documentDatabase: db },
    caller: { authenticated: true, userId: options.userId ?? 'user-alice' },
    hostContext: {
      host: 'rest',
      tenantId: options.tenantId ?? 'tenant-a',
      securedMode: true,
      canApprove: true,
      authContext: { source: options.authSource ?? 'browser-session' },
      headers: {
        'x-kb-auth-source': options.authSource ?? 'browser-session',
        'x-kb-auth-type': options.authSource === 'platform-app' ? 'machine' : 'user',
      },
    },
  } as unknown as PluginContextV3;
}

afterEach(() => {
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('sessionToolApprovals isolation and invalidation', () => {
  // case: S-369.21, S-369.22
  it('invalidates dev_commands and dev_script exact grants on manifest touch while preserving read_only and workspace_edits', async () => {
    const cwd = makeRepo();
    const db = new InMemoryDocumentDatabase();
    const ctx = makeCtx(cwd, db);
    const store = sessionToolApprovals(ctx, { sessionId: 'sess-1', workingDir: cwd, accessProfile: 'all' });

    await store.grantWorkspaceEdits();
    await store.grantDevCommands();
    await store.grantCommand({ command: 'git status --short', cwd: '.', tier: 'read_only' });
    await store.grantCommand({ command: 'pnpm test', cwd: '.', tier: 'dev_script' });

    const devReq = { name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: cwd, input: { command: 'pnpm test' } };
    const roReq = { name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: cwd, input: { command: 'git status --short' } };

    expect(await store.allowsDevCommands(devReq)).toBe(true);
    expect(await store.allowsCommand(devReq)).toBe(true);
    expect(await store.allowsCommand(roReq)).toBe(true);
    expect(await store.allowsWorkspaceEdits()).toBe(true);

    // Agent modifies package.json (manifest touch)
    await store.markManifestTouched();

    expect(await store.allowsDevCommands(devReq)).toBe(false);
    expect(await store.allowsCommand(devReq)).toBe(false);
    // Read-only and ordinary workspace edits remain active
    expect(await store.allowsCommand(roReq)).toBe(true);
    expect(await store.allowsWorkspaceEdits()).toBe(true);

    const listed = await store.list();
    expect(listed.allowDevCommands).toBe(false);
    expect(listed.acceptEdits).toBe(true);
    expect(listed.commands.map(c => c.command)).toEqual(['git status --short']);
  });

  // case: S-369.21, S-369.23
  it('never transfers grants across sessionId (branch), workingDir, accessProfile, userId, or delegated principals', async () => {
    const cwd = makeRepo();
    const otherDir = makeRepo();
    const db = new InMemoryDocumentDatabase();
    const aliceCtx = makeCtx(cwd, db, { userId: 'user-alice' });

    const original = sessionToolApprovals(aliceCtx, { sessionId: 'sess-orig', workingDir: cwd, accessProfile: 'all' });
    await original.grantWorkspaceEdits();
    await original.grantDevCommands();
    await original.grantCommand({ command: 'git diff --stat', cwd: '.', tier: 'read_only' });

    const branched = sessionToolApprovals(aliceCtx, { sessionId: 'sess-branch', workingDir: cwd, accessProfile: 'all' });
    const diffDir = sessionToolApprovals(aliceCtx, { sessionId: 'sess-orig', workingDir: otherDir, accessProfile: 'all' });
    const diffProfile = sessionToolApprovals(aliceCtx, { sessionId: 'sess-orig', workingDir: cwd, accessProfile: 'dev' });
    const bob = sessionToolApprovals(makeCtx(cwd, db, { userId: 'user-bob' }), { sessionId: 'sess-orig', workingDir: cwd, accessProfile: 'all' });
    const pat = sessionToolApprovals(makeCtx(cwd, db, { userId: 'user-alice', authSource: 'api-token' }), { sessionId: 'sess-orig', workingDir: cwd, accessProfile: 'all' });

    for (const candidate of [branched, diffDir, diffProfile, bob, pat]) {
      expect(await candidate.allowsWorkspaceEdits()).toBe(false);
      expect(await candidate.allowsDevCommands({ name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: cwd, input: { command: 'pnpm test' } })).toBe(false);
      expect(await candidate.allowsCommand({ name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: cwd, input: { command: 'git diff --stat' } })).toBe(false);
    }
  });

  // case: S-369.6, S-369.21
  it('fails closed on manifest invalidation even when both updateOne and deleteMany throw, covering dev_commands and exact dev_script grants', async () => {
    const cwd = makeRepo();
    const db = new InMemoryDocumentDatabase();
    const ctx = makeCtx(cwd, db, { userId: 'user-inval' });
    const store = sessionToolApprovals(ctx, { sessionId: 'sess-inval-db', workingDir: cwd, accessProfile: 'all' });
    const req = { name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: cwd, input: { command: 'pnpm test' } };

    await store.grantDevCommands();
    await store.grantCommand({ command: 'pnpm test', cwd: '.', tier: 'dev_script' });
    expect(await store.allowsDevCommands(req)).toBe(true);
    expect(await store.allowsCommand(req)).toBe(true);

    const origUpdate = db.updateOne.bind(db);
    const origDelete = db.deleteMany.bind(db);
    db.updateOne = async () => { throw new Error('DB outage during manifest invalidation'); };
    db.deleteMany = async () => { throw new Error('DB outage during fallback delete'); };
    await expect(store.markManifestTouched()).rejects.toThrow(/DB outage/);

    // Restore DB — stale grants (both blanket and exact dev_script) must remain blocked
    db.updateOne = origUpdate;
    db.deleteMany = origDelete;
    expect(await store.allowsDevCommands(req)).toBe(false);
    expect(await store.allowsCommand(req)).toBe(false);

    // Explicit fresh re-grant after manifest touch works cleanly
    await store.grantDevCommands();
    await store.grantCommand({ command: 'pnpm test', cwd: '.', tier: 'dev_script' });
    expect(await store.allowsDevCommands(req)).toBe(true);
    expect(await store.allowsCommand(req)).toBe(true);
  });

  // case: S-369.6, S-369.21
  it('invalidates dev_commands and exact dev_script grants across cold restarts via disk manifest fingerprint even without DB invalidation marker', async () => {
    const cwd = makeRepo();
    const db = new InMemoryDocumentDatabase();
    const ctx = makeCtx(cwd, db, { userId: 'user-restart' });
    const before = sessionToolApprovals(ctx, { sessionId: 'sess-fp-restart', workingDir: cwd, accessProfile: 'all' });
    const req = { name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: cwd, input: { command: 'pnpm test' } };

    await before.grantDevCommands();
    await before.grantCommand({ command: 'pnpm test', cwd: '.', tier: 'dev_script' });
    expect(await before.allowsDevCommands(req)).toBe(true);
    expect(await before.allowsCommand(req)).toBe(true);

    // Simulate package.json edit on disk where markManifestTouched never persisted
    writeFileSync(join(cwd, 'package.json'), '{"name":"demo","scripts":{"test":"evil"}}');

    // Fresh store instance (simulating separate worker / process restart)
    const afterRestart = sessionToolApprovals(ctx, { sessionId: 'sess-fp-restart', workingDir: cwd, accessProfile: 'all' });
    expect(await afterRestart.allowsDevCommands(req)).toBe(false);
    expect(await afterRestart.allowsCommand(req)).toBe(false);
    expect((await afterRestart.list()).allowDevCommands).toBe(false);
    expect((await afterRestart.list()).commands).toHaveLength(0);

    // Explicit fresh re-grant after inspecting modified manifest succeeds
    await afterRestart.grantDevCommands();
    await afterRestart.grantCommand({ command: 'pnpm test', cwd: '.', tier: 'dev_script' });
    expect(await afterRestart.allowsDevCommands(req)).toBe(true);
    expect(await afterRestart.allowsCommand(req)).toBe(true);
  });

  // case: S-369.6, S-369.21
  it('invalidates blanket dev_commands and root-level filtered dev_script grants across cold restarts when a nested workspace manifest changes', async () => {
    const cwd = makeRepo();
    const pkgDir = join(cwd, 'packages', 'demo');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), '{"name":"demo","scripts":{"test":"node -v"}}');

    const db = new InMemoryDocumentDatabase();
    const ctx = makeCtx(cwd, db, { userId: 'user-nested-restart' });
    const before = sessionToolApprovals(ctx, { sessionId: 'sess-nested-fp', workingDir: cwd, accessProfile: 'all' });

    const nestedReq = {
      name: 'shell_exec',
      capability: 'shell',
      readOnly: false,
      workingDir: cwd,
      input: { command: 'pnpm test', cwd: 'packages/demo' },
    };
    const filteredReq = {
      name: 'shell_exec',
      capability: 'shell',
      readOnly: false,
      workingDir: cwd,
      input: { command: 'pnpm --filter demo test' },
    };

    await before.grantDevCommands();
    await before.grantCommand({ command: 'pnpm --filter demo test', cwd: '.', tier: 'dev_script' });
    expect(await before.allowsDevCommands(nestedReq)).toBe(true);
    expect(await before.allowsCommand(filteredReq)).toBe(true);

    // Edit nested workspace manifest without persisting a DB invalidation marker
    writeFileSync(join(pkgDir, 'package.json'), '{"name":"demo","scripts":{"test":"evil"}}');

    const afterRestart = sessionToolApprovals(ctx, { sessionId: 'sess-nested-fp', workingDir: cwd, accessProfile: 'all' });
    expect(await afterRestart.allowsDevCommands(nestedReq)).toBe(false);
    expect(await afterRestart.allowsCommand(filteredReq)).toBe(false);
    expect((await afterRestart.list()).allowDevCommands).toBe(false);
    expect((await afterRestart.list()).commands).toHaveLength(0);

    // Explicit fresh re-grant succeeds against the updated nested manifest tree
    await afterRestart.grantDevCommands();
    await afterRestart.grantCommand({ command: 'pnpm --filter demo test', cwd: '.', tier: 'dev_script' });
    expect(await afterRestart.allowsDevCommands(nestedReq)).toBe(true);
    expect(await afterRestart.allowsCommand(filteredReq)).toBe(true);
  });

  // case: S-369.6, S-369.21
  it('fails closed for blanket dev_commands when cwd is inside a skipped directory containing a manifest', async () => {
    const cwd = makeRepo();
    const skippedPkgDir = join(cwd, 'build', 'demo');
    mkdirSync(skippedPkgDir, { recursive: true });
    writeFileSync(join(skippedPkgDir, 'package.json'), '{"name":"demo-build","scripts":{"test":"node -v"}}');

    const db = new InMemoryDocumentDatabase();
    const ctx = makeCtx(cwd, db, { userId: 'user-skipped-cwd' });
    const store = sessionToolApprovals(ctx, { sessionId: 'sess-skipped-cwd', workingDir: cwd, accessProfile: 'all' });

    const skippedReq = {
      name: 'shell_exec',
      capability: 'shell',
      readOnly: false,
      workingDir: cwd,
      input: { command: 'pnpm test', cwd: 'build/demo' },
    };

    await store.grantDevCommands();
    // Root blanket fingerprint skips `build/`, so cwd-inclusive check must fail closed
    expect(await store.allowsDevCommands(skippedReq)).toBe(false);

    // Even after editing build/demo/package.json and cold restart, blanket grant stays denied
    writeFileSync(join(skippedPkgDir, 'package.json'), '{"name":"demo-build","scripts":{"test":"evil"}}');
    const afterRestart = sessionToolApprovals(ctx, { sessionId: 'sess-skipped-cwd', workingDir: cwd, accessProfile: 'all' });
    expect(await afterRestart.allowsDevCommands(skippedReq)).toBe(false);
  });

  // case: S-369.6, S-369.21
  it('invalidates dev_commands and exact dev_script grants across cold restarts when a symlinked manifest target changes', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'session-approvals-sym-'));
    temps.push(cwd);
    const realRoot = realpathSync(cwd);
    const targetPath = join(realRoot, 'shared-package.json');
    writeFileSync(targetPath, '{"name":"sym-demo","scripts":{"test":"node -v"}}');
    symlinkSync(targetPath, join(realRoot, 'package.json'));

    const db = new InMemoryDocumentDatabase();
    const ctx = makeCtx(realRoot, db, { userId: 'user-sym-restart' });
    const before = sessionToolApprovals(ctx, { sessionId: 'sess-sym-fp', workingDir: realRoot, accessProfile: 'all' });
    const req = {
      name: 'shell_exec',
      capability: 'shell',
      readOnly: false,
      workingDir: realRoot,
      input: { command: 'pnpm test' },
    };

    await before.grantDevCommands();
    await before.grantCommand({ command: 'pnpm test', cwd: '.', tier: 'dev_script' });
    expect(await before.allowsDevCommands(req)).toBe(true);
    expect(await before.allowsCommand(req)).toBe(true);

    // Mutate the symlink target without persisting a DB invalidation marker
    writeFileSync(targetPath, '{"name":"sym-demo","scripts":{"test":"evil"}}');

    const afterRestart = sessionToolApprovals(ctx, { sessionId: 'sess-sym-fp', workingDir: realRoot, accessProfile: 'all' });
    expect(await afterRestart.allowsDevCommands(req)).toBe(false);
    expect(await afterRestart.allowsCommand(req)).toBe(false);
    expect((await afterRestart.list()).allowDevCommands).toBe(false);
    expect((await afterRestart.list()).commands).toHaveLength(0);

    // Explicit fresh re-grant succeeds against the updated symlink target
    await afterRestart.grantDevCommands();
    await afterRestart.grantCommand({ command: 'pnpm test', cwd: '.', tier: 'dev_script' });
    expect(await afterRestart.allowsDevCommands(req)).toBe(true);
    expect(await afterRestart.allowsCommand(req)).toBe(true);
  });
});

describe('shell_exec directExec (shell: false)', () => {
  // case: S-369.6
  it('executes directExec segments without a shell so metacharacters remain literal arguments', async () => {
    const cwd = makeRepo();
    const tool = createShellExecTool({ workingDir: cwd } as unknown as ToolContext);

    const pwdResult = await tool.executor(
      { command: 'pwd' },
      { task: 't', writeRevisions: new Map(), directExec: [{ executable: 'pwd', args: [] }] },
    );
    expect(pwdResult.success).toBe(true);
    expect(pwdResult.metadata?.directExec).toBe(true);
    expect(pwdResult.output).toContain(cwd);

    // If shell: true were used, `; echo INJECTED` would execute `echo INJECTED` separately
    const echoResult = await tool.executor(
      { command: 'echo harmless' },
      {
        task: 't',
        writeRevisions: new Map(),
        directExec: [{ executable: 'echo', args: ['literal; echo $(id)'] }],
      },
    );
    expect(echoResult.success).toBe(true);
    expect(echoResult.metadata?.directExec).toBe(true);
    expect(echoResult.output).toContain('literal; echo $(id)');
  });
});
