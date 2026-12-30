import { expect, it } from 'vitest';
import { PendingOperations } from '../../src/core/tools/pending-operations.js';

// case: S-471.7
it('requires a successful retry for the affected command and directory', () => {
  const pending = new PendingOperations();
  const build = { command: 'npm run verify', cwd: 'app' };
  pending.record('shell_exec', build, false);
  pending.record('shell_exec', { ...build, command: 'pwd' }, true);
  pending.record('shell_exec', { ...build, cwd: 'other' }, true);
  expect(pending.error()).toContain('shell_exec');
  pending.record('shell_exec', build, true);
  pending.record('shell_exec', { command: 'node -p "require.resolve(\'playwright\')"' }, false, "Cannot find module 'playwright'");
  expect(pending.error()).toBeUndefined();
  pending.record('shell_exec', { command: 'npm test' }, false, "Cannot find module 'playwright'");
  expect(pending.error()).toContain('shell_exec');
});

// case: S-471.7
it('tracks failed edits separately by path', () => {
  const pending = new PendingOperations();
  pending.record('fs_patch', { path: 'a' }, false);
  pending.record('fs_patch', { path: 'b' }, false);
  pending.record('fs_write', { path: 'b' }, true);
  expect(pending.error()).toContain('fs_patch');
  pending.record('fs_replace', { path: './a' }, true);
  expect(pending.error()).toBeUndefined();
});

// case: S-471.7
it('recognizes split retries only after every required step succeeds in that folder', () => {
  const pending = new PendingOperations();
  const run = (command: string, success = true, cwd = 'plugin') =>
    pending.record('shell_exec', { cwd, command }, success);
  const install = 'npm install --save-dev @testing-library/react jsdom';
  run('npm install && ' + install + ' && npm run verify', false);
  run('pwd');
  run('npm install');
  run(install);
  run('npm run verify', false);
  run('npm run verify > verify.log 2>&1', false);
  run('npm run verify || true');
  run('npm run verify > verify.log 2>&1', true, 'elsewhere');
  expect(pending.error()).toContain('shell_exec');
  run('npm run verify > verify.log 2>&1');
  expect(pending.error()).toBeUndefined();
  run('npm install && npm run verify', false);
  run('npm run verify');
  expect(pending.error()).toContain('shell_exec');
  run('npm install && npm run verify');
  expect(pending.error()).toBeUndefined();
  run('cd elsewhere && npm run verify', false);
  run('npm run verify');
  expect(pending.error()).toContain('shell_exec');
});

it('requires retries for every failed batch path and accepts a successful batch retry', () => {
  const pending = new PendingOperations();
  const batch = { path: 'a', additionalFiles: [{ path: 'b', content: 'text' }] };
  pending.record('fs_write', batch, false);
  pending.record('fs_replace', { path: './a' }, true);
  expect(pending.error()).toContain('fs_write');
  pending.record('fs_write', batch, true);
  expect(pending.error()).toBeUndefined();
});

it('only requires retries for edits without a completed snapshot after a partial failure', () => {
  const pending = new PendingOperations();
  pending.record('fs_write', { path: 'a', additionalFiles: [{ path: 'b' }] }, false, '', {
    changeSnapshots: [{ filePath: 'a', changeSnapshot: { operation: 'write', afterContent: 'done' } }],
  });
  expect(pending.error()).toContain('fs_write');
  pending.record('fs_replace', { path: 'b' }, true);
  expect(pending.error()).toBeUndefined();
});

// case: S-471.7
it('requires a valid executor count and the original directory before a verification-only retry', () => {
  for (const completedBuildSteps of [undefined, -1, 0, 0.1, 1, 2, '1']) {
    const pending = new PendingOperations();
    pending.record('shell_exec', { command: 'npm install && npm run verify', cwd: 'a' }, false, '', { completedBuildSteps });
    pending.record('shell_exec', { command: 'npm run verify', cwd: 'b' }, true);
    expect(pending.error()).toContain('shell_exec');
    pending.record('shell_exec', { command: 'npm run verify', cwd: 'a' }, true);
    expect(!pending.error()).toBe(completedBuildSteps === 1);
  }
});

// case: S-471.7
it('uses executor progress on Corepack chains without equating different package managers', () => {
  const ops = new PendingOperations();
  ops.record('shell_exec', {command: 'corepack pnpm install && corepack pnpm run verify'}, false, '', {completedBuildSteps: 1});
  ops.record('shell_exec', {command: 'npm run verify'}, true);
  expect(ops.error()).toContain('shell_exec');
  ops.record('shell_exec', {command: 'corepack pnpm run verify'}, true);
  expect(ops.error()).toBeUndefined();
});

// case: S-471.9
it('points to outstanding calls without replaying arguments or an unrelated last command', () => {
  const ops = new PendingOperations();
  ops.record('fs_write', { path: 'a' }, true);
  ops.record('shell_exec', { command: 'first' }, false, '', {}, 'call_first');
  ops.record('shell_exec', { command: 'second private-argument' }, false, 'private-output', {}, 'call_second');
  ops.record('shell_exec', { command: 'npm install && npm run verify' }, false, '', { completedBuildSteps: 1 }, 'call_chain');
  ops.record('shell_exec', { command: 'first' }, true);
  ops.record('shell_exec', { command: 'pwd' }, true);
  expect(ops.pendingAfterEdit()).toContain('call_second');
  expect(ops.pendingAfterEdit()).toContain('call_chain (1 step completed)');
  expect(ops.pendingAfterEdit()).not.toMatch(/call_first|private|npm install|pwd/);
  ops.record('shell_exec', { command: 'npm run verify' }, true);
  expect(ops.pendingAfterEdit()).not.toContain('call_chain');
  ops.record('shell_exec', { command: 'second private-argument' }, true);
  expect(ops.pendingAfterEdit()).toBeUndefined();
});
