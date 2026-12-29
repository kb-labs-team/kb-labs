import type { QACase, QACaseCategory } from '../../contracts/index.js';

export interface QAModuleDescriptor {
  id: string;
  label: string;
}

const AREA_TO_MODULE: Record<string, QAModuleDescriptor> = {
  qa: { id: 'qa', label: 'QA & Verification' },
  quality: { id: 'qa', label: 'QA & Verification' },
  testing: { id: 'qa', label: 'QA & Verification' },
  ci: { id: 'qa', label: 'QA & Verification' },

  installer: { id: 'installer', label: 'Installer & Updates' },
  'kb-create': { id: 'installer', label: 'Installer & Updates' },
  install: { id: 'installer', label: 'Installer & Updates' },
  update: { id: 'installer', label: 'Installer & Updates' },
  upgrade: { id: 'installer', label: 'Installer & Updates' },
  onboarding: { id: 'installer', label: 'Installer & Updates' },
  demo: { id: 'installer', label: 'Installer & Updates' },

  cli: { id: 'cli', label: 'CLI & Launcher' },
  scaffold: { id: 'cli', label: 'CLI & Launcher' },
  devkit: { id: 'cli', label: 'CLI & Launcher' },
  tooling: { id: 'cli', label: 'CLI & Launcher' },
  'developer-experience': { id: 'cli', label: 'CLI & Launcher' },
  'developer-tooling': { id: 'cli', label: 'CLI & Launcher' },
  'developer-workspace': { id: 'cli', label: 'CLI & Launcher' },
  developer: { id: 'cli', label: 'CLI & Launcher' },

  gateway: { id: 'gateway-auth', label: 'Gateway, Auth & RBAC' },
  auth: { id: 'gateway-auth', label: 'Gateway, Auth & RBAC' },
  rbac: { id: 'gateway-auth', label: 'Gateway, Auth & RBAC' },
  security: { id: 'gateway-auth', label: 'Gateway, Auth & RBAC' },
  tenant: { id: 'gateway-auth', label: 'Gateway, Auth & RBAC' },

  host: { id: 'runtime-host', label: 'Host, Runtime & Sandbox' },
  runtime: { id: 'runtime-host', label: 'Host, Runtime & Sandbox' },
  sandbox: { id: 'runtime-host', label: 'Host, Runtime & Sandbox' },
  execution: { id: 'runtime-host', label: 'Host, Runtime & Sandbox' },
  'plugin-execution': { id: 'runtime-host', label: 'Host, Runtime & Sandbox' },
  platform: { id: 'runtime-host', label: 'Host, Runtime & Sandbox' },
  'platform-core': { id: 'runtime-host', label: 'Host, Runtime & Sandbox' },
  'rest-api': { id: 'runtime-host', label: 'Host, Runtime & Sandbox' },
  mcp: { id: 'runtime-host', label: 'Host, Runtime & Sandbox' },

  marketplace: { id: 'marketplace', label: 'Marketplace & Registry' },
  registry: { id: 'marketplace', label: 'Marketplace & Registry' },

  plugins: { id: 'plugins-config', label: 'Plugins & Configuration' },
  plugin: { id: 'plugins-config', label: 'Plugins & Configuration' },
  config: { id: 'plugins-config', label: 'Plugins & Configuration' },
  settings: { id: 'plugins-config', label: 'Plugins & Configuration' },
  projects: { id: 'plugins-config', label: 'Plugins & Configuration' },

  workflow: { id: 'workflows', label: 'Workflows & Automation' },
  workflows: { id: 'workflows', label: 'Workflows & Automation' },
  triggers: { id: 'workflows', label: 'Workflows & Automation' },

  agents: { id: 'agents-delivery', label: 'Agents, Commit & Review' },
  agent: { id: 'agents-delivery', label: 'Agents, Commit & Review' },
  commit: { id: 'agents-delivery', label: 'Agents, Commit & Review' },
  review: { id: 'agents-delivery', label: 'Agents, Commit & Review' },
  release: { id: 'agents-delivery', label: 'Agents, Commit & Review' },

  mind: { id: 'mind', label: 'Mind & Knowledge' },
  rag: { id: 'mind', label: 'Mind & Knowledge' },

  studio: { id: 'studio', label: 'Studio Shell & UI' },
  ui: { id: 'studio', label: 'Studio Shell & UI' },
  i18n: { id: 'studio', label: 'Studio Shell & UI' },
  preview: { id: 'studio', label: 'Studio Shell & UI' },
  'viewer-plugin': { id: 'studio', label: 'Studio Shell & UI' },

  adapters: { id: 'adapters', label: 'Adapters & Data' },
  storage: { id: 'adapters', label: 'Adapters & Data' },
  database: { id: 'adapters', label: 'Adapters & Data' },
  cache: { id: 'adapters', label: 'Adapters & Data' },
  llm: { id: 'adapters', label: 'Adapters & Data' },

  ops: { id: 'ops-deploy', label: 'Observability, Ops & Deploy' },
  finops: { id: 'ops-deploy', label: 'Observability, Ops & Deploy' },
  observability: { id: 'ops-deploy', label: 'Observability, Ops & Deploy' },
  logs: { id: 'ops-deploy', label: 'Observability, Ops & Deploy' },
  deploy: { id: 'ops-deploy', label: 'Observability, Ops & Deploy' },
  deployment: { id: 'ops-deploy', label: 'Observability, Ops & Deploy' },
  analytics: { id: 'ops-deploy', label: 'Observability, Ops & Deploy' },
  steward: { id: 'ops-deploy', label: 'Observability, Ops & Deploy' },
};

