'use strict';

const relevantPatterns = [
  /^tools\/(?:kb-create|kb-dev|clikit|kb-devkit)\//,
  /^core\/platform\//,
  /^core\/config\//,
  /^adapters\/(?:openai|vibeproxy)\//,
  /^services\/gateway\/app\/kb-create\.requirements\.json$/,
  /^(?:go\.work(?:\.sum)?|\.go-version|\.tool-versions)$/,
  /^(?:devkit\.yaml|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/,
  /^\.github\/(?:workflows\/|actions\/kb-create-install\/)/,
  /^\.goreleaser(?:[.-].*|\/.*)?$/,
  /^scripts\/ci\//,
  /^\.kb\/release\//,
  /^e2e\/(?:kb-create|_global|shared|scripts|platform|journey|publisher|delivery|deploy)\//,
  /^e2e\/docker-compose(?:\.[^/]+)?\.yml$/,
];

const unrelatedPackageRoots = new Set([
  'core', 'shared', 'sdk', 'cli', 'adapters', 'plugins', 'services', 'studio', 'sites',
]);
const unrelatedTopLevelRoots = new Set([
  'docs', 'infra', 'templates', '.agents', '.claude', '.kb', '.vscode', '.idea',
]);
const unrelatedE2ERoots = new Set([
  'auth', 'gateway', 'marketplace', 'marketplace-registry', 'mcp', 'mind',
  'oidc-idp', 'packages', 'plugins', 'rest-api', 'services', 'studio', 'testbed',
  'tests', 'verdaccio', 'workflows', 'fixtures',
]);

function isKnownUnrelated(file) {
  if (/^(?:docs\/|\.github\/ISSUE_TEMPLATE\/|\.github\/PULL_REQUEST_TEMPLATE\.md$|scripts\/checks\/|tools\/release\/|\.kb\/workflows\/)/.test(file)) return true;
  if (/\.md$/i.test(file) && !/^tools\/(?:kb-create|kb-dev|clikit)\//.test(file)) return true;
  const packageRoot = file.match(/^([^/]+)\//)?.[1];
  if (unrelatedPackageRoots.has(packageRoot) || unrelatedTopLevelRoots.has(packageRoot)) return true;
  const e2eRoot = file.match(/^e2e\/([^/]+)\//)?.[1];
  return unrelatedE2ERoots.has(e2eRoot);
}

function selectLauncherContracts(plan) {
  if (!plan || !Array.isArray(plan.changes) || !Array.isArray(plan.warnings)) {
    throw new Error('Invalid launcher contract selection input');
  }
  const paths = [];
  for (const change of plan.changes) {
    if (!change || !Array.isArray(change.paths) || change.paths.length === 0 ||
        change.paths.some((file) => typeof file !== 'string' || file.length === 0 || file.startsWith('/'))) {
      throw new Error('Invalid launcher contract selection input');
    }
    paths.push(...change.paths);
  }

  const warningTriggersLauncher = plan.warnings.some((w) => {
    const file = typeof w?.file === 'string' ? w.file : '';
    if (!file) return true;
    return relevantPatterns.some((pattern) => pattern.test(file)) || !isKnownUnrelated(file);
  });
  return warningTriggersLauncher || paths.some((file) => relevantPatterns.some((pattern) => pattern.test(file)) || !isKnownUnrelated(file));
}

exports.selectLauncherContracts = selectLauncherContracts;
