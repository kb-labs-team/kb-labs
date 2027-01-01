import { describe, expect, it } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { executeScaffoldPreview, SCAFFOLD_PREVIEW_TOOL, getScaffoldPreviewTool } from '../mcp/scaffold-preview.js';

describe('scaffold preview tool', () => {
  // case: S-003.13
  it('returns the generated CLI and Studio wiring', async () => {
    const result = await executeScaffoldPreview({ name: 'approvals', blocks: ['base', 'cli', 'studio'] }, new NoOpLogger());
    expect(SCAFFOLD_PREVIEW_TOOL.name).toBe('kb-labs__scaffold_preview');
    expect(result.isError).toBe(false);
    expect(JSON.stringify(result.structuredContent)).toContain('/p/approvals');
    expect(JSON.stringify(result.structuredContent)).toContain('approvals ping');
  });

  it('rejects invalid tool arguments', async () => {
    const result = await executeScaffoldPreview({ name: 'approvals', mode: 'invalid' }, new NoOpLogger());
    expect(result.isError).toBe(true);
  });
});

// case: S-003.14
it('advertises generator options and rejects invalid inputs with actionable guidance', async () => {
  const logger = new NoOpLogger();
  const schema = JSON.stringify((await getScaffoldPreviewTool()).inputSchema);
  expect(schema).toContain('"enum":["standalone","in-workspace"]');
  expect(schema).toContain('"studio"');
  const scope = await executeScaffoldPreview({ name: 'ops-board', scope: 'plugin' }, logger);
  expect(scope.isError).toBe(true);
  expect(JSON.stringify(scope)).toContain('@acme');
  const block = await executeScaffoldPreview({ name: 'ops-board', mode: 'standalone', blocks: ['cli', 'studio-page'] }, logger);
  expect(block.isError).toBe(true);
  expect(JSON.stringify(block)).toContain('studio');
  expect(JSON.stringify(block)).not.toContain('KB_RUNTIME_UNEXPECTED');
  for (const mode of ['in-workspace', 'standalone']) {
    const valid = await executeScaffoldPreview({ name: 'ops-board', scope: '@plugin', mode, blocks: ['base', 'cli', 'studio'] }, logger);
    expect(valid.isError).toBe(false);
  }
});

// case: S-003.14
it('reports invalid modes and preserves valid default and unscoped previews', async () => {
  const logger = new NoOpLogger();
  const invalid = await executeScaffoldPreview({ name: 'ops-board', mode: 'project' }, logger);
  expect(invalid.isError).toBe(true);
  expect(JSON.stringify(invalid)).toContain('standalone or in-workspace');
  for (const args of [{ name: 'ops-board' }, { name: 'ops-board', scope: '', blocks: ['base', 'cli'] }]) {
    expect((await executeScaffoldPreview(args, logger)).isError).toBe(false);
  }
});

// case: S-003.14
it('omits only the preview tool when its template definitions are unavailable', async () => {
  const { availableScaffoldPreviewTools } = await import('../mcp/scaffold-preview.js');
  const logger = new NoOpLogger();
  expect(await availableScaffoldPreviewTools(logger, async () => { throw new Error('private path'); })).toEqual([]);
  expect(await availableScaffoldPreviewTools(logger)).toHaveLength(1);
});
