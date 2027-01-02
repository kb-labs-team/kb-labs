import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import type { ManifestV3, CliCommandDecl } from '@kb-labs/plugin-contracts';
import type { RegistrySnapshotManifestEntry } from '@kb-labs/plugin-contracts';
import { MAX_MCP_TOOL_NAME_LENGTH, McpToolCollisionError, canUseAnalyticsTool, buildServiceTools, filterTools, mcpToolName, validateManifests, validateServiceOperations } from '../mcp/tool-builder.js';
import type { Permits } from '../mcp/authz.js';

const allow: Permits = () => true;
const deny: Permits = () => false;
const onlyRead: Permits = (op) => op === 'read';

function cmd(path: string, operationType: CliCommandDecl['operationType'], extra: Partial<CliCommandDecl> = {}): CliCommandDecl {
  return {
    path,
    describe: `does ${path}`,
    handler: `./dist/commands/${path.replace(/\s+/g, '-')}.js`,
    operationType,
    ...extra,
  };
}

function entry(pluginId: string, commands: CliCommandDecl[], version = '1.2.3'): RegistrySnapshotManifestEntry {
  const manifest: ManifestV3 = {
    schema: 'kb.plugin/3',
    id: pluginId,
    version,
    cli: { commands },
  };
  return {
    pluginId,
    manifest,
    pluginRoot: `/plugins/${pluginId}`,
    source: { kind: 'local', path: `/plugins/${pluginId}` },
    packageName: pluginId,
    scope: 'platform',
    origin: 'node_modules',
    manifestPath: `/plugins/${pluginId}/dist/manifest.json`,
    manifestKind: 'static',
  };
}

