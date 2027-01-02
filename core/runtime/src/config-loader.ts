/**
 * @module @kb-labs/core-runtime/config-loader
 *
 * Shared platform config loader used by both the CLI bootstrap
 * (`@kb-labs/cli-bin`) and the canonical platform launcher.
 *
 * Responsibilities:
 *
 *  - Resolve `platformRoot` and `projectRoot` via `@kb-labs/core-workspace`.
 *    These are *two different logical roots* — see `resolveRoots` docs for
 *    the distinction.
 *
 *  - Load platform-owned config layers (precedence, low to high): plugin
 *    manifest defaults < generated platform config < platform user config <
 *    project store < project store overlays.
 *
 *  - Never consult the consumer repository for KB configuration files.
 *
 *  - Optionally load the `.env` file from `projectRoot`.
 *
 * This function deliberately does *not* call `initPlatform` — it only loads
 * and merges configuration. The caller is responsible for initializing the
 * platform with the result:
 *
 * ```ts
 * const { platformConfig, projectRoot } = await loadPlatformConfig({
 *   moduleUrl: import.meta.url,
 *   startDir: process.cwd(),
 * })
 * await initPlatform(platformConfig, projectRoot, uiProvider)
 * ```
 *
 * Keeping load and init separate makes the function trivially testable: we
 * can assert on the merged config without touching the global platform
 * singleton.
 */

import path from "node:path";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";

import {
  mergeWithFieldPolicy,
  loadGeneratedLayer,
  loadPlatformUserLayerFiles,
  loadPlatformLocalLayer,
  loadPlatformContainerLayer,
  loadOverlays,
  mergeOverlay,
  readProjectSettings,
  projectOverlaysPath,
  projectSettingsPath,
  PluginSettingsSchemaLoadError,
  JsoncSyntaxError,
  resolvePluginSettingsValidator,
  validateProductConfig,
  type Diagnostic,
  type FieldMergePolicy,
  interpolateConfig,
} from "@kb-labs/core-config";
import { createHealthContributor, openCatalog } from '@kb-labs/core-registry';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import { findRegisteredProjectRoot, resolveRoots, type RootsResolution } from "@kb-labs/core-workspace";
import { canonicalizeProjectPath, createProjectRegistry, ProjectRegistryError } from "@kb-labs/core-project-registry";
import { AdapterConfigError, AdapterProjectScopeError, PlatformConfigError, registerProcessSensitiveValues } from "@kb-labs/core-platform";

import { CONFIG_FIELD_SCOPE, type PlatformConfig } from "./config.js";
import { requireProjectContext } from "./project-context.js";
import { applyLocalNetworkOffset } from "./config-net-offset.js";
import { isWorkspaceDevelopmentMode } from "./platform-mode.js";
import { resolvePlatformVersion } from './platform-version.js';
import { PLATFORM_CONFIG_PRODUCT } from "./schema/platform-config-schema.js";
import type { PlatformContainer } from './container.js';

function collectDeclaredSecretValues(
  value: unknown,
  secretFields: ReadonlySet<string>,
  parentField?: string,
  output: string[] = [],
): string[] {
  if (typeof value === 'string') {
    if (parentField && secretFields.has(parentField)) {output.push(value);}
    return output;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {collectDeclaredSecretValues(entry, secretFields, parentField, output);}
    return output;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, nested] of Object.entries(value)) {
      collectDeclaredSecretValues(nested, secretFields, key, output);
    }
  }
  return output;
}

export interface LoadPlatformConfigOptions {
  /** Load platform configuration without resolving a current project. */
  projectScope?: 'required' | 'platform';
  /**
   * `import.meta.url` of the calling entrypoint (CLI bin or service entry).
   * Used to locate the installed `node_modules/@kb-labs/*` tree reliably in
   * installed mode. Optional — if omitted, falls back to marker walk-up from
   * `startDir`.
   */
  moduleUrl?: string;
  /**
   * Starting directory for project-root discovery. Defaults to
   * `process.cwd()`.
   */
  startDir?: string;
  /**
   * Environment variables map. Defaults to `process.env`.
   */
  env?: NodeJS.ProcessEnv;
  /** Registry-selected project identity, supplied by the platform launcher. */
  projectId?: string;
  /**
   * When `true` (default), loads `<projectRoot>/.env` into `process.env`
   * before reading config. Does not override variables already set.
   */
  loadEnvFile?: boolean;
  /** Execution health is provided by a host after its runtime has initialized. */
  executionHealth?: () => Promise<Awaited<ReturnType<PlatformContainer['executionBackend']['health']>>>;
  catalog?: IEntityRegistry;
  persistCatalogSnapshot?: boolean;
}

