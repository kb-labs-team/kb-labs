/**
 * config get — read one key, with the layer and file it came from.
 *
 * Without `--scope` the EFFECTIVE value is read (manifest defaults < generated
 * < platform user < project store < overlays, ADR-0052) and reported with its
 * provenance. With `--scope platform|project` only that scope's user config
 * file is read. Raw secrets are redacted; `${ENV_VAR}` references are shown.
 */

import {
  ConfigWriteError,
  buildConfigTrace,
  buildProvenance,
  configErrorEnvelope,
  loadEffectiveConfig,
  mergeOverlay,
  parseJsonc,
  projectSettingsPath,
  readProjectSettings,
  redactValue,
  resolveKeyPath,
  type ConfigLayerName,
  type ConfigTraceStep,
  type ValueProvenance,
} from '@kb-labs/core-config';
import { loadPlatformConfig, PlatformUserConfigSchema } from '@kb-labs/core-runtime';
import type { ErrorEnvelope } from '@kb-labs/core-platform';
import { defineSystemCommand, throwSystemCataloguedError, throwSystemCataloguedFailure, type CommandResult } from '@kb-labs/shared-command-kit';
import { getContextCwd } from '@kb-labs/shared-cli-ui';
import { promises as fsp } from 'node:fs';

import { generateExamples } from '../../../utils/generate-examples';
import { requireResolvedCatalog } from '../../../registry/discovery-state.js';
import {
  CONFIG_SCOPES,
  layerLabel,
  parseKeyPath,
  resolveConfigRoots,
  userConfigFileForScope,
  valueAtPath,
  manifestSettingsLayers,
  type ConfigScope,
} from './shared';

type Flags = {
  scope: { type: 'string'; description?: string; choices: readonly string[] };
  trace: { type: 'boolean'; description?: string };
  json: { type: 'boolean'; description?: string };
};

export type ConfigGetResult = CommandResult & {
  envelope?: ErrorEnvelope;
  key?: string;
  /** `effective` unless `--scope` was given. */
  scope?: ConfigScope | 'effective';
  found?: boolean;
  /** Redacted value (raw secrets never leave the process). */
  value?: unknown;
  layer?: ConfigLayerName;
  source?: string;
  /** Layers that contributed items to an array value (arrays concatenate), highest first. */
  contributors?: ValueProvenance['contributors'];
  /** True when more than one layer contributed or replaced this key. */
  overridden?: boolean;
  /** Ordered low-to-high history (redacted). */
  history?: ConfigTraceStep[];
};

/** Provenance of a key or of the closest leaf beneath / above it. */
function provenanceFor(
  provenance: Record<string, ValueProvenance>,
  segments: readonly string[],
): ValueProvenance | undefined {
  const dotted = segments.join('.');
  const exact = provenance[dotted];
  if (exact) {
    return exact;
  }
  // A container: report the highest-precedence layer among the leaves beneath it.
  const order: ConfigLayerName[] = ['overlay', 'project', 'container', 'local', 'platform', 'generated', 'manifest'];
  const beneath = Object.entries(provenance).filter(([key]) => key.startsWith(`${dotted}.`));
  for (const layer of order) {
    const hit = beneath.find(([, value]) => value.layer === layer);
    if (hit) {
      return { layer, source: hit[1].source };
    }
  }
  return undefined;
}

