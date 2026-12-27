/**
 * @module @kb-labs/core-config/mcp-json-import
 *
 * Strict importer for Cursor/Claude (`{ mcpServers: ... }`) and VS Code
 * (`{ servers: ... }`) `mcp.json` configurations (ADR-0069 / S-438).
 *
 * Security invariants:
 *   - Rejects literal plaintext secrets in `headers`, `env`, `args`, or `url`
 *     WITHOUT ever echoing the secret value in error messages.
 *   - Enforces `securedMode` (remote HTTPS only, no `stdio`) and optional
 *     `allowedDomains` allowlist.
 *   - Enforces `scope === 'user'` cannot include Host `${KB_MCP_*}` references.
 */

import {
  hasPlaintextSecretInArgs,
  isReservedMcpEnvVar,
  mcpServerConfigSchema,
  type McpScope,
  type McpServerConfig,
} from './mcp-servers-store.js';
import {
  CLOUD_METADATA_HOSTS,
  matchesAllowedMcpDomains,
} from './mcp-target-policy.js';
import { looksLikeSecretValue } from './user-config/secrets.js';

export const MAX_MCP_JSON_IMPORT_BYTES = 256 * 1024;
export const MAX_MCP_JSON_IMPORT_DEPTH = 32;
export const MAX_MCP_JSON_IMPORT_SERVERS = 128;

export type McpJsonImportFormat = 'mcpServers' | 'servers';

export interface McpJsonImportIssue {
  serverId?: string;
  field?: string;
  code:
    | 'INVALID_JSON'
    | 'UNSUPPORTED_SCHEMA'
    | 'PAYLOAD_TOO_LARGE'
    | 'NESTING_TOO_DEEP'
    | 'TOO_MANY_SERVERS'
    | 'INVALID_SERVER_ID'
    | 'INVALID_ENTRY'
    | 'PLAINTEXT_SECRET'
    | 'STDIO_FORBIDDEN'
    | 'HTTP_FORBIDDEN'
    | 'DOMAIN_BLOCKED'
    | 'USER_HOST_REF_FORBIDDEN'
    | 'URL_CREDENTIALS_FORBIDDEN';
  message: string;
}

export interface McpJsonImportOptions {
  readonly securedMode: boolean;
  readonly scope: McpScope;
  readonly allowedDomains?: readonly string[];
}

export interface McpJsonImportResult {
  readonly format: McpJsonImportFormat | null;
  readonly entries: McpServerConfig[];
  readonly issues: McpJsonImportIssue[];
}

const KB_MCP_REF_RE = /^\$\{KB_MCP_[A-Z0-9_]+\}$/;
const SECRET_KEY_RE = /(?:authorization|api[-_]?key|token|secret|password|passwd|cookie|credential)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeServerId(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

function humanizeServerName(rawId: string): string {
  return rawId
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ') || rawId;
}

function isPlaintextSecretValue(key: string, value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || KB_MCP_REF_RE.test(trimmed)) {
    return false;
  }
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(trimmed)) {
    // Non-KB_MCP env refs are still rejected for storage by mcpServerConfigSchema;
    // treat secret-keyed values carefully without echoing them.
    return false;
  }
  if (/^bearer\s+\S+/i.test(trimmed) || /^basic\s+\S+/i.test(trimmed)) {
    return true;
  }
  if (looksLikeSecretValue(trimmed)) {
    return true;
  }
  if (SECRET_KEY_RE.test(key)) {
    return true;
  }
  return false;
}

