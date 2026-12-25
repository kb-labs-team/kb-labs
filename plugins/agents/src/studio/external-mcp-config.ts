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
  readonly deeplink?: string;
  readonly auth: string;
}

export interface RbacCatalogPermissionEntry {
  readonly id?: string;
  readonly permissionId?: string;
  readonly title?: string;
}

export interface RbacCatalogPluginEntry {
  readonly pluginId: string;
  readonly accessPermissionId?: string;
  readonly accessPermission?: RbacCatalogPermissionEntry;
  readonly capabilities?: readonly RbacCatalogPermissionEntry[];
  readonly permissions?: readonly RbacCatalogPermissionEntry[];
}

export interface RbacCatalogPayload {
  readonly platformPermissions?: readonly RbacCatalogPermissionEntry[];
  readonly plugins?: readonly RbacCatalogPluginEntry[];
  readonly data?: {
    readonly platformPermissions?: readonly RbacCatalogPermissionEntry[];
    readonly plugins?: readonly RbacCatalogPluginEntry[];
  };
}

export function flattenRbacCatalogPermissions(
  payload: RbacCatalogPayload | null | undefined,
): Array<{ value: string; label: string }> {
  const raw = payload?.data ?? payload;
  if (!raw) {
    return [];
  }
  const out: Array<{ value: string; label: string }> = [];
  const seen = new Set<string>();
  const push = (id: string | undefined, label?: string) => {
    if (!id || id === '*' || seen.has(id)) {
      return;
    }
    seen.add(id);
    out.push({ value: id, label: label ? `${label} (${id})` : id });
  };

  for (const perm of raw.platformPermissions ?? []) {
    push(perm.id ?? perm.permissionId, perm.title);
  }
  for (const plugin of raw.plugins ?? []) {
    const accessId =
      plugin.accessPermissionId ??
      plugin.accessPermission?.id ??
      plugin.accessPermission?.permissionId;
    push(accessId, `${plugin.pluginId} access`);
    const tier2 = plugin.capabilities ?? plugin.permissions ?? [];
    for (const cap of tier2) {
      const capId = cap.id ?? cap.permissionId;
      push(capId, `${plugin.pluginId}: ${cap.title ?? capId}`);
    }
  }
  return out;
}

function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function encodeBase64Utf8(value: string): string {
  if (typeof btoa === 'function' && typeof TextEncoder === 'function') {
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary);
  }
  return Buffer.from(value, 'utf8').toString('base64');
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
    case 'cursor': {
      const serverConfig = { url, ...(headers ? { headers } : {}) };
      const encodedConfig = encodeBase64Utf8(JSON.stringify(serverConfig));
      return {
        client,
        label: 'Cursor',
        configPathHint: '.cursor/mcp.json',
        config: JSON.stringify(
          { mcpServers: { 'kb-labs': serverConfig } },
          null,
          2,
        ),
        deeplink: `cursor://anysphere.cursor-deeplink/mcp/install?name=kb-labs&config=${encodeURIComponent(encodedConfig)}`,
        auth,
      };
    }
  }
}
