import { describe, expect, it, vi } from 'vitest';
import { createReportTool } from '../../src/tools/tools/interaction/reporting.js';
import type { ToolContext } from '../../src/tools/types.js';

const completeMock = vi.hoisted(() => vi.fn());
vi.mock('@kb-labs/sdk/hooks', () => ({ useLLM: () => ({ complete: completeMock }) }));
function makeContext(): ToolContext {
  const kernel = {
    version: 1, sessionId: 'session-test', workingDir: '/tmp/project', mode: 'assistant' as const,
    currentTask: 'test', objective: 'test', constraints: [],
    memory: { corrections: [], assumptions: [], decisions: [], evidence: [], openQuestions: [], pendingActions: [] },
    childResults: [], updatedAt: new Date().toISOString(),
  };
  return { workingDir: '/tmp/project', sessionMemory: {
    loadKernelState: async () => kernel,
    recordConstraint: async () => { throw new Error('unused'); },
    recordCorrection: async () => { throw new Error('unused'); },
  } };
}
describe('report evidence', () => {
  // case: S-364.24
  it('does not read the tool ledger for an ordinary answer', async () => {
    const context = makeContext();
    const loadToolRecords = vi.fn(async () => []);
    Object.assign(context.sessionMemory!, { loadToolRecords });
    context.responseRequirementsResolver = async () => ({
      requirements: { allowsMemoryOnlyRecall: true, needsDirectToolEvidence: false,
        needsFileBackedClaims: false, allowsInference: true, maxUnsupportedClaims: 1 },
      rationale: 'No file evidence required',
    });
    expect(await createReportTool(context).executor({ answer: 'pong' })).toMatchObject({ success: true });
    expect(loadToolRecords).not.toHaveBeenCalled();
  });
  // case: S-364.24
  it('reports after a file read without invoking a judge or loading tool logs', async () => {
    completeMock.mockReset();
    const context = makeContext();
    const kernel = await context.sessionMemory!.loadKernelState();
    if (!kernel) { throw new Error('Missing fixture kernel'); }
    kernel.memory.evidence.push({
      id: 'read-1', source: 'fs_read', toolName: 'fs_read', toolInputSummary: 'package.json',
      summary: 'Read package.json.', createdAt: new Date().toISOString(),
    });
    context.sessionMemory!.loadKernelState = async () => kernel;
    const loadToolRecords = vi.fn(async () => []);
    Object.assign(context.sessionMemory!, { loadToolRecords });
    context.responseRequirementsResolver = async () => ({
      requirements: { allowsMemoryOnlyRecall: false, needsDirectToolEvidence: true,
        needsFileBackedClaims: true, allowsInference: false, maxUnsupportedClaims: 0 },
      rationale: 'File evidence required',
    });
    expect(await createReportTool(context).executor({ answer: 'The package is named example.' })).toMatchObject({ success: true });
    expect(completeMock).not.toHaveBeenCalled();
    expect(loadToolRecords).not.toHaveBeenCalled();
  });

});

describe('source obligations', () => {
  // case: S-473.8
  it('uses the requested source and observed revision instead of a matching basename', async () => {
    const context = makeContext();
    context.currentTask = 'Explain src/rules.rb';
    const {createDefaultResponseRequirementsSelector} = await import('../../src/runtime/default-response-requirements-selector.js');
    context.responseRequirementsResolver = async () => createDefaultResponseRequirementsSelector().select({
      state: null, messages: [], task: context.currentTask!,
    });
    const kernel = await context.sessionMemory!.loadKernelState();
    const read = { id: 'a', source: 'fs_read', toolName: 'fs_read', toolInputSummary: 'other/rules.rb',
      artifact: {contentHash: 'A'}, summary: 'Read file', createdAt: new Date().toISOString() };
    kernel!.memory.evidence.push(read);
    context.filesReadHash = new Map([['other/rules.rb', 'A']]);
    const report = () => createReportTool(context).executor({answer: 'The file contains a table.'});
    expect(await report()).toMatchObject({success:false, metadata:{code:'INSUFFICIENT_EVIDENCE'}});
    kernel!.memory.evidence.push({...read, id: 'b', toolInputSummary: './src/rules.rb'});
    context.filesReadHash.set('src/rules.rb', 'A');
    expect((await report()).success).toBe(true);
    context.filesReadHash.set('src/rules.rb', 'B');
    expect((await report()).success).toBe(false);
  });

  it('fails closed on a policy error without disclosing the error message', async () => {
    const context = makeContext();
    context.responseRequirementsResolver = async () => { throw new Error('private data'); };
    const result = await createReportTool(context).executor({answer:'Done.'});
    expect(result.success).toBe(false);
    expect(result.output).not.toContain('private data');
  });

  it('allows examples independent of the language and project vocabulary', async () => {
    const context = makeContext();
    context.responseRequirementsResolver = async () => ({
      requirements: {allowsMemoryOnlyRecall: true, needsDirectToolEvidence:false,
        needsFileBackedClaims:false, allowsInference:true, maxUnsupportedClaims:1}, rationale:'Example',
    });
    expect((await createReportTool(context).executor({answer:'For example, packages/a.ts.'})).success).toBe(true);
  });
});

