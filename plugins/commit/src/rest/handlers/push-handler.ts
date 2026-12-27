import { defineHandler, useConfig, type PluginContextV3, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import {
  COMMIT_CACHE_PREFIX,
  type PushRequest,
  type PushResponse,
  type PushResult,
  type CommitPluginConfig,
  resolveCommitConfig,
} from '../../contracts/index.js';
import { pushCommits, shouldRequireVaultPush } from '../../core/applier/index.js';
import type { VaultPushDelegate } from '../../core/types.js';
import { loadPlan, saveToHistory, clearPlan } from '../../core/storage/index.js';
import { resolveScopePath } from './scope-resolver';

export interface PushHandlerOptions {
  /** Optional Control-Plane vault push delegate for credential-free remote pushes */
  vaultPush?: VaultPushDelegate;
}

const SECRET_TOKEN_RE = /\b(gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|x-access-token)\b/i;
const URL_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s'"]+/g;
const SCP_REMOTE_RE = /\b[^@\s/:]+@[^:\s/]+:[^\s'"]+/g;
const SECRET_TOKEN_GLOBAL_RE = new RegExp(SECRET_TOKEN_RE.source, 'gi');

/**
 * Sanitize a git error message before sending it to analytics.
 * Strips URLs, SCP remotes, and credential/token patterns.
 */
export function sanitizeGitErrorForAnalytics(message?: string): string | undefined {
  if (!message) {
    return undefined;
  }
  return message
    .replace(URL_RE, '[REDACTED_URL]')
    .replace(SCP_REMOTE_RE, '[REDACTED_REMOTE]')
    .replace(SECRET_TOKEN_GLOBAL_RE, '[REDACTED_TOKEN]');
}

function resolveDefaultVaultPushDelegate(): VaultPushDelegate | undefined {
  const vaultPushUrl = process.env.KB_GIT_VAULT_PUSH_URL?.trim();
  if (vaultPushUrl) {
    const token = process.env.KB_GIT_VAULT_PUSH_TOKEN?.trim();
    return async ({ remote, branch, force, commitsToPush }) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
      };
      if (token) {
        headers.authorization = `Bearer ${token}`;
      }
      const response = await fetch(vaultPushUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          remote: sanitizeRemoteForAnalytics(remote) ?? remote,
          branch,
          force,
          commitsToPush,
        }),
      });
      if (!response.ok) {
        return {
          success: false,
          remote,
          branch,
          commitsPushed: 0,
          error: `Vault push delegate failed with status ${response.status}`,
        };
      }
      if (response.status === 204) {
        return {
          success: true,
          remote,
          branch,
          commitsPushed: commitsToPush,
        };
      }
      const payload = (await response.json()) as Partial<PushResult>;
      return {
        success: Boolean(payload.success),
        remote: payload.remote ?? remote,
        branch: payload.branch ?? branch,
        commitsPushed:
          typeof payload.commitsPushed === 'number'
            ? payload.commitsPushed
            : payload.success
              ? commitsToPush
              : 0,
        ...(payload.error ? { error: payload.error } : {}),
      };
    };
  }

  return undefined;
}

/**
 * Sanitize a git remote value before sending it to analytics.
 * Preserves plain remote aliases (e.g. "origin") and reduces URL / SCP remotes
 * to host-only so credentials, userinfo, query parameters, and tokens never leak.
 */
export function sanitizeRemoteForAnalytics(remote?: string): string | undefined {
  if (!remote) {
    return undefined;
  }
  const trimmed = remote.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.host || '[REDACTED_REMOTE]';
    } catch {
      return '[REDACTED_REMOTE]';
    }
  }
  const scpMatch = trimmed.match(/^(?:[^@\s/:]+@)?([^@\s/:]+):/);
  if (scpMatch?.[1]) {
    const host = scpMatch[1];
    return SECRET_TOKEN_RE.test(host) ? '[REDACTED_REMOTE]' : host;
  }
  if (trimmed.includes('@') || trimmed.includes('?') || trimmed.includes('#') || SECRET_TOKEN_RE.test(trimmed)) {
    return '[REDACTED_REMOTE]';
  }
  return trimmed;
}

/**
 * Build POST /push handler with optional vault push delegation.
 *
 * Pushes commits to the remote repository.
 * After successful push, saves plan to history and clears current plan.
 */
export function createPushHandler(options?: PushHandlerOptions) {
  return defineHandler({
    async execute(ctx: PluginContextV3, input: RestInput<unknown, PushRequest>): Promise<PushResponse> {
      const { scope = 'root', remote, force } = input.body ?? {};
      if (remote !== undefined && (typeof remote !== 'string' || remote.startsWith('-'))) {
        throw Object.assign(new Error('Invalid Git remote name'), {
          statusCode: 400,
          code: 'INVALID_GIT_REMOTE',
          hint: 'Use a remote name that does not start with a dash.',
        });
      }
      const analyticsRemote = sanitizeRemoteForAnalytics(remote);
      const startTime = Date.now();

      try {
        // Load the plan before pushing (we'll need it for history)
        const plan = await loadPlan(ctx.cwd, scope);

        // Resolve scope to actual directory path
        const fileConfig = await useConfig<Partial<CommitPluginConfig>>();
        const config = resolveCommitConfig(fileConfig ?? {});
        const scopeCwd = resolveScopePath(ctx.cwd, scope, config.scope?.scopes);

      // Push commits (git runs FROM scopeCwd)
      const vaultPush = options?.vaultPush ?? resolveDefaultVaultPushDelegate();
      const requireVaultPush = shouldRequireVaultPush(ctx);
      const result = await pushCommits(scopeCwd, {
        remote,
        force,
        scope,
        protectedBranches: config.git?.protectedBranches,
        requireVaultPush,
        ...(vaultPush ? { vaultPush } : {}),
      });

        // After successful push, save to history and clear the plan
        if (result.success && plan) {
          // Save to history with push result
          await saveToHistory(ctx.cwd, plan, {
            success: true,
            appliedCommits: [],
            errors: []
          }, scope);

          // Clear current plan
          await clearPlan(ctx.cwd, scope);

          // Clear applied status cache
          const appliedCacheKey = `${COMMIT_CACHE_PREFIX}plan-applied:${scope}`;
          await ctx.platform.cache.delete(appliedCacheKey);
        }

        // Track success/failure
        if (ctx.platform.analytics) {
          if (result.success) {
            await ctx.platform.analytics.track('commit.push.success', {
              scope,
              remote: analyticsRemote,
              force,
              commitsPushed: plan?.commits.length || 0,
              durationMs: Date.now() - startTime,
            });
          } else {
            await ctx.platform.analytics.track('commit.push.failed', {
              scope,
              remote: analyticsRemote,
              force,
              error: sanitizeGitErrorForAnalytics(result.error),
              durationMs: Date.now() - startTime,
            });
          }
        }

        return {
          result,
          scope,
        };
      } catch (error) {
        // Track error
        if (ctx.platform.analytics) {
          await ctx.platform.analytics.track('commit.push.error', {
            scope,
            remote: analyticsRemote,
            force,
            error: sanitizeGitErrorForAnalytics(error instanceof Error ? error.message : String(error)),
            durationMs: Date.now() - startTime,
          });
        }

        rethrowForRest(error);
      }
    },
  });
}

export default createPushHandler();