function parseRefMap(
  rawMap: unknown,
  field: 'headers' | 'env',
  serverId: string,
  opts: McpJsonImportOptions,
  issues: McpJsonImportIssue[],
): Record<string, string> | undefined {
  if (rawMap === undefined) {
    return undefined;
  }
  if (!isRecord(rawMap)) {
    issues.push({
      serverId,
      field,
      code: 'INVALID_ENTRY',
      message: `Field "${field}" must be an object of key/value strings.`,
    });
    return undefined;
  }
  const refs: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(rawMap)) {
    if (typeof rawVal !== 'string') {
      issues.push({
        serverId,
        field: `${field}.${key}`,
        code: 'INVALID_ENTRY',
        message: `Entry "${field}.${key}" must be a string.`,
      });
      continue;
    }
    const val = rawVal.trim();
    if (isPlaintextSecretValue(key, val)) {
      issues.push({
        serverId,
        field: `${field}.${key}`,
        code: 'PLAINTEXT_SECRET',
        message: `Refusing plaintext secret at "${field}.${key}". Use a \${KB_MCP_*} reference or OAuth 2.1 instead.`,
      });
      continue;
    }
    if (KB_MCP_REF_RE.test(val)) {
      const varName = val.slice(2, -1);
      if (isReservedMcpEnvVar(varName)) {
        issues.push({
          serverId,
          field: `${field}.${key}`,
          code: 'USER_HOST_REF_FORBIDDEN',
          message: `Reserved Host-only variable "${field}.${key}" cannot be referenced.`,
        });
        continue;
      }
      if (opts.scope === 'user') {
        issues.push({
          serverId,
          field: `${field}.${key}`,
          code: 'USER_HOST_REF_FORBIDDEN',
          message: `Personal MCP connections cannot reference Host secret "${field}.${key}".`,
        });
        continue;
      }
      refs[key] = val;
      continue;
    }
    if (val) {
      issues.push({
        serverId,
        field: `${field}.${key}`,
        code: 'PLAINTEXT_SECRET',
        message: `Entry "${field}.${key}" must be a \${KB_MCP_*} environment reference (literal values are not imported).`,
      });
    }
  }
  return Object.keys(refs).length > 0 ? refs : undefined;
}

function normalizeTransport(raw: Record<string, unknown>): 'http' | 'sse' | 'stdio' | null {
  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : undefined;
  if (rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamablehttp') {
    return 'http';
  }
  if (rawType === 'sse') {
    return 'sse';
  }
  if (rawType === 'stdio') {
    return 'stdio';
  }
  if (!rawType) {
    if (typeof raw.url === 'string' && raw.url.trim()) {
      return 'http';
    }
    if (typeof raw.command === 'string' && raw.command.trim()) {
      return 'stdio';
    }
  }
  return null;
}

function exceedsJsonNestingDepth(rawText: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92) {
        escaped = true;
      } else if (ch === 34) {
        inString = false;
      }
      continue;
    }
    if (ch === 34) {
      inString = true;
    } else if (ch === 123 || ch === 91) {
      depth += 1;
      if (depth > maxDepth) {
        return true;
      }
    } else if (ch === 125 || ch === 93) {
      if (depth > 0) {
        depth -= 1;
      }
    }
  }
  return false;
}

/**
 * Parses and validates an `mcp.json` payload (Cursor/Claude `mcpServers` or
 * VS Code `servers`) without writing to disk or echoing secret values.
 */
