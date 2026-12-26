/**
 * @module @kb-labs/core-config/mcp-servers-store
 *
 * Platform-owned MCP server registry & layered inheritance store (ADR-0068).
 *
 * - Platform defaults live at `<platformRoot>/.kb/mcp-servers.json`.
 * - Project overrides reuse `<projectStateDir>/agents/mcp-servers.json` for
 *   zero-migration compatibility with existing project configurations.
 * - Secret values are never persisted: only `${KB_MCP_[A-Z0-9_]+}` references
 *   are accepted in `envRefs` and `headerRefs`.
 */

import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';

export type McpScope = 'platform' | 'project' | 'user';

export interface McpCatalogFeedConfig {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
}

export interface McpPolicyConfig {
  /** Whether individual developers may add personal user-scoped MCP servers. */
  allowUserMcpServers?: boolean;
  /** Whether admins may authorize shared service-account OAuth grants on shared servers. */
  allowSharedOAuthGrants?: boolean;
  /** Optional allowlist of remote hostnames or `*.domain.com` wildcards for outbound MCP/feeds. */
  allowedRemoteDomains?: string[];
  /** Optional allowlist of catalog source IDs (`curated`, `official-registry`, or feed IDs). */
  allowedCatalogSources?: string[];
  /** Optional external MCP Registry or KB Labs JSON catalog feeds. */
  catalogFeeds?: McpCatalogFeedConfig[];
}

export interface McpServerAuthConfig {
  type: 'none' | 'envRef' | 'oauth';
  /** Ownership model for OAuth grants on shared servers. Defaults to `per-user`. */
  credentialMode?: 'per-user' | 'shared-optional';
  scopes?: string[];
  authorizationServer?: string;
  clientId?: string;
  clientMetadataUrl?: string;
  resource?: string;
}

export interface BuiltinMcpEndpoint {
  id: 'kb-labs';
  name: 'KB Labs';
  transport: 'http';
  url: string;
}

export interface McpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'sse' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  envRefs?: Record<string, string>;
  headerRefs?: Record<string, string>;
  auth?: McpServerAuthConfig;
  catalogId?: string;
  description?: string;
  enabled: boolean;
  allowedTools: string[];
}

export interface EffectiveMcpServerConfig extends McpServerConfig {
  source: McpScope;
}

export interface McpDiscoveryTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  definitionTokens: number;
}

export interface McpDiscovery {
  serverId: string;
  tools: McpDiscoveryTool[];
  definitionTokens: number;
}

interface McpServersFileState {
  servers: McpServerConfig[];
  policy?: McpPolicyConfig;
  proposals: unknown[];
  discoveries?: Record<string, unknown>;
}

const RESERVED_MCP_ENV_PREFIXES = ['KB_MCP_VAULT_', 'KB_MCP_OAUTH_'] as const;

