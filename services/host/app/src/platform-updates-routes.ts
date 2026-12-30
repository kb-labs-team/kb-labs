/**
 * @module @kb-labs/host-app/platform-updates-routes
 *
 * Host-owned platform update discovery, compatibility preflight, and
 * supervisor-delegated async update apply routes (ADR-0073 / S-474):
 *
 *   - `GET  /api/v1/admin/platform/updates`
 *   - `POST /api/v1/admin/platform/updates/check`
 *   - `POST /api/v1/admin/platform/updates/apply`
 *   - `GET  /api/v1/admin/platform/updates/operations/:operationId`
 *
 * Phase 2 restart reuses `POST /api/v1/admin/platform/restart` and
 * `GET /api/v1/admin/platform/restart/:operationId` (ADR-0066).
 *
 * Security invariants:
 *   - Discovery requires `platform-settings:read`.
 *   - Mutations require `platform-updates:manage` + verified human
 *     `browser-operator` session (`excludeRecoverySession: true`) + CSRF/Origin.
 *   - Never spawns `kb-create` directly from Node; delegates to the Go
 *     launcher control channel / supervisor (`POST /v1/update/apply`).
 *   - Enforces SSRF protection (HTTPS-only unless explicitly allowlisted mirror,
 *     resolved IP validation, redirects disabled, timeout & response-size caps).
 *   - Sanitizes release-note Markdown before returning to Studio.
 *   - `updates.checkEnabled: false` makes zero outbound network calls.
 */

import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { PERMISSIONS } from "@kb-labs/core-contracts";
import { createErrorEnvelope } from "@kb-labs/core-platform";
import type { HostRoutes } from "@kb-labs/gateway-app";
import { extractCallerActorId } from "@kb-labs/gateway-auth";
import { invalidBody, sendData, sendEnvelope } from "./envelope.js";
import {
  LauncherControlError,
  LauncherUnavailableError,
  type LauncherControlClient,
  type UpdateOperationRecord,
} from "./launcher-control-client.js";
import {
  authorizePlatformAdminMutation,
  authorizePlatformAdminRead,
  type PlatformAdaptersRbacDeps,
} from "./platform-adapters-routes.js";

const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const DEFAULT_RELEASE_ORIGIN = "https://releases.kblabs.ru";

export type PlatformDeploymentMode = "local-managed" | "container" | "dev";

export interface InstalledExtensionInfo {
  readonly id: string;
  readonly name: string;
  readonly kind: "plugin" | "adapter";
  readonly version: string;
  readonly required?: boolean;
  readonly platformRange?: string;
  readonly sdkRange?: string;
  readonly intentionallyPaused?: boolean;
  readonly marketplaceLatestVersion?: string;
  readonly marketplaceLatestPlatformRange?: string;
  readonly marketplaceLatestSdkRange?: string;
}

export interface ReleaseNotesEntry {
  readonly version: string;
  readonly notes: string;
  readonly publishedAt?: string;
  readonly breaking?: boolean;
}

export interface CompatibilityMatrixEntry {
  readonly target: string;
  readonly status: "compatible" | "requires-update" | "incompatible";
  readonly reason?: string;
}

export interface AvailableUpdateInfo {
  readonly targetVersion: string;
  readonly targetSdkVersion?: string;
  readonly channel: string;
  readonly catalogDigest: string;
  readonly upgradeClass: "drop-in" | "breaking-migration";
  readonly downloadBytes?: number;
  readonly releaseNotes: ReleaseNotesEntry[];
  readonly compatibilityMatrix?: CompatibilityMatrixEntry[];
  readonly hasNativeDesktopUpdate?: boolean;
  readonly operatorCommands?: {
    readonly local: string;
    readonly container: string;
  };
}

export interface CompatibilityPreflight {
  readonly compatible: Array<{ id: string; name: string; kind: "plugin" | "adapter"; version: string }>;
  readonly autoUpdatable: Array<{
    id: string;
    name: string;
    kind: "plugin" | "adapter";
    fromVersion: string;
    toVersion: string;
  }>;
  readonly pausablePlugins: Array<{
    id: string;
    name: string;
    version: string;
    reason: string;
  }>;
  readonly blockingAdapters: Array<{
    id: string;
    name: string;
    version: string;
    reason: string;
  }>;
}

export interface PendingRestartSummary {
  readonly installedVersion: string;
  readonly runningVersion: string;
  readonly services: Array<{ id: string; runningVersion: string }>;
  readonly command: string;
}

export interface PlatformUpdatesStatus {
  readonly currentVersion: string;
  readonly currentSdkVersion?: string;
  readonly channel: string;
  readonly deploymentMode: PlatformDeploymentMode;
  readonly canSelfUpdate: boolean;
  readonly checkEnabled: boolean;
  readonly checkedAt: string | null;
  readonly lastSuccessfulCheckAt: string | null;
  readonly lastError: { code: string; message: string; hint?: string } | null;
  readonly availableUpdate: AvailableUpdateInfo | null;
  readonly preflight: CompatibilityPreflight | null;
  readonly pendingRestart: PendingRestartSummary | null;
  readonly activeOperation: UpdateOperationRecord | null;
}

