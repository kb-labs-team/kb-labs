/** Platform-owned project & user plugin settings store (ADR-0052, ADR-0064). */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveKbHome, projectSettingsFilePath, projectOverlaysDirPath } from '@kb-labs/core-platform';

import { loadEffectiveConfig } from './api/effective-config.js';
import {
  buildProvenance,
  type ConfigLayerFile,
  type ConfigLayerName,
  type ValueProvenance,
} from './user-config/layers.js';
import { ConfigWriteError, patchUserConfigDocument, revisionOf } from './user-config/write-user-config.js';
import { parseJsonc, setUserConfigValue } from './user-config/index.js';
import { PluginSettingsSchemaLoadError, resolvePluginSettingsValidator } from './plugin-settings-schema.js';

export interface ProjectSettingsStoreOptions {
  projectId: string;
  /** KB_HOME override; defaults to `$KB_HOME` or `~/.kb`. */
  root?: string;
  env?: NodeJS.ProcessEnv;
}

export interface UserSettingsStoreOptions extends ProjectSettingsStoreOptions {
  userId: string;
  tenantId?: string;
}

export function projectSettingsPath(options: ProjectSettingsStoreOptions): string {
  const home = options.root ?? resolveKbHome(options.env);
  return projectSettingsFilePath(home, options.projectId);
}

export function projectOverlaysPath(options: ProjectSettingsStoreOptions): string {
  const home = options.root ?? resolveKbHome(options.env);
  return projectOverlaysDirPath(home, options.projectId);
}

/** Deterministic, traversal-safe key for a user settings directory inside a project. */
export function safeUserSettingsKey(userId: string, tenantId?: string): string {
  const scoped = tenantId ? `${tenantId}\u0000${userId}` : userId;
  const hash = createHash('sha256').update(scoped).digest('hex').slice(0, 24);
  const slug = userId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return slug ? `${slug}-${hash}` : `user-${hash}`;
}

/** Platform-owned durable file path for project-scoped user plugin preferences (ADR-0064). */
export function userSettingsPath(options: UserSettingsStoreOptions): string {
  const home = options.root ?? resolveKbHome(options.env);
  const projectFile = projectSettingsFilePath(home, options.projectId);
  return path.join(path.dirname(projectFile), 'users', safeUserSettingsKey(options.userId, options.tenantId), 'config.jsonc');
}

