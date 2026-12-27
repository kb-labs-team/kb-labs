#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeCheckResult } from './lib/check-result.mjs';

const CHECK_NAME = 'adr-uniqueness';
const GIT_LS_MAX_BUFFER = 64 * 1024 * 1024;
const ADR_PATH_RE = /(?:^|\/)docs\/adr\/[^/]+\.md$/;
const ADR_ID_RE = /^(plugin-)?(?:ADR-)?(\d{4})-/i;

/**
 * Frozen historical duplicate ADR groups that predate the uniqueness check.
 * New collisions (and any extra file added to a frozen group) fail closed.
 * Notably, `docs/adr::0069` is NOT listed here — ADR-0069 collision was resolved
 * by renumbering Marketplace MCP Catalog to ADR-0070.
 */
export const HISTORICAL_DUPLICATE_ADR_GROUPS = Object.freeze({
  'core/docs/adr::0009': Object.freeze([
    'core/docs/adr/0009-cross-plugin-invocation.md',
    'core/docs/adr/0009-runtime-orchestration-building-blocks.md',
  ]),
  'core/docs/adr::0010': Object.freeze([
    'core/docs/adr/0010-profiles-v2-architecture.md',
    'core/docs/adr/0010-sandbox-execution-model.md',
  ]),
  'core/docs/adr::0011': Object.freeze([
    'core/docs/adr/0011-permission-and-quota-framework.md',
    'core/docs/adr/0011-unified-logging-system.md',
  ]),
  'core/docs/adr::0012': Object.freeze([
    'core/docs/adr/0012-ai-ready-log-enrichment.md',
    'core/docs/adr/0012-runtime-observability-and-tracing.md',
  ]),
  'core/docs/adr::0013': Object.freeze([
    'core/docs/adr/0013-causality-tracking.md',
    'core/docs/adr/0013-sandbox-ui-output-via-stdout.md',
  ]),
  'core/docs/adr::0014': Object.freeze([
    'core/docs/adr/0014-context-windows.md',
    'core/docs/adr/0014-unified-ui-output-api.md',
  ]),
  'core/docs/adr::0015': Object.freeze([
    'core/docs/adr/0015-execution-adapters.md',
    'core/docs/adr/0015-sensitive-data-detection.md',
  ]),
  'core/docs/adr::0016': Object.freeze([
    'core/docs/adr/0016-standalone-bootstrap-for-subprocess-execution.md',
    'core/docs/adr/0016-unified-observability-event-system.md',
  ]),
  'core/docs/adr::0017': Object.freeze([
    'core/docs/adr/0017-deno-style-sandbox-hardening.md',
    'core/docs/adr/0017-file-based-event-storage.md',
  ]),
  'core/docs/adr::0039': Object.freeze([
    'core/docs/adr/0039-adaptive-timeout-configuration.md',
    'core/docs/adr/0039-cross-process-adapter-architecture.md',
  ]),
  'core/docs/adr::0054': Object.freeze([
    'core/docs/adr/0054-async-local-storage-platform-context.md',
    'core/docs/adr/0054-workspace-identity-model.md',
  ]),
  'docs/adr::0001': Object.freeze([
    'docs/adr/0001-architecture-and-repository-layout.md',
    'docs/adr/0001-monorepo-consolidation.md',
  ]),
  'docs/adr::0004': Object.freeze([
    'docs/adr/0004-logger-enrichment-and-protection.md',
    'docs/adr/0004-versioning-and-release-policy.md',
  ]),
  'docs/adr::0005': Object.freeze([
    'docs/adr/0005-core-facade.md',
    'docs/adr/0005-use-devkit-for-shared-tooling.md',
  ]),
  'docs/adr::0006': Object.freeze([
    'docs/adr/0006-adopt-devkit-sync.md',
    'docs/adr/0006-profiles-resolution-order-and-runtime-metadata.md',
  ]),
  'docs/adr::0007': Object.freeze([
    'docs/adr/0007-cli-inspect-ux.md',
    'docs/adr/0007-drift-kit-check.md',
  ]),
  'docs/adr::0018': Object.freeze([
    'docs/adr/0018-ci-compute-budget-and-transparency.md',
    'docs/adr/0018-cli-namespace-ownership.md',
  ]),
  'docs/adr::0020': Object.freeze([
    'docs/adr/0020-identity-and-authentication.md',
    'docs/adr/0020-single-external-port.md',
  ]),
  'docs/adr::0023': Object.freeze([
    'docs/adr/0023-documentation-conventions-and-staleness-system.md',
    'docs/adr/0023-webhook-system.md',
  ]),
  'plugins/agents/docs/adr::0001': Object.freeze([
    'plugins/agents/docs/adr/0001-hybrid-react-tool-execution.md',
    'plugins/agents/docs/adr/0001-incremental-agent-tracing.md',
    'plugins/agents/docs/adr/0001-structured-agent-output-via-tools.md',
  ]),
  'plugins/agents/docs/adr::0002': Object.freeze([
    'plugins/agents/docs/adr/0002-context-compression.md',
    'plugins/agents/docs/adr/0002-specialist-output-verification.md',
  ]),
  'services/workflow/docs/adr::0019': Object.freeze([
    'services/workflow/docs/adr/0019-log-stream-separation.md',
    'services/workflow/docs/adr/0019-workflow-host-api-contract.md',
  ]),
});

export function findDuplicateAdrIssues(files, allowlist = HISTORICAL_DUPLICATE_ADR_GROUPS) {
  const groups = new Map();
  for (const rawFile of files) {
    const file = rawFile.replace(/\\/g, '/');
    if (!ADR_PATH_RE.test(file)) {
      continue;
    }
    const base = basename(file);
    const match = base.match(ADR_ID_RE);
    if (!match) {
      continue;
    }
    const prefix = (match[1] ?? '').toLowerCase();
    const id = match[2];
    const dir = dirname(file);
    const key = `${dir}::${prefix}${id}`;
    const list = groups.get(key) ?? [];
    list.push(file);
    groups.set(key, list);
  }

  const issues = [];
  for (const [key, groupFiles] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (groupFiles.length <= 1) {
      continue;
    }
    const sorted = [...groupFiles].sort();
    const frozen = allowlist[key];
    if (frozen) {
      const frozenSet = new Set(frozen);
      const extras = sorted.filter((file) => !frozenSet.has(file));
      if (extras.length === 0) {
        continue;
      }
      for (const extra of extras) {
        issues.push({
          check: CHECK_NAME,
          severity: 'error',
          file: extra,
          line: 1,
          message: `ADR number collision in ${key} (new file added to frozen historical group: ${frozen.join(', ')}). Pick the next unused ADR number.`,
        });
      }
      continue;
    }

    for (const file of sorted) {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file,
        line: 1,
        message: `Duplicate ADR number in ${key}: ${sorted.join(', ')}. Renumber new ADR to the next unused ID.`,
      });
    }
  }
  return issues;
}

function listTrackedFiles(cwd) {
  const out = execFileSync('git', ['ls-files'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: GIT_LS_MAX_BUFFER,
  }).trim();
  return out ? out.split(/\r?\n/).filter(Boolean) : [];
}

function main() {
  const issues = findDuplicateAdrIssues(listTrackedFiles(process.cwd()));
  writeCheckResult(issues);
  if (!process.env.KB_DEVKIT_CHECK_RESULT_FILE && issues.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
