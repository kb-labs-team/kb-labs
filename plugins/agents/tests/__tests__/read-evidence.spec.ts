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
