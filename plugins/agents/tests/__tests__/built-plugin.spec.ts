import { expect, it } from 'vitest';
import type { Turn, ToolUseStep } from '../../src/contracts/turn.js';
import { builtPlugin } from '../../src/studio/built-plugin.js';

// case: S-488.12
// case: S-488.13
it('requires a current successful project build with recorded changes', () => {
  const cwd = '.kb/plugins/queue';
  const filePath = cwd + '/src/page.tsx';
  const build: ToolUseStep = { type: 'tool_use', toolName: 'shell_exec', id: 'build', timestamp: '',
    input: { cwd, command: 'npm run verify' }, status: 'done', success: true };
  const turn: Turn = { id: 'test', type: 'assistant', status: 'completed', startedAt: '', completedAt: '', sequence: 2,
    steps: [build], metadata: { agentId: 'native', projectRootChanges: true,
      fileChanges: [{ changeId: 'a', filePath, operation: 'write', timestamp: '', isNew: true, sizeAfter: 30 }] } };
  expect(builtPlugin(turn)).toBe('queue');
  const absolute = (dir: string) => builtPlugin({ ...turn,
    steps: [{ ...build, input: { cwd: dir, command: 'npm install && npm run verify' } }] }, '/project/' + cwd);
  expect(absolute('/project/' + cwd)).toBe('queue');
  expect(absolute('/elsewhere/' + cwd)).toBeUndefined();
  expect(absolute('/project/../elsewhere/' + cwd)).toBeUndefined();
  expect(absolute('/project/' + cwd + '-other')).toBeUndefined();
  expect(builtPlugin({ ...turn, steps: [build, { ...build, toolName: 'fs_patch', input: { path: '/project/' + filePath } }] }, '/project/' + cwd)).toBeUndefined();
  const candidate = (command: string, success = true) => builtPlugin({ ...turn,
    steps: [{ ...build, success, input: { cwd, command } }] });
  expect(candidate('pnpm install && npm run verify')).toBe('queue');
  expect(candidate('npm install && npm run verify')).toBe('queue');
  expect(candidate('npm install && npm run verify', false)).toBeUndefined();
  expect(candidate('corepack pnpm run verify')).toBe('queue');
  expect(candidate('corepack pnpm install --no-frozen-lockfile && corepack pnpm run verify')).toBe('queue');
  expect(candidate('corepack pnpm run verify || true')).toBeUndefined();
  expect(candidate('corepack pnpm run verify', false)).toBeUndefined();
  const preflight = `node -e "require('assert').deepStrictEqual(require('./a.json'),require('./b.json'))"`;
  expect(candidate(preflight + ' && npm install && npm run verify')).toBe('queue');
  expect(candidate(preflight + ' && npm install && npm run verify', false)).toBeUndefined();
  expect(candidate(preflight + ' && cd elsewhere && npm run verify')).toBeUndefined();
  expect(candidate(preflight + ' && npm run verify || true')).toBeUndefined();
  expect(candidate('node -e "$(echo check)" && npm run verify')).toBeUndefined();
  expect(candidate('node -e "echo && npm run verify"')).toBeUndefined();
  expect(candidate('node -e "process.exit(0)"; echo ok && npm run verify')).toBeUndefined();
  const tests = 'npm install && npm install --save-dev @testing-library/react jsdom && npm run verify';
  expect(candidate(tests)).toBe('queue');
  expect(candidate(tests, false)).toBeUndefined();
  expect(candidate(tests + '; tail build.log')).toBeUndefined();
  expect(candidate('npm install && cd elsewhere && npm run verify')).toBeUndefined();
  expect(candidate('npm install && npm run verify || true')).toBeUndefined();
  expect(candidate('npm run verify > verify.log 2>&1')).toBe('queue');
  expect(candidate('npm run verify > verify.log 2>&1', false)).toBeUndefined();
  expect(candidate('npm run verify > verify.log 2>&1; tail verify.log')).toBeUndefined();
  expect(candidate('pnpm install && npm run verify', false)).toBeUndefined();
  expect(candidate('pnpm install')).toBeUndefined();
  expect(candidate("grep 'passed' verify.log; node scripts/verify-build.mjs && cmp a b")).toBe('queue');
  expect(candidate('node scripts/verify-build.mjs', false)).toBeUndefined();
  expect(candidate('node scripts/verify-build.mjs || true')).toBeUndefined();
  expect(candidate('node scripts/verify-build.mjs; tail verify.log')).toBeUndefined();
  expect(candidate('echo node scripts/verify-build.mjs')).toBeUndefined();
  expect(candidate('pnpm install || npm run verify')).toBeUndefined();
  expect(candidate('pnpm install && npm run verify || true')).toBeUndefined();
  expect(builtPlugin({ ...turn, steps: [build, { ...build, toolName: 'fs_write', input: { path: cwd + '/README.md' } }] })).toBe('queue');
  expect(builtPlugin({ ...turn, steps: [] })).toBeUndefined();
  expect(builtPlugin({ ...turn, status: 'failed' })).toBeUndefined();
  expect(builtPlugin({ ...turn, metadata: { ...turn.metadata, projectRootChanges: false } })).toBeUndefined();
  expect(builtPlugin({ ...turn, steps: [build, { ...build, success: false }] })).toBeUndefined();
  expect(builtPlugin({ ...turn, steps: [build, { ...build, toolName: 'fs_patch', input: { path: filePath } }] })).toBeUndefined();
});
