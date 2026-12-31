import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { openNodeVerification } from '../../src/core/tools/node-verification.js';

describe.runIf(process.platform === 'darwin')('offline Node script', () => {
  let root: string;
  const selection = 'checks.cjs,lib.cjs';
  const open = (spec = selection) => openNodeVerification(root, spec, new AbortController().signal);
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'node-check-'));
    await writeFile(join(root, 'checks.cjs'), `
      const assert = require('node:assert/strict');
      assert.equal(require('./lib.cjs'), 42);
      assert.equal(process.env.HOME, undefined);
      assert.throws(() => require('node:fs').readFileSync('unused.cjs'));
      assert.throws(() => require('node:fs').writeFileSync('lib.cjs','changed'));
      assert.throws(() => require('node:child_process').execSync('pwd'));
      console.log('complete');
    `);
    await writeFile(join(root, 'lib.cjs'), 'module.exports = 41');
    await writeFile(join(root, 'unused.cjs'), 'module.exports = 0');
  });
  afterEach(async () => { await rm(root, {force: true, recursive: true}); });

  // case: S-491.69
  it('uses the pinned check with fresh sources and records only successful execution', async () => {
    const profile = await open();
    const tool = profile.pack.tools[0]!;
    try {
      expect(profile.isolated).toBe(true);
      expect(tool.verification?.hasEvidence({success: true, output: 'complete'})).toBe(false);
      expect((await tool.execute({})).success).toBe(false);
      await writeFile(join(root, 'lib.cjs'), 'module.exports = 42');
      const result = await tool.execute({});
      expect(result).toMatchObject({success: true, output: expect.stringContaining('complete')});
      expect(tool.verification?.hasEvidence(result)).toBe(true);
      expect((await tool.execute({path: 'unused.cjs'})).success).toBe(false);
      await writeFile(join(root, 'checks.cjs'), 'console.log("complete")');
      expect((await tool.execute({})).success).toBe(false);
    } finally { await profile.close(); }
    expect((await tool.execute({})).success).toBe(false);
  });

  // case: S-491.69
  it('rejects invalid roots, links, duplicate paths and cancellation', async () => {
    await symlink('lib.cjs', join(root, 'alias.cjs'));
    for (const spec of ['../lib.cjs', 'checks.cjs,alias.cjs', 'checks.cjs,checks.cjs', 'checks.cjs,.kb/user.js', '--eval']) {
      await expect(open(spec)).rejects.toThrow();
    }
    await expect(openNodeVerification(root, selection, AbortSignal.abort())).rejects.toThrow();
  });
});