export const configGet = defineSystemCommand<Flags, ConfigGetResult>({
  name: 'get',
  scope: 'project',
  jsonTest: { safeArgs: ["platform.adapters"] },
  description: 'Read a configuration value and show which layer it came from',
  longDescription:
    'Reads one key (dotted path, for example platform.adapters.llm). By default the effective value is ' +
    'returned with its provenance (manifest, generated, platform, project or overlay layer). Use --scope to read ' +
    'only the user config file of one scope. Raw secrets are redacted; ${ENV_VAR} references are shown.',
  category: 'config',
  aliases: [],
  examples: generateExamples('config get', 'kb', [
    { flags: {}, description: 'platform.adapters.llm' },
    { flags: { scope: 'platform', json: true }, description: 'platform.adapterOptions.llm.defaultModel' },
  ]),
  flags: {
    scope: {
      type: 'string',
      description: 'Read only this scope (platform | project). Default: the effective merged value',
      choices: CONFIG_SCOPES,
    },
    trace: { type: 'boolean', description: 'Show layer override history for this key' },
    json: { type: 'boolean', description: 'Output machine-readable JSON' },
  },
  analytics: { command: 'config.get', startEvent: 'CONFIG_GET_STARTED', finishEvent: 'CONFIG_GET_FINISHED' },
  async handler(ctx, argv, flags) {
    try {
      const segments = parseKeyPath(argv[0]);
      const key = segments.join('.');

      const resolution = resolveKeyPath(PlatformUserConfigSchema, segments);
      if (resolution.status === 'unknown' && segments[0] !== 'plugins') {
        throw new ConfigWriteError('KB_CONFIG_UNKNOWN_KEY', `Unknown configuration key ${key}`, {
          path: key,
          suggestion: resolution.suggestion ?? '',
        }, {
          key: resolution.key,
          parent: resolution.parentPath,
          knownKeys: resolution.knownKeys.join(','),
        });
      }

      const scope = flags.scope as ConfigScope | undefined;
      const roots = await resolveConfigRoots(getContextCwd(ctx), scope === 'platform' ? 'platform' : 'required');

      if (scope) {
        const file = await userConfigFileForScope(roots, scope);
        let text: string;
        try {
          text = await fsp.readFile(file, 'utf8');
        } catch {
          return {  key, scope, found: false, source: file };
        }
        let document: unknown;
        try {
          document = parseJsonc(text);
        } catch (error) {
          throw new ConfigWriteError('KB_CONFIG_INVALID', `${file} is not valid JSONC: ${(error as Error).message}`, {
            path: file,
          });
        }
        const hit = valueAtPath(document, segments);
        return {

          key,
          scope,
          found: hit.found,
          value: hit.found ? redactValue(segments, hit.value) : undefined,
          layer: scope,
          source: file,
        };
      }

      if (!roots.projectId) {
        throwSystemCataloguedFailure({ code: 'KB_PROJECT_UNKNOWN', message: 'Effective config requires a registered project.', hint: `Run "kb project add ${roots.configRoot}" and retry "kb config get".`, details: { path: roots.configRoot } });
      }

      const runtimeConfig = await loadPlatformConfig({
        moduleUrl: import.meta.url,
        startDir: getContextCwd(ctx),
        loadEnvFile: false,
        projectId: roots.projectId,
        catalog: requireResolvedCatalog(),
      });
      const platform = await loadEffectiveConfig({
        platformRoot: roots.platformRoot,
        projectId: roots.projectId,
        pluginDefaults: manifestSettingsLayers(runtimeConfig),
      });
      const projectSettings = await readProjectSettings({ projectId: roots.projectId });
      const merged = mergeOverlay(platform?.data ?? {}, projectSettings) as Record<string, unknown>;
      const hit = valueAtPath(merged, segments);
      if (!hit.found) {
        return {  key, scope: 'effective', found: false, value: null };
      }
      const projectFile = projectSettingsPath({ projectId: roots.projectId });
      const projectHit = valueAtPath(projectSettings, segments);
      const platformLayers = (platform?.layers ?? [])
        .filter((layer) => layer.path !== projectFile)
        .map((layer) => ({
          ...layer,
          layer: layer.layer === 'project' ? 'platform' as const : layer.layer,
        }));
      const layers = projectHit.found
        ? [...platformLayers, { layer: 'project' as const, path: projectFile, data: projectSettings }]
        : platformLayers;
      const origin = provenanceFor(buildProvenance(layers, merged), segments);
      const traced = buildConfigTrace(layers, merged)[key];
      const history = traced?.history.map((step) => ({
        ...step,
        value: redactValue(segments, step.value),
      }));
      return {
        key,
        scope: 'effective',
        found: true,
        value: redactValue(segments, hit.value),
        layer: origin?.layer,
        source: origin?.source,
        contributors: origin?.contributors,
        ...(traced ? { overridden: traced.overridden, history } : {}),
      };
    } catch (error) {
      const envelope = configErrorEnvelope(error);
      throwSystemCataloguedError(envelope);
    }
  },
  formatter(result, ctx, flags) {
    if (!result.found) {
      ctx.ui.info(`${result.key} is not set${result.scope === 'effective' ? '' : ` in the ${result.scope} scope`}.`);
      return;
    }
    const printed = typeof result.value === 'string' ? result.value : JSON.stringify(result.value);
    // Value only, so `$(kb config get key)` stays usable; provenance is in --json and `config show`.
    ctx.ui.write(`${printed}\n`);
    if (flags.trace && result.history && result.history.length > 0) {
      for (const step of result.history) {
        const stepValue = typeof step.value === 'string' ? step.value : JSON.stringify(step.value);
        ctx.ui.write(`  ${step.action} [${step.layer}] ${stepValue} (${step.source})\n`);
      }
    }
    ctx.ui.debug?.(`layer: ${layerLabel(result.layer)}${result.source ? ` (${result.source})` : ''}`);
  },
});
