/**
 * @module @kb-labs/core-config/platform-adapter-config
 *
 * Staged platform adapter configuration, allowlisted `${ENV_VAR}` secret
 * reference hygiene, and provider-switch isolation (ADR-0065).
 *
 * Live `kb.config.jsonc` is never mutated by Studio adapter edits until the
 * launcher activates the staged candidate during a managed restart.
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  createAdapterOptionsValidator,
  validateAdapterOptions,
  type ManifestConfigSchema,
} from './adapter-schema.js';
import { parseJsonc } from './user-config/jsonc-edit.js';
import { resolveUserConfigFile } from './user-config/layers.js';
import {
  isEnvReference,
  isSecretKeyPath,
  looksLikeSecretValue,
} from './user-config/secrets.js';
import { withFileLock, FileLockTimeoutError, type FileLockOptions } from './user-config/file-lock.js';
import {
  ConfigWriteError,
  patchUserConfigDocument,
  revisionOf,
  type ConfigIssue,
} from './user-config/write-user-config.js';

export const EDITABLE_ADAPTER_SLOTS = [
  'llm',
  'embeddings',
  'vectorStore',
  'notifier',
  'analytics',
  'storage',
  'cache',
  'logger',
] as const;

export type EditableAdapterSlot = (typeof EDITABLE_ADAPTER_SLOTS)[number];

export const AUTH_PROTECTED_ADAPTER_SLOTS = ['authProvider'] as const;

export const STAGED_CONFIG_FILENAME = 'kb.config.staged.jsonc';
export const STAGED_META_FILENAME = 'kb.config.staged.meta.json';
export const LAST_KNOWN_GOOD_FILENAME = 'kb.config.last-known-good.jsonc';

export interface StagedPlatformConfigMeta {
  schema: 'kb.config.staged/1';
  targetConfigPath: string;
  baseRevision: string;
  stagedRevision: string;
  changedPaths: string[];
  updatedAt: string;
  updatedBy?: string;
}

export interface PendingRestartSummary {
  required: boolean;
  baseRevision?: string;
  stagedRevision?: string;
  changedPaths: string[];
}

export interface SecretEnvStatus {
  envVar: string;
  ref: string;
  isSet: boolean;
  doctorHint: string;
}

export interface LivePlatformConfigSnapshot {
  filePath: string;
  relativePath: string;
  text: string;
  document: Record<string, unknown>;
  revision: string;
}

export interface StagedPlatformConfigSnapshot {
  exists: boolean;
  stagedPath: string;
  metaPath: string;
  meta: StagedPlatformConfigMeta | null;
  text: string | null;
  document: Record<string, unknown> | null;
  pendingRestart: PendingRestartSummary;
}

export interface StagePlatformAdapterPatchOptions {
  platformRoot: string;
  slot: string;
  binding?: string | null;
  options?: Record<string, unknown>;
  unsetOptionKeys?: string[];
  expectedRevision?: string;
  updatedBy?: string;
  env?: NodeJS.ProcessEnv;
  manifestSchema?: Record<string, {
    type?: string;
    enum?: unknown[];
    integer?: boolean;
    minimum?: number;
    maximum?: number;
    minimumMessage?: string;
    hint?: string;
    secret?: boolean;
    env?: string;
  }>;
  validate?: (document: Record<string, unknown>) => ConfigIssue[] | Promise<ConfigIssue[]>;
  lock?: FileLockOptions;
}

export interface StagePlatformAdapterPatchResult {
  stagedPath: string;
  metaPath: string;
  revision: string;
  activeRevision: string;
  changed: boolean;
  pendingRestart: PendingRestartSummary;
  changedPaths: string[];
}

const HOST_ENV_DENYLIST = new Set([
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'TMPDIR',
  'TEMP',
  'TMP',
  'HOSTNAME',
  'HOST',
  'PORT',
  'NODE_ENV',
  'KB_HOME',
  'KB_PLATFORM_ROOT',
  'KB_HOST_CONTROL_TOKEN',
  'GATEWAY_INTERNAL_SECRET',
  'GATEWAY_JWT_SECRET',
  'KB_STATE_DAEMON_SECRET',
  'KB_INSTALLATION_ID',
  'SSH_AUTH_SOCK',
]);

const ALLOWLISTED_SECRET_SUFFIX_RE =
  /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIAL|_ACCESS_KEY|_PRIVATE_KEY|_CLIENT_SECRET|_BOT_TOKEN|_AUTH_TOKEN|_DSN)$/;

const FULL_ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isEditableAdapterSlot(slot: string): slot is EditableAdapterSlot {
  return (EDITABLE_ADAPTER_SLOTS as readonly string[]).includes(slot);
}

export function isAuthProtectedAdapterSlot(slot: string): boolean {
  return (AUTH_PROTECTED_ADAPTER_SLOTS as readonly string[]).includes(slot);
}

export function stagedConfigPath(platformRoot: string): string {
  return path.join(platformRoot, '.kb', STAGED_CONFIG_FILENAME);
}

export function stagedMetaPath(platformRoot: string): string {
  return path.join(platformRoot, '.kb', STAGED_META_FILENAME);
}

export function lastKnownGoodConfigPath(platformRoot: string): string {
  return path.join(platformRoot, '.kb', LAST_KNOWN_GOOD_FILENAME);
}

/**
 * Checks whether an environment variable name is permitted for a `secret: true`
 * adapter configuration reference (ADR-0065). Denies host/runtime variables
 * like `HOME`, `PATH`, or internal control tokens.
 */