interface LoadPlatformConfigResultBase {
  /** Resolved catalog opened for this process scope and reused by initialization. */
  catalog: IEntityRegistry;
  /**
   * Effective `platform` configuration: project config deep-merged on top of
   * platform defaults. Always defined — an empty object when neither layer
   * provides anything.
   */
  platformConfig: PlatformConfig;
  /**
   * Raw contents of the platform config file, if one was found.
   */
  rawConfig?: Record<string, unknown>;
  /**
   * Raw contents of the *platform* config file, if one was found and it is a
   * distinct file from the project config (split-root install). In
   * `sameLocation` mode this is the same object as `rawConfig` (one physical
   * file plays both roles). Top-level fields here that aren't part of
   * `PlatformConfig` (e.g. product sections like `services`) have no
   * `CONFIG_FIELD_SCOPE` policy and are never merged into `platformConfig` —
   * this is the only way callers (e.g. `kb config show`) can see
   * platform-owned product config that the project layer doesn't override.
   */
  rawPlatformConfig?: Record<string, unknown>;
  /**
   * Effective full config with project settings and platform-owned overlays.
   * This is
   * what product config (`useConfig()` → getConfig) should read so scenario
   * overlays reach plugin config sections, not just the platform slice.
   */
  effectiveConfig?: Record<string, unknown>;
  /** Manifest settings defaults in plugin config namespace. */
  pluginSettingsDefaults?: Array<{
    pluginId: string;
    configSection: string;
    manifestPath: string;
    data: Record<string, unknown>;
  }>;
  /** `true` when `KB_PLATFORM_ADAPTERS=builtin` bypassed configured/workspace adapters. */
  readonly builtinAdapters?: boolean;
  /** Resolved platform root (where `node_modules/@kb-labs/*` lives). */
  platformRoot: string;
  /** `true` when both roots resolve to the same directory (dev mode). */
  sameLocation: boolean;
  /** Diagnostics about how each config layer was loaded. */
  sources: {
    /** Absolute path to platform defaults file, if one was loaded. */
    platformDefaults?: string;
    /** Absolute paths of machine-local platform config files (`.kb/kb.config.local.*`), in merge order. */
    local?: string[];
    /** Absolute path to project config file, if one was loaded. */
    projectConfig?: string;
    /**
     * Absolute paths of installer-generated config files (`.kb/generated/`)
     * applied as the lowest-precedence layer, in merge order. Omitted when
     * the install has none.
     */
    generated?: string[];
    /** How each root was resolved. */
    roots: RootsResolution["sources"];
    /** Per-top-level-field provenance after policy merge. */
    fields?: Record<string, "platform" | "project" | "both">;
    /** Top-level fields where the project layer was rejected as platform-only. */
    ignoredProjectFields?: string[];
    /**
     * Absolute paths of overlay files applied on top of the merged config, in
     * the order they were merged (lexicographic by file name). Empty/omitted
     * when the platform-owned project overlay directory is absent.
     */
    overlays?: string[];
    /** Non-error diagnostics from overlay loading. Error diagnostics reject the load. */
    overlayDiagnostics?: Diagnostic[];
  };
}

export type LoadPlatformConfigResult = LoadPlatformConfigResultBase & (
  | { projectScope: 'required'; projectRoot: string }
  | { projectScope: 'platform'; projectRoot?: string }
);

// ──────────────────────────────────────────────────────────────────────────
// Internals
// ──────────────────────────────────────────────────────────────────────────