function humanizeSlug(slug: string): string {
  const clean = slug.trim().replace(/[-_]+/g, ' ');
  if (!clean) {
    return 'General';
  }
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

export function resolveModuleForArea(area: string): QAModuleDescriptor {
  const key = area.trim().toLowerCase();
  const mapped = AREA_TO_MODULE[key];
  if (mapped) {
    return mapped;
  }
  const head = key.split(/[/:._-]/)[0] ?? key;
  return AREA_TO_MODULE[head] ?? { id: key || 'general', label: humanizeSlug(key) };
}

export function resolveModuleForPath(relPath: string): QAModuleDescriptor {
  const normalized = relPath.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  const lower = normalized.toLowerCase();

  // Surface IDs (cli:kb <domain> ..., plugin:@scope/<domain>, adapter:..., kb-create:..., rest:..., e2e:...)
  if (lower.startsWith('kb-create:')) {
    return AREA_TO_MODULE.installer!;
  }
  if (lower.startsWith('adapter:')) {
    return AREA_TO_MODULE.adapters!;
  }
  if (lower.startsWith('cli:')) {
    const tokens = lower.slice('cli:'.length).trim().split(/\s+/);
    const domain = tokens[0] === 'kb' ? tokens[1] : tokens[0];
    if (domain && AREA_TO_MODULE[domain]) {
      return AREA_TO_MODULE[domain]!;
    }
    return AREA_TO_MODULE.cli!;
  }
  if (lower.startsWith('plugin:')) {
    const slug = lower.slice('plugin:'.length).replace(/^@[^/]+\//, '').split(/[-/]/)[0];
    if (slug && AREA_TO_MODULE[slug]) {
      return AREA_TO_MODULE[slug]!;
    }
    return AREA_TO_MODULE.plugins!;
  }
  if (lower.startsWith('rest:') || lower.startsWith('http:')) {
    if (lower.includes('/marketplace')) {return AREA_TO_MODULE.marketplace!;}
    if (lower.includes('/workflow')) {return AREA_TO_MODULE.workflow!;}
    if (lower.includes('/auth') || lower.includes('/rbac') || lower.includes('/tokens')) {return AREA_TO_MODULE.gateway!;}
    if (lower.includes('/plugins/qa') || lower.includes('/plugins/quality')) {return AREA_TO_MODULE.qa!;}
    if (lower.includes('/plugins/mind')) {return AREA_TO_MODULE.mind!;}
    if (lower.includes('/studio')) {return AREA_TO_MODULE.studio!;}
    return AREA_TO_MODULE.runtime!;
  }

  if (normalized.startsWith('tools/kb-create')) {
    return AREA_TO_MODULE.installer!;
  }
  if (normalized.startsWith('tools/kb-journey') || normalized.startsWith('plugins/qa') || normalized.startsWith('plugins/quality')) {
    return AREA_TO_MODULE.qa!;
  }
  if (normalized.startsWith('cli/') || normalized.startsWith('tools/kb-devkit')) {
    return AREA_TO_MODULE.cli!;
  }
  if (normalized.startsWith('services/gateway') || normalized.startsWith('e2e/gateway')) {
    return AREA_TO_MODULE.gateway!;
  }
  if (normalized.startsWith('services/marketplace') || normalized.startsWith('e2e/marketplace')) {
    return AREA_TO_MODULE.marketplace!;
  }
  if (normalized.startsWith('services/workflow') || normalized.startsWith('e2e/workflow')) {
    return AREA_TO_MODULE.workflow!;
  }
  if (normalized.startsWith('services/host') || normalized.startsWith('services/project-runtime') || normalized.startsWith('services/rest-api') || normalized.startsWith('services/mcp') || normalized.startsWith('core/plugin-')) {
    return AREA_TO_MODULE.runtime!;
  }
  if (normalized.startsWith('core/config') || normalized.startsWith('core/project-registry')) {
    return AREA_TO_MODULE.plugins!;
  }
  if (normalized.startsWith('adapters/')) {
    return AREA_TO_MODULE.adapters!;
  }
  if (normalized.startsWith('studio/') || normalized.startsWith('e2e/studio')) {
    return AREA_TO_MODULE.studio!;
  }
  if (normalized.startsWith('plugins/mind')) {
    return AREA_TO_MODULE.mind!;
  }
  if (normalized.startsWith('plugins/agents') || normalized.startsWith('plugins/commit') || normalized.startsWith('plugins/review') || normalized.startsWith('plugins/release')) {
    return AREA_TO_MODULE.agents!;
  }
  if (normalized.startsWith('plugins/ops') || normalized.startsWith('plugins/finops') || normalized.startsWith('tools/kb-deploy') || normalized.startsWith('tools/kb-monitor')) {
    return AREA_TO_MODULE.ops!;
  }
  if (normalized.startsWith('plugins/')) {
    return AREA_TO_MODULE.plugins!;
  }
  return { id: 'platform', label: 'Host, Runtime & Sandbox' };
}

/**
 * Partition every scenario into exactly one category so `in-release + outside-release + archived === totalCases`.
 * Note: per ADR-0073 and `docs/qa/README.md`, a `historical` case still marked `release: true` remains
 * an in-release obligation until retired cleanly.
 */
export function classifyCaseCategory(testCase: QACase): QACaseCategory {
  if (testCase.release) {
    return 'in-release';
  }
  if (testCase.status === 'historical') {
    return 'archived';
  }
  if (testCase.scope === 'r1') {
    return 'release-debt';
  }
  if (testCase.scope === 'post-r1') {
    return 'backlog';
  }
  if (testCase.scope === 'internal') {
    return 'internal';
  }
  return 'unclassified';
}