export function isAllowlistedSecretEnvVar(
  envVar: string,
  declaredFieldEnv?: string,
): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar)) {
    return false;
  }
  if (HOST_ENV_DENYLIST.has(envVar)) {
    return false;
  }
  if (declaredFieldEnv && envVar === declaredFieldEnv) {
    return true;
  }
  if (envVar.startsWith('KB_')) {
    return true;
  }
  return ALLOWLISTED_SECRET_SUFFIX_RE.test(envVar);
}

/**
 * Builds read-only presence status for a declared secret field reference.
 * Never reveals the underlying environment value.
 */
export function getSecretEnvStatus(
  envVar: string,
  env: NodeJS.ProcessEnv = process.env,
): SecretEnvStatus {
  const isSet = typeof env[envVar] === 'string' && env[envVar]!.length > 0;
  return {
    envVar,
    ref: `\${${envVar}}`,
    isSet,
    doctorHint: isSet
      ? `${envVar} is configured in the host environment.`
      : `Set ${envVar} in the host environment or run \`kb-create doctor\` before restarting.`,
  };
}

/**
 * Validates a value written into a `secret: true` or secret-shaped field.
 * Empty string clears the reference; non-empty values must be a full
 * allowlisted `${ENV_VAR}` reference.
 */
export function validateSecretEnvReference(
  fieldPath: string,
  value: unknown,
  declaredFieldEnv?: string,
): void {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value !== 'string') {
    throw new ConfigWriteError(
      'KB_CONFIG_INVALID',
      `${fieldPath}: expected an environment reference string such as \${${declaredFieldEnv ?? 'API_KEY'}}.`,
      { path: fieldPath },
    );
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return;
  }
  const match = FULL_ENV_REF_RE.exec(trimmed);
  if (!match) {
    const exampleVar = declaredFieldEnv ?? 'ENV_VAR';
    throw new ConfigWriteError(
      'KB_CONFIG_SECRET_PLAINTEXT',
      `Refusing to store a plain secret at ${fieldPath}. Use \${${exampleVar}}.`,
      { path: fieldPath, example: `\${${exampleVar}}` },
      { reason: 'secret-key' },
    );
  }
  const envVar = match[1]!;
  if (!isAllowlistedSecretEnvVar(envVar, declaredFieldEnv)) {
    const suggestion = declaredFieldEnv ? `\${${declaredFieldEnv}}` : 'an allowlisted secret variable (for example *_API_KEY, *_TOKEN, *_SECRET)';
    throw new ConfigWriteError(
      'KB_CONFIG_INVALID',
      `${fieldPath}: environment variable "${envVar}" is not allowlisted for secret references.`,
      { path: fieldPath },
      { hint: `Reference ${suggestion} instead of ${envVar}.` },
    );
  }
}

