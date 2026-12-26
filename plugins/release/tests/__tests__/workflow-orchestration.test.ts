import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '../../../..');

describe('unified release workflow orchestration (S-408.5)', () => {
  it('defines release-platform.yml orchestrating @kb-labs/release, @kb-labs/github, and builtin:approval', () => {
    const content = readFileSync(resolve(repoRoot, '.kb/workflows/release-platform.yml'), 'utf8');
    expect(content).toContain('name: release-platform');
    expect(content).toContain('on:');
    expect(content).toContain('manual: true');
    expect(content).toContain('inputs:');
    expect(content).toContain('phases:');
    expect(content).toContain('jobs:');
    expect(content).toContain('uses: builtin:approval');
    expect(content).toContain('node ./cli/bin/dist/bin.js release train plan');
    expect(content).toContain('node ./cli/bin/dist/bin.js release train changelog show');
    expect(content).toContain('node ./cli/bin/dist/bin.js release train dry run');
    expect(content).toContain('node ./cli/bin/dist/bin.js release train run --plan');
    expect(content).toContain('--executor github');
    expect(content).toContain('renderReleasePrBody');
    expect(content).toContain('automated-release');
    expect(content).toContain('release versions publish');
    expect(content).toContain('--plan-sha256');
    expect(content).toContain('release train resume run');
    expect(content).toContain('release versions update');
    expect(content).toContain("if: ${{ inputs.channel == 'stable' }}");
    expect(content).toContain('::kb-output::');
    expect(content).toContain('owner: "${{ steps.plan.outputs.owner }}"');
    expect(content).toContain('repo: "${{ steps.plan.outputs.repo }}"');
    expect(content).toContain('body: "${{ steps.changelog.outputs.prBody }}"');
    expect(content).not.toMatch(/^ {10}repository:/m);

    for (const action of [
      'plugin:@kb-labs/github/create-branch',
      'plugin:@kb-labs/github/create-pr',
      'plugin:@kb-labs/github/enable-auto-merge',
      'plugin:@kb-labs/github/create-tag',
      'plugin:@kb-labs/github/publish-release',
    ]) {
      expect(content).toContain(`uses: ${action}`);
    }
    expect(content).not.toContain('\t');

    const imagesWf = readFileSync(resolve(repoRoot, '.github/workflows/publish-platform-images.yml'), 'utf8');
    expect(imagesWf).toContain('org.opencontainers.image.vendor=KB Labs');
    expect(imagesWf).toContain('org.opencontainers.image.url=https://kblabs.ru');
    expect(imagesWf).toContain('io.kblabs.release.orchestrator=kb-labs');
    expect(imagesWf).toContain('io.kblabs.release.tool=@kb-labs/release');
    expect(imagesWf).toContain("io.kblabs.release.channel=${{ inputs.channel || 'stable' }}");
  });

  it('defines release-package.yml publishing independent targets strictly to Marketplace Registry', () => {
    const content = readFileSync(resolve(repoRoot, '.kb/workflows/release-package.yml'), 'utf8');
    expect(content).toContain('name: release-package');
    expect(content).toContain('manual: true');
    expect(content).toContain('uses: builtin:approval');
    expect(content).toContain('plugin:*|adapter:*');
    expect(content).toContain('pnpm kb release artifact publish');
    expect(content).toContain('--target "${{ inputs.target }}"');
    expect(content).toContain('--allow-breaking');

    for (const action of [
      'plugin:@kb-labs/github/create-branch',
      'plugin:@kb-labs/github/create-pr',
      'plugin:@kb-labs/github/enable-auto-merge',
      'plugin:@kb-labs/github/create-tag',
      'plugin:@kb-labs/github/publish-release',
    ]) {
      expect(content).toContain(`uses: ${action}`);
    }
    expect(content).not.toContain('\t');
  });

  it('keeps isolated RC workflow intact', () => {
    const rc = readFileSync(resolve(repoRoot, '.kb/workflows/release-prepare-rc.yml'), 'utf8');
    expect(rc).toContain('name: release-prepare-rc');
    expect(rc).toContain('prepare-rc-identity.mjs');
  });
});
