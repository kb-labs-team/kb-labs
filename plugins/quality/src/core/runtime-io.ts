import {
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
  runtimeSettings: QualityRuntimeSettings;
  executionHostType?: 'local' | 'cloud';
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
    const loaded = await useConfig<Partial<QualityRuntimeSettings>>();
    if (loaded && typeof loaded === 'object') {
      rawConfig = loaded;
    }
  } catch {
    // Fallback to ctx.config or default runtime settings when config service is absent.
  }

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
    runtimeSettings: normalizeRuntimeSettings(rawConfig),
    executionHostType: ctx.executionHostType,
  };
}
