/**
 * Atomic, credential-free persistence for repo-agnostic Release Settings.
 *
 * File: `<repoRoot>/.kb/release/settings.json`
 * Precedence: defaults -> ReleaseConfig (`kb.config.json`) -> `.kb/release/settings.json`.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ReleaseSettingsSchema,
  type ReleaseSettings,
} from '../contracts/schema/settings.schema.js';
import { assertNoCredentialFields } from './train/manifest.js';
import type { ReleaseConfig } from './types.js';

export const RELEASE_SETTINGS_REL_PATH = '.kb/release/settings.json' as const;

interface ReleaseSettingsEnvelope {
  schemaVersion: '1.0';
  updatedAt: string;
  settings: Partial<ReleaseSettings>;
}

export function releaseSettingsPath(repoRoot: string): string {
  return join(repoRoot, '.kb', 'release', 'settings.json');
}

export function getDefaultReleaseSettings(): ReleaseSettings {
  return ReleaseSettingsSchema.parse({});
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readRawSettingsEnvelope(repoRoot: string): {
  rawOverrides: Record<string, unknown> | null;
  updatedAt: string | null;
} {
  const filePath = releaseSettingsPath(repoRoot);
  if (!existsSync(filePath)) {
    return { rawOverrides: null, updatedAt: null };
  }
  const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
  assertNoCredentialFields(parsed, '$.settingsFile');
  if (!isPlainObject(parsed)) {
    return { rawOverrides: null, updatedAt: null };
  }
  if ('settings' in parsed && isPlainObject(parsed['settings'])) {
    const updatedAt =
      typeof parsed['updatedAt'] === 'string' && parsed['updatedAt'].trim().length > 0
        ? parsed['updatedAt']
        : null;
    return { rawOverrides: parsed['settings'], updatedAt };
  }
  return { rawOverrides: parsed, updatedAt: null };
}

export function loadReleaseSettingsOverrides(repoRoot: string): {
  settings: ReleaseSettings | null;
  updatedAt: string | null;
} {
  const { rawOverrides, updatedAt } = readRawSettingsEnvelope(repoRoot);
  if (!rawOverrides) {
    return { settings: null, updatedAt: null };
  }
  assertNoCredentialFields(rawOverrides, '$.settings');
  const settings = ReleaseSettingsSchema.parse(rawOverrides);
  return { settings, updatedAt };
}

export function saveReleaseSettingsOverrides(
  repoRoot: string,
  input: unknown,
  now: Date = new Date(),
): { settings: ReleaseSettings; updatedAt: string } {
  assertNoCredentialFields(input, '$.settings');
  const settings = ReleaseSettingsSchema.parse(input);
  const updatedAt = now.toISOString();
  const envelope: ReleaseSettingsEnvelope = {
    schemaVersion: '1.0',
    updatedAt,
    settings,
  };

  const filePath = releaseSettingsPath(repoRoot);
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(envelope, null, 2)}\n`, 'utf-8');
  renameSync(tmpPath, filePath);

  return { settings, updatedAt };
}

function mergePartialIntoSettings(
  base: ReleaseSettings,
  override: Record<string, unknown>,
): ReleaseSettings {
  const overrideChannels = isPlainObject(override['channels']) ? override['channels'] : undefined;
  const overrideReliability = isPlainObject(override['reliability'])
    ? override['reliability']
    : undefined;

  const candidate = {
    ...base,
    ...('repository' in override ? { repository: override['repository'] } : {}),
    ...('platformPackage' in override ? { platformPackage: override['platformPackage'] } : {}),
    ...('promoteWorkflow' in override ? { promoteWorkflow: override['promoteWorkflow'] } : {}),
    ...('smokeWorkflow' in override ? { smokeWorkflow: override['smokeWorkflow'] } : {}),
    ...('candidateWorkflow' in override ? { candidateWorkflow: override['candidateWorkflow'] } : {}),
    channels: {
      ...base.channels,
      ...overrideChannels,
    },
    reliability: {
      ...base.reliability,
      ...overrideReliability,
    },
  };

  return ReleaseSettingsSchema.parse(candidate);
}

export function resolveEffectiveReleaseSettings(
  repoRoot: string,
  config?: Pick<ReleaseConfig, 'repository' | 'controlPlane' | 'publish' | 'reliability'>,
): { settings: ReleaseSettings; updatedAt: string | null } {
  const defaults = getDefaultReleaseSettings();

  const repository =
    config?.reliability?.repository?.trim() ||
    config?.controlPlane?.repository?.trim() ||
    config?.repository?.trim();
  const platformPackage = config?.controlPlane?.platformPackage?.trim();
  const promoteWorkflow = config?.controlPlane?.promoteWorkflow?.trim();
  const smokeWorkflow = config?.controlPlane?.smokeWorkflow?.trim();
  const candidateWorkflow = config?.controlPlane?.candidateWorkflow?.trim();

  const fromConfig = ReleaseSettingsSchema.parse({
    ...(repository ? { repository } : {}),
    ...(platformPackage ? { platformPackage } : {}),
    ...(promoteWorkflow ? { promoteWorkflow } : {}),
    ...(smokeWorkflow ? { smokeWorkflow } : {}),
    ...(candidateWorkflow ? { candidateWorkflow } : {}),
    channels: {
      ...defaults.channels,
      ...(config?.publish?.stableTag ? { stableTag: config.publish.stableTag } : {}),
      ...(config?.publish?.canaryTag ? { canaryTag: config.publish.canaryTag } : {}),
    },
    reliability: {
      ...defaults.reliability,
      ...(config?.reliability?.minSampleSize !== undefined
        ? { minSampleSize: config.reliability.minSampleSize }
        : {}),
      ...(config?.reliability?.staleAfterHours !== undefined
        ? { staleAfterHours: config.reliability.staleAfterHours }
        : {}),
      ...(config?.reliability?.maxSyncRuns !== undefined
        ? { maxSyncRuns: config.reliability.maxSyncRuns }
        : {}),
      ...(config?.reliability?.maxJobDetailFetches !== undefined
        ? { maxJobDetailFetches: config.reliability.maxJobDetailFetches }
        : {}),
      ...(config?.reliability?.cfrScope !== undefined
        ? { cfrScope: config.reliability.cfrScope }
        : {}),
      ...(config?.reliability?.eligibleRerunJobs !== undefined
        ? { eligibleRerunJobs: config.reliability.eligibleRerunJobs }
        : {}),
      ...(config?.reliability?.workflowMappings !== undefined
        ? { workflowMappings: config.reliability.workflowMappings }
        : {}),
    },
  });

  const { rawOverrides, updatedAt } = readRawSettingsEnvelope(repoRoot);
  if (!rawOverrides) {
    return { settings: fromConfig, updatedAt: null };
  }

  return {
    settings: mergePartialIntoSettings(fromConfig, rawOverrides),
    updatedAt,
  };
}

export function toReleaseConfigOverlay(
  settings: ReleaseSettings,
  baseConfig?: ReleaseConfig,
): ReleaseConfig {
  return {
    ...baseConfig,
    ...(settings.repository ? { repository: settings.repository } : {}),
    controlPlane: {
      ...baseConfig?.controlPlane,
      ...(settings.repository ? { repository: settings.repository } : {}),
      ...(settings.platformPackage ? { platformPackage: settings.platformPackage } : {}),
      ...(settings.promoteWorkflow ? { promoteWorkflow: settings.promoteWorkflow } : {}),
      ...(settings.smokeWorkflow ? { smokeWorkflow: settings.smokeWorkflow } : {}),
      ...(settings.candidateWorkflow ? { candidateWorkflow: settings.candidateWorkflow } : {}),
    },
    publish: {
      ...baseConfig?.publish,
      stableTag: settings.channels.stableTag,
      canaryTag: settings.channels.canaryTag,
    },
    reliability: {
      ...baseConfig?.reliability,
      ...(settings.repository ? { repository: settings.repository } : {}),
      minSampleSize: settings.reliability.minSampleSize,
      staleAfterHours: settings.reliability.staleAfterHours,
      maxSyncRuns: settings.reliability.maxSyncRuns,
      maxJobDetailFetches: settings.reliability.maxJobDetailFetches,
      cfrScope: settings.reliability.cfrScope,
      eligibleRerunJobs: settings.reliability.eligibleRerunJobs,
      workflowMappings: settings.reliability.workflowMappings,
    },
  };
}
