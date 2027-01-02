import type { AdapterManifest } from '@kb-labs/sdk/adapters';

export const manifest: AdapterManifest = {
  schema: 'kb.adapter/1',
  manifestVersion: '1.0.0',
  id: '@kb-labs/adapters-workspace-worktree',
  name: 'Git Worktree Workspace Provider',
  version: '2.123.0',
  description: 'Creates isolated git worktrees for pipeline execution',
  author: 'KB Labs Team',
  license: 'KBPL-1.1',
  type: 'core',
  implements: 'IWorkspaceProvider',
  networkRequired: false,
  contexts: ['workspace'],
  capabilities: {
    custom: {
      provider: 'worktree',
      isolation: true,
      gitSubmodules: true,
    },
  },
  configSchema: {
    worktreeDir: {
      type: 'string',
      default: '.worktrees',
      description: 'Directory where worktrees are created (relative to repo root)',
    },
    branch: {
      type: 'string',
      default: 'main',
      description: 'Default branch to create worktrees from',
    },
    initSubmodules: {
      type: 'boolean',
      default: true,
      description: 'Initialize git submodules in worktree',
    },
  },
};