export interface PlatformUpdatesRoutesOptions {
  readonly platformRoot: string;
  readonly bootId: string;
  readonly authEnabled: boolean;
  readonly multiTenantHost?: boolean;
  readonly platformConfig?: Record<string, unknown>;
  readonly env?: NodeJS.ProcessEnv;
  readonly launcherClient: LauncherControlClient;
  readonly getRbac?: () => PlatformAdaptersRbacDeps | undefined;
  readonly getCurrentVersion?: () => Promise<{ version: string; sdkVersion?: string; channel: string }>;
  readonly listInstalledExtensions?: () => Promise<readonly InstalledExtensionInfo[]>;
  readonly fetchImpl?: typeof fetch;
  readonly lookupHost?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  readonly allowlistedMirrors?: readonly string[];
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
  const [core, pre] = cleaned.split("-", 2);
  if (!core) {
    return null;
  }
  const parts = core.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const major = Number(parts[0]);
  const minor = Number(parts[1]);
  const patch = Number(parts[2]);
  if (![major, minor, patch].every((n) => Number.isInteger(n) && n >= 0)) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    prerelease: pre ? pre.split(".").filter(Boolean) : [],
  };
}

export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) {
    return aRaw.localeCompare(bRaw);
  }
  if (a.major !== b.major) {return a.major - b.major;}
  if (a.minor !== b.minor) {return a.minor - b.minor;}
  if (a.patch !== b.patch) {return a.patch - b.patch;}
  if (a.prerelease.length === 0 && b.prerelease.length === 0) {return 0;}
  if (a.prerelease.length === 0) {return 1;}
  if (b.prerelease.length === 0) {return -1;}
  // Same X.Y.Z canary suffixes are ordered equal unless identical (S-023.22).
  if (a.prerelease[0] === "canary" && b.prerelease[0] === "canary") {
    return aRaw === bRaw ? 0 : 1;
  }
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ap = a.prerelease[i];
    const bp = b.prerelease[i];
    if (ap === undefined) {return -1;}
    if (bp === undefined) {return 1;}
    const an = /^\d+$/.test(ap) ? Number(ap) : null;
    const bn = /^\d+$/.test(bp) ? Number(bp) : null;
    if (an !== null && bn !== null) {
      if (an !== bn) {return an - bn;}
    } else if (an !== null) {
      return -1;
    } else if (bn !== null) {
      return 1;
    } else if (ap !== bp) {
      return ap.localeCompare(bp);
    }
  }
  return 0;
}

function matchesComparator(version: ParsedSemver, comparator: string): boolean {
  const comp = comparator.trim();
  if (!comp || comp === "*" || comp.toLowerCase() === "x") {
    return true;
  }
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(comp);
  if (!match) {
    return false;
  }
  const op = match[1] ?? "=";
  const targetRaw = match[2]!.trim().replace(/^v/i, "");
  if (targetRaw === "*" || targetRaw.toLowerCase() === "x") {
    return true;
  }
  const targetParts = targetRaw.split("-")[0]!.split(".");
  const major = Number(targetParts[0]);
  if (!Number.isInteger(major) || major < 0) {
    return false;
  }
  const minor = targetParts[1] !== undefined && targetParts[1] !== "x" && targetParts[1] !== "*" ? Number(targetParts[1]) : null;
  const patch = targetParts[2] !== undefined && targetParts[2] !== "x" && targetParts[2] !== "*" ? Number(targetParts[2]) : null;
  const normalizedTarget = `${major}.${minor ?? 0}.${patch ?? 0}`;
  const target = parseSemver(normalizedTarget);
  if (!target) {
    return false;
  }
  // Ignore prerelease tag when checking base compatibility range like ^2.0.0 against 2.1.0-canary.abc
  const baseVersion: ParsedSemver = { ...version, prerelease: [] };
  const cmp = (a: ParsedSemver, b: ParsedSemver) => {
    if (a.major !== b.major) {return a.major - b.major;}
    if (a.minor !== b.minor) {return a.minor - b.minor;}
    return a.patch - b.patch;
  };
  const diff = cmp(baseVersion, target);

  if (op === ">=") {return diff >= 0;}
  if (op === ">") {return diff > 0;}
  if (op === "<=") {return diff <= 0;}
  if (op === "<") {return diff < 0;}
  if (op === "^") {
    if (diff < 0) {return false;}
    if (target.major > 0) {return baseVersion.major === target.major;}
    if (target.minor > 0) {return baseVersion.major === 0 && baseVersion.minor === target.minor;}
    return baseVersion.major === 0 && baseVersion.minor === 0 && baseVersion.patch === target.patch;
  }
  if (op === "~") {
    if (diff < 0) {return false;}
    return baseVersion.major === target.major && (minor === null || baseVersion.minor === target.minor);
  }
  if (minor === null) {return baseVersion.major === target.major;}
  if (patch === null) {return baseVersion.major === target.major && baseVersion.minor === target.minor;}
  return diff === 0;
}

export function satisfiesSemverRange(versionRaw: string, rangeRaw: string | undefined): boolean {
  if (!rangeRaw || rangeRaw.trim() === "") {
    return true;
  }
  const version = parseSemver(versionRaw);
  if (!version) {
    return false;
  }
  const orGroups = rangeRaw.split("||").map((g) => g.trim()).filter(Boolean);
  if (orGroups.length === 0) {
    return true;
  }
  return orGroups.some((group) =>
    group
      .split(/\s+/)
      .filter(Boolean)
      .every((comp) => matchesComparator(version, comp)),
  );
}

/**
 * Sanitize untrusted release-note Markdown so raw HTML, scripts, event
 * handlers, and dangerous URL schemes (`javascript:`, `data:`, `vbscript:`)
 * never reach Studio rendering.
 */