const MAX_DOTENV_BYTES = 256 * 1024;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const BLOCKED_DOTENV_PREFIXES = [
  "NODE_",
  "LD_",
  "DYLD_",
  "GIT_",
  "NPM_CONFIG_",
  "PNPM_",
  "SSL_",
  "CURL_",
] as const;

const BLOCKED_DOTENV_EXACT = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "PROMPT_COMMAND",
  "IFS",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "PERL5LIB",
  "PERL5OPT",
  "RUBYLIB",
  "RUBYOPT",
  "JAVA_TOOL_OPTIONS",
  "OPENSSL_CONF",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "FTP_PROXY",
  "SOCKS_PROXY",
  "GLOBAL_AGENT_HTTP_PROXY",
  "XDG_CONFIG_HOME",
  "KB_SECURED_MODE",
  "KB_PLATFORM_ADAPTERS",
  "KB_HOME",
  "KB_PLATFORM_ROOT",
  "KB_PROJECT_ROOT",
  "KB_GATEWAY_URL",
  "KB_API_TOKEN",
  "KB_AUTH_SECRET",
  "KB_RUNTIME_TOKEN",
  "KB_PROJECT_RUNTIME_TOKEN",
  "KB_STATE_DAEMON_SECRET",
  "KB_HOST_CONTROL_TOKEN",
  "KB_REGISTRY_SIGNING_KEY",
  "KB_PLATFORM_SOCKET_TOKEN",
  "KB_RAW_CONFIG_JSON",
  "GATEWAY_INTERNAL_SECRET",
  "GATEWAY_JWT_SECRET",
  "GATEWAY_BOOTSTRAP_ADMIN_PASSWORD",
  "SOPS_AGE_KEY",
  "SOPS_AGE_KEY_FILE",
]);