async function readJsoncObjectIfExists(filePath: string, label: string): Promise<{ text: string; data: Record<string, unknown>; exists: boolean }> {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { text: '', data: {}, exists: false };
    }
    throw error;
  }
  if (text.trim() === '') {
    return { text, data: {}, exists: true };
  }
  const value = parseJsonc(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} ${filePath} must contain a JSON object`);
  }
  return { text, data: value as Record<string, unknown>, exists: true };
}

/** Read a project's plugin settings without consulting the project repository. */
export async function readProjectSettings(
  options: ProjectSettingsStoreOptions,
): Promise<Record<string, unknown>> {
  const filePath = projectSettingsPath(options);
  return (await readJsoncObjectIfExists(filePath, 'Project settings file')).data;
}

/** Read a user's personal plugin preferences for one registered project (ADR-0064). */
export async function readUserPluginSettings(
  options: UserSettingsStoreOptions,
): Promise<Record<string, unknown>> {
  const filePath = userSettingsPath(options);
  return (await readJsoncObjectIfExists(filePath, 'User settings file')).data;
}

function parseRelativeSettingPath(rawPath: string): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new ConfigWriteError('KB_CONFIG_INVALID', 'Setting path must not be empty.', { path: rawPath });
  }
  const segments = trimmed.split('.');
  if (segments.some((segment) => !segment || segment === '__proto__' || segment === 'constructor' || segment === 'prototype')) {
    throw new ConfigWriteError('KB_CONFIG_INVALID', `Invalid setting path "${rawPath}".`, { path: rawPath });
  }
  return segments;
}

function isScalarSettingValue(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/**
 * Enforce deny-by-default `settings.userOverridable` allowlist (ADR-0064 §3).
 * Only exact scalar dotted paths listed in `allowlist` may be written or reset at user scope.
 */
export function validateUserOverridablePaths(
  entries: { set?: Readonly<Record<string, unknown>>; unset?: readonly string[] },
  allowlist: readonly string[] | undefined,
): void {
  const allowed = new Set(
    (allowlist ?? []).filter((entry) => typeof entry === 'string' && entry.length > 0 && !entry.includes('*')),
  );
  const checkPath = (rawPath: string, value?: unknown, isSet = false): void => {
    parseRelativeSettingPath(rawPath);
    if (rawPath.includes('*') || !allowed.has(rawPath)) {
      throw new ConfigWriteError(
        'KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN',
        `Plugin setting ${rawPath} cannot be overridden at user scope.`,
        { path: rawPath },
      );
    }
    if (isSet && !isScalarSettingValue(value)) {
      throw new ConfigWriteError(
        'KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN',
        `Plugin setting ${rawPath} must be a scalar value at user scope.`,
        { path: rawPath },
      );
    }
  };
  for (const rawPath of entries.unset ?? []) {
    checkPath(rawPath);
  }
  for (const [rawPath, value] of Object.entries(entries.set ?? {})) {
    checkPath(rawPath, value, true);
  }
}

/** Filter a user plugin settings object down to only allowlisted `userOverridable` scalar paths. */
export function pickUserOverridableSettings(
  userPluginSettings: unknown,
  allowlist: readonly string[] | undefined,
): Record<string, unknown> {
  if (!isRecord(userPluginSettings) || !allowlist?.length) {
    return {};
  }
  const result: Record<string, unknown> = {};
  for (const rawPath of allowlist) {
    if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('*')) {
      continue;
    }
    const segments = rawPath.split('.');
    if (segments.some((segment) => !segment || segment === '__proto__' || segment === 'constructor' || segment === 'prototype')) {
      continue;
    }
    let cursor: unknown = userPluginSettings;
    let found = true;
    for (const segment of segments) {
      if (!isRecord(cursor) || !Object.prototype.hasOwnProperty.call(cursor, segment)) {
        found = false;
        break;
      }
      cursor = cursor[segment];
    }
    if (!found || !isScalarSettingValue(cursor)) {
      continue;
    }
    let target: Record<string, unknown> = result;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      const existing = target[seg];
      if (!isRecord(existing)) {
        target[seg] = {};
      }
      target = target[seg] as Record<string, unknown>;
    }
    target[segments[segments.length - 1]!] = cursor;
  }
  return result;
}

/** Atomically update a value in a project's platform-owned JSONC settings file. */
export async function writeProjectSetting(
  options: ProjectSettingsStoreOptions & {
    path: readonly string[];
    value: unknown;
    dryRun?: boolean;
    /** JSON Schema for the plugin's complete settings object, if declared. */
    settingsSchema?: unknown;
    settingsPackageRoot?: string;
    /** Plugin defaults and platform values under the same configSection. */
    baseSettings?: Record<string, unknown>;
  },
): Promise<{ filePath: string; previousValue: unknown; changed: boolean; created: boolean; dryRun: boolean }> {
  const filePath = projectSettingsPath(options);
  const pluginId = options.path[1];
  let validator: Awaited<ReturnType<typeof resolvePluginSettingsValidator>> | undefined;
  if (pluginId) {
    if (!options.settingsSchema) {
      throw new PluginSettingsSchemaLoadError(`Plugin "${pluginId}" has no declared settings schema.`, undefined, pluginId);
    }
    if (!options.settingsPackageRoot && isSchemaReference(options.settingsSchema)) {
      throw new PluginSettingsSchemaLoadError(`Plugin "${pluginId}" settings schema requires its package location.`, undefined, pluginId);
    }
    validator = await resolvePluginSettingsValidator(
      options.settingsSchema,
      options.settingsPackageRoot ?? process.cwd(),
      pluginId,
    );
  }
  const result = await setUserConfigValue({
    filePath,
    path: options.path,
    value: options.value,
    dryRun: options.dryRun,
    validate: validator && pluginId
      ? async (nextDocument) => {
          const nextPlugins = isRecord(nextDocument.plugins) ? nextDocument.plugins : {};
          const nextPluginSettings = isRecord(nextPlugins[pluginId]) ? nextPlugins[pluginId] : {};
          const validation = await validator.validate(mergeSettings(options.baseSettings ?? {}, nextPluginSettings));
          if (!validation.valid) {
            const settingPath = options.path.join('.');
            throw new ConfigWriteError('KB_PLUGIN_SETTINGS_INVALID', `${settingPath}: ${validation.cause}`, {
              path: settingPath,
            }, { cause: validation.cause });
          }
          return [];
        }
      : undefined,
  });
  return {
    filePath: result.filePath,
    previousValue: result.previousValue,
    changed: result.changed,
    created: result.created,
    dryRun: result.dryRun,
  };
}

export interface PatchPluginSettingsOptions {
  configSection: string;
  /** Relative dotted paths inside `plugins.<configSection>` to set. */
  set?: Record<string, unknown>;
  /** Relative dotted paths inside `plugins.<configSection>` to remove (reset to inherited). */
  unset?: readonly string[];
  expectedRevision?: string;
  settingsSchema: unknown;
  settingsPackageRoot?: string;
  /** Merged lower-precedence settings for schema validation. */
  baseSettings?: Record<string, unknown>;
  dryRun?: boolean;
  /** Optional external revision token incorporated into composite revision checks. */
  inheritedRevision?: string;
}

export interface PatchPluginSettingsResult {
  filePath: string;
  changed: boolean;
  created: boolean;
  dryRun: boolean;
  revisionBefore: string;
  revisionAfter: string;
  ownLayer: Record<string, unknown>;
}

async function resolveSectionValidator(
  configSection: string,
  settingsSchema: unknown,
  settingsPackageRoot: string | undefined,
) {
  if (!settingsSchema) {
    throw new PluginSettingsSchemaLoadError(`Plugin "${configSection}" has no declared settings schema.`, undefined, configSection);
  }
  if (!settingsPackageRoot && isSchemaReference(settingsSchema)) {
    throw new PluginSettingsSchemaLoadError(`Plugin "${configSection}" settings schema requires its package location.`, undefined, configSection);
  }
  return resolvePluginSettingsValidator(
    settingsSchema,
    settingsPackageRoot ?? process.cwd(),
    configSection,
  );
}

/**
 * Atomically apply a batch of `set` / `unset` edits to one plugin's settings
 * inside `$KB_HOME/state/<projectId>/config.jsonc` under a single lock and validation pass.
 */
export async function patchProjectPluginSettings(
  options: ProjectSettingsStoreOptions & PatchPluginSettingsOptions,
): Promise<PatchPluginSettingsResult> {
  const filePath = projectSettingsPath(options);
  const { configSection } = options;
  parseRelativeSettingPath(configSection);
  const validator = await resolveSectionValidator(configSection, options.settingsSchema, options.settingsPackageRoot);

  const unsetPaths = (options.unset ?? []).map((rawPath) => ['plugins', configSection, ...parseRelativeSettingPath(rawPath)]);
  const setEntries = Object.entries(options.set ?? {}).map(([rawPath, value]) => ({
    path: ['plugins', configSection, ...parseRelativeSettingPath(rawPath)],
    value,
  }));

  const result = await patchUserConfigDocument({
    filePath,
    unset: unsetPaths,
    set: setEntries,
    expectedRevision: options.expectedRevision,
    dryRun: options.dryRun,
    allowPlainSecret: false,
    validate: async (nextDocument) => {
      const nextPlugins = isRecord(nextDocument.plugins) ? nextDocument.plugins : {};
      const nextPluginSettings = isRecord(nextPlugins[configSection]) ? nextPlugins[configSection] : {};
      const validation = await validator.validate(mergeSettings(options.baseSettings ?? {}, nextPluginSettings));
      if (!validation.valid) {
        const settingPath = (setEntries[0]?.path ?? unsetPaths[0] ?? ['plugins', configSection]).join('.');
        throw new ConfigWriteError('KB_PLUGIN_SETTINGS_INVALID', `${settingPath}: ${validation.cause}`, {
          path: settingPath,
        }, { cause: validation.cause });
      }
      return [];
    },
  });

  const nextPlugins = isRecord(result.document.plugins) ? result.document.plugins : {};
  const ownLayer = isRecord(nextPlugins[configSection]) ? nextPlugins[configSection] : {};
  return {
    filePath: result.filePath,
    changed: result.changed,
    created: result.created,
    dryRun: result.dryRun,
    revisionBefore: result.revisionBefore,
    revisionAfter: result.revisionAfter,
    ownLayer,
  };
}

/**
 * Atomically apply a batch of `set` / `unset` edits to one user's personal
 * plugin preferences for a project, strictly enforcing `userOverridable` (ADR-0064).
 */
export async function patchUserPluginSettings(
  options: UserSettingsStoreOptions & PatchPluginSettingsOptions & {
    userOverridable?: readonly string[];
  },
): Promise<PatchPluginSettingsResult> {
  const { configSection } = options;
  parseRelativeSettingPath(configSection);
  validateUserOverridablePaths({ set: options.set, unset: options.unset }, options.userOverridable);
  const filePath = userSettingsPath(options);
  const validator = await resolveSectionValidator(configSection, options.settingsSchema, options.settingsPackageRoot);

  const unsetPaths = (options.unset ?? []).map((rawPath) => ['plugins', configSection, ...parseRelativeSettingPath(rawPath)]);
  const setEntries = Object.entries(options.set ?? {}).map(([rawPath, value]) => ({
    path: ['plugins', configSection, ...parseRelativeSettingPath(rawPath)],
    value,
  }));

  const result = await patchUserConfigDocument({
    filePath,
    unset: unsetPaths,
    set: setEntries,
    expectedRevision: options.expectedRevision,
    dryRun: options.dryRun,
    allowPlainSecret: false,
    validate: async (nextDocument) => {
      const nextPlugins = isRecord(nextDocument.plugins) ? nextDocument.plugins : {};
      const nextPluginSettings = isRecord(nextPlugins[configSection]) ? nextPlugins[configSection] : {};
      const allowedUserSettings = pickUserOverridableSettings(nextPluginSettings, options.userOverridable);
      const validation = await validator.validate(mergeSettings(options.baseSettings ?? {}, allowedUserSettings));
      if (!validation.valid) {
        const settingPath = (setEntries[0]?.path ?? unsetPaths[0] ?? ['plugins', configSection]).join('.');
        throw new ConfigWriteError('KB_PLUGIN_SETTINGS_INVALID', `${settingPath}: ${validation.cause}`, {
          path: settingPath,
        }, { cause: validation.cause });
      }
      return [];
    },
  });

  const nextPlugins = isRecord(result.document.plugins) ? result.document.plugins : {};
  const ownLayer = pickUserOverridableSettings(nextPlugins[configSection], options.userOverridable);
  return {
    filePath: result.filePath,
    changed: result.changed,
    created: result.created,
    dryRun: result.dryRun,
    revisionBefore: result.revisionBefore,
    revisionAfter: result.revisionAfter,
    ownLayer,
  };
}

export interface ResolvePluginSettingsOptions {
  platformRoot?: string;
  projectId?: string;
  storeRoot?: string;
  env?: NodeJS.ProcessEnv;
  configSection: string;
  manifestPath?: string;
  defaults?: Record<string, unknown>;
  settingsSchema?: unknown;
  userOverridable?: readonly string[];
  /** Present ONLY for authenticated human/user executions; omit for cron/webhook/service runs. */
  userId?: string;
  tenantId?: string;
  /** Target scope for `ownLayer` and `fileRevision`. Defaults to `'project'`. */
  scope?: 'project' | 'user';
}

export interface ResolvedPluginSettingsDocument {
  configSection: string;
  scope: 'project' | 'user';
  defaults: Record<string, unknown>;
  /** Effective merged settings excluding user layer (safe base for project writes). */
  baseEffective: Record<string, unknown>;
  /** Effective merged settings including filtered user overrides when `userId` is supplied. */
  effective: Record<string, unknown>;
  /** Raw values written in the target layer (`project` or filtered `user`). */
  ownLayer: Record<string, unknown>;
  /** Dotted provenance map relative to the plugin root (keys like `'llm.temperature'`). */
  provenance: Record<string, { layer: ConfigLayerName; file: string }>;
  /** File-level revision for `patchProjectPluginSettings` / `patchUserPluginSettings`. */
  fileRevision: string;
  /** Composite revision incorporating inherited base layers, target file, and schema. */
  expectedRevision: string;
  /** True when a higher `overlay` layer overrides at least one key in this plugin section. */
  hasOverlayOverride: boolean;
}

function stableHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex').slice(0, 16);
}

/**
 * Single shared resolver for plugin settings across CLI, Studio, and runtime (ADR-0064).
 * Precedence: manifest < generated < platform < local < container < project < overlay < user.
 */
export async function resolvePluginSettingsDocument(
  options: ResolvePluginSettingsOptions,
): Promise<ResolvedPluginSettingsDocument> {
  const { configSection, defaults = {} } = options;
  const scope = options.scope ?? 'project';
  const pluginDefaults: ConfigLayerFile[] = Object.keys(defaults).length > 0
    ? [{ layer: 'manifest', path: options.manifestPath ?? `${configSection}#manifest`, data: { plugins: { [configSection]: defaults } } }]
    : [];

  const effectiveResult = await loadEffectiveConfig({
    platformRoot: options.platformRoot,
    projectId: options.projectId,
    storeRoot: options.storeRoot,
    pluginDefaults,
  });

  const layers: ConfigLayerFile[] = [...(effectiveResult?.layers ?? pluginDefaults)];
  const baseData = effectiveResult?.data ?? (pluginDefaults[0]?.data ?? {});
  const basePlugins = isRecord(baseData.plugins) ? baseData.plugins : {};
  const baseEffective = isRecord(basePlugins[configSection])
    ? (basePlugins[configSection] as Record<string, unknown>)
    : {};

  let projectFileRevision = revisionOf('');
  let projectOwnLayer: Record<string, unknown> = {};
  if (options.projectId) {
    const projectFile = projectSettingsPath({ projectId: options.projectId, root: options.storeRoot, env: options.env });
    const rawProject = await readJsoncObjectIfExists(projectFile, 'Project settings file');
    projectFileRevision = revisionOf(rawProject.text);
    const pPlugins = isRecord(rawProject.data.plugins) ? rawProject.data.plugins : {};
    projectOwnLayer = isRecord(pPlugins[configSection]) ? pPlugins[configSection] : {};
  }

  let mergedData: Record<string, unknown> = baseData;
  let userFileRevision = revisionOf('');
  let userOwnLayer: Record<string, unknown> = {};
  if (options.projectId && options.userId) {
    const userFile = userSettingsPath({
      projectId: options.projectId,
      userId: options.userId,
      tenantId: options.tenantId,
      root: options.storeRoot,
      env: options.env,
    });
    const rawUser = await readJsoncObjectIfExists(userFile, 'User settings file');
    userFileRevision = revisionOf(rawUser.text);
    const uPlugins = isRecord(rawUser.data.plugins) ? rawUser.data.plugins : {};
    userOwnLayer = pickUserOverridableSettings(uPlugins[configSection], options.userOverridable);
    if (Object.keys(userOwnLayer).length > 0) {
      const userLayerEntry: ConfigLayerFile = {
        layer: 'user',
        path: userFile,
        data: { plugins: { [configSection]: userOwnLayer } },
      };
      layers.push(userLayerEntry);
      mergedData = mergeSettings(mergedData, userLayerEntry.data) as Record<string, unknown>;
    }
  }

  const mergedPlugins = isRecord(mergedData.plugins) ? mergedData.plugins : {};
  const effective = isRecord(mergedPlugins[configSection])
    ? (mergedPlugins[configSection] as Record<string, unknown>)
    : {};

  const fullProvenance: Record<string, ValueProvenance> = buildProvenance(layers, mergedData);
  const prefix = `plugins.${configSection}.`;
  const provenance: Record<string, { layer: ConfigLayerName; file: string }> = {};
  let hasOverlayOverride = false;
  for (const [key, value] of Object.entries(fullProvenance)) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const relKey = key.slice(prefix.length);
    provenance[relKey] = { layer: value.layer, file: value.source };
    if (value.layer === 'overlay') {
      hasOverlayOverride = true;
    }
  }

  const fileRevision = scope === 'user' ? userFileRevision : projectFileRevision;
  const ownLayer = scope === 'user' ? userOwnLayer : projectOwnLayer;
  const schemaHash = stableHash(options.settingsSchema ?? null);
  const baseHash = stableHash(baseEffective);
  const expectedRevision = stableHash({
    scope,
    fileRevision,
    baseHash: scope === 'user' ? baseHash : stableHash(layers.filter((l) => l.layer !== 'project' && l.layer !== 'user').map((l) => ({ layer: l.layer, data: (isRecord(l.data.plugins) ? l.data.plugins[configSection] : undefined) ?? null }))),
    schemaHash,
  });

  return {
    configSection,
    scope,
    defaults,
    baseEffective,
    effective,
    ownLayer,
    provenance,
    fileRevision,
    expectedRevision,
    hasOverlayOverride,
  };
}

function isSchemaReference(value: unknown): boolean {
  if (!isRecord(value)) {return false;}
  return (Object.keys(value).length === 1 && typeof value.$ref === 'string') ||
    (Object.keys(value).length === 1 && typeof value.zod === 'string');
}

function mergeSettings(lower: unknown, higher: unknown): unknown {
  if (!isRecord(lower) || !isRecord(higher)) {return higher;}
  const result: Record<string, unknown> = { ...lower };
  for (const [key, value] of Object.entries(higher)) {
    result[key] = Object.prototype.hasOwnProperty.call(lower, key)
      ? mergeSettings(lower[key], value)
      : value;
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
