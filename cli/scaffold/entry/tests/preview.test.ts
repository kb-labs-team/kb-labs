import { describe, expect, it } from 'vitest';
import { previewPluginScaffold } from '../src/preview.js';

describe('plugin scaffold preview', () => {
  // case: S-003.13
  it('renders the selected blocks and exposes CLI and Studio wiring without writing', async () => {
    const preview = await previewPluginScaffold({ name: 'approvals', blocks: ['base', 'cli', 'studio'] });
    expect(preview.command).toContain('kb scaffold run plugin approvals');
    expect(preview.command).toContain('--dry-run');
    expect(preview.studioRemote).toContain("'./OverviewPage': './src/studio/pages/OverviewPage.tsx'");
    expect(preview.studioRemote).toContain("name: 'approvalsPlugin'");
    expect(preview.files).toHaveLength(19);
    expect(preview.files).toContain('scripts/verify-build.mjs');
    expect(preview.files).toContain('src/studio/css.d.ts');
    expect(preview.files).toContain('src/studio/pages/OverviewPage.tsx');
    expect(preview.files).toContain('src/cli/commands/ping.ts');
    expect(preview.cliCommands).toContain('approvals ping');
    expect(preview.studioPages).toContainEqual(expect.objectContaining({ route: '/p/approvals', entry: './OverviewPage' }));
  });
});
