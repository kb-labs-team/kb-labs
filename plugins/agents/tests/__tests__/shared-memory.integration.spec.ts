import { afterEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createToolRegistry } from '../../src/tools/index.js';
import { createCoreToolPack } from '../../src/core/tools/core-tool-pack.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { authorizeTool } from '../../src/core/tools/tool-authority.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) { await rm(root, { recursive: true, force: true }); }
});

async function project() {
  const workingDir = await mkdtemp(join(tmpdir(), 'shared-memory-'));
  roots.push(workingDir);
  let approved = false;
  const manager = new ToolManager({
    authorize: (tool, input) => authorizeTool({name: tool.shortName, capability: tool.capability,
      readOnly: tool.readOnly, input, workingDir}, 'ask', {confirm: async () => approved}),
  });
  manager.register(createCoreToolPack(createToolRegistry({workingDir})));
  return {workingDir, manager, approve() { approved = true; }};
}

// case: S-473.25
it('leaves a new project untouched until the first approved write', async () => {
  const {workingDir, manager, approve} = await project();
  expect(await manager.execute('memory_get', {})).toMatchObject({success: true});
  expect(await readdir(workingDir)).toEqual([]);
  const update = {content: 'Prefer concise replies'};
  expect(await manager.execute('memory_preference', update)).toMatchObject({success: false});
  expect(await readdir(workingDir)).toEqual([]);
  approve();
  expect(await manager.execute('memory_preference', update)).toMatchObject({success: true});
  expect((await manager.execute('memory_get', {})).output).toContain(update.content);
});

// case: S-473.25
it.each(['broken', 'unreadable', 'wrong-shape'])('preserves a %s store and reports the failure', async kind => {
  const {workingDir, manager, approve} = await project();
  const file = join(workingDir, '.kb/memory/shared/memory.json');
  const raw = kind === 'broken' ? '{"preferences":"private-draft"' : '{"constraints":"private-draft"}';
  await mkdir(join(workingDir, '.kb/memory/shared'), {recursive: true});
  if (kind === 'unreadable') { await mkdir(file); }
  else { await writeFile(file, raw); }
  approve();
  for (const [name, input] of [
    ['memory_get', {}], ['memory_preference', {content:'a'}], ['memory_constraint', {content:'b'}],
    ['session_save', {sessionId: 's', tasks:['task'], learnings:'c'}],
  ] as const) {
    const result = await manager.execute(name, input);
    expect(result).toMatchObject({success:false, metadata:{errorCode:'SHARED_MEMORY_UNAVAILABLE'}});
    expect(JSON.stringify(result)).not.toContain('private-draft');
  }
  if (kind === 'unreadable') { expect(await readdir(file)).toEqual([]); }
  else { expect(await readFile(file, 'utf8')).toBe(raw); }
});

// case: S-473.25
it('retains existing preferences, legacy facts and unrelated fields on an approved update', async () => {
  const {workingDir, manager, approve} = await project();
  const file = join(workingDir, '.kb/memory/shared/memory.json');
  const previous = {
    facts: [{type: 'user_preference', content: 'Keep summaries short', timestamp: '2025-01-01'}],
    custom: {flag: true},
  };
  await mkdir(join(workingDir, '.kb/memory/shared'), {recursive: true});
  await writeFile(file, JSON.stringify(previous));
  expect((await manager.execute('memory_get', {})).output).toContain('Keep summaries short');
  approve();
  expect(await manager.execute('memory_constraint', {content: 'Use UTC'})).toMatchObject({success:true});
  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject(previous);
  expect((await manager.execute('memory_get', {})).output).toContain('Use UTC');
});
