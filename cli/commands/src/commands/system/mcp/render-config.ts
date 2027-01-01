/**
 * Pure renderer for external MCP client configurations and safe 1-liner setup commands.
 *
 * Security notes:
 *  - Never embeds literal secret values.
 *  - Uses single-quoted shell arguments so `${KB_MCP_TOKEN}` is passed as a literal
 *    env-var reference rather than expanded into process argv.
 */

export const EXTERNAL_MCP_CLIENTS = ['claude', 'codex', 'gemini', 'agy', 'cursor'] as const;
export type ExternalMcpClient = (typeof EXTERNAL_MCP_CLIENTS)[number];

export interface ExternalMcpSetup {
  readonly client: ExternalMcpClient;
  readonly label: string;
  readonly configPathHint: string;
  readonly config: string;
  readonly command?: string;
  readonly auth: string;
}

export function isExternalMcpClient(value: unknown): value is ExternalMcpClient {
  return typeof value === 'string' && (EXTERNAL_MCP_CLIENTS as readonly string[]).includes(value);
}

function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function renderMcpClientConfig(
  client: ExternalMcpClient,
  url: string,
  secured: boolean,
): string {
  const headers = secured
    ? { Authorization: 'Bearer ${KB_MCP_TOKEN}' }
    : undefined;

  if (client === 'claude') {
    return JSON.stringify(
      {
        mcpServers: {
          'kb-labs': { type: 'http', url, ...(headers ? { headers } : {}) },
        },
      },
      null,
      2,
    );
  }
  if (client === 'gemini') {
    return JSON.stringify(
      {
        mcpServers: {
          'kb-labs': { httpUrl: url, ...(headers ? { headers } : {}) },
        },
      },
      null,
      2,
    );
  }
  if (client === 'agy') {
    return JSON.stringify(
      {
        mcpServers: {
          'kb-labs': { serverUrl: url, ...(headers ? { headers } : {}) },
        },
      },
      null,
      2,
    );
  }
  if (client === 'cursor') {
    return JSON.stringify(
      { mcpServers: { 'kb-labs': { url, ...(headers ? { headers } : {}) } } },
      null,
      2,
    );
  }
  return [
    '[mcp_servers.kb-labs]',
    `url = ${JSON.stringify(url)}`,
    ...(secured ? ['bearer_token_env_var = "KB_MCP_TOKEN"'] : []),
  ].join('\n');
}

export function renderExternalMcpSetup(
  client: ExternalMcpClient,
  url: string,
  secured: boolean,
): ExternalMcpSetup {
  const auth = secured ? 'Bearer ${KB_MCP_TOKEN}' : 'none';
  const config = renderMcpClientConfig(client, url, secured);
  const quotedUrl = singleQuote(url);
  const quotedAuthHeader = singleQuote('Authorization: Bearer ${KB_MCP_TOKEN}');

  switch (client) {
    case 'claude':
      return {
        client,
        label: 'Claude Code',
        configPathHint: '.mcp.json',
        config,
        command: secured
          ? `claude mcp add --scope user --transport http --header ${quotedAuthHeader} kb-labs ${quotedUrl}`
          : `claude mcp add --scope user --transport http kb-labs ${quotedUrl}`,
        auth,
      };
    case 'codex':
      return {
        client,
        label: 'Codex CLI',
        configPathHint: '.codex/config.toml',
        config,
        command: secured
          ? `codex mcp add kb-labs --url ${quotedUrl} --bearer-token-env-var KB_MCP_TOKEN`
          : `codex mcp add kb-labs --url ${quotedUrl}`,
        auth,
      };
    case 'gemini':
      return {
        client,
        label: 'Gemini CLI',
        configPathHint: '.gemini/settings.json',
        config,
        command: secured
          ? `gemini mcp add --scope user --transport http --header ${quotedAuthHeader} kb-labs ${quotedUrl}`
          : `gemini mcp add --scope user --transport http kb-labs ${quotedUrl}`,
        auth,
      };
    case 'agy':
      return {
        client,
        label: 'Antigravity (AGY)',
        configPathHint: '~/.gemini/config/mcp_config.json',
        config,
        command: secured
          ? `agy mcp add --type http --header ${quotedAuthHeader} kb-labs ${quotedUrl}`
          : `agy mcp add --type http kb-labs ${quotedUrl}`,
        auth,
      };
    case 'cursor':
      return {
        client,
        label: 'Cursor',
        configPathHint: '.cursor/mcp.json',
        config,
        auth,
      };
  }
}
