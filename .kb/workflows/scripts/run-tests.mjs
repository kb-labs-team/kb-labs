#!/usr/bin/env node
// Step: Run Tests — execute the affected test closure for the current change.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceRoot, emitKbOutput } from './lib/kb.mjs';
import { resolveChangeContext } from './lib/change-context.mjs';

const root = workspaceRoot();
process.chdir(root);

const changeCtx = resolveChangeContext({ cwd: root, baseBranch: process.env.BASE_BRANCH || 'master' });
const localBin = join(root, 'tools/kb-devkit/kb-devkit');
const devkitBin = existsSync(localBin) ? localBin : 'kb-devkit';
const env = {
  ...process.env,
  ...(changeCtx.kbDevkitBaseRef ? { KB_DEVKIT_BASE_REF: changeCtx.kbDevkitBaseRef } : {}),
};

console.log('Running tests for affected packages...');
const res = spawnSync(devkitBin, ['run', 'test', '--affected'], { stdio: 'inherit', env });

if (res.status !== 0) {
  emitKbOutput({ passed: false });
  process.exit(res.status ?? 1);
}

console.log('Affected tests passed.');
emitKbOutput({ passed: true });