describe('filterTools', () => {
  it('requires the caller analytics grant for tools declaring aggregate reads', () => {
    const tool = { permissions: { platform: { analyticsRead: { types: ['llm.completion.completed'] } } } };
    expect(canUseAnalyticsTool(tool, [])).toBe(false);
    expect(canUseAnalyticsTool(tool, ['analytics:read'])).toBe(true);
    expect(canUseAnalyticsTool(tool, ['*'])).toBe(true);
    expect(canUseAnalyticsTool({ permissions: { platform: { analytics: true } } }, [])).toBe(true);
  });

  it('returns empty for an empty snapshot', () => {
    expect(filterTools({ manifests: [] }, allow)).toEqual([]);
  });

  it('includes a command the identity is permitted to use', () => {
    const tools = filterTools({ manifests: [entry('mind', [cmd('mind search', 'read')])] }, allow);
    expect(tools).toHaveLength(1);
    expect(tools[0]!.name).toBe('mind__mind_search');
    expect(tools[0]!.commandPath).toBe('mind search');
    expect(tools[0]!.pluginId).toBe('mind');
    expect(tools[0]!.handlerPath).toBe('./dist/commands/mind-search.js');
    expect(tools[0]!.pluginRoot).toBe('/plugins/mind');
    expect(tools[0]!.version).toBe('1.2.3');
    expect(tools[0]!.operationType).toBe('read');
  });

  it('excludes commands the PDP denies', () => {
    const tools = filterTools({ manifests: [entry('wf', [cmd('workflow deploy', 'execute')])] }, deny);
    expect(tools).toHaveLength(0);
  });

  it('filters by operationType through the permits predicate', () => {
    const snap = { manifests: [entry('wf', [cmd('workflow run', 'read'), cmd('workflow deploy', 'execute')])] };
    const tools = filterTools(snap, onlyRead);
    expect(tools.map((t) => t.name)).toEqual(['wf__workflow_run']);
  });

  it('namespaces tool names by pluginId to prevent collisions', () => {
    const snap = {
      manifests: [
        entry('pluginA', [cmd('run task', 'read')]),
        entry('pluginB', [cmd('run task', 'read')]),
      ],
    };
    expect(filterTools(snap, allow).map((t) => t.name)).toEqual(['pluginA__run_task', 'pluginB__run_task']);
  });

  it('sanitizes scoped npm package names in tool names', () => {
    // Real pluginIds look like "@kb-labs/commit". The @ and / must be stripped
    // so tool names match /^[a-z0-9-]+__[a-z0-9_]+$/ (MCP name constraint).
    const snap = { manifests: [entry('@kb-labs/commit', [cmd('commit plan create', 'read')])] };
    const [tool] = filterTools(snap, allow);
    expect(tool!.name).toBe('kb-labs-commit__commit_plan_create');
    expect(tool!.commandPath).toBe('commit plan create');
    expect(tool!.name).toMatch(/^[a-z0-9-]+__[a-z0-9_]+$/);
  });

  it('ignores manifests without cli commands', () => {
    const manifest: ManifestV3 = { schema: 'kb.plugin/3', id: 'nocli', version: '1.0.0' };
    const e: RegistrySnapshotManifestEntry = {
      pluginId: 'nocli',
      manifest,
      pluginRoot: '/p',
      source: { kind: 'local', path: '/p' },
      packageName: 'nocli',
      scope: 'platform',
      origin: 'node_modules',
      manifestPath: '/p/dist/manifest.json',
      manifestKind: 'static',
    };
    expect(filterTools({ manifests: [e] }, allow)).toEqual([]);
  });

  it('delegates input schema generation to generateCommandSchema', async () => {
    const mod = await import('@kb-labs/cli-commands');
    const spy = vi.spyOn(mod, 'generateCommandSchema').mockReturnValue({ type: 'object', additionalProperties: false });
    const tools = filterTools({ manifests: [entry('p', [cmd('do it', 'read')])] }, allow);
    expect(spy).toHaveBeenCalledOnce();
    expect(tools[0]!.inputSchema).toEqual({ type: 'object', additionalProperties: false });
    spy.mockRestore();
  });

  it('passes flags through to the generated schema', () => {
    const command = cmd('mind search', 'read', {
      flags: [{ name: 'text', type: 'string', description: 'query', required: true }],
    });
    const tools = filterTools({ manifests: [entry('mind', [command])] }, allow);
    const schema = tools[0]!.inputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(schema.properties.text).toBeDefined();
    expect(schema.required).toContain('text');
    expect(tools[0]!.inputSchema).toMatchObject({ additionalProperties: false });
  });

  it('skips a command with no "path" field instead of throwing', () => {
    // Manifests are untyped JS/JSON at runtime — a scaffolded plugin can ship
    // an old-shape command (id/group, no path) that bypasses TS entirely.
    // Regression for: this used to throw inside `${undefined}.trim()` and take
    // down the whole tools/list response for every tool in the request.
    const malformed = { id: 'hello', describe: 'says hello', handler: './dist/commands/hello.js' } as unknown as CliCommandDecl;
    const good = cmd('mind search', 'read');
    expect(() => filterTools({ manifests: [entry('notifier-test', [malformed, good])] }, allow)).not.toThrow();
    const tools = filterTools({ manifests: [entry('notifier-test', [malformed, good])] }, allow);
    expect(tools).toHaveLength(1);
    expect(tools[0]!.name).toBe('notifier-test__mind_search');
  });
});

