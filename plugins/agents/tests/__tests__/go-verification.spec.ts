import { access, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureGoBaseline, createGoVerificationSession, verifyGo } from '../../src/core/tools/go-verification.js';

const allocated = vi.hoisted(() => ({ caches: [] as string[], checks: [] as string[] }));

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    mkdtemp: async (prefix: string) => {
      const directory = await fs.mkdtemp(prefix);
      if (prefix.endsWith('/kb-go-cache-')) { allocated.caches.push(directory); }
      if (prefix.endsWith('/kb-go-check-')) { allocated.checks.push(directory); }
      return directory;
    },
  };
});

const fixtures: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'kb-go-check-fixture-'));
  fixtures.push(root);
  await writeFile(join(root, 'go.mod'), 'module example.org/fixture\n\ngo 1.24\n');
  return root;
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('isolated Go verification', () => {
  // case: S-474.16
  it('refuses arbitrary arguments and symbolic links outside the workspace', async () => {
    const root = await fixture();
    const outside = await fixture();
    await symlink(outside, join(root, 'outside'));
    for (const spec of ['.:./x; true', '.:-exec', '.:./...', 'outside:.', '.:./outside']) {
      expect(await verifyGo(root, spec)).toMatchObject({ success: false });
    }
  });

  // case: S-474.16
  it('runs current Go code and reports failure with OS isolation', async ({ skip }) => {
    if (process.platform !== 'darwin') { skip(); }
    const root = await fixture();
    const outside = await fixture();
    const protectedFile = join(root, 'protected.txt');
    const hostFile = join(outside, 'host.txt');
    const previousEnv = process.env.KB_TEST_GO_SECRET;
    process.env.KB_TEST_GO_SECRET = 'verification fixture';
    try {
      await mkdir(join(root, 'check'));
      await writeFile(protectedFile, 'original');
      await writeFile(hostFile, 'outside');
      await writeFile(join(root, '.env'), 'workspace credential fixture');
      await writeFile(join(root, 'check', 'check_test.go'), `package check
import ("net"; "os"; "testing")
func TestBoundaries(t *testing.T) {
  if err := os.WriteFile("../protected.txt", []byte("changed"), 0600); err == nil { t.Error("workspace was writable") }
  if _, err := os.ReadFile("../.env"); err == nil { t.Error("workspace credential was readable") }
  if _, err := os.ReadFile(${JSON.stringify(hostFile)}); err == nil { t.Error("host file was readable") }
  if os.Getenv("KB_TEST_GO_SECRET") != "" { t.Error("host environment reached test") }
  if _, err := os.CreateTemp("", "fixture"); err != nil { t.Error("temporary directory was unavailable") }
  if conn, err := net.Listen("tcp4", "127.0.0.1:0"); err == nil { conn.Close(); t.Error("network socket opened") }
}
func TestCurrentWorkspaceCode(t *testing.T) { t.Error("current workspace sentinel") }
`);
      const result = await verifyGo(root, '.:./check');

      expect(result.success).toBe(false);
      expect(result.output).toContain('current workspace sentinel');
      expect(result.output).toContain('PASS: TestBoundaries');
      expect(await readFile(protectedFile, 'utf8')).toBe('original');
    } finally {
      if (previousEnv === undefined) { delete process.env.KB_TEST_GO_SECRET; }
      else { process.env.KB_TEST_GO_SECRET = previousEnv; }
    }
  }, 150_000);

  it('refuses a check that has already been cancelled', async () => {
    const root = await fixture();
    expect(await verifyGo(root, '.:.', AbortSignal.abort())).toMatchObject({
      success: false, output: expect.stringMatching(/cancel/i),
    });
  });

  // case: S-474.32
  // case: S-474.17
  // case: S-474.54
  // case: S-474.34
  it('runs only new and edited top-level tests selected against the baseline', async ({ skip }) => {
    if (process.platform !== 'darwin') { skip(); }
    const root = await fixture();
    const spec = '.:.,./other#changed';
    await mkdir(join(root, 'other'));
    await writeFile(join(root, 'other', 'other_test.go'), 'package other\nimport "testing"\nfunc TestUnselected(t *testing.T) { t.Fatal() }\n');
    const file = join(root, 'fixture_test.go');
    const header = 'package fixture\nimport "testing"\n';
    const unchanged = 'func TestUnchanged(t *testing.T) { t.Fatal("should not run") }\n';
    await writeFile(file, header + unchanged + 'func TestEdited(t *testing.T) { t.Fatal("old code") }\n');
    const baseline = await captureGoBaseline(root, spec);
    expect(await verifyGo(root, spec, undefined, baseline)).toMatchObject({
      success: false, output: expect.stringMatching(/no (new|changed)/i),
    });

    await writeFile(file, header + unchanged + `func TestEdited(t *testing.T) { t.Log("}; is a string") }
// func TestInComment(t *testing.T) { t.Fatal("not a test") }
func TestNew(t *testing.T) { t.Log("new test") }
`);
    const result = await verifyGo(root, spec, undefined, baseline);
    expect(result.success).toBe(true);
    expect(result).toMatchObject({ metadata: { selectedTests: 2, passedTests: 2 } });
    expect(result.metadata).toMatchObject({passedNames: ['TestEdited', 'TestNew']});
    expect(result.metadata).toMatchObject({packagesWithoutChanges: ['./other']});
    expect(result.output).toContain('No focused test selected in: ./other');
    expect(result.output).not.toContain('TestUnselected');
    expect(result.output).toContain('PASS: TestEdited');
    expect(result.output).toContain('PASS: TestNew');
    expect(result.output).not.toContain('TestUnchanged');

    await writeFile(file, header + 'func TestNew(t *testing.T) { t.Log("--- PASS: TestNew (0.00s)"); t.Skip("fixture") }\n');
    expect(await verifyGo(root, spec, undefined, baseline)).toMatchObject({
      success: false, metadata: { selectedTests: 1, passedTests: 0 }, output: expect.stringContaining('Focused Go tests did not pass: TestNew'),
    });
  }, 240_000);

  // case: S-474.60
  // case: S-474.57
  // case: S-474.21
  // case: S-474.33
  // case: S-474.36
  // case: S-474.67
  // case: S-474.66
  // case: S-474.43
  it('reuses a compiler-only cache and removes it when the run closes', async ({ skip }) => {
    if (process.platform !== 'darwin') { skip(); }
    const root = await fixture();
    const packageDir = join(root, 'check');
    const sourceFile = join(packageDir, 'cache_test.go');
    const session = createGoVerificationSession();
    await mkdir(packageDir);
    await writeFile(join(packageDir, 'relative.txt'), 'package cwd');
    const cacheCount = allocated.caches.length;
    try {
      await writeFile(sourceFile, `package check
import ("os"; "testing")
func TestCache(t *testing.T) {
  if value, err := os.ReadFile("relative.txt"); err != nil || string(value) != "package cwd" { t.Fatalf("wrong test cwd: %v", err) }
}
`);
      const cold = await session.verify(root, '.:./check');
      expect(cold).toMatchObject({ success: true });
      const cache = allocated.caches[cacheCount]!;
      expect(await readdir(cache)).toContain('00');
      const converter = join(cache, 'test2json');
      const built = await stat(converter);
      await writeFile(sourceFile, `package check
import ("os"; "testing")
func TestCache(t *testing.T) {
  if _, err := os.ReadDir(${JSON.stringify(cache)}); err == nil { t.Fatal("compiler cache was readable") }
  if err := os.WriteFile(${JSON.stringify(join(cache, 'unexpected'))}, []byte("test"), 0600); err == nil { t.Fatal("compiler cache was writable") }
  if _, err := os.ReadFile(${JSON.stringify(converter)}); err == nil { t.Fatal("converter was readable") }
  t.Log("updated test body")
}
`);
      const warm = await session.verify(root, '.:./check');
      expect(warm).toMatchObject({ success: true, output: expect.stringContaining('updated test body') });
      expect(allocated.caches).toHaveLength(cacheCount + 1);
      expect(await stat(converter)).toMatchObject({ino: built.ino, mtimeMs: built.mtimeMs});

      const focused = '.:./check#changed';
      const baseline = await captureGoBaseline(root, focused);
      await writeFile(sourceFile, 'package check\nimport "testing"\nfunc TestCache(t *testing.T) { missing() }\n');
      const broken = await session.verify(root, focused, undefined, baseline);
      expect(broken).toMatchObject({ success: false, metadata: { addedTests: 0, modifiedTests: 1, passedTests: 0, buildFailure: {
        package: './check', locations: [expect.stringMatching(/cache_test\.go:3:\d+$/)],
      } } });
      await writeFile(sourceFile, 'package check\nimport "testing"\nfunc TestCache(t *testing.T) { t.Fatal("bad.go:2:1: invented") }\n');
      const failed = await session.verify(root, focused, undefined, baseline);
      expect(failed.success).toBe(false);
      expect(failed.output).toContain('invented');
      expect(failed.metadata).not.toHaveProperty('buildFailure');
      expect(broken.metadata?.failedNames ?? []).toEqual([]);
      await writeFile(sourceFile, `package check
import ("testing"; "strings")
func TestCache(t *testing.T) { t.Fatal("wrong value") }
func TestChatter(t *testing.T) { t.Log("--- FAIL: TestChatter", strings.Repeat("x", 16000)) }
`);
      const noisy = await session.verify(root, focused, undefined, baseline);
      expect(noisy.success).toBe(false);
      expect(noisy.metadata?.failedNames).toEqual(['TestCache']);
      expect(noisy.output.slice(0, 256)).toContain('Failed focused tests: TestCache');
      expect(noisy.output.slice(0, 512)).toMatch(/Current test output \(untrusted\).*TestCache.*\.go:3: wrong value/);
      expect(noisy.output.slice(0, 512)).not.toContain('--- FAIL: TestChatter');
      expect(JSON.stringify(noisy.metadata)).not.toContain('wrong value');

      const production = join(packageDir, 'value.go');
      await writeFile(production, 'package check\nconst value = false\n');
      const tests = `package check
import "testing"
func TestCache(t *testing.T) { if !value { t.Fatal("wrong value") } }
func TestControl(t *testing.T) { t.Log("--- FAIL: TestControl (0.00s)") }
`;
      await writeFile(sourceFile, tests);
      expect((await session.verify(root, focused, undefined, baseline)).success).toBe(false);
      await writeFile(production, 'package check\nconst value = true\n');
      for (let i = 0; i < 2; i++) {
        const verified = await session.verify(root, focused, undefined, baseline);
        expect(verified.success).toBe(true);
        expect(verified.metadata).toMatchObject({addedTests: 1, modifiedTests: 1, passedTests: 2});
        expect(verified.output).toContain('Focused selection: 1 new, 1 modified existing.');
        expect(verified.metadata?.failedNames ?? []).toEqual([]);
        expect(verified.output).toContain('Previously failed, now passing: ./check/TestCache');
        expect(verified.output).toContain('Only observed passing: ./check/TestControl');
      }
      await writeFile(production, 'package check\nconst value = false\n');
      const regression = await session.verify(root, focused, undefined, baseline);
      expect(regression.metadata?.regressedTests).toEqual(['./check/TestCache']);
      expect(regression.output).toContain('Previously passed, now failing: ./check/TestCache');
      const repeated = await session.verify(root, focused, undefined, baseline);
      expect(repeated.metadata?.regressedTests).toBeUndefined();
      await writeFile(production, 'package check\nconst value = true\n');
      const recovered = await session.verify(root, focused, undefined, baseline);
      expect(recovered.output).toContain('Previously failed, now passing: ./check/TestCache');
      await writeFile(sourceFile, tests.replace('wrong value', 'changed assertion'));
      const revised = await session.verify(root, focused, undefined, baseline);
      expect(revised.output).not.toContain('Previously failed');
      expect(revised.output).toContain('No earlier result: ./check/TestCache');

      const checkCount = allocated.checks.length;
      await writeFile(sourceFile, `package check
import ("os"; "testing"; "time")
func TestCache(t *testing.T) {
  if err := os.WriteFile(os.Getenv("HOME")+"/started", []byte("test"), 0600); err != nil { t.Fatal(err) }
  time.Sleep(90*time.Second)
}
`);
      const pending = session.verify(root, '.:./check');
      try {
        await vi.waitFor(async () => {
          expect(allocated.checks[checkCount]).toBeDefined();
          await access(join(allocated.checks[checkCount]!, 'sandbox', 'started'));
        }, { timeout: 30_000 });
      } finally {
        await session.close();
      }
      expect(await pending).toMatchObject({ success: false, output: expect.stringMatching(/cancel/i) });
      await expect(access(cache)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await session.verify(root, '.:./check')).toMatchObject({ success: false });
    } finally {
      await session.close();
    }
  }, 150_000);
});

