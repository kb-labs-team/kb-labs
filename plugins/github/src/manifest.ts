import { combinePermissions, kbPlatformPreset } from '@kb-labs/sdk';

const pluginPermissions = combinePermissions()
  .with(kbPlatformPreset)
  .with({
    network: {
      fetch: ['https://api.github.com/*'],
    },
    env: {
      read: [
        'GITHUB_API_URL',
        'GITHUB_WORKFLOW_TOKEN',
        'GITHUB_RELEASE_BOT_TOKEN',
        'GITHUB_APP_ID',
        'GITHUB_APP_PRIVATE_KEY',
        'GITHUB_APP_INSTALLATION_ID',
      ],
    },
  })
  .build();

export const manifest = {
  schema: 'kb.plugin/3' as const,
  id: '@kb-labs/github',
  version: '0.1.0',

  display: {
    name: 'GitHub',
    description: 'GitHub integration for issues, PRs, branches, tags, releases, and workflows',
    tags: ['github', 'integration', 'workflow'],
  },

  i18n: {
    locales: ['en', 'ru'],
  },

  platform: { requires: [], optional: [] },

  workflows: {
    handlers: [
      {
        id: 'fetch-issue',
        handler: './dist/handlers/fetch-issue.js#default',
        describe: 'Fetch a GitHub issue by number',
      },
      {
        id: 'post-comment',
        handler: './dist/handlers/post-comment.js#default',
        describe: 'Post a comment on a GitHub issue or PR',
      },
      {
        id: 'create-branch',
        handler: './dist/handlers/create-branch.js#default',
        describe: 'Create a new branch from a base branch',
      },
      {
        id: 'create-pr',
        handler: './dist/handlers/create-pr.js#default',
        describe: 'Create a pull request and optionally link it to an issue',
      },
      {
        id: 'enable-auto-merge',
        handler: './dist/handlers/enable-auto-merge.js#default',
        describe: 'Enable auto-merge on a GitHub pull request via GraphQL',
      },
      {
        id: 'create-tag',
        handler: './dist/handlers/create-tag.js#default',
        describe: 'Create an annotated or lightweight Git tag on GitHub',
      },
      {
        id: 'dispatch-workflow',
        handler: './dist/handlers/dispatch-workflow.js#default',
        describe: 'Dispatch a GitHub Actions workflow and return direct run details or poll for its run ID',
      },
      {
        id: 'get-workflow-run',
        handler: './dist/handlers/get-workflow-run.js#default',
        describe: 'Fetch metadata, attempt-specific jobs, and a redacted failure summary for a GitHub Actions workflow run',
      },
      {
        id: 'list-workflow-runs',
        handler: './dist/handlers/list-workflow-runs.js#default',
        describe: 'List historical GitHub Actions workflow runs with attempt-aware metadata',
      },
      {
        id: 'rerun-failed-jobs',
        handler: './dist/handlers/rerun-failed-jobs.js#default',
        describe: 'Rerun failed jobs for a GitHub Actions workflow run with optional job allowlist enforcement',
      },
      {
        id: 'publish-release',
        handler: './dist/handlers/publish-release.js#default',
        describe: 'Create or update a GitHub Release',
      },
    ],
  },

  permissions: pluginPermissions,
} as const;
