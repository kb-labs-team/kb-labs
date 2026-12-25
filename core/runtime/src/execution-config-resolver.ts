/**
 * @module @kb-labs/core-runtime/execution-config-resolver
 *
 * Platform-owned live execution-scoped plugin config resolver (ADR-0064).
 *
 * Registered inside `kb-project-runtime` so every plugin execution resolves
 * the latest immutable snapshot (`manifest < ... < project < overlay < user`)
 * directly at execution entry without restarting the host or project runtime.
 */

import { resolvePluginSettingsDocument } from '@kb-labs/core-config';
import { ConfigAdapter } from './adapters/config-adapter.js';

export interface ExecutionConfigResolverInputLike {
  readonly descriptor: { readonly pluginId: string };
  readonly configSection: string;
  readonly cwd: string;
  readonly platformRoot?: string;
  readonly mode: 'local' | 'secured';
  readonly tenantId: string;
  readonly projectId?: string;
  readonly userId?: string;
}

export type ExecutionConfigResolverFn = (
  input: ExecutionConfigResolverInputLike,
) => Promise<unknown> | unknown;

export interface ExecutionConfigManifestEntry {
  readonly pluginId: string;
  readonly pluginRoot?: string;
  readonly manifest: {
    readonly configSection?: string;
    readonly settings?: {
      readonly schema?: unknown;
      readonly defaults?: Record<string, unknown>;
      readonly userOverridable?: readonly string[];
    };
  };
}

export interface CreateExecutionConfigResolverOptions {
  readonly platformRoot: string;
  readonly projectId: string;
  readonly storeRoot?: string;
  readonly getManifests: () => ReadonlyArray<ExecutionConfigManifestEntry>;
}

/**
 * Creates a live resolver that reads fresh platform/project/user revisions on
 * each execution entry while keeping every individual execution's snapshot immutable.
 */
export function createProjectExecutionConfigResolver(
  options: CreateExecutionConfigResolverOptions,
): ExecutionConfigResolverFn {
  const fallbackAdapter = new ConfigAdapter();

  return async (input) => {
    const manifests = options.getManifests();
    const matched = manifests.find(
      (entry) =>
        entry.pluginId === input.descriptor.pluginId &&
        entry.manifest.configSection === input.configSection,
    );

    if (!matched) {
      return fallbackAdapter.getConfig(input.configSection);
    }

    const doc = await resolvePluginSettingsDocument({
      platformRoot: input.platformRoot ?? options.platformRoot,
      projectId: input.projectId ?? options.projectId,
      storeRoot: options.storeRoot,
      configSection: input.configSection,
      manifestPath: matched.pluginRoot ? `${matched.pluginRoot}#manifest` : `${matched.pluginId}#manifest`,
      defaults: matched.manifest.settings?.defaults,
      settingsSchema: matched.manifest.settings?.schema,
      userOverridable: matched.manifest.settings?.userOverridable,
      userId: input.userId,
      tenantId: input.tenantId,
      scope: input.userId ? 'user' : 'project',
    });

    if (Object.keys(doc.effective).length === 0) {
      return fallbackAdapter.getConfig(input.configSection);
    }

    return doc.effective;
  };
}
