/**
 * Pure client-side mirror of external MCP setup rendering for Studio UI.
 * Matches `cli/commands/src/commands/system/mcp/render-config.ts` without importing CLI packages.
 */

export const EXTERNAL_MCP_CLIENTS = ['gemini', 'claude', 'codex', 'agy', 'cursor'] as const;
export type ExternalMcpClient = (typeof EXTERNAL_MCP_CLIENTS)[number];

export interface ExternalMcpSetup {
  readonly client: ExternalMcpClient;
  readonly label: string;
  readonly configPathHint: string;
  readonly config: string;
  readonly command?: string;
  readonly auth: string;
}

function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function renderExternalMcpSetup(
  client: ExternalMcpClient,
  url: string,
  secured: boolean,
): ExternalMcpSetup {
  const headers = secured ? { Authorization: 'Bearer ${KB_MCP_TOKEN}' } : undefined;
  const auth = secured ? 'Bearer ${KB_MCP_TOKEN}' : 'none';
  const quotedUrl = singleQuote(url);
  const quotedAuthHeader = singleQuote('Authorization: Bearer ${KB_MCP_TOKEN}');

  switch (client) {
    case 'claude':
      return {
        client,
        label: 'Claude Code',
        configPathHint: '.mcp.json',
        config: JSON.stringify(
          { mcpServers: { 'kb-labs': { type: 'http', url, ...(headers ? { headers } : {}) } } },
          null,
          2,
        ),
        command: secured
          ? `claude mcp add --transport http --header ${quotedAuthHeader} kb-labs ${quotedUrl}`
          : `claude mcp add --transport http kb-labs ${quotedUrl}`,
        auth,
      };
    case 'codex':
      return {
        client,
        label: 'Codex CLI',
        configPathHint: '.codex/config.toml',
        config: [
          '[mcp_servers.kb-labs]',
          `url = ${JSON.stringify(url)}`,
          ...(secured ? ['bearer_token_env_var = "KB_MCP_TOKEN"'] : []),
        ].join('\n'),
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
        config: JSON.stringify(
          { mcpServers: { 'kb-labs': { httpUrl: url, ...(headers ? { headers } : {}) } } },
          null,
          2,
        ),
        command: secured
          ? `gemini mcp add --transport http --header ${quotedAuthHeader} kb-labs ${quotedUrl}`
          : `gemini mcp add --transport http kb-labs ${quotedUrl}`,
        auth,
      };
    case 'agy':
      return {
        client,
        label: 'Antigravity (AGY)',
        configPathHint: 'mcp_config.json',
        config: JSON.stringify(
          { mcpServers: { 'kb-labs': { serverUrl: url, ...(headers ? { headers } : {}) } } },
          null,
          2,
        ),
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
        config: JSON.stringify(
          { mcpServers: { 'kb-labs': { url, ...(headers ? { headers } : {}) } } },
          null,
          2,
        ),
        auth,
      };
  }
}