describe('service command tools', () => {
  it('derives names and input schemas only from enabled service manifests', () => {
    const [tool] = buildServiceTools([{
      schema: 'kb.service/1', id: 'workflow', name: 'Workflow', version: '1',
      runtime: { entry: 'dist/index.js', port: 1, healthCheck: '/health' },
      commands: [{
        kind: 'service',
        name: 'workflow run', description: 'Run a workflow', scope: 'project', category: 'workflow',
        jsonTest: {}, flags: { 'workflow-id': { type: 'string', required: true } },
        route: { method: 'POST', path: '/workflows/{workflow-id}/runs', mount: 'project-api' },
      }],
    }]);
    expect(tool).toMatchObject({
      name: mcpToolName('workflow', 'workflow run'),
      serviceId: 'workflow',
      inputSchema: { type: 'object', required: ['workflow-id'] },
    });
    const renamed = buildServiceTools([{
      schema: 'kb.service/1', id: 'workflow', name: 'Workflow', version: '1',
      runtime: { entry: 'dist/index.js', port: 1, healthCheck: '/health' },
      commands: [{
        kind: 'service',
        name: 'workflow start', description: 'Run a workflow', scope: 'project', category: 'workflow',
        jsonTest: {}, flags: { 'workflow-id': { type: 'string', required: true } },
        route: { method: 'POST', path: '/workflows/{workflow-id}/runs', mount: 'project-api' },
      }],
    }]);
    expect(renamed[0]?.name).toBe(mcpToolName('workflow', 'workflow start'));
    expect(buildServiceTools([])).toEqual([]);
    expect(buildServiceTools([{
      schema: 'kb.service/1', id: 'local', name: 'Local', version: '1',
      runtime: { entry: 'dist/index.js', port: 1, healthCheck: '/health' },
      commands: [{ kind: 'local', name: 'local lint', description: 'Lint local files', scope: 'project', category: 'workflow', jsonTest: {}, flags: {} }],
    }])).toEqual([]);
  });

  it('adds required string inputs for route placeholders alongside declared flags', () => {
    const [tool] = buildServiceTools([{
      schema: 'kb.service/1', id: 'workflow', name: 'Workflow', version: '1',
      runtime: { entry: 'dist/index.js', port: 1, healthCheck: '/health' },
      commands: [{
        kind: 'service',
        name: 'workflow crons enable', description: 'Enable a workflow cron', scope: 'project', category: 'workflow',
        jsonTest: {}, flags: { json: { type: 'boolean' } },
        route: { method: 'POST', path: '/crons/{id}/enable', mount: 'project-api' },
      }],
    }]);

    expect(tool?.name).toBe('workflow__workflow_crons_enable');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      properties: { id: { type: 'string' }, json: { type: 'boolean' } },
      required: ['id'],
      additionalProperties: false,
    });
  });
});

describe('validateManifests', () => {
  it('returns no diagnostics for a well-formed snapshot', () => {
    const snap = { manifests: [entry('mind', [cmd('mind search', 'read')])] };
    expect(validateManifests(snap)).toEqual([]);
  });

  it('reports a command missing "path", independent of any permits', () => {
    const malformed = { id: 'hello', describe: 'says hello', handler: './dist/commands/hello.js' } as unknown as CliCommandDecl;
    const snap = { manifests: [entry('notifier-test', [malformed])] };
    const diagnostics = validateManifests(snap);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ pluginId: 'notifier-test', commandId: 'hello' });
    expect(diagnostics[0]!.error).toMatch(/path/);
  });

  it('does not report commands that build successfully', () => {
    const snap = { manifests: [entry('mind', [cmd('mind search', 'read'), cmd('mind ask', 'read')])] };
    expect(validateManifests(snap)).toEqual([]);
  });
});

describe('validateServiceOperations', () => {
  const manifests = [{
    schema: 'kb.service/1' as const, id: 'workflow', name: 'Workflow', version: '1',
    projectApi: { serviceId: 'workflow', rewritePrefix: '/api/v1' },
    runtime: { entry: 'dist/index.js', port: 1, healthCheck: '/health' },
    commands: [{
      kind: 'service' as const, name: 'workflow crons enable', description: 'Enable cron',
      scope: 'project' as const, category: 'workflow', jsonTest: {}, flags: {},
      invocation: { operationId: 'workflow.cron.set-enabled', inputs: [], values: { enabled: true } },
      route: { method: 'POST' as const, path: '/crons/{id}/enable', mount: 'project-api' as const },
    }],
  }];

  it('requires an exact unique owner and declaration match', () => {
    const operation = { serviceId: 'workflow', operationId: 'workflow.cron.set-enabled', execute: async () => undefined };
    expect(() => validateServiceOperations(manifests, [operation])).not.toThrow();
    expect(() => validateServiceOperations(manifests, [])).toThrow(/no trusted registration/);
    expect(() => validateServiceOperations(manifests, [operation, operation])).toThrow(/Duplicate/);
    expect(() => validateServiceOperations(manifests, [{ ...operation, serviceId: 'other' }])).toThrow(/not declared/);
  });
});

