import { describe, it, expect } from 'vitest';
import { EXTERNAL_MCP_CLIENTS, renderExternalMcpSetup } from '../../src/studio/external-mcp-config';

describe('S-408.1 / S-408.2 Studio External MCP Connect renderer', () => {
  const url = 'https://hub.example.com/api/v1/projects/proj-alpha/mcp';

  // case: S-408.2
  it('matches CLI formats across all supported vendors in local and secured modes', () => {
    expect(EXTERNAL_MCP_CLIENTS).toEqual(['gemini', 'claude', 'codex', 'agy', 'cursor']);

    const localGemini = renderExternalMcpSetup('gemini', url, false);
    expect(localGemini.auth).toBe('none');
    expect(localGemini.config).not.toContain('Authorization');
    expect(localGemini.command).toBe(`gemini mcp add --transport http kb-labs '${url}'`);

    const securedClaude = renderExternalMcpSetup('claude', url, true);
    expect(securedClaude.auth).toBe('Bearer ${KB_MCP_TOKEN}');
    expect(JSON.parse(securedClaude.config).mcpServers['kb-labs'].headers).toEqual({
      Authorization: 'Bearer ${KB_MCP_TOKEN}',
    });
    expect(securedClaude.command).toContain("'Authorization: Bearer ${KB_MCP_TOKEN}'");

    const securedAgy = renderExternalMcpSetup('agy', url, true);
    expect(JSON.parse(securedAgy.config).mcpServers['kb-labs'].serverUrl).toBe(url);
    expect(securedAgy.command).toContain("'Authorization: Bearer ${KB_MCP_TOKEN}'");

    const securedCodex = renderExternalMcpSetup('codex', url, true);
    expect(securedCodex.config).toContain('bearer_token_env_var = "KB_MCP_TOKEN"');
    expect(securedCodex.command).toContain('--bearer-token-env-var KB_MCP_TOKEN');

    const cursor = renderExternalMcpSetup('cursor', url, true);
    expect(cursor.command).toBeUndefined();
    expect(JSON.parse(cursor.config).mcpServers['kb-labs'].url).toBe(url);
  });
});
