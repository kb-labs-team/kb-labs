/**
 * @module @kb-labs/host-app/external-mcp-clients
 *
 * Host-owned local CLI external MCP client detection and 1-click registration
 * (`S-413.8`).
 *
 * Security invariants:
 *   - Passive inspection (`inspectExternalMcpClients`) spawns ZERO subprocesses.
 *   - Mutations execute exact vendor argv with `shell: false` and a minimal
 *     clean environment allowlist (zero `KB_*`, `GATEWAY_*`, or secrets).
 *   - Server computes authoritative `builtinUrl`, `slotName`, and `envVarName`;
 *     caller-supplied URLs, commands, or env var names are never accepted.
 *   - Plaintext tokens are never written to CLI config files or returned in
 *     error messages.
 *   - Multi-project deterministic slots (`kb-labs-<slug>-<hash8>`) ensure
 *     connecting or removing one project never clobbers another.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const MANAGED_EXTERNAL_MCP_CLIENTS = ["claude", "codex", "gemini", "agy"] as const;
export type ManagedExternalMcpClient = (typeof MANAGED_EXTERNAL_MCP_CLIENTS)[number];

export type ExternalMcpTokenMode = "shared" | "isolated";

export type ExternalMcpClientConnectionStatus =
  | "not_installed"
  | "not_configured"
  | "configured_drift"
  | "configured_needs_token"
  | "configured";

export interface ExternalMcpClientStatusItem {
  readonly client: ManagedExternalMcpClient;
  readonly label: string;
  readonly installed: boolean;
  readonly status: ExternalMcpClientConnectionStatus;
  readonly slotName: string;
  readonly matchedSlot: string | null;
  readonly envVarName: string;
  readonly configuredEnvVar: string | null;
  readonly tokenEnvPresent: boolean;
  readonly configPathHint: string;
  readonly configuredUrl: string | null;
  readonly installCommandPreview: string;
  readonly removeCommandPreview: string;
  readonly configWarning?: string;
}

export interface ExternalMcpClientsOptions {
  readonly homeDir?: string;
  readonly binaryOverrides?: Partial<Record<ManagedExternalMcpClient, string | null>>;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export class ExternalMcpClientError extends Error {
  constructor(
    public readonly code:
      | "KB_RUNTIME_INPUT_INVALID"
      | "KB_RUNTIME_RESOURCE_NOT_FOUND"
      | "KB_RUNTIME_EXECUTION_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "ExternalMcpClientError";
  }
}

interface ClientDescriptor {
  readonly id: ManagedExternalMcpClient;
  readonly label: string;
  readonly configPathHint: string;
  readonly relativeConfigPath: readonly string[];
  readonly binaryName: string;
}

const CLIENT_DESCRIPTORS: Record<ManagedExternalMcpClient, ClientDescriptor> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    configPathHint: "~/.claude.json",
    relativeConfigPath: [".claude.json"],
    binaryName: "claude",
  },
  codex: {
    id: "codex",
    label: "Codex CLI",
    configPathHint: "~/.codex/config.toml",
    relativeConfigPath: [".codex", "config.toml"],
    binaryName: "codex",
  },
  gemini: {
    id: "gemini",
    label: "Gemini CLI",
    configPathHint: "~/.gemini/settings.json",
    relativeConfigPath: [".gemini", "settings.json"],
    binaryName: "gemini",
  },
  agy: {
    id: "agy",
    label: "AGY",
    configPathHint: "~/.gemini/config/mcp_config.json",
    relativeConfigPath: [".gemini", "config", "mcp_config.json"],
    binaryName: "agy",
  },
};

const MAX_CONFIG_BYTES = 1_048_576; // 1 MB safety ceiling
const DEFAULT_EXEC_TIMEOUT_MS = 15_000;
const MAX_EXEC_BUFFER_BYTES = 64 * 1024;
const LEGACY_SLOT_NAME = "kb-labs";

const SECRET_REDACTION_PATTERNS: readonly RegExp[] = [
  /\bkbl_(?:pat|app|host|enroll)_[A-Za-z0-9_-]{8,}\b/g,
  /\bkbrt_[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

function redactStderr(raw: string): string {
  let out = raw;
  for (const pattern of SECRET_REDACTION_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, (match) =>
      match.toLowerCase().startsWith("bearer ") ? "Bearer [REDACTED]" : "[REDACTED]",
    );
  }
  return out.trim().slice(0, 600);
}

export function isManagedExternalMcpClient(value: unknown): value is ManagedExternalMcpClient {
  return (
    typeof value === "string"
    && (MANAGED_EXTERNAL_MCP_CLIENTS as readonly string[]).includes(value)
  );
}

export function parseExternalMcpTokenMode(value: unknown): ExternalMcpTokenMode | undefined {
  if (value === undefined || value === "") {
    return "shared";
  }
  if (value === "shared" || value === "isolated") {
    return value;
  }
  return undefined;
}

function sha256Hex8(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, 8);
}

/**
 * Deterministic multi-project MCP server slot name: `kb-labs-<slug>-<hash8>` (<= 41 chars <= 48).
 */