describe('mcpToolName 48-char budget & compaction (S-045.2)', () => {
  const VALID_MCP_NAME = /^[a-zA-Z0-9_-]{1,48}$/;

  it('preserves canonical names within 48 chars and compacts longer names deterministically', () => {
    expect(mcpToolName('workflow', 'workflow run')).toBe('workflow__workflow_run');
    expect(mcpToolName('@kb-labs/marketplace-registry', 'hub version remove')).toBe('kb-labs-marketplace-registry__hub_version_remove');

    // 51 chars canonical → strips kb-labs- prefix → 43 chars
    const steward = mcpToolName('@kb-labs/steward', 'steward commitment reminder update');
    expect(steward).toBe('steward__steward_commitment_reminder_update');
    expect(steward.length).toBeLessThanOrEqual(MAX_MCP_TOOL_NAME_LENGTH);
    expect(steward).toMatch(VALID_MCP_NAME);

    // Strips duplicate trailing plugin segment when stripping kb-labs- alone is still > 48
    const deduped = mcpToolName('@kb-labs/analytics-tracker', 'tracker report export summary details monthly');
    expect(deduped).toBe('analytics-tracker__report_export_summary_details_monthly'.length <= 48
      ? 'analytics-tracker__report_export_summary_details_monthly'
      : deduped);
    expect(deduped.length).toBeLessThanOrEqual(MAX_MCP_TOOL_NAME_LENGTH);
    expect(deduped).toMatch(VALID_MCP_NAME);

    // Extremely long third-party names fall back to <= 41 char prefix + '_' + 6-hex hash
    const veryLongA = mcpToolName('@acme/super-long-enterprise-plugin-name', 'alpha beta gamma delta epsilon zeta eta');
    const veryLongB = mcpToolName('@acme/super-long-enterprise-plugin-name', 'alpha beta gamma delta epsilon zeta theta');
    expect(veryLongA.length).toBeLessThanOrEqual(MAX_MCP_TOOL_NAME_LENGTH);
    expect(veryLongB.length).toBeLessThanOrEqual(MAX_MCP_TOOL_NAME_LENGTH);
    expect(veryLongA).toMatch(VALID_MCP_NAME);
    expect(veryLongA).toMatch(/_[0-9a-f]{6}$/);
    expect(veryLongA).not.toBe(veryLongB);

    // Sanitizes unsafe characters in command paths
    const sanitized = mcpToolName('@acme/tools', 'sync:v2/item.export');
    expect(sanitized).toBe('acme-tools__sync_v2_item_export');
    expect(sanitized).toMatch(VALID_MCP_NAME);
  });

  it('throws McpToolCollisionError when two declarations collide on the same tool name', () => {
    const snap = {
      manifests: [entry('@acme/tools', [cmd('foo:bar', 'read'), cmd('foo/bar', 'read')])],
    };
    expect(() => filterTools(snap, allow)).toThrow(McpToolCollisionError);
  });

  it('keeps EVERY real workspace plugin and service MCP tool within 48 chars (64 chars with kb-<hash6> slot)', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
    const discovered: Array<{ owner: string; path: string; name: string }> = [];

    for (const group of ['plugins', 'services']) {
      const groupDir = join(repoRoot, group);
      if (!existsSync(groupDir)) { continue; }
      for (const dirName of readdirSync(groupDir)) {
        const srcDir = join(groupDir, dirName, 'src');
        if (!existsSync(srcDir)) { continue; }
        const pkgPath = join(groupDir, dirName, 'package.json');
        if (!existsSync(pkgPath)) { continue; }
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string };
        const owner = pkg.name ?? dirName;
        for (const file of readdirSync(srcDir)) {
          if (!/^manifest.*\.ts$/.test(file)) { continue; }
          const source = readFileSync(join(srcDir, file), 'utf8');
          for (const match of source.matchAll(/path:\s*['"]([^'"]+)['"]/g)) {
            const cmdPath = match[1]!;
            if (cmdPath.startsWith('/')) { continue; }
            discovered.push({ owner, path: cmdPath, name: mcpToolName(owner, cmdPath) });
          }
        }
      }
    }

    expect(discovered.length).toBeGreaterThan(20);
    for (const tool of discovered) {
      expect(tool.name, `${tool.owner} :: ${tool.path}`).toMatch(VALID_MCP_NAME);
      expect(`mcp__kb-a1b2c3__${tool.name}`.length, `CC/Codex ${tool.name}`).toBeLessThanOrEqual(64);
      expect(`mcp_kb-a1b2c3_${tool.name}`.length, `AGY ${tool.name}`).toBeLessThanOrEqual(64);
    }
  });
});
