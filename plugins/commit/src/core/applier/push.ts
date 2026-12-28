/**
 * Git push operations
 */

import { simpleGit, type SimpleGit } from 'simple-git';
import type { PushResult } from '../../contracts/index.js';
import type { PushOptions } from '../types';
import { getCurrentBranch, isProtectedBranch } from '../analyzer/git-status';

export interface PushCommitsOptions extends PushOptions {
  /** Fail closed before git fetch/push when no vaultPush delegate is supplied. */
  requireVaultPush?: boolean;
}

export interface VaultPushPolicyContext {
  readonly mode?: 'local' | 'secured';
  readonly runtimeMode?: 'local' | 'secured';
  readonly executionHostType?: 'local' | 'cloud';
}

/**
 * Determine whether git push must delegate through the Control-Plane vault push
 * bridge. Cloud execution nodes never allow `KB_ALLOW_LOCAL_GIT_PUSH` bypass.
 */
export function shouldRequireVaultPush(ctx?: VaultPushPolicyContext): boolean {
  if (
    ctx?.executionHostType === 'cloud' ||
    process.env.KB_EXECUTION_HOST_TYPE === 'cloud' ||
    process.env.KB_DISTRIBUTED_EXECUTION === 'true'
  ) {
    return true;
  }
  const allowLocalPush = process.env.KB_ALLOW_LOCAL_GIT_PUSH === 'true';
  if (allowLocalPush) {
    return false;
  }
  return ctx?.runtimeMode === 'secured' || ctx?.mode === 'secured' || process.env.KB_SECURED_MODE === 'true';
}

/**
 * Push commits to remote repository
 *
 * @param cwd - Working directory (repo root)
 * @param options - Push options
 * @returns Push result
 */
export async function pushCommits(cwd: string, options?: PushCommitsOptions): Promise<PushResult> {
  const git: SimpleGit = simpleGit(cwd);
  const remote = options?.remote || 'origin';

  try {
    // Get current branch
    const branch = await getCurrentBranch(cwd);

    // Keep remote and ref names out of Git's option namespace. `git push --`
    // separates options from positional arguments, and rejecting leading `-`
    // also keeps those values safe for fetch and rev-list operations below.
    if (remote.startsWith('-') || branch.startsWith('-')) {
      return {
        success: false,
        remote,
        branch,
        commitsPushed: 0,
        error: `Refusing git push because remote and branch names cannot start with '-'.`,
      };
    }

    // Warn about protected branches with force push
    if (options?.force && isProtectedBranch(branch, options?.protectedBranches)) {
      return {
        success: false,
        remote,
        branch,
        commitsPushed: 0,
        error: `Refusing to force push to protected branch '${branch}'. This is dangerous and disabled by default.`,
      };
    }

    const requiresVaultPush =
      options?.requireVaultPush === true ||
      process.env.KB_EXECUTION_HOST_TYPE === 'cloud' ||
      process.env.KB_DISTRIBUTED_EXECUTION === 'true';
    if (requiresVaultPush && !options?.vaultPush) {
      return {
        success: false,
        remote,
        branch,
        commitsPushed: 0,
        error: 'Refusing unauthenticated local git push without a vault push delegate.',
      };
    }

    // Check how many commits ahead of remote (skip unauthenticated fetch when delegating)
    const commitsToPush = await countCommitsToPush(git, remote, branch, {
      skipFetch: Boolean(options?.vaultPush),
    });

    if (commitsToPush === 0) {
      return {
        success: true,
        remote,
        branch,
        commitsPushed: 0,
      };
    }

    if (options?.vaultPush) {
      const delegated = await options.vaultPush({
        cwd,
        remote,
        branch,
        force: Boolean(options.force),
        commitsToPush,
      });
      return delegated.error
        ? { ...delegated, error: redactSecrets(cleanGitError(delegated.error)) }
        : delegated;
    }

    // Push to remote
    const pushOptions = options?.force ? ['--force'] : [];
    await git.raw(['push', ...pushOptions, '--', remote, branch]);

    return {
      success: true,
      remote,
      branch,
      commitsPushed: commitsToPush,
    };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const message = redactSecrets(cleanGitError(raw));
    const branch = await getCurrentBranch(cwd).catch(() => 'unknown');

    return {
      success: false,
      remote,
      branch,
      commitsPushed: 0,
      error: message,
    };
  }
}

function redactSecrets(message: string): string {
  return message
    .replace(/(\bhttps?:\/\/)[^@\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer\s+)[^\s]+/gi, '$1[REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+)\b/g, '[REDACTED]');
}

function cleanGitError(message: string): string {
  return message
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('hint:'))
    .join('\n')
    .trim();
}

/**
 * Count commits ahead of remote
 */
async function countCommitsToPush(
  git: SimpleGit,
  remote: string,
  branch: string,
  options?: { skipFetch?: boolean }
): Promise<number> {
  try {
    if (!options?.skipFetch) {
      // First fetch to ensure we have latest remote refs
      await git.raw(['fetch', '--', remote, branch]);
    }

    // Count commits between remote and local
    const result = await git.raw([
      'rev-list',
      '--count',
      '--end-of-options',
      `${remote}/${branch}..HEAD`,
      '--',
    ]);

    return parseInt(result.trim(), 10) || 0;
  } catch {
    // If remote doesn't have the branch, all local commits need pushing
    try {
      const result = await git.raw(['rev-list', '--count', 'HEAD']);
      return parseInt(result.trim(), 10) || 0;
    } catch {
      return 0;
    }
  }
}
