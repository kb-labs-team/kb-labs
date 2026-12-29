import {
  parseJsonc,
  useActivity,
  useConfig,
  type ICache,
  type IDocumentDatabase,
  type ILogger,
  type PluginCommandContextV3,
  type PluginContextV3,
  type RuntimeAPI,
  type ShellAPI,
} from '@kb-labs/sdk';
import {
  DEFAULT_QUALITY_RUNTIME_SETTINGS,
  type QualityRuntimeSettings,
} from '../contracts/index.js';
import { isQualityWindow } from '../utils/index.js';

export type QualityFs = RuntimeAPI['fs'];
export type QualityActivityClient = NonNullable<PluginContextV3['platform']['activity']>;

export interface QualityExecutionEnv {
  cwd: string;
  fs: QualityFs;
  shell: ShellAPI;
  env: (key: string) => string | undefined;
  cache?: ICache;
  documentDatabase?: IDocumentDatabase;
  activity?: QualityActivityClient;
  logger?: ILogger;
  pluginConfig?: Record<string, unknown>;
  runtimeSettings: QualityRuntimeSettings;
  executionHostType?: 'local' | 'cloud';
}

const LOCAL_KB_CONFIG_CANDIDATES = [
  '.kb/kb.config.jsonc',
  '.kb/kb.config.json',
  'kb.config.jsonc',
  'kb.config.json',
] as const;

async function readLiveDiskPluginConfig(
  fs: QualityFs,
): Promise<Record<string, unknown> | undefined> {
  for (const candidate of LOCAL_KB_CONFIG_CANDIDATES) {
    try {
      if (!(await fs.exists(candidate))) {
        continue;
      }
      const text = await fs.readFile(candidate, 'utf-8');
      const parsed = parseJsonc(text) as Record<string, unknown> | null;
      const pluginsObj =
        parsed && typeof parsed.plugins === 'object' && parsed.plugins !== null
          ? (parsed.plugins as Record<string, unknown>)
          : undefined;
      const qualitySection = pluginsObj?.quality ?? pluginsObj?.['@kb-labs/quality'];
      if (qualitySection && typeof qualitySection === 'object' && !Array.isArray(qualitySection)) {
        return qualitySection as Record<string, unknown>;
      }
      return undefined;
    } catch {
      // Ignore transient parse or permission errors and rely on useConfig().
    }
  }
  return undefined;
}

function normalizeRuntimeSettings(raw: unknown): QualityRuntimeSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_QUALITY_RUNTIME_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  const knipMode =
    obj.knipMode === 'cached' || obj.knipMode === 'manual' || obj.knipMode === 'disabled'
      ? obj.knipMode
      : DEFAULT_QUALITY_RUNTIME_SETTINGS.knipMode;
  const defaultWindow = isQualityWindow(obj.defaultWindow)
    ? obj.defaultWindow
    : DEFAULT_QUALITY_RUNTIME_SETTINGS.defaultWindow;
  const devkitPath =
    typeof obj.devkitPath === 'string' && obj.devkitPath.trim().length > 0
      ? obj.devkitPath.trim()
      : undefined;

  return {
    ...(devkitPath ? { devkitPath } : {}),
    knipMode,
    defaultWindow,
  };
}

export async function createExecutionEnv(
  ctx: PluginContextV3 | PluginCommandContextV3,
): Promise<QualityExecutionEnv> {
  let rawConfig: unknown = ctx.config;
  try {
    const loaded = await useConfig<Record<string, unknown>>();
    if (loaded && typeof loaded === 'object') {
      rawConfig = loaded;
    }
  } catch {
    // Fallback to ctx.config or default runtime settings when config service is absent.
  }

  const baseConfig =
    rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)
      ? (rawConfig as Record<string, unknown>)
      : undefined;
  const pluginConfig = baseConfig ?? (await readLiveDiskPluginConfig(ctx.runtime.fs));

  let activity: QualityActivityClient | undefined = ctx.platform.activity;
  if (!activity) {
    try {
      activity = useActivity();
    } catch {
      // Optional platform capability when running offline without Activity daemon.
    }
  }

  return {
    cwd: ctx.cwd,
    fs: ctx.runtime.fs,
    shell: ctx.api.shell,
    env: (key: string) => ctx.runtime.env(key),
    cache: ctx.platform.cache,
    documentDatabase: ctx.platform.documentDatabase,
    activity,
    logger: ctx.platform.logger,
    ...(pluginConfig ? { pluginConfig } : {}),
    runtimeSettings: normalizeRuntimeSettings(rawConfig),
    executionHostType: ctx.executionHostType,
  };
}