export function buildExternalMcpSlotName(projectId: string, projectName?: string): string {
  const slug =
    (projectName || projectId)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24)
      .replace(/-+$/g, "") || "project";
  return `kb-labs-${slug}-${sha256Hex8(projectId)}`;
}

/**
 * Deterministic token env var name derived strictly from immutable `projectId`:
 *   - shared:   `KB_MCP_TOKEN`
 *   - isolated: `KB_MCP_TOKEN_<HASH8>` (21 chars <= 48, survives project renames)
 */
export function buildExternalMcpEnvVarName(
  projectId: string,
  _projectName?: string,
  tokenMode: ExternalMcpTokenMode = "shared",
): string {
  if (tokenMode === "shared") {
    return "KB_MCP_TOKEN";
  }
  return `KB_MCP_TOKEN_${sha256Hex8(projectId).toUpperCase()}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatCommandPreview(binaryName: string, args: readonly string[]): string {
  return [binaryName, ...args.map((arg) => (/^[A-Za-z0-9_./:=+-]+$/.test(arg) ? arg : shellQuote(arg)))].join(" ");
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      return false;
    }
    if (process.platform === "win32") {
      return true;
    }
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Passive binary discovery using `statSync` only. Never spawns subprocesses.
 */
export function detectCliBinary(
  client: ManagedExternalMcpClient,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  binaryOverrides?: Partial<Record<ManagedExternalMcpClient, string | null>>,
): string | null {
  if (binaryOverrides && Object.prototype.hasOwnProperty.call(binaryOverrides, client)) {
    const override = binaryOverrides[client];
    if (!override) {
      return null;
    }
    return isExecutableFile(override) ? override : null;
  }

  const descriptor = CLIENT_DESCRIPTORS[client];
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const candidateDirs = [
    ...pathDirs,
    path.join(homeDir, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const seen = new Set<string>();
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];

  for (const dir of candidateDirs) {
    if (seen.has(dir)) {
      continue;
    }
    seen.add(dir);
    for (const ext of extensions) {
      const candidate = path.join(dir, `${descriptor.binaryName}${ext}`);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

interface ParsedMcpEntry {
  readonly url: string | null;
  readonly envVar: string | null;
}

interface ParsedConfigResult {
  readonly entries: Map<string, ParsedMcpEntry>;
  readonly warning?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractEnvVarFromAuthorization(authHeader: unknown): string | null {
  if (typeof authHeader !== "string") {
    return null;
  }
  const match = /Bearer\s+\$\{([A-Za-z_][A-Za-z0-9_]*)\}/i.exec(authHeader.trim());
  if (match?.[1]) {
    return match[1];
  }
  const bareMatch = /Bearer\s+\$([A-Za-z_][A-Za-z0-9_]*)/i.exec(authHeader.trim());
  return bareMatch?.[1] ?? null;
}

function extractEnvVarFromHeaders(headers: unknown): string | null {
  if (!isPlainRecord(headers)) {
    return null;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") {
      return extractEnvVarFromAuthorization(value);
    }
  }
  return null;
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inDouble && ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlQuotedOrBareKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function parseTomlStringValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return null;
}

/**
 * Focused section-aware parser for Codex `~/.codex/config.toml` `[mcp_servers.<slot>]` blocks.
 * Supports bare, double-quoted, and single-quoted slot keys and strips `#` comments outside quotes.
 */
export function parseCodexConfigToml(content: string): Map<string, ParsedMcpEntry> {
  const entries = new Map<string, { url: string | null; envVar: string | null }>();
  let currentSlot: string | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) {
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      const isArrayTable = line.startsWith("[[") && line.endsWith("]]");
      const header = (isArrayTable ? line.slice(2, -2) : line.slice(1, -1)).trim();
      const mcpMatch = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(.+)$/.exec(header);
      if (!isArrayTable && mcpMatch?.[1]) {
        const rest = mcpMatch[1].trim();
        // Skip nested sub-tables like `[mcp_servers.foo.env]`.
        const key = parseTomlQuotedOrBareKey(rest);
        if (key) {
          currentSlot = key;
          if (!entries.has(key)) {
            entries.set(key, { url: null, envVar: null });
          }
          continue;
        }
      }
      currentSlot = null;
      continue;
    }
    if (!currentSlot) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = parseTomlQuotedOrBareKey(line.slice(0, eqIdx));
    if (!key) {
      continue;
    }
    const val = parseTomlStringValue(line.slice(eqIdx + 1));
    if (val === null) {
      continue;
    }
    const entry = entries.get(currentSlot)!;
    if (key === "url") {
      entry.url = val;
    } else if (key === "bearer_token_env_var") {
      entry.envVar = val;
    }
  }

  return entries;
}

