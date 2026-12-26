import * as path from 'node:path';
import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { post } from '../http.js';
import { resolveCliScope, scopeBody, CliScopeError } from '../scope.js';

interface InstallFlags {
  dev?: boolean;
  replace?: boolean;
  json?: boolean;
  scope?: string;
  token?: string;
  'approve-permissions'?: boolean;
  'dry-run'?: boolean;
}

function isLocalSpec(spec: string): boolean {
  const trimmed = spec.trim();
  return (
    trimmed.startsWith('file:') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~/') ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    /\.(tgz|tar\.gz)$/i.test(trimmed)
  );
}

function normalizeInstallSpec(spec: string, cwd: string): string {
  const trimmed = spec.trim();
  if (!isLocalSpec(trimmed) || trimmed.startsWith('file:') || trimmed.startsWith('~/') || path.isAbsolute(trimmed)) {
    return trimmed;
  }
  return path.resolve(cwd, trimmed);
}

function splitPackageSpec(spec: string): { canonicalId: string; targetVersion?: string } {
  const trimmed = spec.trim();
  if (trimmed.startsWith('@')) {
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx > 0) {
      const atIdx = trimmed.indexOf('@', slashIdx + 1);
      if (atIdx > 0) {
        return { canonicalId: trimmed.slice(0, atIdx), targetVersion: trimmed.slice(atIdx + 1) };
      }
    }
    return { canonicalId: trimmed };
  }
  const atIdx = trimmed.indexOf('@');
  if (atIdx > 0) {
    return { canonicalId: trimmed.slice(0, atIdx), targetVersion: trimmed.slice(atIdx + 1) };
  }
  return { canonicalId: trimmed };
}

interface PlanResponse {
  ok?: boolean;
  data?: {
    permissionsFingerprint?: string;
    targetDigest?: string;
  };
}

interface InstallInput {
  argv?: string[];
  flags?: InstallFlags;
}

interface InstalledEntry {
  id: string;
  version: string;
  primaryKind: string;
  source: 'registry' | 'npm' | 'local';
  signatureStatus: 'verified' | 'unsigned' | 'not-applicable';
}

interface InstallResultData {
  installed: InstalledEntry[];
  warnings: string[];
  scope: string;
}

export default defineCommand<unknown, InstallInput, InstallResultData>({
  id: 'marketplace:install',
  description: 'Install package(s) from marketplace',

  handler: {
    async intent(_ctx: PluginCommandContextV3, input: InstallInput) {
      const argv = input.argv ?? [];
      const packages = argv.length > 0 ? argv : ['(no packages specified)'];
      return {
        summary: `Install ${packages.join(', ')} from marketplace`,
        operations: packages.map(pkg => ({
          type: 'create' as const,
          resource: 'marketplace-package',
          details: { package: pkg },
        })),
      };
    },

    async execute(ctx: PluginCommandContextV3, input: InstallInput): Promise<CommandResult<InstallResultData>> {
      const argv = input.argv ?? [];
      const flags = (input.flags ?? input) as InstallFlags;

      if (argv.length === 0) {
        return validationError('Please specify at least one package to install', 'Usage: kb marketplace install <package>');
      }

      let scopeCtx;
      try {
        scopeCtx = await resolveCliScope(ctx.cwd, flags.scope);
      } catch (err) {
        if (err instanceof CliScopeError) {
          return validationError(err.message);
        } else {
          return handleError(err);
        }
              }

      try {
        const cwd = ctx.cwd ?? process.cwd();
        const specs = argv.map((spec) => normalizeInstallSpec(spec, cwd));
        let permissionApproval: Record<string, unknown> | undefined;
        if (flags['approve-permissions']) {
          if (specs.length !== 1) {
            return validationError(
              '--approve-permissions can only be used when installing a single package.',
              'Usage: kb marketplace install <package> --approve-permissions',
            );
          }
          const targetSpec = specs[0]!;
          const { canonicalId, targetVersion } = splitPackageSpec(targetSpec);
          const plan = await post<PlanResponse>('/packages/plan', {
            canonicalId,
            ...scopeBody(scopeCtx),
            ...(targetVersion ? { targetVersion } : {}),
            source: isLocalSpec(targetSpec) ? 'local' : 'registry',
          });
          const permissionsFingerprint = plan?.data?.permissionsFingerprint;
          const targetDigest = plan?.data?.targetDigest;
          permissionApproval = {
            approved: true,
            canonicalId,
            scope: scopeCtx.scope,
            ...(permissionsFingerprint ? { permissionsFingerprint } : {}),
            ...(targetDigest ? { targetDigest } : {}),
          };
        }
        const result = await post<InstallResultData>('/packages/install', {
          specs,
          dev: Boolean(flags.dev),
          ...(flags.replace ? { replace: true } : {}),
          ...(flags.token ? { token: flags.token } : {}),
          ...(permissionApproval ? { permissionApproval } : {}),
          ...scopeBody(scopeCtx),
        });

        const untrusted = result.installed.filter((p) => p.signatureStatus !== 'verified' && p.source === 'local');
        if (!flags.json) {
          ctx.ui?.success?.(`Marketplace install completed (${result.scope ?? scopeCtx.scope})`, {
            sections: [
              {
                header: 'Installed',
                items: result.installed.map(p => `${p.id}@${p.version} (${p.primaryKind}; ${p.signatureStatus}/${p.source})`),
              },
              ...(untrusted.length > 0
                ? [{
                    header: 'Trust required',
                    items: untrusted.map(p => `${p.id} is untrusted until approved. Review permissions and run: kb marketplace trust grant ${p.id}`),
                  }]
                : []),
              ...(result.warnings.length > 0
                ? [{ header: 'Warnings', items: result.warnings }]
                : []),
            ],
          });
        }

        return result;
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