// case: S-473.8
it.each([
  ['Explain Array.map', []],
  ['What does src/app.ts do?', ['src/app.ts']],
  ['Как работает ./lib/util.py?', ['./lib/util.py']],
  ['Explain https://example.org/docs/page.html', []],
  ['Explain concurrency and risk', []],
] as const)('scopes source questions to explicit project files in %s', async (task, expected) => {
  const {createDefaultResponseRequirementsSelector} = await import('../../src/runtime/default-response-requirements-selector.js');
  const policy = await createDefaultResponseRequirementsSelector().select({task, state: null, messages: []});
  expect(policy.requirements.requiredFiles ?? []).toEqual(expected);
});

// case: S-473.12
it('does not turn a starting hint in a recovery request into a mandatory source', async () => {
  const {createDefaultResponseRequirementsSelector} = await import('../../src/runtime/default-response-requirements-selector.js');
  const policy = await createDefaultResponseRequirementsSelector().select({
    state: null, messages: [], task: 'Start at old/guide.md. If it moved, inspect the replacement and explain the retry limit.',
  });
  expect(policy.requirements.requiredFiles ?? []).toEqual([]);
});

// case: S-473.23
it.each(['replacement', 'deletion', 'redirect'])('rejects stale reads after external %s', async change => {
  const fs = await import('node:fs/promises');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {createFsReadTool} = await import('../../src/tools/tools/filesystem/filesystem.js');
  const root = await fs.mkdtemp(join(tmpdir(), 'evidence-'));
  try {
    const context = makeContext();
    context.workingDir = join(root, 'project');
    await fs.mkdir(context.workingDir);
    const file = join(context.workingDir, 'rules.txt');
    const other = join(root, 'other');
    await fs.writeFile(file, 'a');
    await fs.writeFile(other, 'b');
    context.responseRequirementsResolver = async () => ({
      requirements: {allowsMemoryOnlyRecall: false, needsDirectToolEvidence: true, requiredFiles: ['rules.txt'],
        needsFileBackedClaims: true, allowsInference: false, maxUnsupportedClaims: 0}, rationale: 'Direct source',
    });
    const kernel = await context.sessionMemory!.loadKernelState();
    const read = async () => {
      const result = await createFsReadTool(context).executor({path: './rules.txt'});
      expect(result.success).toBe(true);
      kernel!.memory.evidence.push({id: String(kernel!.memory.evidence.length), source: 'fs_read', toolName: 'fs_read',
        toolInputSummary: 'rules.txt', artifact: {contentHash: String(result.metadata?.contentHash)},
        summary: 'Read file', createdAt: new Date().toISOString()});
    };
    const report = () => createReportTool(context).executor({answer: 'Rules reviewed.'});
    await read();
    expect((await report()).success).toBe(true);
    const hashes = new Map(context.filesReadHash);
    if (change === 'replacement') { await fs.rename(other, file); }
    else {
      await fs.unlink(file);
      if (change === 'redirect') { await fs.symlink(other, file); }
    }
    expect(await report()).toMatchObject({success: false, metadata: {code: 'INSUFFICIENT_EVIDENCE'}});
    expect(context.filesReadHash).toEqual(hashes);
    if (change === 'redirect') { await fs.unlink(file); }
    await fs.writeFile(file, 'updated');
    await read();
    expect((await report()).success).toBe(true);
  } finally { await fs.rm(root, {recursive: true, force: true}); }
});