async function readFileBoundedUtf8(filePath: string, maxBytes: number): Promise<string | "too_large"> {
  const handle = await open(filePath, "r");
  try {
    const limit = maxBytes + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < limit) {
      const remaining = limit - total;
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
      if (total > maxBytes) {
        return "too_large";
      }
      chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function readClientConfigEntries(
  client: ManagedExternalMcpClient,
  homeDir: string,
): Promise<ParsedConfigResult> {
  const descriptor = CLIENT_DESCRIPTORS[client];
  const filePath = path.join(homeDir, ...descriptor.relativeConfigPath);
  let raw: string;
  try {
    const readResult = await readFileBoundedUtf8(filePath, MAX_CONFIG_BYTES);
    if (readResult === "too_large") {
      return {
        entries: new Map(),
        warning: `Config file exceeds ${Math.round(MAX_CONFIG_BYTES / 1024)} KB limit.`,
      };
    }
    raw = readResult;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { entries: new Map() };
    }
    return {
      entries: new Map(),
      warning: `Could not read ${descriptor.configPathHint}: ${code ?? "error"}.`,
    };
  }

  if (!raw.trim()) {
    return { entries: new Map() };
  }

  if (client === "codex") {
    return { entries: parseCodexConfigToml(raw) };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      entries: new Map(),
      warning: `Malformed JSON in ${descriptor.configPathHint}.`,
    };
  }

  const entries = new Map<string, ParsedMcpEntry>();
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.mcpServers)) {
    return { entries };
  }

  for (const [slot, config] of Object.entries(parsed.mcpServers)) {
    if (!isPlainRecord(config)) {
      continue;
    }
    let url: string | null = null;
    if (client === "gemini") {
      url =
        typeof config.httpUrl === "string"
          ? config.httpUrl
          : typeof config.url === "string"
            ? config.url
            : null;
    } else if (client === "agy") {
      url =
        typeof config.serverUrl === "string"
          ? config.serverUrl
          : typeof config.url === "string"
            ? config.url
            : null;
    } else {
      url = typeof config.url === "string" ? config.url : null;
    }
    const envVar = extractEnvVarFromHeaders(config.headers);
    entries.set(slot, { url, envVar });
  }

  return { entries };
}

export function buildInstallArgs(
  client: ManagedExternalMcpClient,
  slotName: string,
  builtinUrl: string,
  envVarName: string,
  authRequired: boolean,
): string[] {
  switch (client) {
    case "claude":
      return [
        "mcp",
        "add",
        "--scope",
        "user",
        "--transport",
        "http",
        ...(authRequired ? ["--header", `Authorization: Bearer \${${envVarName}}`] : []),
        slotName,
        builtinUrl,
      ];
    case "codex":
      return [
        "mcp",
        "add",
        slotName,
        "--url",
        builtinUrl,
        ...(authRequired ? ["--bearer-token-env-var", envVarName] : []),
      ];
    case "gemini":
      return [
        "mcp",
        "add",
        "--scope",
        "user",
        "--transport",
        "http",
        ...(authRequired ? ["-H", `Authorization: Bearer \${${envVarName}}`] : []),
        slotName,
        builtinUrl,
      ];
    case "agy":
      // Note: AGY rejects flags placed after `<name>`.
      return [
        "mcp",
        "add",
        "--type",
        "http",
        ...(authRequired ? ["--header", `Authorization: Bearer \${${envVarName}}`] : []),
        slotName,
        builtinUrl,
      ];
  }
}