function parseConfigObject(text: string, label: string): Record<string, unknown> {
  if (text.trim() === '') {
    return {};
  }
  const parsed = parseJsonc(text);
  if (!isRecord(parsed)) {
    throw new ConfigWriteError(
      'KB_CONFIG_INVALID',
      `${label} must contain a JSON object at the top level.`,
      { path: label },
    );
  }
  return parsed;
}

async function readTextIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function writeAtomicText(filePath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    const handle = await fsp.open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(tmp, filePath);
  } catch (error) {
    await fsp.rm(tmp, { force: true });
    throw error;
  }
}

/**
 * Reads the live platform user config file (never the staged candidate).
 */
export async function readLivePlatformConfigRevision(
  platformRoot: string,
): Promise<LivePlatformConfigSnapshot> {
  const filePath = await resolveUserConfigFile(platformRoot);
  const text = (await readTextIfExists(filePath)) ?? '';
  let document: Record<string, unknown> = {};
  if (text.trim() !== '') {
    try {
      const parsed = parseJsonc(text);
      if (isRecord(parsed)) {
        document = parsed;
      }
    } catch {
      document = {};
    }
  }
  return {
    filePath,
    relativePath: path.relative(platformRoot, filePath).split(path.sep).join('/'),
    text,
    document,
    revision: revisionOf(text),
  };
}

/**
 * Reads the pending staged platform config and metadata if present.
 */
export async function readStagedPlatformConfig(
  platformRoot: string,
): Promise<StagedPlatformConfigSnapshot> {
  const file = stagedConfigPath(platformRoot);
  const metaFile = stagedMetaPath(platformRoot);
  const [text, metaText] = await Promise.all([
    readTextIfExists(file),
    readTextIfExists(metaFile),
  ]);

  if (text === undefined || metaText === undefined) {
    return {
      exists: false,
      stagedPath: file,
      metaPath: metaFile,
      meta: null,
      text: null,
      document: null,
      pendingRestart: { required: false, changedPaths: [] },
    };
  }

  let meta: StagedPlatformConfigMeta | null = null;
  try {
    const parsed: unknown = JSON.parse(metaText);
    if (
      isRecord(parsed)
      && parsed.schema === 'kb.config.staged/1'
      && typeof parsed.targetConfigPath === 'string'
      && typeof parsed.baseRevision === 'string'
      && typeof parsed.stagedRevision === 'string'
      && Array.isArray(parsed.changedPaths)
    ) {
      meta = {
        schema: 'kb.config.staged/1',
        targetConfigPath: parsed.targetConfigPath,
        baseRevision: parsed.baseRevision,
        stagedRevision: parsed.stagedRevision,
        changedPaths: parsed.changedPaths.filter((item): item is string => typeof item === 'string'),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        ...(typeof parsed.updatedBy === 'string' ? { updatedBy: parsed.updatedBy } : {}),
      };
    }
  } catch {
    meta = null;
  }

  if (!meta) {
    return {
      exists: false,
      stagedPath: file,
      metaPath: metaFile,
      meta: null,
      text: null,
      document: null,
      pendingRestart: { required: false, changedPaths: [] },
    };
  }

  let document: Record<string, unknown> | null = null;
  try {
    document = parseConfigObject(text, STAGED_CONFIG_FILENAME);
  } catch {
    document = null;
  }

  return {
    exists: true,
    stagedPath: file,
    metaPath: metaFile,
    meta,
    text,
    document,
    pendingRestart: {
      required: true,
      baseRevision: meta.baseRevision,
      stagedRevision: meta.stagedRevision,
      changedPaths: [...meta.changedPaths],
    },
  };
}