function isBlockedDotenvKey(key: string): boolean {
  if (!ENV_KEY_PATTERN.test(key)) {
    return true;
  }
  const upper = key.toUpperCase();
  if (BLOCKED_DOTENV_EXACT.has(upper) || upper.endsWith("_INTERNAL_SECRET")) {
    return true;
  }
  return BLOCKED_DOTENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function readRegularDotenvFile(envPath: string): string | undefined {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(envPath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_DOTENV_BYTES) {
      return undefined;
    }
    const maxRead = MAX_DOTENV_BYTES + 1;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (totalBytes < maxRead) {
      const buf = Buffer.allocUnsafe(Math.min(16 * 1024, maxRead - totalBytes));
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > MAX_DOTENV_BYTES) {
        return undefined;
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, totalBytes).toString("utf-8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function loadEnvFromDirectory(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const envPath = path.join(dir, ".env");
  const content = readRegularDotenvFile(envPath);
  if (content === undefined) {
    return;
  }
  try {
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const eq = trimmed.indexOf("=");
      if (eq === -1) {
        continue;
      }
      const key = trimmed.substring(0, eq).trim();
      const val = trimmed
        .substring(eq + 1)
        .trim()
        .replace(/^["'](.*?)["']$/, "$1")
        .replace(/^`(.*?)`$/, "$1");
      if (key && !isBlockedDotenvKey(key) && !(key in env)) {
        // process.env remains the process-wide compatibility target. Populate
        // a custom map as well for isolated hosts and tests.
        const effectiveValue = process.env[key] ?? val;
        env[key] = effectiveValue;
        if (!(key in process.env)) {
          process.env[key] = effectiveValue;
        }
      }
    }
  } catch {
    // Silently ignore — not critical for service operation.
  }
}

/**
 * Populate environment values derived by the platform itself.
 *
 * Services, CLI hosts and compatibility launchers must share the same socket
 * namespace derivation.
 */
export function ensurePlatformEnvironment(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.KB_SOCKET_HASH) {
    return;
  }

  const hashRoot = env.KB_PROJECT_ROOT ?? projectRoot;
  env.KB_SOCKET_HASH = createHash("md5")
    .update(path.resolve(hashRoot))
    .digest("hex")
    .slice(0, 8);
}

/**
 * Project a raw config object onto the `PlatformConfig` view: normalise the
 * `platform` string shorthand and fold top-level `adapterOptions` in.
 */
function toPlatformSection(
  data: Record<string, unknown> & {
    platform?: PlatformConfig | string;
    adapterOptions?: Partial<Record<string, unknown>>;
  },
): PlatformConfig | undefined {
  // Normalise the shorthand form produced by `kb-create` (installed mode),
  // where the top-level `platform` is a bare string pointing at the platform
  // directory instead of the structured `{ dir, adapters, ... }` object used
  // by the dev-mode monorepo. Treat the string as `{ dir: "…" }` so the
  // loader can parse the platform section consistently.
  const rawPlatform = data.platform;
  const normalizedPlatform: PlatformConfig | undefined =
    typeof rawPlatform === "string"
      ? { platform: { dir: rawPlatform } }
      : rawPlatform;

  // Merge top-level adapterOptions into the platform section so initPlatform
  // receives adapter credentials (e.g. llm.kbClientId) alongside adapter bindings.
  const platformSection: PlatformConfig | undefined = normalizedPlatform
    ? { ...normalizedPlatform }
    : data.adapterOptions
      ? { adapters: {}, adapterOptions: data.adapterOptions }
      : undefined;

  if (platformSection && data.adapterOptions !== undefined) {
    platformSection.adapterOptions = {
      ...platformSection.adapterOptions,
      ...data.adapterOptions,
    };
  }

  return platformSection;
}

function throwConfigDiagnostic(
  diagnostic: { code: string; message: string; detail?: unknown; path?: string },
  fallbackPath: string,
): never {
  const reason = diagnostic.code.includes('PARSE')
    ? 'parse'
    : diagnostic.code.includes('READ')
      ? 'read'
      : 'invalid';
  const detail = typeof diagnostic.detail === 'string' ? diagnostic.detail : diagnostic.message;
  throw new PlatformConfigError(diagnostic.path ?? fallbackPath, reason, detail);
}

function throwFirstConfigError(
  diagnostics: readonly { level?: string; code: string; message: string; detail?: unknown; path?: string }[],
  fallbackPath: string,
): void {
  const diagnostic = diagnostics.find((entry) => entry.level === 'error');
  if (diagnostic) {
    throwConfigDiagnostic(diagnostic, fallbackPath);
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Public API
// ──────────────────────────────────────────────────────────────────────────

async function loadPluginSettingsDefaults(
  catalog: IEntityRegistry,
): Promise<NonNullable<LoadPlatformConfigResult['pluginSettingsDefaults']>> {
  const discovery = catalog.discovery();
  const packages = new Map(discovery.plugins.map((plugin) => [plugin.id, plugin]));
  const defaults: NonNullable<LoadPlatformConfigResult['pluginSettingsDefaults']> = [];

  for (const [pluginId, manifest] of discovery.manifests) {
    if (!manifest.configSection || !manifest.settings) {continue;}
    const plugin = packages.get(pluginId);
    if (!plugin) {
      throw new PluginSettingsSchemaLoadError(
        `Plugin "${pluginId}" settings schema has no discovered package location.`,
        undefined,
        pluginId,
      );
    }
    const validator = await resolvePluginSettingsValidator(manifest.settings.schema, plugin.packageRoot, pluginId);
    const hasDefaults = manifest.settings.defaults !== undefined;
    const data = manifest.settings.defaults ?? {};
    if (hasDefaults) {
      const validation = await validator.validate(data);
      if (!validation.valid) {
        throw new PluginSettingsSchemaLoadError(
          `Plugin "${pluginId}" declares invalid settings defaults: ${validation.cause}`,
          validation.cause,
          pluginId,
        );
      }
      defaults.push({
        pluginId,
        configSection: manifest.configSection,
        manifestPath: plugin.manifestPath,
        data,
      });
    }
  }
  return defaults;
}

/**
 * Load and merge platform configuration, returning the effective config plus
 * diagnostics about how it was resolved.
 *
 * Resolution flow:
 *   1. Resolve `platformRoot` and `projectRoot` via
 *      `@kb-labs/core-workspace/resolveRoots`.
 *   2. If `loadEnvFile !== false`, load `<projectRoot>/.env`.
 *   3. Read the platform config from `<platformRoot>`.
 *   4. Read project settings and overlays from `$KB_HOME/state/<projectId>`.
 *      The consumer repository is not a configuration source.
 *   5. Effective settings merge objects recursively and let higher layers replace arrays.
 *
 * Missing config layers are valid and contribute no overrides. A present but
 * unreadable, malformed, or invalid file throws `PlatformConfigError`; callers
 * must render that failure instead of starting with a different config.
 */
export function loadPlatformConfig(
  options: LoadPlatformConfigOptions & { projectScope: 'platform' },
): Promise<LoadPlatformConfigResultBase & { projectScope: 'platform'; projectRoot?: string }>;
export function loadPlatformConfig(
  options?: LoadPlatformConfigOptions & { projectScope?: 'required' },
): Promise<LoadPlatformConfigResultBase & { projectScope: 'required'; projectRoot: string }>;
export function loadPlatformConfig(
  options: LoadPlatformConfigOptions,
): Promise<LoadPlatformConfigResult>;
export async function loadPlatformConfig(
  options: LoadPlatformConfigOptions = {},
): Promise<LoadPlatformConfigResult> {
  const {
    moduleUrl,
    startDir = process.cwd(),
    env = process.env,
    loadEnvFile: shouldLoadEnv = true,
    projectScope = 'required',
  } = options;

  const rawAdaptersMode = env.KB_PLATFORM_ADAPTERS?.trim();
  if (rawAdaptersMode && rawAdaptersMode !== 'configured' && rawAdaptersMode !== 'builtin') {
    throw new AdapterConfigError(
      'KB_PLATFORM_ADAPTERS',
      `expected "configured" or "builtin", got "${rawAdaptersMode}"`,
      'Set KB_PLATFORM_ADAPTERS to "configured" or "builtin", or unset it.',
    );
  }
  const builtinAdapters = rawAdaptersMode === 'builtin';

  if (projectScope === 'required' && options.projectId) {
    const registry = createProjectRegistry({ env });
    const registered = await registry.get(options.projectId);
    const requestedPath = await canonicalizeProjectPath(startDir);
    const resolvedProjectRoot = await findRegisteredProjectRoot(startDir, env);
    if (registered.project.path !== resolvedProjectRoot) {
      throw new ProjectRegistryError(
        { code: 'KB_PROJECT_RUNTIME_IDENTITY_MISMATCH', details: { projectId: options.projectId } },
        `Runtime project ${options.projectId} was started for "${requestedPath}" but the registry maps it to "${registered.project.path}".`,
      );
    }
  }

  const roots = await resolveRoots({
    moduleUrl,
    startDir,
    env,
    projectScope,
  });
  const configRoot = projectScope === 'platform'
    ? roots.platformRoot
    : requireProjectContext(roots.projectRoot, startDir);
  const projectId = options.projectScope === 'platform' ? undefined : options.projectId ?? env.KB_PROJECT_ID;

  if (shouldLoadEnv) {
    if (projectScope === 'required') {
      // Precedence is process env > project .env > platform .env. The loader
      // never overwrites existing keys, so the higher-priority project layer
      // must be loaded first.
      loadEnvFromDirectory(configRoot, env);
    }
    if (projectScope === 'platform' || path.resolve(roots.platformRoot) !== path.resolve(configRoot)) {
      loadEnvFromDirectory(roots.platformRoot, env);
    }
  }

  // Derived platform environment belongs to the shared config/bootstrap path,
  // not individual service launchers. It must exist before interpolation.
  ensurePlatformEnvironment(configRoot, env);

  // Project settings are platform-owned. Only platform-root config files are
  // read here; repository `.kb/kb.config.*` files are intentionally ignored.
  const projectConfigLayer = await loadPlatformUserLayerFiles(roots.platformRoot);
  throwFirstConfigError(projectConfigLayer.diagnostics, roots.platformRoot);
  const projectConfigPath = projectConfigLayer.paths.at(-1);
  const projectConfigData = projectConfigLayer.paths.length > 0
    ? {
        platformSection: toPlatformSection(projectConfigLayer.data as Record<string, unknown> & {
          platform?: PlatformConfig | string;
          adapterOptions?: Partial<Record<string, unknown>>;
        }),
        rawConfig: projectConfigLayer.data,
      }
    : undefined;
  let projectPlatformConfig = projectConfigData?.platformSection;
  const rawProjectConfig = projectConfigData?.rawConfig;
  let projectConfigSource = projectConfigPath;

  // The launcher (or its explicit environment override) owns the platform
  // root. A config value can influence platform configuration, not redirect
  // the root used to load that configuration.

  // Read every candidate using the same order as the raw effective-config
  // loader, then fold each source file exactly once in precedence order.
  const platformUserLayer = await loadPlatformUserLayerFiles(roots.platformRoot);
  const platformLocalLayer = await loadPlatformLocalLayer(roots.platformRoot);
  const containerLayer = await loadPlatformContainerLayer(roots.platformRoot);
  const generatedLayer = await loadGeneratedLayer([roots.platformRoot]);
  throwFirstConfigError(platformUserLayer.diagnostics, roots.platformRoot);
  throwFirstConfigError(platformLocalLayer.diagnostics, roots.platformRoot);
  throwFirstConfigError(containerLayer.diagnostics, roots.platformRoot);
  throwFirstConfigError(generatedLayer.diagnostics, roots.platformRoot);

  const samePath = projectConfigLayer.paths.some((projectPath) =>
    platformUserLayer.paths.some((platformPath) => path.resolve(platformPath) === path.resolve(projectPath)));

  if (!samePath && (
      projectConfigData?.rawConfig?.adapters !== undefined ||
      projectConfigData?.rawConfig?.adapterOptions !== undefined ||
      projectPlatformConfig?.adapters !== undefined ||
      projectPlatformConfig?.adapterOptions !== undefined
  )) {
    throw new AdapterProjectScopeError();
  }

  if (samePath && projectConfigData) {
    // A development workspace config is platform-owned. Its raw representation
    // is still folded with generated and container files below.
    projectConfigSource = undefined;
    projectPlatformConfig = undefined;
  }

  const rawPlatformConfig = platformUserLayer.paths.length > 0 ? platformUserLayer.data : undefined;
  const platformSourceFiles = [
    ...generatedLayer.files,
    ...platformUserLayer.files,
    ...platformLocalLayer.files,
    ...containerLayer.files,
  ];
  let platformDefaults: PlatformConfig | undefined;
  for (const file of platformSourceFiles) {
    const projected = toPlatformSection(file.data as Record<string, unknown> & {
      platform?: PlatformConfig | string;
      adapterOptions?: Partial<Record<string, unknown>>;
    });
    if (projected) {
      platformDefaults = mergeOverlay(platformDefaults ?? {}, projected);
    }
  }
  const platformDefaultsSource = platformSourceFiles.at(-1)?.path;

  // Policy-aware merge: platform-only fields reject project overrides;
  // mergeable fields deep-merge with project winning.
  const mergeResult = mergeWithFieldPolicy<PlatformConfig>(
    platformDefaults,
    projectPlatformConfig,
    CONFIG_FIELD_SCOPE as Partial<
      Record<keyof PlatformConfig, FieldMergePolicy>
    >,
  );

  // Ensure `adapters` is always defined so callers can destructure safely.
  let merged: PlatformConfig = {
    adapters: {},
    ...mergeResult.value,
  };

  // Apply project store overlays as the final, highest-priority layer.
  // Overlay semantics differ from the platform↔project merge: arrays replace
  // by default, with opt-in append via the `kb:merge` directive.
  const overlaysPath = projectId ? projectOverlaysPath({ projectId, env }) : undefined;
  const overlayResult = overlaysPath
    ? await loadOverlays(overlaysPath)
    : { overlays: [], diagnostics: [] };
  if (overlaysPath) {
    throwFirstConfigError(overlayResult.diagnostics, overlaysPath);
  }
  let projectSettings: Record<string, unknown> = {};
  if (projectId) {
    const settingsPath = projectSettingsPath({ projectId, env });
    try {
      projectSettings = await readProjectSettings({ projectId, env });
    } catch (error) {
      if (error instanceof PlatformConfigError) {throw error;}
      const detail = error instanceof Error ? error.message : String(error);
      const reason = error instanceof JsoncSyntaxError
        ? 'parse'
        : error !== null && typeof error === 'object' && 'code' in error
          ? 'read'
          : 'invalid';
      throw new PlatformConfigError(settingsPath, reason, detail);
    }
  }
  const projectPlatformSettings = projectSettings.platform;
  if (projectSettings.adapters !== undefined || projectSettings.adapterOptions !== undefined ||
      (projectPlatformSettings !== null && typeof projectPlatformSettings === 'object' && !Array.isArray(projectPlatformSettings) &&
        ((projectPlatformSettings as Record<string, unknown>).adapters !== undefined ||
          (projectPlatformSettings as Record<string, unknown>).adapterOptions !== undefined))) {
    throw new AdapterProjectScopeError();
  }
  if (overlayResult.overlays.some(overlay =>
    overlay.data.adapters !== undefined || overlay.data.adapterOptions !== undefined)) {
    throw new AdapterProjectScopeError();
  }
  const appliedOverlays: string[] = [];
  for (const overlay of overlayResult.overlays) {
    merged = mergeOverlay(merged, overlay.data);
    appliedOverlays.push(overlay.path);
  }

  const workspaceDevelopment = isWorkspaceDevelopmentMode({
    sameLocation: roots.sameLocation,
    rawConfig: rawProjectConfig,
    rawPlatformConfig,
  });
  const catalog = options.catalog ?? await openCatalog({
    platformRoot: roots.platformRoot,
    projectRoot: projectScope === 'platform' ? roots.platformRoot : configRoot,
  }, {
    resolvePlatformVersion: () => resolvePlatformVersion(roots.platformRoot, {
      sameLocation: roots.sameLocation,
      rawConfig: rawProjectConfig,
      rawPlatformConfig,
    }),
    ...(options.persistCatalogSnapshot !== undefined ? { persistSnapshot: options.persistCatalogSnapshot } : {}),
    ...(options.executionHealth ? {
      healthContributors: [createHealthContributor('execution', options.executionHealth)],
    } : {}),
    ...(workspaceDevelopment && !builtinAdapters ? { workspaceAdapters: {
      development: true,
      workspaceRoot: roots.platformRoot,
      configuredPackages: [],
      discoverAll: true,
    } } : {}),
  });
  const pluginSettingsDefaults = await loadPluginSettingsDefaults(catalog);
  const defaultsData: Record<string, unknown> = {
    plugins: Object.fromEntries(pluginSettingsDefaults.map(({ configSection, data }) => [configSection, data])),
  };
  // Effective full config applies defaults, generated config, the selected
  // base config, then the delivery overlay, project settings, and scenario
  // overlays. Keep the delivery layer independent of root layout.
  let effectiveConfig = defaultsData;
  for (const file of [
    ...generatedLayer.files,
    ...platformUserLayer.files,
    ...platformLocalLayer.files,
    ...containerLayer.files,
  ]) {
    effectiveConfig = mergeOverlay(effectiveConfig, file.data);
  }
  if (projectId) {
    effectiveConfig = mergeOverlay(effectiveConfig, projectSettings);
  }
  for (const overlay of overlayResult.overlays) {
    effectiveConfig = mergeOverlay(effectiveConfig, overlay.data);
  }

  // Validate the post-overlay structure. Catches gross breakage (overlay sets
  // `adapters: "string"`) early, before the platform tries to use the config.
  // The schema is intentionally permissive on sub-properties — it only guards
  // the top-level shape.
  const validation = validateProductConfig(PLATFORM_CONFIG_PRODUCT, merged);
  if (!validation.ok) {
    const detail =
      validation.errors
        ?.map((e) => `${e.instancePath || "/"}: ${e.message ?? "invalid"}`)
        .join("; ") ?? "unknown validation error";
    const invalidPath = appliedOverlays.at(-1) ?? projectConfigSource ?? platformDefaultsSource ?? roots.platformRoot;
    throw new PlatformConfigError(
      invalidPath,
      'invalid',
      `Platform config is invalid after applying overlays (${appliedOverlays.length} overlay(s)): ${detail}`,
    );
  }

  // Resolve ${ENV_VAR} placeholders in string values (e.g. baseURL, urls, secrets
  // that live in env vars rather than config files). Non-strict outside
  // production so a missing var leaves the placeholder intact and fails
  // lazily at use-site rather than blocking bootstrap for unrelated adapters.
  // Strict in production: a cloud deployment with a missing secret must crash
  // at boot, not serve traffic with an unresolved `${VAR}` baked into config
  // (see docs/adr/0037-containers-are-canonical-cloud-delivery.md).
  const strictInterpolation = env.NODE_ENV === "production";
  const effective = applyLocalNetworkOffset(
    interpolateConfig(merged, strictInterpolation, env),
    env,
  );
  if (builtinAdapters) {
    effective.adapters = {};
    effective.adapterOptions = {};
  }
  const adapterManifests = catalog.adapters();
  const secretValues: string[] = [];
  for (const [slot, binding] of Object.entries(effective.adapters ?? {})) {
    const packageNames = Array.isArray(binding) ? binding : typeof binding === 'string' ? [binding] : [];
    for (const packageName of packageNames) {
      const adapter = [...adapterManifests.values()].find((entry) =>
        entry.id === packageName || (entry.manifest.kind === 'adapter' && entry.manifest.manifest.id === packageName),
      );
      if (!adapter || adapter.manifest.kind !== 'adapter') {continue;}
      const secretFields = new Set(
        Object.entries(adapter.manifest.manifest.configSchema ?? {})
          .filter(([, schema]) => schema.secret === true)
          .map(([field]) => field),
      );
      if (secretFields.size > 0) {
        const options = effective.adapterOptions?.[slot as keyof NonNullable<PlatformConfig['adapterOptions']>];
        secretValues.push(...collectDeclaredSecretValues(options, secretFields));
      }
    }
  }
  registerProcessSensitiveValues(secretValues);

  const workspaceRootIsConfigRoot = samePath && isWorkspaceDevelopmentMode({
    sameLocation: roots.sameLocation,
    rawConfig: rawProjectConfig,
    rawPlatformConfig,
  });
  const resolvedProjectRoot = roots.projectRoot ?? (workspaceRootIsConfigRoot ? roots.platformRoot : undefined);
  const sameLocation = roots.sameLocation || (workspaceRootIsConfigRoot && resolvedProjectRoot === roots.platformRoot);
  const result: LoadPlatformConfigResultBase = {
    catalog,
    platformConfig: effective,
    rawConfig: rawProjectConfig,
    rawPlatformConfig,
    effectiveConfig,
    pluginSettingsDefaults,
    platformRoot: roots.platformRoot,
    sameLocation,
    ...(builtinAdapters ? { builtinAdapters: true } : {}),
    sources: {
      platformDefaults: platformDefaultsSource,
      local:
        platformLocalLayer.paths.length > 0
          ? platformLocalLayer.paths
          : undefined,
      projectConfig: projectConfigSource,
      generated:
        generatedLayer.files.length > 0
          ? generatedLayer.files.map((file) => file.path)
          : undefined,
      roots: roots.sources,
      fields: mergeResult.sources,
      ignoredProjectFields:
        mergeResult.ignoredProjectFields.length > 0
          ? mergeResult.ignoredProjectFields
          : undefined,
      overlays: appliedOverlays.length > 0 ? appliedOverlays : undefined,
      overlayDiagnostics:
        overlayResult.diagnostics.length > 0
          ? overlayResult.diagnostics
          : undefined,
    },
  };
  if (projectScope === 'platform') {
    return { ...result, projectScope, projectRoot: resolvedProjectRoot };
  }
  return { ...result, projectScope, projectRoot: configRoot };
}