export function buildRemoveArgs(client: ManagedExternalMcpClient, targetSlot: string): string[] {
  switch (client) {
    case "claude":
    case "gemini":
      return ["mcp", "remove", "--scope", "user", targetSlot];
    case "codex":
    case "agy":
      return ["mcp", "remove", targetSlot];
  }
}

function buildCleanCliEnv(baseEnv: NodeJS.ProcessEnv, homeDir: string): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { HOME: homeDir };
  for (const key of ["PATH", "USER", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "LANG", "LC_ALL"] as const) {
    if (baseEnv[key] !== undefined) {
      clean[key] = baseEnv[key];
    }
  }
  return clean;
}

const clientLocks = new Map<string, Promise<void>>();

async function withClientLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = clientLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = prev.then(() => current);
  clientLocks.set(key, queued);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (clientLocks.get(key) === queued) {
      clientLocks.delete(key);
    }
  }
}

function resolveMatchedSlot(
  entries: Map<string, ParsedMcpEntry>,
  slotName: string,
  projectId: string,
  builtinUrl: string,
): { matchedSlot: string | null; entry: ParsedMcpEntry | null } {
  const exact = entries.get(slotName);
  if (exact) {
    return { matchedSlot: slotName, entry: exact };
  }
  // Survive project renames: match any managed slot carrying this project's immutable hash8 suffix.
  const hashSuffix = `-${sha256Hex8(projectId)}`;
  for (const [key, value] of entries.entries()) {
    if (key.startsWith("kb-labs-") && key.endsWith(hashSuffix)) {
      return { matchedSlot: key, entry: value };
    }
  }
  const legacy = entries.get(LEGACY_SLOT_NAME);
  if (legacy && legacy.url === builtinUrl) {
    return { matchedSlot: LEGACY_SLOT_NAME, entry: legacy };
  }
  return { matchedSlot: null, entry: null };
}

function classifyStatus(input: {
  readonly installed: boolean;
  readonly matchedSlot: string | null;
  readonly configuredUrl: string | null;
  readonly builtinUrl: string;
  readonly authRequired: boolean;
  readonly expectedEnvVar: string;
  readonly configuredEnvVar: string | null;
  readonly tokenEnvPresent: boolean;
}): ExternalMcpClientConnectionStatus {
  if (!input.installed) {
    return "not_installed";
  }
  if (!input.matchedSlot) {
    return "not_configured";
  }
  if (input.configuredUrl !== input.builtinUrl) {
    return "configured_drift";
  }
  if (input.authRequired && input.configuredEnvVar !== input.expectedEnvVar) {
    return "configured_drift";
  }
  if (input.authRequired && !input.tokenEnvPresent) {
    return "configured_needs_token";
  }
  return "configured";
}

