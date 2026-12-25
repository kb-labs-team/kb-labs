/**
 * @module @kb-labs/studio-app/modules/admin/external-mcp-config
 *
 * Pure snippet & CLI command generator for connecting external coding agents
 * (Claude Code, Codex CLI, Gemini CLI, AGY, Cursor) to a KB Labs project MCP
 * endpoint (ADR-0066 / S-413.1 / S-413.2).
 *
 * Security invariants:
 *   - Never embeds raw secrets or tokens in generated snippets or commands.
 *   - Emits `${KB_MCP_TOKEN}` / `KB_MCP_TOKEN` references when auth is required.
 *   - Uses single-quoted shell escaping so no variable expands in argv.
 */

export type ExternalMcpClient = 'claude' | 'codex' | 'gemini' | 'agy' | 'cursor';

export interface ExternalMcpClientMeta {
  id: ExternalMcpClient;
  label: string;
  configPathHint: string;
}

export const EXTERNAL_MCP_CLIENTS: readonly ExternalMcpClientMeta[] = [
  { id: 'claude', label: 'Claude Code', configPathHint: '~/.claude.json' },
  { id: 'codex', label: 'Codex CLI', configPathHint: '~/.codex/config.toml' },
  { id: 'gemini', label: 'Gemini CLI', configPathHint: '~/.gemini/settings.json' },
  { id: 'agy', label: 'AGY', configPathHint: '~/.gemini/antigravity/mcp_config.json' },
  { id: 'cursor', label: 'Cursor', configPathHint: '.cursor/mcp.json' },
];

export interface GeneratedExternalMcpConfig {
  client: ExternalMcpClient;
  label: string;
  configPathHint: string;
  url: string;
  auth: 'bearer-env' | 'none';
  format: 'json' | 'toml';
  config: string;
  command?: string;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function generateExternalMcpConfig(
  client: ExternalMcpClient,
  url: string,
  options?: { authRequired?: boolean; serverName?: string },
): GeneratedExternalMcpConfig {
  const serverName = options?.serverName ?? 'kb-labs';
  const auth = options?.authRequired === false ? 'none' : 'bearer-env';
  const meta = EXTERNAL_MCP_CLIENTS.find((entry) => entry.id === client) ?? EXTERNAL_MCP_CLIENTS[0]!;

  if (client === 'codex') {
    const lines = [
      `[mcp_servers.${serverName}]`,
      `url = ${JSON.stringify(url)}`,
      ...(auth === 'bearer-env' ? ['bearer_token_env_var = "KB_MCP_TOKEN"'] : []),
    ];
    const command = auth === 'bearer-env'
      ? `codex mcp add ${shellQuote(serverName)} --url ${shellQuote(url)} --bearer-token-env-var KB_MCP_TOKEN`
      : `codex mcp add ${shellQuote(serverName)} --url ${shellQuote(url)}`;
    return {
      client,
      label: meta.label,
      configPathHint: meta.configPathHint,
      url,
      auth,
      format: 'toml',
      config: lines.join('\n'),
      command,
    };
  }

  if (client === 'claude') {
    const entry = {
      type: 'http',
      url,
      ...(auth === 'bearer-env' ? { headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' } } : {}),
    };
    const command = auth === 'bearer-env'
      ? `claude mcp add --transport http ${shellQuote(serverName)} ${shellQuote(url)} --header 'Authorization: Bearer \${KB_MCP_TOKEN}'`
      : `claude mcp add --transport http ${shellQuote(serverName)} ${shellQuote(url)}`;
    return {
      client,
      label: meta.label,
      configPathHint: meta.configPathHint,
      url,
      auth,
      format: 'json',
      config: JSON.stringify({ mcpServers: { [serverName]: entry } }, null, 2),
      command,
    };
  }

  if (client === 'gemini') {
    const entry = {
      httpUrl: url,
      ...(auth === 'bearer-env' ? { headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' } } : {}),
    };
    const command = auth === 'bearer-env'
      ? `gemini mcp add --transport http ${shellQuote(serverName)} ${shellQuote(url)} -H 'Authorization: Bearer \${KB_MCP_TOKEN}'`
      : `gemini mcp add --transport http ${shellQuote(serverName)} ${shellQuote(url)}`;
    return {
      client,
      label: meta.label,
      configPathHint: meta.configPathHint,
      url,
      auth,
      format: 'json',
      config: JSON.stringify({ mcpServers: { [serverName]: entry } }, null, 2),
      command,
    };
  }

  if (client === 'agy') {
    const entry = {
      serverUrl: url,
      ...(auth === 'bearer-env' ? { headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' } } : {}),
    };
    const command = auth === 'bearer-env'
      ? `agy mcp add --type http --header 'Authorization: Bearer \${KB_MCP_TOKEN}' ${shellQuote(serverName)} ${shellQuote(url)}`
      : `agy mcp add --type http ${shellQuote(serverName)} ${shellQuote(url)}`;
    return {
      client,
      label: meta.label,
      configPathHint: meta.configPathHint,
      url,
      auth,
      format: 'json',
      config: JSON.stringify({ mcpServers: { [serverName]: entry } }, null, 2),
      command,
    };
  }

  // cursor
  const entry = {
    type: 'http',
    url,
    ...(auth === 'bearer-env' ? { headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' } } : {}),
  };
  return {
    client,
    label: meta.label,
    configPathHint: meta.configPathHint,
    url,
    auth,
    format: 'json',
    config: JSON.stringify({ mcpServers: { [serverName]: entry } }, null, 2),
  };
}

export function buildBuiltinMcpClipboardJson(url: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        'kb-labs': {
          type: 'http',
          url,
        },
      },
    },
    null,
    2,
  );
}