/**
 * Deletes the staged candidate config and metadata, leaving live config intact.
 */
export async function discardStagedPlatformConfig(platformRoot: string): Promise<void> {
  await Promise.all([
    fsp.rm(stagedConfigPath(platformRoot), { force: true }),
    fsp.rm(stagedMetaPath(platformRoot), { force: true }),
  ]);
}

function getSlotBinding(doc: Record<string, unknown>, slot: string): unknown {
  const platform = isRecord(doc.platform) ? doc.platform : undefined;
  const adapters = isRecord(platform?.adapters) ? platform.adapters : undefined;
  return adapters?.[slot];
}

function bindingsEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

function validateOptionSecrets(
  basePath: string,
  options: Record<string, unknown>,
  manifestSchema?: StagePlatformAdapterPatchOptions['manifestSchema'],
): void {
  for (const [key, value] of Object.entries(options)) {
    const fieldPath = `${basePath}.${key}`;
    const fieldMeta = manifestSchema?.[key];
    const isDeclaredSecret = fieldMeta?.secret === true;
    const isSecretName = isSecretKeyPath([key]);
    if (isDeclaredSecret || isSecretName) {
      validateSecretEnvReference(fieldPath, value, fieldMeta?.env);
      continue;
    }
    if (typeof value === 'string' && value.trim() !== '' && !isEnvReference(value) && looksLikeSecretValue(value)) {
      throw new ConfigWriteError(
        'KB_CONFIG_SECRET_PLAINTEXT',
        `Refusing to store a plain secret at ${fieldPath}.`,
        { path: fieldPath, example: '${ENV_VAR}' },
        { reason: 'secret-shape' },
      );
    }
    if (isRecord(value)) {
      validateOptionSecrets(fieldPath, value);
    }
  }
}

/**
 * Validates and stages an adapter binding/options update into
 * `<platformRoot>/.kb/kb.config.staged.jsonc` without modifying the live
 * `kb.config.jsonc` file.
 */
