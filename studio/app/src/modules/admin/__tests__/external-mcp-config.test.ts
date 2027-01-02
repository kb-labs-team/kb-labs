import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EXTERNAL_MCP_CLIENTS,
  buildBuiltinMcpClipboardJson,
  buildExternalMcpEnvVarName,
  buildExternalMcpSlotName,
  generateExternalMcpConfig,
  sha256Hex8,
} from '../external-mcp-config';

describe('external-mcp-config (S-413.1 / S-413.2 / S-413.8)', () => {
  const url = 'http://127.0.0.1:4020/api/v1/projects/prj_demo/mcp';

  it('matches node:crypto SHA-256 prefix and bounds slot/envVar names', () => {
    for (const sample of ['prj_demo', 'prj_alpha', 'long-unicode-проект-12345']) {
      const expected = createHash('sha256').update(sample, 'utf8').digest('hex').slice(0, 8);
      expect(sha256Hex8(sample)).toBe(expected);
    }
    const slot = buildExternalMcpSlotName('prj_demo');
    expect(slot).toMatch(/^kb-[0-9a-f]{6}$/);
    expect(slot.length).toBe(9);

    expect(buildExternalMcpEnvVarName('prj_demo', 'shared')).toBe('KB_MCP_TOKEN');
    const isoEnv = buildExternalMcpEnvVarName('prj_demo', 'isolated');
    const isoEnvRenamed = buildExternalMcpEnvVarName('prj_demo', 'isolated');
    expect(isoEnv).toMatch(/^KB_MCP_TOKEN_[0-9A-F]{8}$/);
    expect(isoEnv).toBe(isoEnvRenamed);
    expect(isoEnv.length).toBeLessThanOrEqual(48);
  });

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
    expect(claude.command).toContain('--scope user');

    const codex = generateExternalMcpConfig('codex', url, { authRequired: true });
    expect(codex.format).toBe('toml');
    expect(codex.config).toContain('bearer_token_env_var = "KB_MCP_TOKEN"');
    expect(codex.command).toContain(`--bearer-token-env-var 'KB_MCP_TOKEN'`);

    const gemini = generateExternalMcpConfig('gemini', url, { authRequired: true });
    expect(gemini.config).toContain('"httpUrl"');
    expect(gemini.command).toContain('--scope user');

    const agy = generateExternalMcpConfig('agy', url, { authRequired: true });
    expect(agy.configPathHint).toBe('~/.gemini/config/mcp_config.json');
    expect(agy.config).toContain('"serverUrl"');
    expect(agy.command).toContain(`agy mcp add --type http --header 'Authorization: Bearer \${KB_MCP_TOKEN}' 'kb' '${url}'`);

    const custom = generateExternalMcpConfig('codex', url, {
      authRequired: true,
      serverName: 'kb-labs-demo-12345678',
      envVarName: 'KB_MCP_TOKEN_DEMO_12345678',
    });
    expect(custom.config).toContain('[mcp_servers.kb-labs-demo-12345678]');
    expect(custom.config).toContain('bearer_token_env_var = "KB_MCP_TOKEN_DEMO_12345678"');

    const quotedToml = generateExternalMcpConfig('codex', url, {
      authRequired: true,
      serverName: 'kb.dotted',
    });
    expect(quotedToml.config).toContain('[mcp_servers."kb.dotted"]');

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
