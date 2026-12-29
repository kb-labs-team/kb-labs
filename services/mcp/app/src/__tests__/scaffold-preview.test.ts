import { describe, expect, it } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { executeScaffoldPreview, SCAFFOLD_PREVIEW_TOOL } from '../mcp/scaffold-preview.js';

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