export function sanitizeReleaseNotesMarkdown(raw: string): string {
  if (!raw) {
    return "";
  }
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, "")
    .replace(/<object[\s\S]*?<\/object>/gi, "")
    .replace(/<embed[^>]*>/gi, "")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/\[([^\]]+)\]\(\s*(?:javascript|vbscript|data):[^)]*\)/gi, "$1")
    .replace(/\bon[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .trim();
}

function isPrivateOrMetadataIp(address: string): boolean {
  if (address === "169.254.169.254" || address.startsWith("169.254.")) {return true;}
  if (address === "127.0.0.1" || address.startsWith("127.") || address === "::1") {return true;}
  if (address.startsWith("10.")) {return true;}
  if (address.startsWith("192.168.")) {return true;}
  if (address.startsWith("0.")) {return true;}
  const m172 = /^172\.(\d{1,3})\./.exec(address);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) {return true;}
  }
  const lower = address.toLowerCase();
  if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) {return true;}
  if (lower === "::") {return true;}
  return false;
}

export async function validateCatalogUrl(
  rawUrl: string,
  options: {
    allowlistedMirrors?: readonly string[];
    lookupHost?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  } = {},
): Promise<{ ok: true; url: URL } | { ok: false; code: "KB_UPDATE_DOWNLOAD_FAILED"; message: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      code: "KB_UPDATE_DOWNLOAD_FAILED",
      message: `Invalid release catalog URL: "${rawUrl}".`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: "KB_UPDATE_DOWNLOAD_FAILED",
      message: "Release catalog URL must not contain embedded credentials.",
    };
  }

  const allowedOrigins = new Set<string>([DEFAULT_RELEASE_ORIGIN]);
  for (const mirror of options.allowlistedMirrors ?? []) {
    try {
      allowedOrigins.add(new URL(mirror).origin);
    } catch {
      // Ignore malformed mirror entries.
    }
  }
  const isAllowlistedMirror = allowedOrigins.has(parsed.origin);

  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isAllowlistedMirror)) {
    return {
      ok: false,
      code: "KB_UPDATE_DOWNLOAD_FAILED",
      message: `Release catalog URL must use HTTPS (got ${parsed.protocol}).`,
    };
  }

  if (!isAllowlistedMirror) {
    return {
      ok: false,
      code: "KB_UPDATE_DOWNLOAD_FAILED",
      message: `Release catalog origin "${parsed.origin}" is not an approved release source.`,
    };
  }

  const hostname = parsed.hostname;
  const isExplicitDefaultLocalhost =
    parsed.protocol === "http:" && (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1");
  if (!isExplicitDefaultLocalhost) {
    if (isIP(hostname) !== 0) {
      if (isPrivateOrMetadataIp(hostname)) {
        return {
          ok: false,
          code: "KB_UPDATE_DOWNLOAD_FAILED",
          message: `Release catalog IP "${hostname}" is not allowed.`,
        };
      }
    } else {
      const resolver = options.lookupHost ?? ((h: string) => lookup(h, { all: true }));
      let records: Array<{ address: string; family: number }>;
      try {
        records = await resolver(hostname);
      } catch {
        return {
          ok: false,
          code: "KB_UPDATE_DOWNLOAD_FAILED",
          message: `Could not resolve release catalog host "${hostname}".`,
        };
      }
      if (records.length === 0 || records.some((r) => isPrivateOrMetadataIp(r.address))) {
        return {
          ok: false,
          code: "KB_UPDATE_DOWNLOAD_FAILED",
          message: `Release catalog host "${hostname}" resolved to a disallowed address.`,
        };
      }
    }
  }

  return { ok: true, url: parsed };
}

export function buildCompatibilityPreflight(
  extensions: readonly InstalledExtensionInfo[],
  targetVersion: string,
  targetSdkVersion?: string,
  options: { isMajorUpgrade?: boolean } = {},
): CompatibilityPreflight {
  const compatible: CompatibilityPreflight["compatible"] = [];
  const autoUpdatable: CompatibilityPreflight["autoUpdatable"] = [];
  const pausablePlugins: CompatibilityPreflight["pausablePlugins"] = [];
  const blockingAdapters: CompatibilityPreflight["blockingAdapters"] = [];
  const strictUndeclared = options.isMajorUpgrade === true;

  for (const ext of extensions) {
    const hasDeclaredRange = Boolean(
      (ext.platformRange && ext.platformRange.trim()) || (ext.sdkRange && ext.sdkRange.trim()),
    );
    const platformOk =
      (!strictUndeclared || Boolean(ext.platformRange && ext.platformRange.trim())) &&
      satisfiesSemverRange(targetVersion, ext.platformRange);
    const sdkOk =
      !targetSdkVersion ||
      ((!strictUndeclared || Boolean(ext.sdkRange && ext.sdkRange.trim())) &&
        satisfiesSemverRange(targetSdkVersion, ext.sdkRange));

    if (platformOk && sdkOk) {
      compatible.push({ id: ext.id, name: ext.name, kind: ext.kind, version: ext.version });
      continue;
    }

    if (
      ext.marketplaceLatestVersion &&
      Boolean(ext.marketplaceLatestPlatformRange?.trim()) &&
      satisfiesSemverRange(targetVersion, ext.marketplaceLatestPlatformRange) &&
      (!targetSdkVersion || satisfiesSemverRange(targetSdkVersion, ext.marketplaceLatestSdkRange))
    ) {
      autoUpdatable.push({
        id: ext.id,
        name: ext.name,
        kind: ext.kind,
        fromVersion: ext.version,
        toVersion: ext.marketplaceLatestVersion,
      });
      continue;
    }

    const reasonParts: string[] = [];
    if (strictUndeclared && !hasDeclaredRange) {
      reasonParts.push(`no compatibility range declared for ${targetVersion}`);
    } else {
      if (!platformOk && ext.platformRange) {
        reasonParts.push(`requires platform ${ext.platformRange}`);
      }
      if (!sdkOk && ext.sdkRange) {
        reasonParts.push(`requires SDK ${ext.sdkRange}`);
      }
    }
    const reason = reasonParts.length > 0 ? reasonParts.join(", ") : `incompatible with ${targetVersion}`;

    if (ext.kind === "adapter" && ext.required !== false) {
      blockingAdapters.push({ id: ext.id, name: ext.name, version: ext.version, reason });
    } else {
      pausablePlugins.push({ id: ext.id, name: ext.name, version: ext.version, reason });
    }
  }

  return { compatible, autoUpdatable, pausablePlugins, blockingAdapters };
}

