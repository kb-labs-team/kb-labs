import { describe, expect, it } from 'vitest';
import { buildCommands } from '../../src/contracts/build-commands.js';

describe('buildCommands', () => {
  it('accepts simple npm, pnpm, yarn, and rspack build/verify commands', () => {
    expect(buildCommands('pnpm build')).toEqual(['pnpm build']);
    expect(buildCommands('corepack pnpm run build')).toEqual(['corepack pnpm run build']);
    expect(buildCommands('npm run verify')).toEqual(['npm run verify']);
    expect(buildCommands('yarn build')).toEqual(['yarn build']);
    expect(buildCommands('./node_modules/.bin/rspack build --config rspack.studio.config.mjs')).toEqual([
      './node_modules/.bin/rspack build --config rspack.studio.config.mjs',
    ]);
  });

  it('strips trailing log redirection from the final build command', () => {
    expect(buildCommands('pnpm build > build.log 2>&1')).toEqual(['pnpm build']);
    expect(buildCommands('pnpm verify >> verify-out.log')).toEqual(['pnpm verify']);
  });

  it('accepts short-circuiting install and leading node preflight checks', () => {
    expect(buildCommands('node -e "process.exit(0)" && pnpm install && pnpm run build')).toEqual([
      'node -e "process.exit(0)"',
      'pnpm install',
      'pnpm run build',
    ]);
    expect(buildCommands("node --input-type=module -e 'console.log(1)' && npm add @scope/pkg && npm run verify")).toEqual([
      "node --input-type=module -e 'console.log(1)'",
      'npm add @scope/pkg',
      'npm run verify',
    ]);
  });

  it('rejects pipes, cd, fallbacks, command substitution, and trailing commands', () => {
    expect(buildCommands('cd packages/foo && pnpm build')).toBeUndefined();
    expect(buildCommands('pnpm build | tee out.log')).toBeUndefined();
    expect(buildCommands('pnpm build || true')).toBeUndefined();
    expect(buildCommands('pnpm build && echo done')).toBeUndefined();
    expect(buildCommands('node -e "$(id)" && pnpm build')).toBeUndefined();
    expect(buildCommands('node -e "console.log(`x`)" && pnpm build')).toBeUndefined();
    expect(buildCommands('pnpm install && node -e "1" && pnpm build')).toBeUndefined();
    expect(buildCommands('')).toBeUndefined();
  });
});
