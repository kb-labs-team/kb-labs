import { describe, expect, it } from 'vitest';
import {
  EXTERNAL_MCP_CLIENTS,
  buildBuiltinMcpClipboardJson,
  generateExternalMcpConfig,
} from '../external-mcp-config';

describe('external-mcp-config (S-413.1 / S-413.2)', () => {
  const url = 'http://127.0.0.1:4020/api/v1/projects/prj_demo/mcp';

  it('generates native snippets and safe single-quoted commands with env refs for every client', () => {
    expect(EXTERNAL_MCP_CLIENTS.map((c) => c.id)).toEqual([
      'claude',
      'codex',
      'gemini',
      'agy',
      'cursor',
    ]);

    const claude = generateExternalMcpConfig('claude', url, { authRequired: true });
    expect(claude.format).toBe('json');
    expect(claude.config).toContain('${KB_MCP_TOKEN}');
    expect(claude.command).toContain(`'${url}'`);
    expect(claude.command).toContain(`'Authorization: Bearer \${KB_MCP_TOKEN}'`);

    const codex = generateExternalMcpConfig('codex', url, { authRequired: true });
    expect(codex.format).toBe('toml');
    expect(codex.config).toContain('bearer_token_env_var = "KB_MCP_TOKEN"');
    expect(codex.command).toContain('--bearer-token-env-var KB_MCP_TOKEN');

    const gemini = generateExternalMcpConfig('gemini', url, { authRequired: true });
    expect(gemini.config).toContain('"httpUrl"');

    const agy = generateExternalMcpConfig('agy', url, { authRequired: true });
    expect(agy.config).toContain('"serverUrl"');
    expect(agy.command).toContain(`agy mcp add --type http --header 'Authorization: Bearer \${KB_MCP_TOKEN}' 'kb-labs' '${url}'`);

    const cursor = generateExternalMcpConfig('cursor', url, { authRequired: true });
    expect(cursor.config).toContain('"type": "http"');
  });

  it('omits Authorization headers when auth is optional (--no-auth parity)', () => {
    for (const client of EXTERNAL_MCP_CLIENTS) {
      const generated = generateExternalMcpConfig(client.id, url, { authRequired: false });
      expect(generated.auth).toBe('none');
      expect(generated.config).not.toContain('KB_MCP_TOKEN');
      if (generated.command) {
        expect(generated.command).not.toContain('KB_MCP_TOKEN');
      }
    }
  });

  it('builds secret-free built-in MCP clipboard JSON', () => {
    const json = JSON.parse(buildBuiltinMcpClipboardJson(url)) as {
      mcpServers: { 'kb-labs': { type: string; url: string } };
    };
    expect(json).toEqual({
      mcpServers: {
        'kb-labs': {
          type: 'http',
          url,
        },
      },
    });
  });
});