export async function inspectSingleExternalMcpClient(input: {
  readonly client: ManagedExternalMcpClient;
  readonly projectId: string;
  readonly projectName?: string;
  readonly builtinUrl: string;
  readonly authRequired: boolean;
  readonly tokenMode: ExternalMcpTokenMode;
  readonly options?: ExternalMcpClientsOptions;
}): Promise<ExternalMcpClientStatusItem> {
  const env = input.options?.env ?? process.env;
  const homeDir = input.options?.homeDir ?? os.homedir();
  const descriptor = CLIENT_DESCRIPTORS[input.client];
  const slotName = buildExternalMcpSlotName(input.projectId, input.projectName);
  const envVarName = buildExternalMcpEnvVarName(input.projectId, input.projectName, input.tokenMode);
  const binaryPath = detectCliBinary(input.client, env, homeDir, input.options?.binaryOverrides);
  const installed = binaryPath !== null;
  const { entries, warning } = await readClientConfigEntries(input.client, homeDir);
  const { matchedSlot, entry } = resolveMatchedSlot(entries, slotName, input.projectId, input.builtinUrl);
  const configuredUrl = entry?.url ?? null;
  const configuredEnvVar = entry?.envVar ?? null;
  const tokenEnvPresent = Boolean(env[envVarName]?.trim());
  const status = classifyStatus({
    installed,
    matchedSlot,
    configuredUrl,
    builtinUrl: input.builtinUrl,
    authRequired: input.authRequired,
    expectedEnvVar: envVarName,
    configuredEnvVar,
    tokenEnvPresent,
  });

  const installArgs = buildInstallArgs(
    input.client,
    slotName,
    input.builtinUrl,
    envVarName,
    input.authRequired,
  );
  const removeSlot = matchedSlot ?? slotName;
  const removeArgs = buildRemoveArgs(input.client, removeSlot);
  const addPreview = formatCommandPreview(descriptor.binaryName, installArgs);
  const removePreview = formatCommandPreview(descriptor.binaryName, removeArgs);

  return {
    client: input.client,
    label: descriptor.label,
    installed,
    status,
    slotName,
    matchedSlot,
    envVarName,
    configuredEnvVar,
    tokenEnvPresent,
    configPathHint: descriptor.configPathHint,
    configuredUrl,
    installCommandPreview: matchedSlot ? `${removePreview}\n${addPreview}` : addPreview,
    removeCommandPreview: removePreview,
    ...(warning ? { configWarning: warning } : {}),
  };
}

export async function inspectExternalMcpClients(input: {
  readonly projectId: string;
  readonly projectName?: string;
  readonly builtinUrl: string;
  readonly authRequired: boolean;
  readonly tokenMode: ExternalMcpTokenMode;
  readonly options?: ExternalMcpClientsOptions;
}): Promise<ExternalMcpClientStatusItem[]> {
  return Promise.all(
    MANAGED_EXTERNAL_MCP_CLIENTS.map((client) =>
      inspectSingleExternalMcpClient({ ...input, client }),
    ),
  );
}

async function runVendorCli(
  binaryPath: string,
  args: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
  homeDir: string,
  timeoutMs: number,
): Promise<{ ok: boolean; stderr: string }> {
  try {
    await execFileAsync(binaryPath, [...args], {
      shell: false,
      timeout: timeoutMs,
      maxBuffer: MAX_EXEC_BUFFER_BYTES,
      env: buildCleanCliEnv(baseEnv, homeDir),
      cwd: homeDir,
      windowsHide: true,
    });
    return { ok: true, stderr: "" };
  } catch (err) {
    const execErr = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
    const stderrRaw =
      (typeof execErr.stderr === "string" ? execErr.stderr : execErr.stderr?.toString("utf8"))
      || (typeof execErr.stdout === "string" ? execErr.stdout : execErr.stdout?.toString("utf8"))
      || execErr.message
      || "CLI command failed";
    return { ok: false, stderr: redactStderr(stderrRaw) };
  }
}

