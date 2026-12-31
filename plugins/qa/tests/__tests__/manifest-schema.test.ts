import { describe, expect, it } from 'vitest';
import { manifest } from '../../src/manifest.js';

describe('QA V3 manifest', () => {
  // case: S-477.1
  // case: S-477.3
  it('exposes only verb-last QA truth commands, excludes proposal decision from CLI/MCP, and drops DevKit wrappers', () => {
    const paths = manifest.cli.commands.map((command) => command.path);
    expect(paths).toEqual([
      'qa brief show',
      'qa verify run',
      'qa proposal list',
      'qa proposal create',
      'qa cases list',
      'qa cases inventory show',
      'qa cases validate',
      'qa coverage show',
      'qa ci evidence create',
      'qa ci evidence update',
      'qa ci overview show',
      'qa e2e flaky list',
      'qa e2e flaky update',
    ]);
    expect(paths).not.toContain('qa run');
    expect(paths).not.toContain('qa proposal decide');
    expect(paths.some((p) => p.startsWith('qa baseline'))).toBe(false);
  });

  // case: S-477.4
  // case: S-477.5
  it('declares standard kb.config.jsonc settings with userOverridable display keys, Tier-2 RBAC, and headless Studio attention', () => {
    expect(manifest.configSection).toBe('qa');
    expect(manifest.settings.userOverridable).toEqual(['defaultScope', 'attentionMode']);
    expect(manifest.rbac.permissions.map((p) => p.id)).toEqual([
      'verify',
      'propose',
      'decide',
      'manage',
      'ingest',
    ]);
    expect(manifest.studio.pages).toHaveLength(1);
    expect(manifest.studio.pages[0]?.route).toBe('/p/qa');
    expect(manifest.studio.panel).toEqual({ attentionEntry: './Attention' });
    expect(manifest.studio.settings).toEqual({
      pageId: 'qa.overview',
      query: { view: 'settings' },
    });
    expect(manifest.permissions.fs?.read).toContain('**');
    expect(manifest.permissions.fs?.write ?? []).not.toContain('**');
  });

  // case: S-477.6
  it('grants scoped platform.activity permissions and declares qa-proposal, qa-case, and qa-ci-slo activityReferences backed by GET routes', () => {
    expect(manifest.permissions.platform?.activity).toEqual({
      read: true,
      publish: true,
      update: true,
    });
    expect(manifest.activityReferences).toEqual([
      {
        kind: 'qa-proposal',
        permission: 'activity:read',
        route: '/proposals/:proposalId',
        href: '/p/qa?tab=review&proposal={id}',
      },
      {
        kind: 'qa-case',
        permission: 'activity:read',
        route: '/cases/:caseId',
        href: '/p/qa?tab=cases&case={id}',
      },
      {
        kind: 'qa-ci-slo',
        permission: 'activity:read',
        route: '/ci/overview',
        href: '/p/qa?tab=ci',
      },
    ]);
    const getRoutePaths = manifest.rest.routes
      .filter((r) => r.method === 'GET')
      .map((r) => r.path);
    expect(getRoutePaths).toContain('/proposals/:proposalId');
    expect(getRoutePaths).toContain('/cases/:caseId');
    expect(getRoutePaths).toContain('/ci/overview');
  });

  // case: S-203.21
  it('declares lowercase kebab-case CLI flag names so commands and MCP tools register cleanly', () => {
    const flags = manifest.cli.commands.flatMap((command) => command.flags ?? []);
    expect(flags.length).toBeGreaterThan(0);
    expect(flags.every((flag) => /^[a-z0-9-]+$/.test(flag.name))).toBe(true);
    expect(flags.map((flag) => flag.name)).toContain('run-id');
    expect(flags.map((flag) => flag.name)).toContain('exclude-job');
    expect(flags.map((flag) => flag.name)).toContain('dry-run');
  });
});