/** True when an env var name belongs to Host-only MCP vault or OAuth internals. */
export function isReservedMcpEnvVar(varName: string): boolean {
  const upper = varName.trim().toUpperCase();
  return RESERVED_MCP_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

const RESERVED_PLACEHOLDER_RE = /\$\{\s*KB_MCP_(?:VAULT|OAUTH)_[A-Z0-9_]*\s*\}/i;
const SAFE_PLACEHOLDER_RE = /^\$\{KB_MCP_[A-Z0-9_]+\}$/;

const PLAINTEXT_ARG_SECRET_FLAGS = new Set([
  '-h',
  '--header',
  '-u',
  '--user',
  '--authorization',
  '--auth',
  '--token',
  '--access-token',
  '--auth-token',
  '--refresh-token',
  '--id-token',
  '--session-token',
  '--api-key',
  '--apikey',
  '--api-secret',
  '--x-api-key',
  '--password',
  '--passwd',
  '--secret',
  '--client-secret',
  '--bearer',
  '--basic',
  '--credentials',
  '--cred',
]);

const PLAINTEXT_ARG_VALUE_RE =
  /(?:^|[\s"'=:])(?:bearer|basic)\s+\S|(?:^|[\s"'=])(?:proxy-authorization|authorization|x-api-key)\s*:\s*(?!\$\{KB_MCP_[A-Z0-9_]+\}$)\S|(?:^|[\s"'&?;])(?:access_token|token|password|passwd|client_secret|secret|api[-_]?key|auth)\s*=\s*(?!\$\{KB_MCP_[A-Z0-9_]+\}(?:$|[&"'\s]))\S|https?:\/\/[^/\s:@]+:[^/\s@]+@/i;

const KNOWN_ARG_TOKEN_RE =
  /(?:^|[\s"'=:])(?:sk-|gh[pousr]_|github_pat_|xox[abprs]-|AKIA[A-Z0-9]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.)/;

function isSafeMcpPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  return SAFE_PLACEHOLDER_RE.test(trimmed) && !isReservedMcpEnvVar(trimmed.slice(2, -1));
}

/**
 * Checks whether a stdio `args` array appears to contain literal credentials
 * (embedded flags, inline `--flag=value`, `Authorization: Bearer/Basic`,
 * adjacent flag/value pairs, URL credentials, reserved Host placeholders, or
 * known token shapes). Returns boolean only so callers never echo secrets.
 */
const PLAINTEXT_ARG_SECRET_FLAGS_COMPACT = new Set(
  Array.from(PLAINTEXT_ARG_SECRET_FLAGS)
    .filter((flag) => flag.startsWith('--'))
    .map((flag) => `--${flag.slice(2).replace(/[^a-z0-9]/g, '')}`),
);

function normalizeArgFlag(raw: string): string {
  return raw
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/_/g, '-');
}

function isPlaintextSecretFlag(raw: string): boolean {
  const normalized = normalizeArgFlag(raw);
  if (PLAINTEXT_ARG_SECRET_FLAGS.has(normalized)) {
    return true;
  }
  if (normalized.startsWith('--')) {
    const compact = `--${normalized.slice(2).replace(/[^a-z0-9]/g, '')}`;
    return PLAINTEXT_ARG_SECRET_FLAGS_COMPACT.has(compact);
  }
  return false;
}

export function hasPlaintextSecretInArgs(args: readonly string[] | undefined): boolean {
  if (!args || args.length === 0) {
    return false;
  }
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    if (RESERVED_PLACEHOLDER_RE.test(trimmed)) {
      return true;
    }
    if (isSafeMcpPlaceholder(trimmed)) {
      continue;
    }
    // Reject attached short flags like `-HAuthorization: ...` or `-ualice:pass`.
    if (/^-[hu].+/i.test(trimmed) && !isSafeMcpPlaceholder(trimmed.slice(2))) {
      return true;
    }
    if (PLAINTEXT_ARG_VALUE_RE.test(trimmed) || KNOWN_ARG_TOKEN_RE.test(trimmed)) {
      return true;
    }
    // Check inline --flag=value form (normalizing acronym/camelCase/underscore boundaries).
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const flag = trimmed.slice(0, eqIdx);
      const val = trimmed.slice(eqIdx + 1).trim();
      if (isPlaintextSecretFlag(flag) && val && !isSafeMcpPlaceholder(val)) {
        return true;
      }
    }
    // Check separate flag + next arg value pair (normalizing acronym/camelCase/underscore boundaries).
    if (isPlaintextSecretFlag(trimmed)) {
      const next = (args[i + 1] ?? '').trim();
      if (next && !isSafeMcpPlaceholder(next)) {
        return true;
      }
    }
    // Check adjacent pair joined (e.g. ["Authorization:", "Bearer ..."]).
    if (i + 1 < args.length) {
      const next = (args[i + 1] ?? '').trim();
      if (next && !isSafeMcpPlaceholder(next)) {
        const joined = `${trimmed} ${next}`;
        if (PLAINTEXT_ARG_VALUE_RE.test(joined) || RESERVED_PLACEHOLDER_RE.test(joined)) {
          return true;
        }
      }
    }
  }
  return false;
}

const secretRefSchema = z
  .string()
  .regex(/^\$\{KB_MCP_[A-Z0-9_]+\}$/, 'Secret reference must match ${KB_MCP_NAME}')
  .refine((ref) => !isReservedMcpEnvVar(ref.slice(2, -1)), {
    message: 'Reserved Host-only variable namespace (KB_MCP_VAULT_* / KB_MCP_OAUTH_*) cannot be referenced.',
  });
const secretRefMapSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/, 'Invalid header or env key'),
  secretRefSchema,
);

function isCleanHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && !parsed.username
      && !parsed.password
      && !parsed.hash
    );
  } catch {
    return false;
  }
}

function isCleanFeedUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && !parsed.username
      && !parsed.password
      && !parsed.search
      && !parsed.hash
    );
  } catch {
    return false;
  }
}

export const mcpCatalogFeedSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'Invalid catalog feed ID'),
    name: z.string().min(1).max(100),
    url: z.string().refine(isCleanFeedUrl, 'Feed URL must be a valid HTTP(S) URL without credentials, query strings, or fragments'),
    enabled: z.boolean(),
  })
  .strict();

export const mcpServerAuthConfigSchema = z
  .object({
    type: z.enum(['none', 'envRef', 'oauth']),
    credentialMode: z.enum(['per-user', 'shared-optional']).optional(),
    scopes: z.array(z.string().min(1).max(200)).max(50).optional(),
    authorizationServer: z
      .string()
      .refine(isCleanHttpUrl, 'Authorization server must be a valid HTTP(S) URL without credentials')
      .optional(),
    clientId: z.string().min(1).max(500).optional(),
    clientMetadataUrl: z
      .string()
      .refine(isCleanHttpUrl, 'Client metadata URL must be a valid HTTP(S) URL without credentials')
      .optional(),
    resource: z
      .string()
      .refine(isCleanFeedUrl, 'OAuth resource must be a valid HTTP(S) URL without credentials, query strings, or fragments')
      .optional(),
  })
  .strict();

export const mcpServerConfigSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/, 'Invalid server ID'),
    name: z.string().min(1).max(100),
    transport: z.enum(['stdio', 'sse', 'http']),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    url: z.string().optional(),
    envRefs: secretRefMapSchema.optional(),
    headerRefs: secretRefMapSchema.optional(),
    auth: mcpServerAuthConfigSchema.optional(),
    catalogId: z.string().min(1).max(200).optional(),
    description: z.string().max(500).optional(),
    enabled: z.boolean(),
    allowedTools: z.array(z.string().min(1)),
  })
  .strict()
  .superRefine((config, ctx) => {
    const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (config.transport === 'stdio') {
      if (!config.command || config.url || config.headerRefs) {
        invalid('Stdio requires a command and cannot use URL or headers');
      }
      if (config.auth?.type === 'oauth') {
        invalid('OAuth authentication is only supported on remote HTTP/SSE transports');
      }
    } else {
      if (config.command || config.args || config.envRefs) {
        invalid('Remote transports cannot use command, args or environment');
      }
      try {
        const parsedUrl = new URL(config.url ?? '');
        if (
          !['http:', 'https:'].includes(parsedUrl.protocol)
          || parsedUrl.username
          || parsedUrl.password
          || parsedUrl.search
          || parsedUrl.hash
        ) {
          invalid('Use an HTTP(S) URL without credentials, query or fragment');
        }
      } catch {
        invalid('Invalid MCP URL');
      }
    }
    if (hasPlaintextSecretInArgs(config.args)) {
      invalid('Use a platform secret reference for credentials');
    }
  });

const fileWriteLocks = new Map<string, Promise<void>>();
const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 20;

