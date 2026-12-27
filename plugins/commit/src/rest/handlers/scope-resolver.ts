import { assertRelativePath, resolveDirectory } from '../../core/contained-path.js';
import type { CommitScope } from '../../contracts/index.js';

/**
 * Resolves a scope id to an absolute filesystem path.
 *
 * Looks up the scope in the provided scopes array by id.
 * Falls back to treating the id as a relative path from baseCwd.
 *
 * @param baseCwd  - Workspace root (ctx.cwd)
 * @param scopeId  - Scope identifier, e.g. "root", "public/kb-labs"
 * @param scopes   - Configured scopes from CommitPluginConfig.scope.scopes
 */
export function resolveScopePath(
  baseCwd: string,
  scopeId: string = 'root',
  scopes?: CommitScope[],
): string {
  const normalizedScopeId = scopeId.trim() || 'root';
  assertRelativePath(normalizedScopeId);
  const scopeDef = scopes?.find((s) => s.id === normalizedScopeId);
  const relativePath = scopeDef?.path ?? (normalizedScopeId === 'root' ? '.' : normalizedScopeId);
  return resolveDirectory(baseCwd, relativePath);
}