export async function stagePlatformAdapterPatch(
  options: StagePlatformAdapterPatchOptions,
): Promise<StagePlatformAdapterPatchResult> {
  const { platformRoot, slot } = options;
  if (isAuthProtectedAdapterSlot(slot)) {
    throw new ConfigWriteError(
      'KB_CONFIG_INVALID',
      `Adapter slot "${slot}" is managed exclusively through Auth Providers.`,
      { path: `platform.adapters.${slot}` },
    );
  }
  if (!isEditableAdapterSlot(slot)) {
    throw new ConfigWriteError(
      'KB_CONFIG_INVALID',
      `Adapter slot "${slot}" cannot be edited from the platform adapters editor.`,
      { path: `platform.adapters.${slot}` },
    );
  }

  const file = stagedConfigPath(platformRoot);
  const metaFile = stagedMetaPath(platformRoot);
  const env = options.env ?? process.env;

  const run = async (): Promise<StagePlatformAdapterPatchResult> => {
    const live = await readLivePlatformConfigRevision(platformRoot);
    const existingStaged = await readStagedPlatformConfig(platformRoot);

    if (existingStaged.exists && existingStaged.meta && existingStaged.meta.baseRevision !== live.revision) {
      throw new ConfigWriteError(
        'KB_CONFIG_CONFLICT',
        'Live platform configuration changed while a staged update was pending. Discard or refresh before saving.',
        { path: live.relativePath },
      );
    }

    const baseText = existingStaged.exists && existingStaged.text !== null
      ? existingStaged.text
      : live.text;
    const currentRevision = existingStaged.exists && existingStaged.meta
      ? existingStaged.meta.stagedRevision
      : live.revision;

    if (options.expectedRevision !== undefined && options.expectedRevision !== currentRevision) {
      throw new ConfigWriteError(
        'KB_CONFIG_CONFLICT',
        'Staged platform configuration changed since you loaded it. Reload and retry.',
        { path: live.relativePath },
      );
    }

    const baseDoc = parseConfigObject(baseText, existingStaged.exists ? STAGED_CONFIG_FILENAME : live.relativePath);
    const currentBinding = getSlotBinding(baseDoc, slot);

    const setEntries: Array<{ path: readonly string[]; value: unknown }> = [];
    const unsetEntries: Array<readonly string[]> = [];
    const touchedPaths: string[] = [];

    const switchingProvider =
      options.binding !== undefined && !bindingsEqual(options.binding, currentBinding);

    if (options.binding === null) {
      setEntries.push({ path: ['platform', 'adapters', slot], value: null });
      unsetEntries.push(['platform', 'adapterOptions', slot]);
      touchedPaths.push(`platform.adapters.${slot}`);
      if (isRecord(baseDoc.platform) && isRecord(baseDoc.platform.adapterOptions) && slot in baseDoc.platform.adapterOptions) {
        touchedPaths.push(`platform.adapterOptions.${slot}`);
      }
    } else if (options.binding !== undefined) {
      if (typeof options.binding !== 'string' || options.binding.trim() === '') {
        throw new ConfigWriteError(
          'KB_CONFIG_INVALID',
          `platform.adapters.${slot}: expected an installed adapter package name or null.`,
          { path: `platform.adapters.${slot}` },
        );
      }
      setEntries.push({ path: ['platform', 'adapters', slot], value: options.binding.trim() });
      touchedPaths.push(`platform.adapters.${slot}`);
      if (switchingProvider) {
        // S-419.2: Switching providers NEVER silently carries old credentials or options.
        unsetEntries.push(['platform', 'adapterOptions', slot]);
        touchedPaths.push(`platform.adapterOptions.${slot}`);
      }
    }

    if (options.unsetOptionKeys && !switchingProvider) {
      for (const key of options.unsetOptionKeys) {
        if (!key || key.includes('.')) {
          throw new ConfigWriteError(
            'KB_CONFIG_INVALID',
            `platform.adapterOptions.${slot}.${key}: invalid option key.`,
            { path: `platform.adapterOptions.${slot}.${key}` },
          );
        }
        unsetEntries.push(['platform', 'adapterOptions', slot, key]);
        touchedPaths.push(`platform.adapterOptions.${slot}.${key}`);
      }
    }

    if (options.options && options.binding !== null) {
      validateOptionSecrets(`platform.adapterOptions.${slot}`, options.options, options.manifestSchema);
      if (options.manifestSchema) {
        const schemaIssues = validateAdapterOptions(
          `platform.adapterOptions.${slot}`,
          options.options,
          options.manifestSchema as ManifestConfigSchema,
        );
        const firstIssue = schemaIssues[0];
        if (firstIssue) {
          throw new ConfigWriteError(
            firstIssue.code ?? 'KB_CONFIG_INVALID',
            `${firstIssue.path}: ${firstIssue.message}`,
            { path: firstIssue.path },
            firstIssue.hint ? { hint: firstIssue.hint } : {},
          );
        }
      }
      for (const [key, value] of Object.entries(options.options)) {
        if (value === undefined) {
          continue;
        }
        if (typeof value === 'string' && value.trim() === '' && (options.manifestSchema?.[key]?.secret || isSecretKeyPath([key]))) {
          unsetEntries.push(['platform', 'adapterOptions', slot, key]);
        } else {
          setEntries.push({ path: ['platform', 'adapterOptions', slot, key], value });
        }
        touchedPaths.push(`platform.adapterOptions.${slot}.${key}`);
      }
    }

    if (setEntries.length === 0 && unsetEntries.length === 0) {
      return {
        stagedPath: file,
        metaPath: metaFile,
        revision: currentRevision,
        activeRevision: live.revision,
        changed: false,
        pendingRestart: existingStaged.pendingRestart,
        changedPaths: existingStaged.pendingRestart.changedPaths,
      };
    }

    // Seed staged file from live text (or existing staged text) so patchUserConfigDocument
    // preserves comments and unrelated sections inside the candidate file.
    const tmpSeedPath = `${file}.prepare-${process.pid}-${Math.random().toString(36).slice(2)}`;
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await writeAtomicText(tmpSeedPath, baseText);

    try {
      const bindingValidator = options.binding !== undefined && options.binding !== null
        ? createAdapterOptionsValidator(['platform', 'adapters', slot], {
            platformRoot,
            effectiveAdapters: isRecord(baseDoc.platform) ? baseDoc.platform.adapters : undefined,
          })
        : undefined;
      const optionValidator = options.options && options.binding !== null
        ? createAdapterOptionsValidator(['platform', 'adapterOptions', slot], {
            platformRoot,
            effectiveAdapters: isRecord(baseDoc.platform) ? baseDoc.platform.adapters : undefined,
          })
        : undefined;

      const patchResult = await patchUserConfigDocument({
        filePath: tmpSeedPath,
        set: setEntries,
        unset: unsetEntries,
        allowPlainSecret: false,
        allowMissingEnv: true,
        env,
        dryRun: true,
        validate: async (doc) => {
          const issues: ConfigIssue[] = [];
          if (bindingValidator) {
            issues.push(...(await bindingValidator(doc)));
          }
          if (optionValidator) {
            issues.push(...(await optionValidator(doc)));
          }
          if (options.validate) {
            issues.push(...(await options.validate(doc)));
          }
          return issues;
        },
      });

      const nextText = patchResult.text;
      if (nextText === live.text) {
        await discardStagedPlatformConfig(platformRoot);
        return {
          stagedPath: file,
          metaPath: metaFile,
          revision: live.revision,
          activeRevision: live.revision,
          changed: baseText !== live.text,
          pendingRestart: { required: false, changedPaths: [] },
          changedPaths: [],
        };
      }

      const stagedRevision = revisionOf(nextText);
      const mergedPaths = Array.from(
        new Set([...(existingStaged.meta?.changedPaths ?? []), ...touchedPaths]),
      ).sort();
      const meta: StagedPlatformConfigMeta = {
        schema: 'kb.config.staged/1',
        targetConfigPath: live.relativePath,
        baseRevision: live.revision,
        stagedRevision,
        changedPaths: mergedPaths,
        updatedAt: new Date().toISOString(),
        ...(options.updatedBy ? { updatedBy: options.updatedBy } : {}),
      };

      await writeAtomicText(file, nextText);
      await writeAtomicText(metaFile, `${JSON.stringify(meta, null, 2)}\n`);

      return {
        stagedPath: file,
        metaPath: metaFile,
        revision: stagedRevision,
        activeRevision: live.revision,
        changed: nextText !== baseText,
        pendingRestart: {
          required: true,
          baseRevision: meta.baseRevision,
          stagedRevision: meta.stagedRevision,
          changedPaths: mergedPaths,
        },
        changedPaths: mergedPaths,
      };
    } finally {
      await fsp.rm(tmpSeedPath, { force: true });
    }
  };

  try {
    return await withFileLock(file, run, options.lock);
  } catch (error) {
    if (error instanceof FileLockTimeoutError) {
      throw new ConfigWriteError(
        'KB_CONFIG_CONFLICT',
        `${STAGED_CONFIG_FILENAME} is locked by another writer.`,
        { path: STAGED_CONFIG_FILENAME },
      );
    }
    throw error;
  }
}
