import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { get } from '../http.js';
import { resolveCliQueryScope, CliScopeError } from '../scope.js';

type ListKind = 'all' | 'plugin' | 'adapter';

const VALID_KINDS: readonly ListKind[] = ['all', 'plugin', 'adapter'];

interface ListFlags {
  json?: boolean;
  scope?: string;
  kind?: string;
}

interface ListInput {
  argv?: string[];
  flags?: ListFlags;
}

export interface MarketplaceListPackageRow {
  id: string;
  version?: string;
  source: string;
  integrity?: string;
  primaryKind?: string;
  provides?: string[];
  enabled: boolean;
  scope: 'platform' | 'project';
}

interface ListApiResponse {
  entries: MarketplaceListPackageRow[];
  total: number;
}

export interface MarketplaceListResultData {
  packages: MarketplaceListPackageRow[];
}

function formatShortDigest(integrity: string | undefined): string {
  if (!integrity) { return '-'; }
  const match = /^(sha\d+)-(.+)$/.exec(integrity.trim());
  if (match) {
    return `${match[1]}:${match[2]!.slice(0, 8)}`;
  }
  return integrity.slice(0, 15);
}

function formatPackageTable(packages: MarketplaceListPackageRow[]): string[] {
  const headers = ['Package', 'Kind', 'Version', 'Scope', 'Status', 'Source', 'Digest'] as const;
  const rows = packages.map((pkg) => [
    pkg.id,
    pkg.primaryKind ?? 'unknown',
    pkg.version ? (pkg.version.startsWith('v') ? pkg.version : `v${pkg.version}`) : '-',
    pkg.scope,
    pkg.enabled === false ? 'disabled' : 'enabled',
    `(${pkg.source})`,
    formatShortDigest(pkg.integrity),
  ]);
  const widths = headers.map((header, idx) =>
    Math.max(header.length, ...rows.map((row) => (row[idx] ?? '').length)),
  );
  const formatRow = (cols: readonly string[]) =>
    cols.map((col, idx) => (idx === cols.length - 1 ? col : col.padEnd(widths[idx]!))).join('  ');

  return [formatRow(headers), ...rows.map(formatRow)];
}

export default defineCommand<unknown, ListInput, MarketplaceListResultData>({
  id: 'marketplace:list',
  description: 'List installed marketplace packages across plugins and adapters',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: ListInput): Promise<CommandResult<MarketplaceListResultData>> {
      const flags = (input.flags ?? input) as ListFlags;
      const rawKind = typeof flags.kind === 'string' && flags.kind.trim() ? flags.kind.trim() : 'all';

      if (!VALID_KINDS.includes(rawKind as ListKind)) {
        return validationError(`--kind must be one of: ${VALID_KINDS.join(', ')} (got ${JSON.stringify(rawKind)})`);
      }
      const kind = rawKind as ListKind;

      let scopeCtx;
      try {
        scopeCtx = await resolveCliQueryScope(ctx.cwd, flags.scope);
      } catch (err) {
        if (err instanceof CliScopeError) {
          return validationError(err.message);
        }
        return handleError(err);
      }

      try {
        const query: Record<string, string> = { scope: scopeCtx.scope };
        if (kind !== 'all') {
          query.kind = kind;
        }
        if (scopeCtx.projectRoot) {
          query.projectRoot = scopeCtx.projectRoot;
        }

        const data = await get<ListApiResponse>('/packages', query);
        const packages = data.entries ?? [];

        if (flags.json) {
          return { packages };
        }

        if (packages.length === 0) {
          ctx.ui?.info?.(`No packages installed (scope=${scopeCtx.scope}, kind=${kind}).`);
          return { packages };
        }

        const noun = packages.length === 1 ? 'package' : 'packages';
        ctx.ui?.success?.(`${packages.length} ${noun} (scope=${scopeCtx.scope}, kind=${kind})`, {
          sections: [{
            header: 'Packages',
            items: formatPackageTable(packages),
          }],
        });

        return { packages };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