export function platformMcpServersPath(platformRoot: string): string {
  return path.join(platformRoot, '.kb', 'mcp-servers.json');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readLockOwner(lockPath: string): Promise<{ pid?: number; token?: string; createdAt?: number } | null> {
  try {
    const raw = JSON.parse(await fs.readFile(lockPath, 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as { pid?: number; token?: string; createdAt?: number }) : null;
  } catch {
    return null;
  }
}

/**
 * Ownership-aware cross-process advisory lockfile (`<filePath>.lock`).
 * Only unlinks the lockfile in `finally` when it still carries this caller's
 * unique token, and only evicts stale locks whose owner PID is dead or expired.
 */
export async function withMcpFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = `${filePath}.lock`;
  const token = randomUUID();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  while (true) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw error;
      }
      const owner = await readLockOwner(lockPath);
      const stat = await fs.stat(lockPath).catch(() => null);
      const isExpired = stat ? Date.now() - stat.mtimeMs > LOCK_STALE_MS : false;
      const isDeadOwner = owner?.pid !== undefined && !isProcessAlive(owner.pid);
      if (owner && (isDeadOwner || isExpired)) {
        const recheck = await readLockOwner(lockPath);
        if (recheck?.token === owner.token && recheck?.pid === owner.pid) {
          await fs.unlink(lockPath).catch(() => undefined);
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for MCP registry lock: ${lockPath}`);
      }
      await sleep(LOCK_RETRY_MS);
    }
  }
  try {
    return await fn();
  } finally {
    const current = await readLockOwner(lockPath);
    if (current?.token === token) {
      await fs.unlink(lockPath).catch(() => undefined);
    }
  }
}

function normalizePolicyDomainList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') {
      continue;
    }
    const normalized = item.trim().toLowerCase().replace(/\.+$/, '');
    if (!normalized) {
      continue;
    }
    if (/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(normalized)) {
      seen.add(normalized);
    }
  }
  return [...seen];
}

function normalizeStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) {
        seen.add(trimmed);
      }
    }
  }
  return [...seen];
}

function normalizeCatalogFeeds(raw: unknown): McpCatalogFeedConfig[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const feeds: McpCatalogFeedConfig[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const parsed = mcpCatalogFeedSchema.safeParse(entry);
    if (parsed.success && !seen.has(parsed.data.id)) {
      seen.add(parsed.data.id);
      feeds.push(parsed.data);
    }
  }
  return feeds;
}

function normalizePolicy(raw: unknown): McpPolicyConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const policy: McpPolicyConfig = {};
  if (typeof obj.allowUserMcpServers === 'boolean') {
    policy.allowUserMcpServers = obj.allowUserMcpServers;
  }
  if (typeof obj.allowSharedOAuthGrants === 'boolean') {
    policy.allowSharedOAuthGrants = obj.allowSharedOAuthGrants;
  }
  const allowedRemoteDomains = normalizePolicyDomainList(obj.allowedRemoteDomains);
  if (allowedRemoteDomains !== undefined) {
    policy.allowedRemoteDomains = allowedRemoteDomains;
  }
  const allowedCatalogSources = normalizeStringList(obj.allowedCatalogSources);
  if (allowedCatalogSources !== undefined) {
    policy.allowedCatalogSources = allowedCatalogSources;
  }
  const catalogFeeds = normalizeCatalogFeeds(obj.catalogFeeds);
  if (catalogFeeds !== undefined) {
    policy.catalogFeeds = catalogFeeds;
  }
  return Object.keys(policy).length > 0 ? policy : undefined;
}

function normalizeState(raw: unknown): McpServersFileState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { servers: [], proposals: [] };
  }
  const obj = raw as Record<string, unknown>;
  const rawServers = Array.isArray(obj.servers) ? obj.servers : [];
  const servers: McpServerConfig[] = [];
  for (const entry of rawServers) {
    const parsed = mcpServerConfigSchema.safeParse(entry);
    if (parsed.success) {
      servers.push(parsed.data);
    }
  }
  const proposals = Array.isArray(obj.proposals) ? obj.proposals : [];
  const discoveries =
    obj.discoveries && typeof obj.discoveries === 'object' && !Array.isArray(obj.discoveries)
      ? (obj.discoveries as Record<string, unknown>)
      : undefined;
  const policy = normalizePolicy(obj.policy);
  return {
    ...obj,
    servers,
    proposals,
    ...(policy ? { policy } : {}),
    ...(discoveries ? { discoveries } : {}),
  };
}

async function readState(filePath: string): Promise<McpServersFileState> {
  try {
    const raw = JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown;
    return normalizeState(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { servers: [], proposals: [] };
    }
    throw error;
  }
}

async function mutateState<T>(
  filePath: string,
  updater: (state: McpServersFileState) => T,
): Promise<T> {
  const previous = fileWriteLocks.get(filePath) ?? Promise.resolve();
  const operation = previous
    .catch(() => undefined)
    .then(() =>
      withMcpFileLock(filePath, async () => {
        const state = await readState(filePath);
        const result = updater(state);
        await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        const tempPath = `${filePath}.${randomUUID()}.tmp`;
        await fs.writeFile(tempPath, JSON.stringify(state, null, 2), { mode: 0o600 });
        await fs.rename(tempPath, filePath);
        return result;
      }),
    );
  const tail = operation.then(() => undefined, () => undefined);
  fileWriteLocks.set(filePath, tail);
  void tail.then(() => {
    if (fileWriteLocks.get(filePath) === tail) {
      fileWriteLocks.delete(filePath);
    }
  });
  return operation;
}

export async function readMcpServersFile(filePath: string): Promise<McpServerConfig[]> {
  await fileWriteLocks.get(filePath);
  const state = await readState(filePath);
  return state.servers;
}

export async function saveMcpServerToFile(
  filePath: string,
  config: McpServerConfig,
): Promise<McpServerConfig> {
  const parsed = mcpServerConfigSchema.parse(config);
  await mutateState(filePath, (state) => {
    const idx = state.servers.findIndex((entry) => entry.id === parsed.id);
    if (idx >= 0) {
      state.servers[idx] = parsed;
    } else {
      state.servers.push(parsed);
    }
  });
  return parsed;
}

export async function removeMcpServerFromFile(
  filePath: string,
  serverId: string,
): Promise<boolean> {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(serverId)) {
    throw new Error('Invalid server ID');
  }
  return mutateState(filePath, (state) => {
    const idx = state.servers.findIndex((entry) => entry.id === serverId);
    if (idx < 0) {
      return false;
    }
    state.servers.splice(idx, 1);
    return true;
  });
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        out[key] = canonicalizeValue(entry);
      }
    }
    return out;
  }
  return value;
}

/** Deterministic SHA-256 hash of a server config (`""` when absent). */
export function hashMcpServerConfig(config: McpServerConfig | undefined): string {
  if (!config) {
    return '';
  }
  return createHash('sha256')
    .update(JSON.stringify(canonicalizeValue(config)))
    .digest('hex');
}

/**
 * Atomically compare the current server config hash against `expectedHash` and
 * apply an add/update/remove mutation under the single registry lock (ADR-0068).
 */
export async function applyMcpServerChangeIfHashMatches(
  filePath: string,
  serverId: string,
  expectedHash: string,
  nextConfig: McpServerConfig | undefined,
): Promise<{ applied: true } | { applied: false; actualHash: string }> {
  const parsed = nextConfig ? mcpServerConfigSchema.parse(nextConfig) : undefined;
  return mutateState(filePath, (state) => {
    const existing = state.servers.find((entry) => entry.id === serverId);
    const actualHash = hashMcpServerConfig(existing);
    if (actualHash !== expectedHash) {
      return { applied: false as const, actualHash };
    }
    if (!parsed) {
      state.servers = state.servers.filter((entry) => entry.id !== serverId);
    } else {
      const idx = state.servers.findIndex((entry) => entry.id === parsed.id);
      if (idx >= 0) {
        state.servers[idx] = parsed;
      } else {
        state.servers.push(parsed);
      }
    }
    return { applied: true as const };
  });
}

export async function readPlatformMcpServers(platformRoot: string): Promise<McpServerConfig[]> {
  return readMcpServersFile(platformMcpServersPath(platformRoot));
}

export async function savePlatformMcpServer(
  platformRoot: string,
  config: McpServerConfig,
): Promise<McpServerConfig> {
  return saveMcpServerToFile(platformMcpServersPath(platformRoot), config);
}

export async function removePlatformMcpServer(
  platformRoot: string,
  serverId: string,
): Promise<boolean> {
  return removeMcpServerFromFile(platformMcpServersPath(platformRoot), serverId);
}

export interface ResolvedMcpPolicy {
  allowUserMcpServers: boolean;
  allowSharedOAuthGrants: boolean;
  allowedRemoteDomains: string[];
  allowedCatalogSources?: string[];
  catalogFeeds: McpCatalogFeedConfig[];
}

/**
 * Reads platform-level MCP policy from `<platformRoot>/.kb/mcp-servers.json`.
 * Defaults `allowUserMcpServers` to `true` in `local` mode and `false` in `secured` mode.
 */
export async function readMcpPolicy(
  platformRoot: string,
  opts?: { securedMode?: boolean },
): Promise<ResolvedMcpPolicy> {
  const filePath = platformMcpServersPath(platformRoot);
  await fileWriteLocks.get(filePath);
  const state = await readState(filePath);
  const defaultAllow = !(opts?.securedMode ?? false);
  return {
    allowUserMcpServers:
      typeof state.policy?.allowUserMcpServers === 'boolean'
        ? state.policy.allowUserMcpServers
        : defaultAllow,
    allowSharedOAuthGrants:
      typeof state.policy?.allowSharedOAuthGrants === 'boolean'
        ? state.policy.allowSharedOAuthGrants
        : true,
    allowedRemoteDomains: state.policy?.allowedRemoteDomains ?? [],
    ...(state.policy?.allowedCatalogSources !== undefined
      ? { allowedCatalogSources: state.policy.allowedCatalogSources }
      : {}),
    catalogFeeds: state.policy?.catalogFeeds ?? [],
  };
}

export async function saveMcpPolicy(
  platformRoot: string,
  policy: McpPolicyConfig,
  opts?: { securedMode?: boolean },
): Promise<ResolvedMcpPolicy> {
  const filePath = platformMcpServersPath(platformRoot);
  const defaultAllow = !(opts?.securedMode ?? false);
  return mutateState(filePath, (state) => {
    const prev = state.policy ?? {};
    const nextStored: McpPolicyConfig = {
      allowUserMcpServers:
        typeof policy.allowUserMcpServers === 'boolean'
          ? policy.allowUserMcpServers
          : (prev.allowUserMcpServers ?? defaultAllow),
      allowSharedOAuthGrants:
        typeof policy.allowSharedOAuthGrants === 'boolean'
          ? policy.allowSharedOAuthGrants
          : (prev.allowSharedOAuthGrants ?? true),
    };
    const domains = policy.allowedRemoteDomains !== undefined
      ? normalizePolicyDomainList(policy.allowedRemoteDomains) ?? []
      : prev.allowedRemoteDomains;
    if (domains !== undefined) {
      nextStored.allowedRemoteDomains = domains;
    }
    const sources = policy.allowedCatalogSources !== undefined
      ? normalizeStringList(policy.allowedCatalogSources)
      : prev.allowedCatalogSources;
    if (sources !== undefined) {
      nextStored.allowedCatalogSources = sources;
    }
    const feeds = policy.catalogFeeds !== undefined
      ? normalizeCatalogFeeds(policy.catalogFeeds) ?? []
      : prev.catalogFeeds;
    if (feeds !== undefined) {
      nextStored.catalogFeeds = feeds;
    }
    state.policy = nextStored;
    return {
      allowUserMcpServers: nextStored.allowUserMcpServers ?? defaultAllow,
      allowSharedOAuthGrants: nextStored.allowSharedOAuthGrants ?? true,
      allowedRemoteDomains: nextStored.allowedRemoteDomains ?? [],
      ...(nextStored.allowedCatalogSources !== undefined
        ? { allowedCatalogSources: nextStored.allowedCatalogSources }
        : {}),
      catalogFeeds: nextStored.catalogFeeds ?? [],
    };
  });
}

/**
 * Returns the tenant- and user-isolated file path for personal MCP servers
 * inside a project's runtime state directory. Uses SHA-256 to eliminate path
 * traversal and keep filenames filesystem-safe.
 */
export function userMcpServersPath(
  projectStateDir: string,
  tenantId: string,
  userId: string,
): string {
  const bucket = createHash('sha256').update(`${tenantId}\0${userId}`).digest('hex').slice(0, 32);
  return path.join(projectStateDir, 'users', bucket, 'mcp-servers.json');
}

/**
 * Merges platform-level MCP servers with project overrides (project wins by `id`).
 */
export function mergePlatformAndProjectMcpServers(
  platformServers: readonly McpServerConfig[],
  projectServers: readonly McpServerConfig[],
): EffectiveMcpServerConfig[] {
  const merged = new Map<string, EffectiveMcpServerConfig>();
  for (const server of platformServers) {
    merged.set(server.id, { ...server, source: 'platform' });
  }
  for (const server of projectServers) {
    merged.set(server.id, { ...server, source: 'project' });
  }
  return [...merged.values()];
}

/**
 * Strictly additive merge (ADR-0068 / S-430):
 * shared servers (`platform` overridden by `project`) plus personal `user`
 * servers whose IDs do NOT collide with any shared server ID.
 */
export function mergeEffectiveMcpServers(
  platformServers: readonly McpServerConfig[],
  projectServers: readonly McpServerConfig[],
  userServers: readonly McpServerConfig[] = [],
): EffectiveMcpServerConfig[] {
  const shared = mergePlatformAndProjectMcpServers(platformServers, projectServers);
  const sharedIds = new Set(shared.map((server) => server.id));
  const result = [...shared];
  for (const server of userServers) {
    if (sharedIds.has(server.id)) {
      continue;
    }
    result.push({ ...server, source: 'user' });
  }
  return result;
}
