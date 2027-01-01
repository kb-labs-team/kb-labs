/**
 * @module @kb-labs/studio-app/modules/admin/external-mcp-config
 *
 * Pure snippet & CLI command generator for connecting external coding agents
 * (Claude Code, Codex CLI, Gemini CLI, AGY, Cursor) to a KB Labs project MCP
 * endpoint (ADR-0067 / S-413.1 / S-413.2).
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
  { id: 'agy', label: 'AGY', configPathHint: '~/.gemini/config/mcp_config.json' },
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

export type ExternalMcpTokenMode = 'shared' | 'isolated';

/**
 * Pure-JS FIPS 180-4 SHA-256 returning the first 8 lowercase hex chars.
 * Zero Node imports so it works identically in browser bundles and tests.
 */
export function sha256Hex8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(W[i - 15]!, 7) ^ rotr(W[i - 15]!, 18) ^ (W[i - 15]! >>> 3);
      const s1 = rotr(W[i - 2]!, 17) ^ rotr(W[i - 2]!, 19) ^ (W[i - 2]! >>> 10);
      W[i] = (W[i - 16]! + s0 + W[i - 7]! + s1) >>> 0;
    }
    let a = H[0]!, b = H[1]!, c = H[2]!, d = H[3]!, e = H[4]!, f = H[5]!, g = H[6]!, h = H[7]!;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i]! + W[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0]! + a) >>> 0; H[1] = (H[1]! + b) >>> 0; H[2] = (H[2]! + c) >>> 0; H[3] = (H[3]! + d) >>> 0;
    H[4] = (H[4]! + e) >>> 0; H[5] = (H[5]! + f) >>> 0; H[6] = (H[6]! + g) >>> 0; H[7] = (H[7]! + h) >>> 0;
  }

  return H[0]!.toString(16).padStart(8, '0');
}

/** Deterministic multi-project MCP server slot name matching Host: `kb-labs-<slug>-<hash8>` (<= 41 chars). */
export function buildExternalMcpSlotName(projectId: string, projectName?: string): string {
  const slug =
    (projectName || projectId)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24)
      .replace(/-+$/g, '') || 'project';
  return `kb-labs-${slug}-${sha256Hex8(projectId)}`;
}

/** Deterministic token env var name matching Host (`KB_MCP_TOKEN` or `KB_MCP_TOKEN_<SLUG>_<HASH8>`). */
export function buildExternalMcpEnvVarName(
  projectId: string,
  projectName?: string,
  tokenMode: ExternalMcpTokenMode = 'shared',
): string {
  if (tokenMode === 'shared') {
    return 'KB_MCP_TOKEN';
  }
  const slugUpper =
    (projectName || projectId)
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 24)
      .replace(/_+$/g, '') || 'PROJECT';
  return `KB_MCP_TOKEN_${slugUpper}_${sha256Hex8(projectId).toUpperCase()}`;
}

export function generateExternalMcpConfig(
  client: ExternalMcpClient,
  url: string,
  options?: { authRequired?: boolean; serverName?: string; envVarName?: string },
): GeneratedExternalMcpConfig {
  const serverName = options?.serverName ?? 'kb-labs';
  const envVarName = options?.envVarName ?? 'KB_MCP_TOKEN';
  const authHeaderValue = `Bearer \${${envVarName}}`;
  const auth = options?.authRequired === false ? 'none' : 'bearer-env';
  const meta = EXTERNAL_MCP_CLIENTS.find((entry) => entry.id === client) ?? EXTERNAL_MCP_CLIENTS[0]!;

  if (client === 'codex') {
    const lines = [
      `[mcp_servers.${serverName}]`,
      `url = ${JSON.stringify(url)}`,
      ...(auth === 'bearer-env' ? [`bearer_token_env_var = ${JSON.stringify(envVarName)}`] : []),
    ];
    const command = auth === 'bearer-env'
      ? `codex mcp add ${shellQuote(serverName)} --url ${shellQuote(url)} --bearer-token-env-var ${shellQuote(envVarName)}`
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
      ...(auth === 'bearer-env' ? { headers: { Authorization: authHeaderValue } } : {}),
    };
    const command = auth === 'bearer-env'
      ? `claude mcp add --scope user --transport http --header ${shellQuote(`Authorization: ${authHeaderValue}`)} ${shellQuote(serverName)} ${shellQuote(url)}`
      : `claude mcp add --scope user --transport http ${shellQuote(serverName)} ${shellQuote(url)}`;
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
      ...(auth === 'bearer-env' ? { headers: { Authorization: authHeaderValue } } : {}),
    };
    const command = auth === 'bearer-env'
      ? `gemini mcp add --scope user --transport http -H ${shellQuote(`Authorization: ${authHeaderValue}`)} ${shellQuote(serverName)} ${shellQuote(url)}`
      : `gemini mcp add --scope user --transport http ${shellQuote(serverName)} ${shellQuote(url)}`;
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
      ...(auth === 'bearer-env' ? { headers: { Authorization: authHeaderValue } } : {}),
    };
    const command = auth === 'bearer-env'
      ? `agy mcp add --type http --header ${shellQuote(`Authorization: ${authHeaderValue}`)} ${shellQuote(serverName)} ${shellQuote(url)}`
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
    ...(auth === 'bearer-env' ? { headers: { Authorization: authHeaderValue } } : {}),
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