export function parseMcpJsonImport(
  rawText: string,
  opts: McpJsonImportOptions,
): McpJsonImportResult {
  if (Buffer.byteLength(rawText, 'utf8') > MAX_MCP_JSON_IMPORT_BYTES) {
    return {
      format: null,
      entries: [],
      issues: [
        {
          code: 'PAYLOAD_TOO_LARGE',
          message: `Input exceeds maximum allowed size of ${MAX_MCP_JSON_IMPORT_BYTES} bytes.`,
        },
      ],
    };
  }
  if (exceedsJsonNestingDepth(rawText, MAX_MCP_JSON_IMPORT_DEPTH)) {
    return {
      format: null,
      entries: [],
      issues: [
        {
          code: 'NESTING_TOO_DEEP',
          message: `Input exceeds maximum allowed JSON nesting depth of ${MAX_MCP_JSON_IMPORT_DEPTH}.`,
        },
      ],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      format: null,
      entries: [],
      issues: [
        {
          code: 'INVALID_JSON',
          message: 'Input is not valid JSON.',
        },
      ],
    };
  }

  if (!isRecord(parsed)) {
    return {
      format: null,
      entries: [],
      issues: [
        {
          code: 'UNSUPPORTED_SCHEMA',
          message: 'Expected a JSON object with "mcpServers" (Cursor/Claude) or "servers" (VS Code).',
        },
      ],
    };
  }

  let format: McpJsonImportFormat | null = null;
  let container: Record<string, unknown> | undefined;
  if (isRecord(parsed.mcpServers)) {
    format = 'mcpServers';
    container = parsed.mcpServers;
  } else if (isRecord(parsed.servers)) {
    format = 'servers';
    container = parsed.servers;
  }

  if (!format || !container) {
    return {
      format: null,
      entries: [],
      issues: [
        {
          code: 'UNSUPPORTED_SCHEMA',
          message: 'Expected a JSON object with "mcpServers" (Cursor/Claude) or "servers" (VS Code).',
        },
      ],
    };
  }

  if (Object.keys(container).length > MAX_MCP_JSON_IMPORT_SERVERS) {
    return {
      format: null,
      entries: [],
      issues: [
        {
          code: 'TOO_MANY_SERVERS',
          message: `Input exceeds maximum allowed count of ${MAX_MCP_JSON_IMPORT_SERVERS} servers.`,
        },
      ],
    };
  }

  const entries: McpServerConfig[] = [];
  const issues: McpJsonImportIssue[] = [];

  for (const [rawKey, rawEntry] of Object.entries(container)) {
    const serverId = sanitizeServerId(rawKey);
    if (!serverId) {
      issues.push({
        code: 'INVALID_SERVER_ID',
        message: `Server key "${rawKey}" cannot be normalized to a valid ID.`,
      });
      continue;
    }
    if (!isRecord(rawEntry)) {
      issues.push({
        serverId,
        code: 'INVALID_ENTRY',
        message: 'Server entry must be an object.',
      });
      continue;
    }

    const transport = normalizeTransport(rawEntry);
    if (!transport) {
      issues.push({
        serverId,
        field: 'type',
        code: 'INVALID_ENTRY',
        message: 'Could not determine transport (expected "http", "streamable-http", "sse", or "stdio").',
      });
      continue;
    }

    const issueCountBefore = issues.length;
    const name =
      typeof rawEntry.name === 'string' && rawEntry.name.trim()
        ? rawEntry.name.trim().slice(0, 100)
        : humanizeServerName(rawKey).slice(0, 100);
    const description =
      typeof rawEntry.description === 'string' && rawEntry.description.trim()
        ? rawEntry.description.trim().slice(0, 500)
        : undefined;
    const enabled = typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : true;
    const allowedTools = Array.isArray(rawEntry.allowedTools)
      ? rawEntry.allowedTools.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];

    if (transport === 'stdio') {
      if (opts.securedMode) {
        issues.push({
          serverId,
          field: 'transport',
          code: 'STDIO_FORBIDDEN',
          message: 'Arbitrary stdio MCP execution is forbidden in secured mode.',
        });
        continue;
      }
      const command = typeof rawEntry.command === 'string' ? rawEntry.command.trim() : '';
      if (!command) {
        issues.push({
          serverId,
          field: 'command',
          code: 'INVALID_ENTRY',
          message: 'Stdio servers require a "command" string.',
        });
        continue;
      }
      const args = Array.isArray(rawEntry.args)
        ? rawEntry.args.filter((item): item is string => typeof item === 'string')
        : undefined;
      if (hasPlaintextSecretInArgs(args)) {
        issues.push({
          serverId,
          field: 'args',
          code: 'PLAINTEXT_SECRET',
          message: 'Refusing CLI arguments that appear to contain credentials. Pass secrets via ${KB_MCP_*} env refs.',
        });
        continue;
      }
      const envRefs = parseRefMap(rawEntry.env ?? rawEntry.envRefs, 'env', serverId, opts, issues);
      if (issues.length > issueCountBefore) {
        continue;
      }
      const candidate: McpServerConfig = {
        id: serverId,
        name,
        transport: 'stdio',
        command,
        ...(args && args.length > 0 ? { args } : {}),
        ...(envRefs ? { envRefs } : {}),
        ...(description ? { description } : {}),
        enabled,
        allowedTools,
      };
      const validated = mcpServerConfigSchema.safeParse(candidate);
      if (!validated.success) {
        issues.push({
          serverId,
          code: 'INVALID_ENTRY',
          message: validated.error.issues[0]?.message ?? 'Invalid stdio server configuration.',
        });
        continue;
      }
      entries.push(validated.data);
      continue;
    }

    // Remote HTTP / SSE transport
    const rawUrl = typeof rawEntry.url === 'string' ? rawEntry.url.trim() : '';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      issues.push({
        serverId,
        field: 'url',
        code: 'INVALID_ENTRY',
        message: 'Remote server requires a valid HTTP(S) URL.',
      });
      continue;
    }
    if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
      issues.push({
        serverId,
        field: 'url',
        code: 'URL_CREDENTIALS_FORBIDDEN',
        message: 'Remote URLs must not contain embedded credentials, query strings, or fragments.',
      });
      continue;
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      issues.push({
        serverId,
        field: 'url',
        code: 'INVALID_ENTRY',
        message: 'Remote server URL must use http:// or https://.',
      });
      continue;
    }
    const hostname = parsedUrl.hostname.toLowerCase().replace(/\.+$/, '');
    if (CLOUD_METADATA_HOSTS.has(hostname)) {
      issues.push({
        serverId,
        field: 'url',
        code: 'DOMAIN_BLOCKED',
        message: `Cloud metadata host "${hostname}" is blocked.`,
      });
      continue;
    }
    if (opts.securedMode && parsedUrl.protocol !== 'https:') {
      issues.push({
        serverId,
        field: 'url',
        code: 'HTTP_FORBIDDEN',
        message: 'Remote MCP servers must use HTTPS in secured mode.',
      });
      continue;
    }
    if (opts.allowedDomains && opts.allowedDomains.length > 0 && !matchesAllowedMcpDomains(hostname, opts.allowedDomains)) {
      issues.push({
        serverId,
        field: 'url',
        code: 'DOMAIN_BLOCKED',
        message: `Domain "${hostname}" is not permitted by allowedRemoteDomains policy.`,
      });
      continue;
    }

    const headerRefs = parseRefMap(rawEntry.headers ?? rawEntry.headerRefs, 'headers', serverId, opts, issues);
    if (issues.length > issueCountBefore) {
      continue;
    }

    const explicitAuth = isRecord(rawEntry.auth) ? rawEntry.auth : undefined;
    const isExplicitOAuth = explicitAuth?.type === 'oauth';
    const inferredAuth = isExplicitOAuth
      ? {
          type: 'oauth' as const,
          credentialMode:
            explicitAuth?.credentialMode === 'shared-optional'
              ? ('shared-optional' as const)
              : ('per-user' as const),
          ...(Array.isArray(explicitAuth?.scopes)
            ? {
                scopes: explicitAuth.scopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0),
              }
            : {}),
        }
      : headerRefs
        ? { type: 'envRef' as const }
        : undefined;

    const candidate: McpServerConfig = {
      id: serverId,
      name,
      transport,
      url: parsedUrl.href,
      ...(headerRefs ? { headerRefs } : {}),
      ...(inferredAuth ? { auth: inferredAuth } : {}),
      ...(description ? { description } : {}),
      enabled,
      allowedTools,
    };
    const validated = mcpServerConfigSchema.safeParse(candidate);
    if (!validated.success) {
      issues.push({
        serverId,
        code: 'INVALID_ENTRY',
        message: validated.error.issues[0]?.message ?? 'Invalid remote server configuration.',
      });
      continue;
    }
    entries.push(validated.data);
  }

  return { format, entries, issues };
}
