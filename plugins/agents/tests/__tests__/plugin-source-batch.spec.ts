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
import { existsSync, linkSync, mkdirSync, readFileSync } from 'node:fs';
import { createFsWriteTool } from '../../src/tools/tools/filesystem/filesystem.js';
import { createReportTool } from '../../src/tools/tools/interaction/reporting.js';
import type { ToolContext } from '../../src/tools/types.js';
import { FILESYSTEM_CONFIG } from '../../src/tools/config.js';

const src = '.kb/plugins/demo/src/';
const page = { path: src + 'Page.tsx', content: 'new page' };
const test = { path: src + 'Page.test.ts', content: 'test content' };
const input = { ...page, additionalFiles: [test] };
const roots: string[] = [];
function project() {
  const workingDir = mkdtempSync(join(tmpdir(), 'project-'));
  roots.push(workingDir);
  mkdirSync(join(workingDir, src), { recursive: true });
  const filesRead = new Set<string>();
  const write = createFsWriteTool({ workingDir, filesRead }).executor;
  const request: ToolAuthorityRequest = { name: 'fs_write', capability: 'filesystem', readOnly: false, workingDir, input };
  return { workingDir, write, request, filesRead };
}

describe('one operation for related plugin source files', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of roots.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
  });

  // case: S-369.17
  it('previews every path once per operation, including after denial and across projects', async () => {
    const docs = new InMemoryDocumentDatabase();
    const host = new ActivityHost(docs);
    const service = new ActivityService(docs);
    for (const projectId of ['first', 'second']) {
      const { request, workingDir, write, filesRead } = project();
      const scope = issueActivityScope({ tenantId: 'tenant', projectId, pluginId: 'agents',
        permissions: ['activity.read', 'activity.publish', 'activity.update'] });
      const activity = bindPluginActivity(host, scope);
      const root = await activity.create({ title: 'Run', requestKey: 'root-' + projectId });
      const human: ActivityContext = { tenantId: 'tenant', projectId, actorId: 'user',
        actorType: 'human', permissions: ['activity.read', 'activity.answer'] };
      const open = activity.openInteraction.bind(activity);
      const answers = ['decline', 'approve', 'decline'];
      vi.spyOn(activity, 'openInteraction').mockImplementation(async question => {
        serialize(question);
        expect(question.choices).toEqual(['approve', 'decline']);
        const prompt = await open(question);
        await service.execute(human, 'activity.interaction.answer', {
          id: prompt.id, expectedVersion: 1, answer: answers.shift(), requestKey: prompt.id,
        });
        return prompt;
      });
      const change = vi.fn();
      const confirm = createToolConfirmation(activity, async () => root.id,
        { projectId, runId: 'run', projectRoot: workingDir }, change);
      const run = async () => (await authorizeTool(request, 'ask', { confirm })).allowed ? write(input) : null;
      expect(await run()).toBeNull();
      expect(change.mock.calls[0]?.[0].prompt).toContain(page.path);
      expect(change.mock.calls[0]?.[0].prompt).toContain(test.path);
      expect(JSON.stringify(change.mock.calls)).not.toContain(test.content);
      expect(existsSync(join(workingDir, page.path))).toBe(false);
      expect(existsSync(join(workingDir, test.path))).toBe(false);
      writeFileSync(join(workingDir, page.path), 'old page');
      expect(await run()).toMatchObject({ success: true, metadata: { changeSnapshots: [
        { filePath: page.path, changeSnapshot: { beforeContent: 'old page', afterContent: page.content } },
        { filePath: test.path, changeSnapshot: { isOverwrite: false, afterContent: test.content } },
      ] } });
      for (const file of [page, test]) {
        expect(filesRead.has(file.path)).toBe(true);
        expect(readFileSync(join(workingDir, file.path), 'utf8')).toBe(file.content);
      }
      expect(await run()).toBeNull();
      expect(activity.openInteraction).toHaveBeenCalledTimes(3);
    }
  });

  // case: S-369.17, S-473.30
  it('reports the exact verified writes once without granting inspection or unrelated evidence', async () => {
    const { workingDir } = project();
    const context: ToolContext = { workingDir };
    const report = createReportTool(context).executor;
    const write = createFsWriteTool(context).executor;
    const answer = 'Wrote ' + page.path + ' and ' + test.path;
    const claim = { answer, outputFiles: [page.path, test.path] };
    expect((await report(claim)).success).toBe(false);
    expect((await write(input)).success).toBe(true);
    expect((await report({ answer })).success).toBe(false);
    expect((await report(claim)).success).toBe(true);
    expect((await report({ answer: answer + ' and other.ts', outputFiles: [...claim.outputFiles, 'other.ts'] })).success).toBe(false);
    expect((await report({ answer: answer + ' and ' + src + 'other.ts', outputFiles: [...claim.outputFiles, src + 'other.ts'] })).success).toBe(false);
    context.responseRequirementsResolver = async () => ({
      requirements: { allowsMemoryOnlyRecall: false, needsDirectToolEvidence: true,
        needsFileBackedClaims: true, allowsInference: false, maxUnsupportedClaims: 0 },
      rationale: 'Explicit source inspection',
    });
    expect((await report(claim)).success).toBe(false);
    delete context.responseRequirementsResolver;
    writeFileSync(join(workingDir, test.path), 'external edit');
    expect((await report(claim)).success).toBe(false);
    rmSync(join(workingDir, test.path));
    expect((await report(claim)).success).toBe(false);
  });

  // case: S-369.17
  it('keeps sensitive files in Auto subject to approval', async () => {
    const { request } = project();
    const confirm = vi.fn(async () => false);
    expect((await authorizeTool(request, 'auto', { confirm })).allowed).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  // case: S-369.17
  it('checks all targets before approval and rechecks them before writing', async () => {
    const { workingDir, request, write } = project();
    const confirm = vi.fn(async () => true);
    expect((await authorizeTool(request, 'ask', { confirm })).allowed).toBe(true);
    const other = join(workingDir, 'other');
    writeFileSync(other, 'keep');
    symlinkSync(other, join(workingDir, test.path));
    linkSync(other, join(workingDir, src, 'linked.ts'));
    symlinkSync(join(workingDir, src), join(workingDir, src, 'alias'));
    const invalid = [test.path, page.path, src + 'page.tsx', src + 'alias/b.ts', src + 'linked.ts',
      src + '.env.ts', src + '../oops.ts', src + 'Page.tsx/child.ts', '.kb/plugins/two/src/x.ts', 'index.ts'];
    for (const additionalFiles of [...invalid.map(path => [{ path, content: 'x' }]), null, 'extra', [{}],
      [{ path: src + 'large.ts', content: 'x'.repeat(FILESYSTEM_CONFIG.maxWriteSize) }]]) {
      const bad = { ...page, additionalFiles };
      expect((await authorizeTool({ ...request, input: bad }, 'ask', { confirm })).allowed).toBe(false);
      expect((await write(bad)).success).toBe(false);
      expect(existsSync(join(workingDir, page.path))).toBe(false);
    }
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(readFileSync(other, 'utf8')).toBe('keep');
  });
});
