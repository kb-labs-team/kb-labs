import { afterEach, describe, expect, it } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { QualitySnapshotStore } from '../../../src/core/index.js';
import { defaultQualityConfig } from '../../../src/contracts/index.js';
import snapshotCommand from '../../../src/cli/commands/snapshot.js';
import { createTempWorkspace, withQualityConfig, type TempWorkspace } from '../../helpers/temp-workspace.js';

interface SnapshotFlags {
  json?: boolean;
  'dry-run'?: boolean;
}

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:snapshot', () => {
  it('QSNAP-01: collects real metrics and persists snapshot to disk', async () => {
    ws = createTempWorkspace('kb-quality-snapshot-save-');
    ws.addPackage({
      relDir: 'core/core',
      name: '@kb-labs/core',
      files: { 'src/index.ts': 'export const ok = true;\n' },
    });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: ws.rootDir });

    const result = await withQualityConfig(
      { ...defaultQualityConfig, knip: { enabled: false } },
      () => snapshotCommand.execute(ctx as never, mockCLIInput<SnapshotFlags>()),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    const saved = new QualitySnapshotStore(ws.rootDir).load();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.score).toBe(100);
  });

  it('QSNAP-02: --json outputs persisted snapshot data', async () => {
    ws = createTempWorkspace('kb-quality-snapshot-json-');
    ws.addPackage({
      relDir: 'core/core',
      name: '@kb-labs/core',
      files: { 'src/index.ts': 'export const ok = true;\n' },
    });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: ws.rootDir });

    const result = await withQualityConfig(
      { ...defaultQualityConfig, knip: { enabled: false } },
      () => snapshotCommand.execute(ctx as never, mockCLIInput<SnapshotFlags>({ flags: { json: true } })),
    );

    expect(result).toMatchObject({ score: 100, grade: 'A' });
    expect(captured.json).toHaveLength(0);
  });

  it('QSNAP-03: --dry-run shows intent without writing snapshot to disk', async () => {
    ws = createTempWorkspace('kb-quality-snapshot-dry-');
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: ws.rootDir });

    const result = await snapshotCommand.execute(ctx as never, mockCLIInput<SnapshotFlags>({ flags: { 'dry-run': true } }));

    expect(result).not.toHaveProperty('ok');
    expect(new QualitySnapshotStore(ws.rootDir).load()).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
  });
});