function readUpdatesConfig(platformConfig: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): {
  checkEnabled: boolean;
  indexUrl: string;
  allowlistedMirrors: string[];
  channelOverride?: string;
  deploymentModeOverride?: PlatformDeploymentMode;
} {
  const updates =
    platformConfig && typeof platformConfig.updates === "object" && platformConfig.updates !== null
      ? (platformConfig.updates as Record<string, unknown>)
      : {};
  const checkEnabled =
    env.KB_UPDATES_CHECK_ENABLED === "false"
      ? false
      : env.KB_UPDATES_CHECK_ENABLED === "true"
        ? true
        : updates.checkEnabled !== false;
  const indexUrl =
    env.KB_UPDATES_INDEX_URL?.trim()
    || (typeof updates.indexUrl === "string" && updates.indexUrl.trim())
    || `${DEFAULT_RELEASE_ORIGIN}/release-index.json`;
  const mirrors: string[] = [];
  if (Array.isArray(updates.allowlistedMirrors)) {
    for (const m of updates.allowlistedMirrors) {
      if (typeof m === "string" && m.trim()) {
        mirrors.push(m.trim());
      }
    }
  }
  if (env.KB_UPDATES_INDEX_URL?.trim()) {
    try {
      mirrors.push(new URL(env.KB_UPDATES_INDEX_URL.trim()).origin);
    } catch {
      // Handled by validateCatalogUrl.
    }
  }
  const channelOverride = typeof updates.channel === "string" && updates.channel.trim() ? updates.channel.trim() : undefined;
  const modeRaw = env.KB_DEPLOYMENT_MODE?.trim() || (typeof updates.deploymentMode === "string" ? updates.deploymentMode.trim() : "");
  const deploymentModeOverride: PlatformDeploymentMode | undefined =
    modeRaw === "local-managed" || modeRaw === "container" || modeRaw === "dev" ? modeRaw : undefined;
  return { checkEnabled, indexUrl, allowlistedMirrors: mirrors, channelOverride, deploymentModeOverride };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface ParsedCatalog {
  digest: string;
  channels: Record<string, string>;
  releases: Array<{
    version: string;
    sdkVersion?: string;
    channel: string;
    publishedAt?: string;
    breaking: boolean;
    downloadBytes?: number;
    notes: string;
    compatibilityMatrix?: CompatibilityMatrixEntry[];
  }>;
}

async function readResponseTextBounded(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error("SIZE_LIMIT_EXCEEDED");
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("SIZE_LIMIT_EXCEEDED");
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {break;}
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("SIZE_LIMIT_EXCEEDED");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function parseCatalogPayload(rawText: string): ParsedCatalog {
  const computedDigest = `sha256:${createHash("sha256").update(rawText, "utf8").digest("hex")}`;
  const parsed: unknown = JSON.parse(rawText);
  if (!isRecord(parsed)) {
    throw new Error("Release catalog must be a JSON object.");
  }
  const channels: Record<string, string> = {};
  if (isRecord(parsed.channels)) {
    for (const [k, v] of Object.entries(parsed.channels)) {
      if (typeof v === "string" && v.trim()) {
        channels[k.trim()] = v.trim();
      }
    }
  }
  const rawReleases = Array.isArray(parsed.platforms)
    ? parsed.platforms
    : Array.isArray(parsed.releases)
      ? parsed.releases
      : [];
  const versionToChannel = new Map<string, string>();
  for (const [ch, ver] of Object.entries(channels)) {
    versionToChannel.set(ver, ch);
  }
  const releases: ParsedCatalog["releases"] = [];
  for (const item of rawReleases) {
    if (!isRecord(item) || typeof item.version !== "string" || !item.version.trim()) {
      continue;
    }
    const ver = item.version.trim();
    const rawMatrix = Array.isArray(item.compatibilityMatrix) ? item.compatibilityMatrix : undefined;
    const compatibilityMatrix: CompatibilityMatrixEntry[] | undefined = rawMatrix
      ?.filter((m): m is Record<string, unknown> => isRecord(m) && typeof m.target === "string" && typeof m.status === "string")
      .map((m) => ({
        target: String(m.target),
        status:
          m.status === "compatible" || m.status === "requires-update" || m.status === "incompatible"
            ? m.status
            : "requires-update",
        ...(typeof m.reason === "string" ? { reason: sanitizeReleaseNotesMarkdown(m.reason) } : {}),
      }));
    const upgradeClass = item.upgradeClass === "breaking-migration" || item.breaking === true;
    const resolvedChannel =
      typeof item.channel === "string" && item.channel.trim()
        ? item.channel.trim()
        : versionToChannel.get(ver) ?? "stable";
    releases.push({
      version: ver,
      ...(typeof item.sdkVersion === "string" ? { sdkVersion: item.sdkVersion.trim() } : {}),
      channel: resolvedChannel,
      ...(typeof item.publishedAt === "string" ? { publishedAt: item.publishedAt } : {}),
      breaking: upgradeClass,
      ...(typeof item.downloadBytes === "number" ? { downloadBytes: item.downloadBytes } : {}),
      notes: sanitizeReleaseNotesMarkdown(
        typeof item.releaseNotes === "string"
          ? item.releaseNotes
          : typeof item.notes === "string"
            ? item.notes
            : "",
      ),
      ...(compatibilityMatrix ? { compatibilityMatrix } : {}),
    });
  }
  return {
    digest: typeof parsed.digest === "string" && parsed.digest.trim() ? parsed.digest.trim() : computedDigest,
    channels,
    releases,
  };
}

export function readMarketplaceV3InstalledPlugins(platformRoot: string): InstalledExtensionInfo[] {
  const lockCandidates = [
    path.join(platformRoot, ".kb", "marketplace.lock"),
    path.join(platformRoot, "marketplace.lock"),
    path.join(platformRoot, "..", "state", "marketplace.lock"),
  ];
  for (const lockPath of lockCandidates) {
    if (!existsSync(lockPath)) {continue;}
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    } catch (error) {
      throw new Error(
        `Marketplace lock at ${lockPath} is unreadable or malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isRecord(parsed) || parsed.schema !== "kb.marketplace/3" || !isRecord(parsed.plugins)) {
      throw new Error(
        `Marketplace lock at ${lockPath} is unsupported or invalid (expected schema "kb.marketplace/3" with a plugins object).`,
      );
    }
    const result: InstalledExtensionInfo[] = [];
    for (const [pkgId, rawEntry] of Object.entries(parsed.plugins)) {
      if (!isRecord(rawEntry)) {
        throw new Error(`Marketplace lock plugin entry "${pkgId}" at ${lockPath} is malformed (expected object).`);
      }
      if (rawEntry.enabled !== undefined && typeof rawEntry.enabled !== "boolean") {
        throw new Error(`Marketplace lock plugin entry "${pkgId}" at ${lockPath} has invalid enabled flag.`);
      }
      if (rawEntry.enabled === false) {
        continue;
      }
      if (rawEntry.version !== undefined && (typeof rawEntry.version !== "string" || !rawEntry.version.trim())) {
        throw new Error(`Marketplace lock plugin entry "${pkgId}" at ${lockPath} has invalid version.`);
      }
      const version = typeof rawEntry.version === "string" ? rawEntry.version.trim() : "0.0.0";
      let name = pkgId;
      let platformRange: string | undefined;
      let sdkRange: string | undefined;
      const entryRoot =
        typeof rawEntry.resolvedPath === "string" && rawEntry.resolvedPath.trim()
          ? path.resolve(platformRoot, rawEntry.resolvedPath)
          : typeof rawEntry.link === "string" && rawEntry.link.trim()
            ? path.resolve(platformRoot, rawEntry.link)
            : null;
      if (entryRoot) {
        const pkgJsonPath = path.join(entryRoot, "package.json");
        if (existsSync(pkgJsonPath)) {
          try {
            const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as unknown;
            if (isRecord(pkg)) {
              if (typeof pkg.name === "string" && pkg.name.trim()) {
                name = pkg.name.trim();
              }
              const kbLabsMeta = isRecord(pkg.kbLabs) ? pkg.kbLabs : undefined;
              const compat =
                (kbLabsMeta && isRecord(kbLabsMeta.compatibility) ? kbLabsMeta.compatibility : undefined) ??
                (isRecord(pkg.compatibility) ? pkg.compatibility : undefined);
              if (compat) {
                if (typeof compat.platformRange === "string" && compat.platformRange.trim()) {
                  platformRange = compat.platformRange.trim();
                }
                if (typeof compat.sdkRange === "string" && compat.sdkRange.trim()) {
                  sdkRange = compat.sdkRange.trim();
                }
              }
            }
          } catch {
            // Non-fatal: unreadable package.json leaves entry without declared ranges.
          }
        }
      }
      result.push({
        id: pkgId,
        name,
        kind: "plugin",
        version,
        required: false,
        ...(platformRange ? { platformRange } : {}),
        ...(sdkRange ? { sdkRange } : {}),
      });
    }
    return result;
  }
  return [];
}

export async function readInstalledReceiptVersion(platformRoot: string): Promise<{ version: string; channel?: string } | null> {
  const candidates = [
    path.join(platformRoot, ".kb", "v2", "receipt.json"),
    path.join(platformRoot, "receipt.json"),
    path.join(platformRoot, ".kb", "receipt.json"),
    path.join(platformRoot, "..", ".kb", "v2", "receipt.json"),
    path.join(platformRoot, "..", "receipt.json"),
    path.join(platformRoot, "..", "..", ".kb", "v2", "receipt.json"),
    path.join(platformRoot, "..", "..", "receipt.json"),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {continue;}
    try {
      const parsed: unknown = JSON.parse(await readFile(candidate, "utf8"));
      if (!isRecord(parsed)) {continue;}
      const plan = isRecord(parsed.plan) ? parsed.plan : undefined;
      const graph = plan && isRecord(plan.serviceGraph) ? plan.serviceGraph : undefined;
      const version =
        (graph && typeof graph.platformVersion === "string" && graph.platformVersion.trim()) ||
        (typeof parsed.platformVersion === "string" && parsed.platformVersion.trim()) ||
        "";
      const channel =
        (plan && typeof plan.platformChannel === "string" && plan.platformChannel.trim()) ||
        (typeof parsed.platformChannel === "string" && parsed.platformChannel.trim()) ||
        undefined;
      if (version) {
        return { version, ...(channel ? { channel } : {}) };
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function createPlatformUpdatesRoutes(options: PlatformUpdatesRoutesOptions): HostRoutes {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const cfg = readUpdatesConfig(options.platformConfig, env);
  const allMirrors = [...cfg.allowlistedMirrors, ...(options.allowlistedMirrors ?? [])];

  let cachedCatalog: { catalog: ParsedCatalog; fetchedAtMs: number; fetchedAtIso: string } | null = null;
  let lastCheckedAtIso: string | null = null;
  let lastError: PlatformUpdatesStatus["lastError"] = null;

  async function resolveDeploymentMode(): Promise<PlatformDeploymentMode> {
    if (cfg.deploymentModeOverride) {
      return cfg.deploymentModeOverride;
    }
    const launcherAvailable = await options.launcherClient.isAvailable().catch(() => false);
    if (launcherAvailable) {
      return "local-managed";
    }
    if (env.KB_CONTAINER === "true" || env.KUBERNETES_SERVICE_HOST || env.NODE_ENV === "production") {
      return "container";
    }
    return "dev";
  }

  async function resolveCurrentVersion(): Promise<{ version: string; sdkVersion?: string; channel: string }> {
    if (options.getCurrentVersion) {
      return options.getCurrentVersion();
    }
    const receipt = await readInstalledReceiptVersion(options.platformRoot);
    if (receipt) {
      return {
        version: receipt.version,
        channel: cfg.channelOverride || receipt.channel || env.KB_PLATFORM_CHANNEL || "stable",
      };
    }
    return {
      version: env.KB_PLATFORM_VERSION || "0.0.0",
      channel: cfg.channelOverride || env.KB_PLATFORM_CHANNEL || "stable",
    };
  }

  async function fetchCatalog(force: boolean, failWithoutFallback = false): Promise<ParsedCatalog | null> {
    if (!cfg.checkEnabled) {
      return null;
    }
    const currentMs = now();
    if (!force && cachedCatalog && currentMs - cachedCatalog.fetchedAtMs < cacheTtlMs) {
      return cachedCatalog.catalog;
    }

    lastCheckedAtIso = new Date(currentMs).toISOString();
    const validation = await validateCatalogUrl(cfg.indexUrl, {
      allowlistedMirrors: allMirrors,
      lookupHost: options.lookupHost,
    });
    if (!validation.ok) {
      lastError = {
        code: validation.code,
        message: validation.message,
        hint: "Verify updates.indexUrl uses an approved HTTPS release source.",
      };
      return failWithoutFallback ? null : (cachedCatalog?.catalog ?? null);
    }

    try {
      const response = await fetchImpl(validation.url.toString(), {
        method: "GET",
        redirect: "error",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        lastError = {
          code: "KB_UPDATE_DOWNLOAD_FAILED",
          message: `Release catalog returned HTTP ${response.status}.`,
          hint: "Retry later or check network access to the release source.",
        };
        return failWithoutFallback ? null : (cachedCatalog?.catalog ?? null);
      }
      const text = await readResponseTextBounded(response, MAX_CATALOG_BYTES);
      const catalog = parseCatalogPayload(text);
      cachedCatalog = { catalog, fetchedAtMs: currentMs, fetchedAtIso: lastCheckedAtIso };
      lastError = null;
      return catalog;
    } catch (error) {
      const isSizeErr = error instanceof Error && error.message === "SIZE_LIMIT_EXCEEDED";
      lastError = {
        code: "KB_UPDATE_DOWNLOAD_FAILED",
        message: isSizeErr
          ? "Release catalog exceeded the maximum permitted size."
          : `Could not reach release catalog: ${error instanceof Error ? error.message : String(error)}`,
        hint: "Check connectivity or retry the update check.",
      };
      return failWithoutFallback ? null : (cachedCatalog?.catalog ?? null);
    }
  }

  async function buildStatusPayload(forceCheck: boolean, failWithoutFallback = false): Promise<PlatformUpdatesStatus> {
    const [deploymentMode, current, catalog, lastOp] = await Promise.all([
      resolveDeploymentMode(),
      resolveCurrentVersion(),
      fetchCatalog(forceCheck, failWithoutFallback),
      options.launcherClient.readLastUpdateOperation?.().catch(() => null) ?? Promise.resolve(null),
    ]);
    const canSelfUpdate = deploymentMode === "local-managed";

    let availableUpdate: AvailableUpdateInfo | null = null;
    let preflight: CompatibilityPreflight | null = null;

    if (catalog) {
      const channelTarget = catalog.channels[current.channel];
      const channelReleases = catalog.releases
        .filter(
          (r) =>
            (r.channel === current.channel || r.version === channelTarget) &&
            compareSemver(r.version, current.version) > 0 &&
            (!channelTarget || compareSemver(r.version, channelTarget) <= 0),
        )
        .sort((a, b) => compareSemver(a.version, b.version));
      const latest = channelReleases[channelReleases.length - 1];
      if (latest) {
        const hasBreaking = channelReleases.some((r) => r.breaking);
        const majorBump = (() => {
          const cur = parseSemver(current.version);
          const tgt = parseSemver(latest.version);
          return Boolean(cur && tgt && tgt.major > cur.major);
        })();
        const isBreakingMigration = hasBreaking || majorBump;
        const releaseNotes: ReleaseNotesEntry[] = channelReleases.map((r) => ({
          version: r.version,
          notes: r.notes,
          ...(r.publishedAt ? { publishedAt: r.publishedAt } : {}),
          ...(r.breaking ? { breaking: true } : {}),
        }));
        availableUpdate = {
          targetVersion: latest.version,
          ...(latest.sdkVersion ? { targetSdkVersion: latest.sdkVersion } : {}),
          channel: current.channel,
          catalogDigest: catalog.digest,
          upgradeClass: isBreakingMigration ? "breaking-migration" : "drop-in",
          ...(latest.downloadBytes !== undefined ? { downloadBytes: latest.downloadBytes } : {}),
          releaseNotes,
          ...(latest.compatibilityMatrix ? { compatibilityMatrix: latest.compatibilityMatrix } : {}),
          operatorCommands: {
            local: `kb-create update --platform-version ${latest.version}`,
            container: `docker compose pull && docker compose up -d`,
          },
        };
        let extensions: readonly InstalledExtensionInfo[];
        try {
          extensions = options.listInstalledExtensions
            ? await options.listInstalledExtensions()
            : [];
        } catch (error) {
          lastError = {
            code: "KB_UPDATE_INCOMPATIBLE",
            message: `Cannot read installed extensions inventory: ${error instanceof Error ? error.message : String(error)}`,
            hint: "Repair or regenerate .kb/marketplace.lock before updating the platform.",
          };
          extensions = [];
        }
        preflight = buildCompatibilityPreflight(extensions, latest.version, latest.sdkVersion, {
          isMajorUpgrade: isBreakingMigration,
        });
      }
    }

    const pendingRestart: PendingRestartSummary | null =
      lastOp && lastOp.phase === "pendingRestart"
        ? {
            installedVersion: lastOp.installedVersion ?? lastOp.targetVersion,
            runningVersion: lastOp.runningVersion ?? current.version,
            services: [{ id: "host", runningVersion: lastOp.runningVersion ?? current.version }],
            command: `kb-create restart --platform-root ${options.platformRoot}`,
          }
        : null;

    return {
      currentVersion: current.version,
      ...(current.sdkVersion ? { currentSdkVersion: current.sdkVersion } : {}),
      channel: current.channel,
      deploymentMode,
      canSelfUpdate,
      checkEnabled: cfg.checkEnabled,
      checkedAt: lastCheckedAtIso,
      lastSuccessfulCheckAt: cachedCatalog?.fetchedAtIso ?? null,
      lastError,
      availableUpdate,
      preflight,
      pendingRestart,
      activeOperation: lastOp,
    };
  }

  return async (app: FastifyInstance) => {
    app.get("/api/v1/admin/platform/updates", async (request, reply) => {
      const principal = await authorizePlatformAdminRead(request, reply, {
        platformRoot: options.platformRoot,
        bootId: options.bootId,
        authEnabled: options.authEnabled,
        multiTenantHost: options.multiTenantHost,
        launcherClient: options.launcherClient,
        getRbac: options.getRbac,
      });
      if (!principal) {return;}
      return sendData(reply, await buildStatusPayload(false));
    });

    app.post("/api/v1/admin/platform/updates/check", async (request, reply) => {
      const principal = await authorizePlatformAdminRead(request, reply, {
        platformRoot: options.platformRoot,
        bootId: options.bootId,
        authEnabled: options.authEnabled,
        multiTenantHost: options.multiTenantHost,
        launcherClient: options.launcherClient,
        getRbac: options.getRbac,
      });
      if (!principal) {return;}
      return sendData(reply, await buildStatusPayload(true));
    });

    app.post<{ Body: Record<string, unknown> }>("/api/v1/admin/platform/updates/apply", async (request, reply) => {
      const principal = await authorizePlatformAdminMutation(
        request,
        reply,
        {
          platformRoot: options.platformRoot,
          bootId: options.bootId,
          authEnabled: options.authEnabled,
          multiTenantHost: options.multiTenantHost,
          launcherClient: options.launcherClient,
          getRbac: options.getRbac,
        },
        PERMISSIONS.PLATFORM_UPDATES_MANAGE,
      );
      if (!principal) {return;}

      const deploymentMode = await resolveDeploymentMode();
      if (deploymentMode !== "local-managed") {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope("KB_UPDATE_SELF_UPDATE_UNSUPPORTED", {
            message: `Self-update is not supported in "${deploymentMode}" deployment mode.`,
            hint:
              deploymentMode === "container"
                ? "Pull the target container images and recreate the stack using your deployment pipeline."
                : "Pull the latest source changes in your development checkout.",
          }),
        });
      }

      const body = isRecord(request.body) ? request.body : {};
      const targetVersion = typeof body.targetVersion === "string" ? body.targetVersion.trim() : "";
      const channel = typeof body.channel === "string" ? body.channel.trim() : "";
      const catalogDigest = typeof body.catalogDigest === "string" ? body.catalogDigest.trim() : "";
      const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : undefined;
      const pauseIncompatiblePlugins = Array.isArray(body.pauseIncompatiblePlugins)
        ? body.pauseIncompatiblePlugins.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : undefined;

      if (!targetVersion || !channel || !catalogDigest) {
        return sendEnvelope(reply, invalidBody("targetVersion", "targetVersion, channel, and catalogDigest are required"));
      }

      // Always revalidate the authoritative catalog before applying (never trust stale fallback cache).
      const currentStatus = await buildStatusPayload(true, true);
      if (currentStatus.lastError) {
        const isInventoryError = currentStatus.lastError.code === "KB_UPDATE_INCOMPATIBLE";
        return reply.code(isInventoryError ? 409 : 503).send({
          ok: false,
          error: createErrorEnvelope(isInventoryError ? "KB_UPDATE_INCOMPATIBLE" : "KB_UPDATE_DOWNLOAD_FAILED", {
            message: currentStatus.lastError.message,
            ...(currentStatus.lastError.hint ? { hint: currentStatus.lastError.hint } : {}),
          }),
        });
      }
      if (
        !currentStatus.availableUpdate
        || currentStatus.availableUpdate.targetVersion !== targetVersion
        || currentStatus.availableUpdate.channel !== channel
        || currentStatus.availableUpdate.catalogDigest !== catalogDigest
      ) {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope("KB_UPDATE_STALE_PLAN", {
            message: "The release catalog changed since this update was previewed.",
            hint: "Refresh Administration → Updates to review the latest catalog before applying.",
          }),
        });
      }

      if (currentStatus.preflight && currentStatus.preflight.blockingAdapters.length > 0) {
        const names = currentStatus.preflight.blockingAdapters.map((a) => `${a.name} (${a.reason})`).join("; ");
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope("KB_UPDATE_INCOMPATIBLE", {
            message: `Required adapter(s) are incompatible with ${targetVersion}: ${names}.`,
            hint: "Upgrade or switch the incompatible adapter provider before updating the platform.",
          }),
        });
      }

      // Coordinated Marketplace staging and runtime plugin quarantine are tracked
      // for a follow-up release. Hard-block affected upgrades fail-closed so no
      // extension is silently left incompatible or pretended to be paused.
      if (currentStatus.preflight && (currentStatus.preflight.pausablePlugins.length > 0 || currentStatus.preflight.autoUpdatable.length > 0)) {
        const affected = [
          ...currentStatus.preflight.autoUpdatable.map((p) => `${p.name} (requires ${p.toVersion})`),
          ...currentStatus.preflight.pausablePlugins.map((p) => `${p.name} (${p.reason})`),
        ].join("; ");
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope("KB_UPDATE_INCOMPATIBLE", {
            message: `Self-update to ${targetVersion} requires coordinated plugin updates or pausing, which are not yet supported: ${affected}.`,
            hint: "Update or disable affected plugins in Marketplace before updating the platform.",
          }),
        });
      }

      if (!options.launcherClient.applyUpdate) {
        return sendEnvelope(
          reply,
          createErrorEnvelope("KB_RESTART_UNAVAILABLE", {
            message: "The launcher control client does not support async update apply.",
            hint: `Run \`kb-create update --platform-version ${targetVersion}\` from CLI.`,
          }),
        );
      }

      const coordinatedPlugins = currentStatus.preflight?.autoUpdatable.map((p) => ({
        id: p.id,
        version: p.toVersion,
      }));
      const actorId = extractCallerActorId(principal);

      try {
        const result = await options.launcherClient.applyUpdate({
          targetVersion,
          channel,
          catalogDigest,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(coordinatedPlugins?.length ? { coordinatedPlugins } : {}),
          ...(pauseIncompatiblePlugins?.length ? { pauseIncompatiblePlugins } : {}),
          ...(actorId ? { requestedBy: actorId } : {}),
        });
        const op = result.operation;
        return reply.code(202).send({
          ok: true,
          data: {
            operationId: op.operationId,
            phase: op.phase,
            targetVersion: op.targetVersion,
            installedVersion: op.installedVersion ?? currentStatus.currentVersion,
            runningVersion: op.runningVersion ?? currentStatus.currentVersion,
            deduplicated: result.deduplicated,
          },
        });
      } catch (error) {
        if (error instanceof LauncherUnavailableError) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_RESTART_UNAVAILABLE", {
              message: error.message,
              ...(error.hint ? { hint: error.hint } : {}),
            }),
          );
        }
        if (error instanceof LauncherControlError) {
          if (error.status === 409) {
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope("KB_UPDATE_CONFLICT", {
                message: error.message,
                ...(error.hint ? { hint: error.hint } : {}),
              }),
            });
          }
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_UPDATE_APPLY_FAILED", {
              message: error.message,
              ...(error.hint ? { hint: error.hint } : {}),
            }),
          );
        }
        throw error;
      }
    });

    app.get<{ Params: { operationId: string } }>(
      "/api/v1/admin/platform/updates/operations/:operationId",
      async (request, reply) => {
        const principal = await authorizePlatformAdminRead(
          request,
          reply,
          {
            platformRoot: options.platformRoot,
            bootId: options.bootId,
            authEnabled: options.authEnabled,
            multiTenantHost: options.multiTenantHost,
            launcherClient: options.launcherClient,
            getRbac: options.getRbac,
          },
          true,
        );
        if (!principal) {return;}
        const operationId = request.params.operationId.trim();
        if (!operationId) {
          return sendEnvelope(reply, invalidBody("operationId", "is required"));
        }
        if (!options.launcherClient.getUpdateOperation) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              message: `Update operation "${operationId}" was not found.`,
            }),
          );
        }
        const operation = await options.launcherClient.getUpdateOperation(operationId);
        if (!operation) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              message: `Update operation "${operationId}" was not found.`,
            }),
          );
        }
        return sendData(reply, operation);
      },
    );
  };
}
