/**
 * @module @kb-labs/cli-commands/marketplace/scope
 *
 * Client-side scope resolution for marketplace CLI commands. Project scope
 * is resolved from the platform registry; repository files do not establish
 * project membership.
 *
 * Rules (`S-435.2`):
 *  - `--scope` always overrides detection.
 *  - `project` is the default when cwd is inside a registered project.
 *  - Otherwise mutating commands fail with actionable `--scope` guidance
 *    instead of silently falling back to `platform`.
 *  - Read-only queries (`list`) default to `all` when outside any project.
 */

import { findRegisteredProjectRoot, resolveProjectRoot } from '@kb-labs/core-workspace';
import type { MarketplaceScope, MarketplaceQueryScope } from '@kb-labs/marketplace-contracts';

export const SCOPE_FLAG_CHOICES: readonly MarketplaceScope[] = ['platform', 'project'];
export const QUERY_SCOPE_FLAG_CHOICES: readonly MarketplaceQueryScope[] = ['platform', 'project', 'all'];

export interface ResolvedCliScope {
  scope: MarketplaceScope;
  projectRoot?: string;
  /** How the scope was determined — surfaces in --verbose logs. */
  reason: 'flag' | 'auto-detect';
}

export interface ResolvedCliQueryScope {
  scope: MarketplaceQueryScope;
  projectRoot?: string;
  reason: 'flag' | 'auto-detect' | 'fallback';
}

/**
 * Resolve the effective scope for a mutating command (`link`, `unlink`,
 * `install`, `remove`, ...). Never silently falls back to `platform` outside
 * a registered project (`S-435.2`).
 */
export async function resolveCliScope(
  cwd: string,
  flag: string | undefined,
): Promise<ResolvedCliScope> {
  if (flag) {
    assertMutatingScope(flag);
    if (flag === 'project') {
      const { rootDir: projectRoot } = await resolveProjectRoot({ cwd });
      return { scope: 'project', projectRoot, reason: 'flag' };
    }
    return { scope: 'platform', reason: 'flag' };
  }

  const projectRoot = await findRegisteredProjectRoot(cwd);
  if (projectRoot) {
    return { scope: 'project', projectRoot, reason: 'auto-detect' };
  }
  throw new CliScopeError(
    'SCOPE_REQUIRED',
    'Current directory is not inside a registered project. Pass --scope platform for a platform-wide change, or run inside a registered project (or pass --scope project after `kb project add`).',
  );
}

/**
 * Resolve the effective scope for a read-only command (`list`, `doctor`).
 * Accepts `'all'` as an explicit flag value and defaults to `'all'` outside
 * any registered project.
 */
export async function resolveCliQueryScope(
  cwd: string,
  flag: string | undefined,
): Promise<ResolvedCliQueryScope> {
  if (flag === 'all') {
    const projectRoot = await findRegisteredProjectRoot(cwd);
    return { scope: 'all', projectRoot, reason: 'flag' };
  }
  if (flag) {
    const base = await resolveCliScope(cwd, flag);
    return { scope: base.scope, projectRoot: base.projectRoot, reason: base.reason };
  }
  const projectRoot = await findRegisteredProjectRoot(cwd);
  if (projectRoot) {
    return { scope: 'project', projectRoot, reason: 'auto-detect' };
  }
  return { scope: 'all', reason: 'fallback' };
}

function assertMutatingScope(value: string): asserts value is MarketplaceScope {
  if (!SCOPE_FLAG_CHOICES.includes(value as MarketplaceScope)) {
    throw new CliScopeError(
      'SCOPE_INVALID',
      `--scope must be one of: ${SCOPE_FLAG_CHOICES.join(', ')} (got ${JSON.stringify(value)})`,
    );
  }
}

export class CliScopeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'CliScopeError';
  }
}

export function scopeBody(ctx: ResolvedCliScope | ResolvedCliQueryScope): {
  scope: MarketplaceScope | MarketplaceQueryScope;
  projectRoot?: string;
} {
  return {
    scope: ctx.scope,
    ...(ctx.projectRoot ? { projectRoot: ctx.projectRoot } : {}),
  };
}