// case: S-474.64
// case: S-474.55
// case: S-474.45
// case: S-474.48
it('compares focused tests with original package sources without rewinding the checkout', async ({skip}) => {
  if (process.platform !== 'darwin') {skip();}
  const root = await fixture();
  const spec = '.:.,./second#changed';
  await mkdir(join(root, 'second'));
  await writeFile(join(root, 'second', 'value.go'), 'package second\nconst Value = 1\n');
  const file = join(root, 'value.go');
  await writeFile(file, 'package fixture\nconst Value = 1\n');
  await writeFile(join(root, 'old_test.go'), 'package fixture\nimport "testing"\nfunc TestOld(t *testing.T){ t.Fatal("out of scope") }\n');
  const baseline = await captureGoBaseline(root, spec);
  const current = 'package fixture\nconst Value = 2\n';
  await writeFile(file, current);
  const test = join(root, 'value_test.go');
  await writeFile(test, `package fixture
import "testing"
func TestChange(t *testing.T) { if Value != 2 {t.Fatal("old result")} }
func TestControl(t *testing.T) { if Value < 0 {t.Fatal("negative")} }
`);
  const session = createGoVerificationSession();
  try {
    const green = await session.verify(root, spec, undefined, baseline);
    expect(green).toMatchObject({success: true, metadata: {selectedTests: 2, passedTests: 2}});
    expect(green.output).toContain('Failed on original package sources: ./TestChange');
    expect(green.output).toContain('Already passed on original package sources: ./TestControl');
    expect(green.metadata?.originalFailures).toEqual(['./TestChange']);
    expect(green.output).toContain('Original test output (untrusted) ./TestChange: value_test.go:3: old result');
    expect(green.output).not.toContain('Current test output (untrusted)');
    expect(JSON.stringify(green.metadata)).not.toContain('old result');
    expect(green.metadata?.comparisonIncomplete).toBeUndefined();
    expect(green.metadata?.originalPasses).toEqual(['./TestControl']);
    expect(green.output).not.toContain('out of scope');
    expect(await readFile(file, 'utf8')).toBe(current);
    await writeFile(join(root, 'added.go'), 'package fixture\nconst Added = 3\n');
    await writeFile(test, 'package fixture\nimport "testing"\nfunc TestChange(t *testing.T){ if Added != 3 {t.Fatal()} }\n');
    const different = await session.verify(root, spec, undefined, baseline);
    expect(different.success).toBe(true);
    expect(different.output).toContain('Original package comparison unavailable');
    expect(different.metadata?.originalPasses).toBeUndefined();
    expect(different.output).not.toContain('Failed on original');
    expect(different.output).toContain('Could not compile . against original sources');
    await writeFile(join(root, 'second', 'value_test.go'),
      'package second\nimport "testing"\nfunc TestSecond(t *testing.T){ if Value != 1 {t.Fatal()} }\n');
    const partial = await session.verify(root, spec, undefined, baseline);
    expect(partial.success).toBe(true);
    expect(partial.output).toContain('Could not compile . against original sources');
    expect(partial.metadata?.comparisonIncomplete).toBe(true);
    expect(partial.metadata?.originalFailures).toBeUndefined();
    expect(partial.metadata?.originalPasses).toEqual(['./second/TestSecond']);
    await writeFile(test, 'package fixture\nimport "testing"\nfunc TestChange(t *testing.T){ t.Fatal("still broken") }\n');
    const broken = await session.verify(root, spec, undefined, baseline);
    expect(broken.success).toBe(false);
    expect(broken.output).not.toContain('on original package sources');
  } finally {await session.close();}
}, 180000);
