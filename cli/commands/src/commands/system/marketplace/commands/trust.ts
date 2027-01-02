import { defineCommand, useEnv, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';
import { createProjectRegistry, findProjectContainingPath, resolveProjectExecutionContext } from '@kb-labs/core-project-registry';

import { get, getGatewayJson, post } from '../http.js';
import { resolveCliScope, CliScopeError } from '../scope.js';

interface PluginRegistryEntry {
  pluginId?: string;
  manifest?: { permissions?: unknown };
}

interface ProjectSummaryEntry {
  id?: string;
  status?: string;
}

async function readManifestPermissionsFromRegistry(
  registryPath: string,
  packageId: string,
): Promise<{ found: boolean; permissions?: unknown }> {
  try {
    const res = await getGatewayJson<{
      data?: { manifests?: PluginRegistryEntry[] };
      manifests?: PluginRegistryEntry[];
    }>(registryPath);
    const manifests = res.data?.manifests ?? res.manifests ?? [];
    const match = manifests.find((entry) => entry.pluginId === packageId);
    if (!match) {
      return { found: false };
    }
    return { found: true, permissions: match.manifest?.permissions };
  } catch {
    return { found: false };
  }
}

async function resolvePluginManifestPermissions(
  packageId: string,
  _scope: 'platform' | 'project',
  projectId?: string,
): Promise<unknown> {
  const effectiveProjectId = projectId ?? useEnv('KB_PROJECT_ID');
  const candidates: string[] = [];
  if (effectiveProjectId) {
    candidates.push(`/api/v1/projects/${encodeURIComponent(effectiveProjectId)}/rest/plugins/registry`);
  }
  candidates.push('/api/v1/plugins/registry');

  for (const registryPath of candidates) {
    const result = await readManifestPermissionsFromRegistry(registryPath, packageId);
    if (result.found) {
      return result.permissions;
    }
  }

  // Fallback for secured / project-runtime-only hosts when no projectId was passed.
  try {
    const projectsRes = await getGatewayJson<{
      data?: ProjectSummaryEntry[];
      projects?: ProjectSummaryEntry[];
    }>('/api/v1/projects');
    const projects = projectsRes.data ?? projectsRes.projects ?? [];
    const firstActive = projects.find((project) => project.id && (!project.status || project.status === 'active'));
    if (firstActive?.id && firstActive.id !== effectiveProjectId) {
      const result = await readManifestPermissionsFromRegistry(
        `/api/v1/projects/${encodeURIComponent(firstActive.id)}/rest/plugins/registry`,
        packageId,
      );
      if (result.found) {
        return result.permissions;
      }
    }
  } catch {
    // Best-effort lookup: standalone marketplace endpoints without a running
    // plugin registry fall back to server-side static permission resolution.
  }
  return undefined;
}

function createCliProjectRegistry() {
  const kbHome = useEnv('KB_HOME');
  return createProjectRegistry(kbHome ? { env: { ...process.env, KB_HOME: kbHome } } : undefined);
}

interface TrustFlags {
  json?: boolean;
  scope?: string;
  'project-id'?: string;
  kind?: string;
  version?: string;
  sha256?: string;
  source?: string;
  path?: string;
  'dev-path'?: boolean;
}

interface TrustInput {
  argv?: string[];
  flags?: TrustFlags;
}

export const trustList = defineCommand<unknown, TrustInput, { grants: unknown[]; topology?: string }>({
  id: 'marketplace:trust:list',
  description: 'List active platform-owned trust grants',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: TrustInput): Promise<CommandResult<{ grants: unknown[]; topology?: string }>> {
      const flags = (input.flags ?? input) as TrustFlags;
      try {
        const res = await get<{ data?: { grants?: unknown[]; topology?: string }; grants?: unknown[]; topology?: string }>('/trust');
        const data = res.data ?? res;
        const grants = data.grants ?? [];
        if (!flags.json) {
          ctx.ui?.success?.(`Trust grants (${grants.length})`, {
            sections: grants.length > 0 ? [{ header: 'Grants', items: grants.map((g) => JSON.stringify(g)) }] : [],
          });
        }
        return { grants, ...(data.topology ? { topology: data.topology } : {}) };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});

export const trustGrant = defineCommand<unknown, TrustInput, { grant: unknown }>({
  id: 'marketplace:trust:grant',
  description: 'Grant explicit trust to an installed local package',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: TrustInput): Promise<CommandResult<{ grant: unknown }>> {
      const packageId = input.argv?.[0];
      const flags = (input.flags ?? input) as TrustFlags;
      if (!packageId) {
        return validationError('Specify a package ID to trust', 'Usage: kb marketplace trust grant <package-id> [--dev-path]');
      }

      const explicitProjectId = flags['project-id'] ?? useEnv('KB_PROJECT_ID');
      let scopeCtx: { scope: 'platform' | 'project'; projectRoot?: string };
      let effectiveProjectId = explicitProjectId;
      let effectiveProjectRoot: string | undefined;

      if (flags.scope === 'project' && explicitProjectId) {
        scopeCtx = { scope: 'project' };
      } else {
        try {
          scopeCtx = await resolveCliScope(ctx.cwd, flags.scope);
        } catch (err) {
          return err instanceof CliScopeError ? validationError(err.message) : handleError(err);
        }
        effectiveProjectRoot = scopeCtx.projectRoot;
      }

      if (scopeCtx.scope === 'project') {
        try {
          const registry = createCliProjectRegistry();
          if (effectiveProjectId) {
            const projectContext = await resolveProjectExecutionContext(registry, effectiveProjectId);
            effectiveProjectRoot = projectContext.projectRoot;
          } else if (effectiveProjectRoot) {
            const matched = await findProjectContainingPath(registry, effectiveProjectRoot);
            if (matched) {
              effectiveProjectId = matched.project.id;
              effectiveProjectRoot = matched.project.path;
            }
          }
        } catch {
          // Let the Marketplace API fail closed with 409 if an explicit projectId is unregistered,
          // or continue with scopeCtx.projectRoot when the registry is unavailable.
        }
      }

      try {
        const mode = flags['dev-path'] ? 'live-dev-path' : 'pinned';
        const query: Record<string, string> = { scope: scopeCtx.scope };
        if (scopeCtx.scope === 'project' && effectiveProjectRoot) {
          query.projectRoot = effectiveProjectRoot;
        }
        const list = await get<{
          entries?: Array<{
            id: string;
            package?: string;
            version?: string;
            primaryKind?: string;
            source?: string;
            artifactSha256?: string;
            resolvedPath?: string;
            link?: string;
          }>;
        }>('/packages', query);
        const installed = (list.entries ?? []).find(
          (entry) => entry.id === packageId || entry.package === packageId,
        );
        const resolvedId = installed?.id ?? packageId;
        const resolvedVersion = flags.version ?? installed?.version;
        const resolvedSha = flags.sha256 ?? installed?.artifactSha256;
        const resolvedPath = flags.path ?? installed?.link ?? installed?.resolvedPath;
        if (!resolvedVersion) {
          return validationError(
            `Package "${packageId}" is not installed in ${scopeCtx.scope} scope (or lacks a recorded version).`,
            'Install it first or pass --version explicitly.',
          );
        }
        if (mode === 'pinned' && !resolvedSha) {
          return validationError(
            `Pinned trust grant for "${packageId}" requires an artifact SHA-256 digest.`,
            'Pass --sha256 <64-hex> or use --dev-path for a local --link package in local topology.',
          );
        }
        if (mode === 'live-dev-path' && !resolvedPath) {
          return validationError(
            `Live dev path trust for "${packageId}" requires a linked local path.`,
            'Link the package with `kb marketplace link` or pass --path <dir>.',
          );
        }
        const resolvedKind = flags.kind ?? installed?.primaryKind ?? 'plugin';
        const resolvedPermissions = resolvedKind === 'plugin'
          ? await resolvePluginManifestPermissions(resolvedId, scopeCtx.scope, effectiveProjectId)
          : undefined;
        const res = await post<{ data?: { grant?: unknown }; grant?: unknown }>('/trust/grant', {
          id: resolvedId,
          kind: resolvedKind,
          scope: scopeCtx.scope,
          ...(scopeCtx.scope === 'project' && effectiveProjectId ? { projectId: effectiveProjectId } : {}),
          ...(scopeCtx.scope === 'project' && effectiveProjectRoot ? { projectRoot: effectiveProjectRoot } : {}),
          mode,
          version: resolvedVersion,
          source: flags.source ?? installed?.source ?? 'local',
          ...(resolvedSha ? { artifactSha256: resolvedSha } : {}),
          ...(resolvedPath ? { resolvedPath } : {}),
          ...(resolvedPermissions !== undefined ? { permissions: resolvedPermissions } : {}),
          ...(flags['dev-path'] ? { isLinked: true } : {}),
        });
        const grant = res.data?.grant ?? res.grant;
        if (!flags.json) {
          ctx.ui?.success?.(`Granted ${mode} trust for ${packageId} (${scopeCtx.scope})`);
        }
        return { grant };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});

export const trustRevoke = defineCommand<unknown, TrustInput, { revoked: boolean }>({
  id: 'marketplace:trust:revoke',
  description: 'Revoke explicit trust for a package',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: TrustInput): Promise<CommandResult<{ revoked: boolean }>> {
      const packageId = input.argv?.[0];
      const flags = (input.flags ?? input) as TrustFlags;
      if (!packageId) {
        return validationError('Specify a package ID to revoke trust from', 'Usage: kb marketplace trust revoke <package-id>');
      }
      try {
        let effectiveProjectId = flags['project-id'];
        if (flags.scope === 'project') {
          effectiveProjectId = flags['project-id'] ?? useEnv('KB_PROJECT_ID');
          if (!effectiveProjectId) {
            try {
              const scopeCtx = await resolveCliScope(ctx.cwd, 'project');
              if (scopeCtx.projectRoot) {
                const matched = await findProjectContainingPath(createCliProjectRegistry(), scopeCtx.projectRoot);
                effectiveProjectId = matched?.project.id;
              }
            } catch {
              // Handled cleanly by the validationError below.
            }
          }
          if (!effectiveProjectId) {
            return validationError(
              'Could not resolve a registered project ID for --scope project.',
              'Run inside a registered project or pass --project-id <id>.',
            );
          }
        }
        const res = await post<{ data?: { revoked?: boolean }; revoked?: boolean }>('/trust/revoke', {
          id: packageId,
          ...(flags.kind ? { kind: flags.kind } : {}),
          ...(flags.scope ? { scope: flags.scope } : {}),
          ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        });
        const revoked = Boolean(res.data?.revoked ?? res.revoked);
        if (!flags.json) {
          ctx.ui?.success?.(revoked ? `Revoked trust for ${packageId}` : `No active trust grant found for ${packageId}`);
        }
        return { revoked };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
