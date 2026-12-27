#!/usr/bin/env node
// Step: Type Check — affected packages only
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

console.log('Running type-check on affected packages...');
const res = spawnSync(devkitBin, ['run', 'type-check', '--affected'], { stdio: 'inherit', env });

if (res.status !== 0) {
  emitKbOutput({ passed: false });
  process.exit(res.status ?? 1);
}

console.log('Type-check passed.');
emitKbOutput({ passed: true });
