import { describe, it, expect } from 'vitest';
import {
  EXTERNAL_MCP_CLIENTS,
  renderExternalMcpSetup,
  renderMcpClientConfig,
} from '../../commands/system/mcp/render-config';

describe('S-413.1 external MCP client renderer', () => {
  const url = 'https://hub.example.com/api/v1/projects/proj-alpha/mcp';

  // case: S-413.1
  it('renders local configs and safe CLI commands without Authorization headers', () => {
    for (const client of EXTERNAL_MCP_CLIENTS) {
      const setup = renderExternalMcpSetup(client, url, false);
      expect(setup.client).toBe(client);
      expect(setup.auth).toBe('none');
      expect(setup.config).toContain(url);
      expect(setup.config).not.toContain('KB_MCP_TOKEN');
      expect(setup.config).not.toContain('Authorization');
      expect(renderMcpClientConfig(client, url, false)).toBe(setup.config);
      if (client === 'cursor') {
        expect(setup.command).toBeUndefined();
      } else {
        expect(setup.command).toBeDefined();
        expect(setup.command).toContain(`'${url}'`);
        expect(setup.command).not.toContain('KB_MCP_TOKEN');
      }
    }
  });

  // case: S-413.1
  it('renders secured configs with client-native fields and single-quoted env-var refs', () => {
    const claude = renderExternalMcpSetup('claude', url, true);
    expect(JSON.parse(claude.config).mcpServers.kb).toEqual({
      type: 'http',
      url,
      headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' },
    });
    expect(claude.command).toContain('--scope user');
    expect(claude.command).toContain("'Authorization: Bearer ${KB_MCP_TOKEN}'");
    expect(claude.configPathHint).toBe('.mcp.json');

    const gemini = renderExternalMcpSetup('gemini', url, true);
    expect(JSON.parse(gemini.config).mcpServers.kb).toEqual({
      httpUrl: url,
      headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' },
    });
    expect(gemini.command).toContain('--scope user');
    expect(gemini.command).toContain(" -H 'Authorization: Bearer ${KB_MCP_TOKEN}'");
    expect(gemini.configPathHint).toBe('.gemini/settings.json');

    const agy = renderExternalMcpSetup('agy', url, true);
    expect(JSON.parse(agy.config).mcpServers.kb).toEqual({
      serverUrl: url,
      headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' },
    });
    expect(agy.command).toContain("'Authorization: Bearer ${KB_MCP_TOKEN}'");
    expect(agy.configPathHint).toBe('~/.gemini/config/mcp_config.json');

    const codex = renderExternalMcpSetup('codex', url, true);
    expect(codex.config).toContain('[mcp_servers.kb]');
    expect(codex.config).toContain('bearer_token_env_var = "KB_MCP_TOKEN"');
    expect(codex.command).toContain('--bearer-token-env-var KB_MCP_TOKEN');
    expect(codex.configPathHint).toBe('.codex/config.toml');

    const codexQuoted = renderExternalMcpSetup('codex', url, true, { serverName: 'kb.dotted' });
    expect(codexQuoted.config).toContain('[mcp_servers."kb.dotted"]');

    const cursor = renderExternalMcpSetup('cursor', url, true);
    expect(JSON.parse(cursor.config).mcpServers.kb).toEqual({
      url,
      headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' },
    });
    expect(cursor.command).toBeUndefined();
    expect(cursor.configPathHint).toBe('.cursor/mcp.json');
  });
});