export async function installExternalMcpClient(input: {
  readonly client: ManagedExternalMcpClient;
  readonly projectId: string;
  readonly projectName?: string;
  readonly builtinUrl: string;
  readonly authRequired: boolean;
  readonly tokenMode: ExternalMcpTokenMode;
  readonly options?: ExternalMcpClientsOptions;
}): Promise<ExternalMcpClientStatusItem> {
  const env = input.options?.env ?? process.env;
  const homeDir = input.options?.homeDir ?? os.homedir();
  const timeoutMs = input.options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const lockKey = `${homeDir}:${input.client}`;

  return withClientLock(lockKey, async () => {
    const binaryPath = detectCliBinary(input.client, env, homeDir, input.options?.binaryOverrides);
    if (!binaryPath) {
      throw new ExternalMcpClientError(
        "KB_RUNTIME_RESOURCE_NOT_FOUND",
        `${CLIENT_DESCRIPTORS[input.client].label} CLI was not found on this machine.`,
      );
    }
    const slotName = buildExternalMcpSlotName(input.projectId, input.projectName);
    const envVarName = buildExternalMcpEnvVarName(input.projectId, input.projectName, input.tokenMode);
    const { entries } = await readClientConfigEntries(input.client, homeDir);

    // Snapshot existing registration so reconfigure can fail cleanly on remove or roll back if add fails.
    const { matchedSlot, entry } = resolveMatchedSlot(entries, slotName, input.projectId, input.builtinUrl);
    const previous = matchedSlot && entry?.url
      ? { slot: matchedSlot, url: entry.url, envVar: entry.envVar }
      : null;
    if (matchedSlot && !previous) {
      throw new ExternalMcpClientError(
        "KB_RUNTIME_EXECUTION_FAILED",
        `Existing KB Labs MCP slot "${matchedSlot}" in ${CLIENT_DESCRIPTORS[input.client].label} has no parseable URL and cannot be safely rolled back. Disconnect it explicitly before reconnecting.`,
      );
    }
    if (matchedSlot) {
      const removeResult = await runVendorCli(binaryPath, buildRemoveArgs(input.client, matchedSlot), env, homeDir, timeoutMs);
      if (!removeResult.ok) {
        throw new ExternalMcpClientError(
          "KB_RUNTIME_EXECUTION_FAILED",
          `Failed to replace existing KB Labs MCP slot "${matchedSlot}" in ${CLIENT_DESCRIPTORS[input.client].label}: ${removeResult.stderr}`,
        );
      }
    }

    const addArgs = buildInstallArgs(
      input.client,
      slotName,
      input.builtinUrl,
      envVarName,
      input.authRequired,
    );
    const result = await runVendorCli(binaryPath, addArgs, env, homeDir, timeoutMs);
    if (!result.ok) {
      let rollbackNote = "";
      if (previous) {
        const rbArgs = buildInstallArgs(
          input.client,
          previous.slot,
          previous.url,
          previous.envVar ?? "KB_MCP_TOKEN",
          Boolean(previous.envVar),
        );
        const rbResult = await runVendorCli(binaryPath, rbArgs, env, homeDir, timeoutMs);
        rollbackNote = rbResult.ok
          ? ` Previous slot "${previous.slot}" was restored.`
          : ` Rollback of previous slot "${previous.slot}" also failed: ${rbResult.stderr}`;
      }
      throw new ExternalMcpClientError(
        "KB_RUNTIME_EXECUTION_FAILED",
        `Failed to register KB Labs MCP in ${CLIENT_DESCRIPTORS[input.client].label}: ${result.stderr}.${rollbackNote}`,
      );
    }

    return inspectSingleExternalMcpClient(input);
  });
}

export async function removeExternalMcpClient(input: {
  readonly client: ManagedExternalMcpClient;
  readonly projectId: string;
  readonly projectName?: string;
  readonly builtinUrl: string;
  readonly authRequired: boolean;
  readonly tokenMode: ExternalMcpTokenMode;
  readonly options?: ExternalMcpClientsOptions;
}): Promise<{ removed: boolean; client: ExternalMcpClientStatusItem }> {
  const env = input.options?.env ?? process.env;
  const homeDir = input.options?.homeDir ?? os.homedir();
  const timeoutMs = input.options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const lockKey = `${homeDir}:${input.client}`;

  return withClientLock(lockKey, async () => {
    const binaryPath = detectCliBinary(input.client, env, homeDir, input.options?.binaryOverrides);
    if (!binaryPath) {
      throw new ExternalMcpClientError(
        "KB_RUNTIME_RESOURCE_NOT_FOUND",
        `${CLIENT_DESCRIPTORS[input.client].label} CLI was not found on this machine.`,
      );
    }
    const slotName = buildExternalMcpSlotName(input.projectId, input.projectName);
    const { entries } = await readClientConfigEntries(input.client, homeDir);
    const { matchedSlot } = resolveMatchedSlot(entries, slotName, input.projectId, input.builtinUrl);
    if (!matchedSlot) {
      const fresh = await inspectSingleExternalMcpClient(input);
      return { removed: false, client: fresh };
    }

    const result = await runVendorCli(
      binaryPath,
      buildRemoveArgs(input.client, matchedSlot),
      env,
      homeDir,
      timeoutMs,
    );
    if (!result.ok) {
      throw new ExternalMcpClientError(
        "KB_RUNTIME_EXECUTION_FAILED",
        `Failed to remove KB Labs MCP from ${CLIENT_DESCRIPTORS[input.client].label}: ${result.stderr}`,
      );
    }

    const fresh = await inspectSingleExternalMcpClient(input);
    return { removed: true, client: fresh };
  });
}
