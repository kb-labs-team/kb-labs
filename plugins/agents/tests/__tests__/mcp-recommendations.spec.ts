import { describe, expect, it } from 'vitest';
import { hasTrustedReadHint } from '../../src/mcp/client/mcp-tool-pack.js';

describe('MCP read tool recommendations', () => {
  // case: S-473.7, S-473.20
  it('only takes read hints from trusted sources with valid schema and name', () => {
    const tool = { name: 'custom_search', annotations: {readOnlyHint: true}, inputSchema: {type: 'object', properties: {}} };
    expect(hasTrustedReadHint(tool, true)).toBe(true);
    expect(hasTrustedReadHint(tool, false)).toBe(false);
    expect(hasTrustedReadHint({...tool, annotations: undefined}, true)).toBe(false);
    expect(hasTrustedReadHint({...tool, name: 'inject\ncontent'}, true)).toBe(false);
    expect(hasTrustedReadHint({...tool, inputSchema: {type: 'string'}}, true)).toBe(false);
  });
});
