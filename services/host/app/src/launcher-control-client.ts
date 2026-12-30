/**
 * @module @kb-labs/host-app/launcher-control-client
 *
 * Thin loopback HTTP client for the `kb-create` launcher control channel
 * (ADR-0045, ADR-0066). Discovers `control.json` from the installation host
 * state directory and authenticates with its bearer token (never setting Origin).
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

export interface ControlFile {
  protocol: number;
  address: string;
  token: string;
  pid: number;
  processIdentity?: string;
  version?: string;
}

export interface RestartOperation {
  operationId: string;
  status: "prepared" | "restarting" | "verifying" | "succeeded" | "rolled-back" | "failed" | string;
  interrupt?: boolean;
  priorBootId?: string;
  newBootId?: string;
  targetConfigRevision?: string;
  activeConfigRevision?: string;
  targetVersion?: string;
  runningVersion?: string;
  updateOperationId?: string;
  rolledBack?: boolean;
  failureReason?: string;
  nextCommand?: string;
  requestedBy?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface PrepareRestartInput {
  interrupt?: boolean;
  priorBootId?: string;
  targetConfigRevision?: string;
  targetVersion?: string;
  updateOperationId?: string;
  requestedBy?: string;
}

export interface UpdateOperationRecord {
  operationId: string;
  phase: "staging" | "pendingRestart" | "blocked" | "restarting" | "verifying" | "succeeded" | "rolledBack" | "failed" | string;
  targetVersion: string;
  channel: string;
  catalogDigest: string;
  installedVersion?: string;
  runningVersion?: string;
  idempotencyKey?: string;
  coordinatedPlugins?: Array<{ id: string; version: string }>;
  pausedPlugins?: string[];
  failureCode?: string;
  failureReason?: string;
  nextCommand?: string;
  requestedBy?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface ApplyUpdateInput {
  targetVersion: string;
  channel: string;
  catalogDigest: string;
  idempotencyKey?: string;
  coordinatedPlugins?: Array<{ id: string; version: string }>;
  pauseIncompatiblePlugins?: string[];
  requestedBy?: string;
}

export interface ApplyUpdateResult {
  deduplicated: boolean;
  operation: UpdateOperationRecord;
}

export interface PrepareRestartResult {
  deduplicated: boolean;
  operation: RestartOperation;
}

export interface LauncherStatusResult {
  ok: boolean;
  protocol: number;
  launcher: {
    version: string;
    pid: number;
    startedAt: string;
  };
  lastRestartOperation?: RestartOperation | null;
}

export interface LauncherControlClient {
  isAvailable(): Promise<boolean>;
  getStatus(): Promise<LauncherStatusResult | null>;
  prepareRestart(input: PrepareRestartInput): Promise<PrepareRestartResult>;
  commitRestart(operationId: string): Promise<RestartOperation>;
  getRestartOperation(operationId: string): Promise<RestartOperation | null>;
  readLastRestartOperation(): Promise<RestartOperation | null>;
  applyUpdate?(input: ApplyUpdateInput): Promise<ApplyUpdateResult>;
  getUpdateOperation?(operationId: string): Promise<UpdateOperationRecord | null>;
  readLastUpdateOperation?(): Promise<UpdateOperationRecord | null>;
}

export interface LauncherControlErrorPayload {
  code?: string;
  message?: string;
  hint?: string;
  details?: Record<string, unknown>;
}

export class LauncherControlError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, payload: LauncherControlErrorPayload, fallbackMessage: string) {
    super(payload.message ?? fallbackMessage);
    this.name = "LauncherControlError";
    this.status = status;
    this.code = payload.code ?? "KB_RESTART_UNAVAILABLE";
    this.hint = payload.hint;
    this.details = payload.details;
  }
}

export class LauncherUnavailableError extends LauncherControlError {
  constructor(message = "The launcher control channel is unavailable.", hint?: string) {
    super(503, { code: "KB_RESTART_UNAVAILABLE", message, hint }, message);
    this.name = "LauncherUnavailableError";
  }
}

function isLoopbackAddress(address: string): boolean {
  const match = /^127\.0\.0\.1:(\d{1,5})$/.exec(address);
  if (!match) {
    return false;
  }
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function candidateControlPaths(platformRoot: string, explicitPath?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (explicitPath) {
    return [explicitPath];
  }
  const candidates: string[] = [];
  if (env.KB_HOST_STATE_DIR) {
    candidates.push(path.join(env.KB_HOST_STATE_DIR, "control.json"));
  }
  // Canonical kb-create v2 installed layout: <installRoot>/installer/host/control.json
  // where platformRoot is <installRoot>/current or <installRoot>/versions/<ver>.
  candidates.push(path.join(platformRoot, "..", "installer", "host", "control.json"));
  candidates.push(path.join(platformRoot, "..", "..", "installer", "host", "control.json"));
  // Legacy layout fallbacks: <installRoot>/host-state/control.json and $KB_HOME/launcher/control.json
  candidates.push(path.join(platformRoot, "..", "host-state", "control.json"));
  candidates.push(path.join(platformRoot, "..", "..", "host-state", "control.json"));
  if (env.KB_HOME) {
    candidates.push(path.join(env.KB_HOME, "launcher", "control.json"));
  }
  return candidates;
}

async function readControlFile(candidates: readonly string[]): Promise<{ file: ControlFile; stateDir: string } | null> {
  for (const filePath of candidates) {
    if (!existsSync(filePath)) {
      continue;
    }
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed !== null
        && typeof parsed === "object"
        && !Array.isArray(parsed)
        && typeof (parsed as ControlFile).address === "string"
        && isLoopbackAddress((parsed as ControlFile).address)
        && typeof (parsed as ControlFile).token === "string"
        && (parsed as ControlFile).token.length >= 16
        && (parsed as ControlFile).protocol === 1
      ) {
        return { file: parsed as ControlFile, stateDir: path.dirname(filePath) };
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function readRestartOperationFromDisk(candidates: readonly string[]): Promise<RestartOperation | null> {
  for (const controlPath of candidates) {
    const opPath = path.join(path.dirname(controlPath), "restart-operation.json");
    if (!existsSync(opPath)) {
      continue;
    }
    try {
      const raw = await readFile(opPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed !== null
        && typeof parsed === "object"
        && !Array.isArray(parsed)
        && typeof (parsed as RestartOperation).operationId === "string"
        && typeof (parsed as RestartOperation).status === "string"
      ) {
        return parsed as RestartOperation;
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function readUpdateOperationFromDisk(
  candidates: readonly string[],
  operationId?: string,
): Promise<UpdateOperationRecord | null> {
  for (const controlPath of candidates) {
    const opsDir = path.join(path.dirname(controlPath), "operations");
    if (!existsSync(opsDir)) {
      continue;
    }
    try {
      if (operationId && /^[a-zA-Z0-9_-]+$/.test(operationId)) {
        const opPath = path.join(opsDir, `${operationId}.json`);
        if (!existsSync(opPath)) {
          continue;
        }
        const parsed: unknown = JSON.parse(await readFile(opPath, "utf8"));
        if (
          parsed !== null
          && typeof parsed === "object"
          && !Array.isArray(parsed)
          && typeof (parsed as UpdateOperationRecord).operationId === "string"
        ) {
          return parsed as UpdateOperationRecord;
        }
      } else {
        const latestPath = path.join(opsDir, "latest.json");
        if (!existsSync(latestPath)) {
          continue;
        }
        const parsed: unknown = JSON.parse(await readFile(latestPath, "utf8"));
        if (
          parsed !== null
          && typeof parsed === "object"
          && !Array.isArray(parsed)
          && typeof (parsed as UpdateOperationRecord).operationId === "string"
        ) {
          return parsed as UpdateOperationRecord;
        }
      }
    } catch {
      continue;
    }
  }
  return null;
}

export interface CreateLauncherControlClientOptions {
  platformRoot: string;
  controlFilePath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function createLauncherControlClient(
  options: CreateLauncherControlClientOptions,
): LauncherControlClient {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const paths = () => candidateControlPaths(options.platformRoot, options.controlFilePath, env);

  async function request<T>(
    method: "GET" | "POST",
    urlPath: string,
    body?: unknown,
    requestTimeoutMs = timeoutMs,
  ): Promise<{ status: number; data: T }> {
    const found = await readControlFile(paths());
    if (!found) {
      throw new LauncherUnavailableError(
        "The launcher control channel is not available for this host.",
        "Start the host under `kb-create start` or restart it manually.",
      );
    }
    let response: Response;
    try {
      response = await fetchImpl(`http://${found.file.address}${urlPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${found.file.token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      throw new LauncherUnavailableError(
        `Could not reach launcher control channel: ${error instanceof Error ? error.message : String(error)}`,
        "Verify the launcher is running with `kb-create status` or restart manually.",
      );
    }
    const text = await response.text();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      json = null;
    }
    if (!response.ok) {
      const errObj = json && typeof json.error === "object" && json.error !== null
        ? (json.error as LauncherControlErrorPayload)
        : {};
      if (response.status === 401) {
        throw new LauncherUnavailableError(
          "Launcher control channel rejected the control token.",
          "Inspect `kb-create status` to confirm control.json matches the running launcher.",
        );
      }
      throw new LauncherControlError(
        response.status,
        errObj,
        `Launcher control returned HTTP ${response.status}`,
      );
    }
    return { status: response.status, data: (json ?? {}) as T };
  }

  return {
    async isAvailable(): Promise<boolean> {
      const status = await this.getStatus();
      return status !== null;
    },

    async getStatus(): Promise<LauncherStatusResult | null> {
      try {
        const res = await request<LauncherStatusResult>("GET", "/v1/status", undefined, Math.min(timeoutMs, 1_500));
        return res.data?.ok ? res.data : null;
      } catch {
        return null;
      }
    },

    async prepareRestart(input: PrepareRestartInput): Promise<PrepareRestartResult> {
      const res = await request<{ ok: boolean; deduplicated?: boolean; operation: RestartOperation }>(
        "POST",
        "/v1/host/restart/prepare",
        input,
        Math.max(timeoutMs, 5_000),
      );
      return {
        deduplicated: Boolean(res.data.deduplicated),
        operation: res.data.operation,
      };
    },

    async commitRestart(operationId: string): Promise<RestartOperation> {
      const res = await request<{ ok: boolean; operation: RestartOperation }>(
        "POST",
        "/v1/host/restart/commit",
        { operationId },
        Math.max(timeoutMs, 5_000),
      );
      return res.data.operation;
    },

    async getRestartOperation(operationId: string): Promise<RestartOperation | null> {
      try {
        const res = await request<{ ok: boolean; operation: RestartOperation }>(
          "GET",
          `/v1/host/restart/${encodeURIComponent(operationId)}`,
        );
        return res.data.operation ?? null;
      } catch (error) {
        if (error instanceof LauncherControlError && error.status === 404) {
          return null;
        }
        const fromDisk = await readRestartOperationFromDisk(paths());
        if (fromDisk && fromDisk.operationId === operationId) {
          return fromDisk;
        }
        throw error;
      }
    },

    async readLastRestartOperation(): Promise<RestartOperation | null> {
      const status = await this.getStatus();
      if (status?.lastRestartOperation) {
        return status.lastRestartOperation;
      }
      return readRestartOperationFromDisk(paths());
    },

    async applyUpdate(input: ApplyUpdateInput): Promise<ApplyUpdateResult> {
      const res = await request<{ ok: boolean; deduplicated?: boolean; operation: UpdateOperationRecord }>(
        "POST",
        "/v1/update/apply",
        input,
        Math.max(timeoutMs, 10_000),
      );
      return {
        deduplicated: Boolean(res.data.deduplicated),
        operation: res.data.operation,
      };
    },

    async getUpdateOperation(operationId: string): Promise<UpdateOperationRecord | null> {
      try {
        const res = await request<{ ok: boolean; operation: UpdateOperationRecord }>(
          "GET",
          `/v1/update/operations/${encodeURIComponent(operationId)}`,
        );
        return res.data.operation ?? null;
      } catch (error) {
        if (error instanceof LauncherControlError && error.status === 404) {
          return null;
        }
        const fromDisk = await readUpdateOperationFromDisk(paths(), operationId);
        if (fromDisk && fromDisk.operationId === operationId) {
          return fromDisk;
        }
        throw error;
      }
    },

    async readLastUpdateOperation(): Promise<UpdateOperationRecord | null> {
      return readUpdateOperationFromDisk(paths());
    },
  };
}
