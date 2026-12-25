/**
 * @module @kb-labs/core-config/mcp-servers-store
 *
 * Platform-owned MCP server registry & layered inheritance store (ADR-0067).
 *
 * - Platform defaults live at `<platformRoot>/.kb/mcp-servers.json`.
 * - Project overrides reuse `<projectStateDir>/agents/mcp-servers.json` for
 *   zero-migration compatibility with existing project configurations.
 * - Secret values are never persisted: only `${KB_MCP_[A-Z0-9_]+}` references
 *   are accepted in `envRefs` and `headerRefs`.
 */

import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';

export type McpScope = 'platform' | 'project';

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
  proposals: unknown[];
  discoveries?: Record<string, unknown>;
}

const secretRefSchema = z.string().regex(
  /^\$\{KB_MCP_[A-Z0-9_]+\}$/,
  'Secret reference must match ${KB_MCP_NAME}',
);
const secretRefMapSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/, 'Invalid header or env key'),
  secretRefSchema,
);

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
    if (
      config.args?.some(
        (arg) =>
          /(?:token|password|secret|api[-_]?key)(?:=|$)/i.test(arg)
          || /^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[A-Z0-9]{16})/.test(arg),
      )
    ) {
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
  return {
    ...obj,
    servers,
    proposals,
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
