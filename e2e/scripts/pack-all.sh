#!/usr/bin/env bash
# Pack all publishable @kb-labs/* packages into tarballs.
# Output goes to e2e/packages/ by default (first arg overrides).
#
# Must be run AFTER pnpm install + kb-devkit run build.
#
# Usage:
#   ./e2e/scripts/pack-all.sh
#   ./e2e/scripts/pack-all.sh /custom/output/dir

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT_DIR="${1:-$REPO_ROOT/e2e/packages}"
CONCURRENCY="${KB_PACK_CONCURRENCY:-4}"

if ! [[ "$CONCURRENCY" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: KB_PACK_CONCURRENCY must be a positive integer (got: $CONCURRENCY)" >&2
  exit 1
fi

# pnpm pack runs from each package directory, so a relative destination would
# resolve differently for every package (and can leave the requested output
# directory empty). Normalize custom destinations before changing directory.
case "$OUT_DIR" in
  /*) ;;
  *) OUT_DIR="$REPO_ROOT/$OUT_DIR" ;;
esac

# Operate from REPO_ROOT so relative package paths (./core/…) resolve and the
# path-exclusion patterns below don't match the repo root's own absolute path
# (critical under .claude/worktrees/<id>/). OUT_DIR is absolute, set first.
cd "$REPO_ROOT"

mkdir -p "$OUT_DIR"
# Clean previous packs so stale tarballs don't accumulate
rm -f "$OUT_DIR"/*.tgz 2>/dev/null || true

echo "==> Packing all @kb-labs/* packages → $OUT_DIR (concurrency=$CONCURRENCY)"

TASKS_FILE="$(mktemp "${TMPDIR:-/tmp}/kb-pack-tasks.XXXXXX")"
trap 'rm -f "$TASKS_FILE"' EXIT

SKIPPED=0

# Iterate every package.json in the repo (excluding node_modules and .kb)
while IFS= read -r pkg_json; do
  pkg_dir="$(dirname "$pkg_json")"

  # Read name + private flag
  pkg_name="$(jq -r '.name // ""' "$pkg_json" 2>/dev/null)"
  pkg_private="$(jq -r '.private // false' "$pkg_json" 2>/dev/null)"

  # Skip non-@kb-labs, private, and the root monorepo package
  [[ "$pkg_name" == @kb-labs/* ]] || continue
  [ "$pkg_name" != "@kb-labs/monorepo" ] || continue
  [ "$pkg_private" != "true" ] || { SKIPPED=$((SKIPPED+1)); continue; }

  # Skip if no dist/ and package declares dist-relative exports
  # (means it wasn't built — pnpm pack would produce an empty tarball)
  has_exports="$(jq -r '(.main // .exports // "") | tostring' "$pkg_json" 2>/dev/null)"
  if [[ "$has_exports" == *"dist"* ]] && [ ! -d "$pkg_dir/dist" ]; then
    echo "  WARN skip (not built): $pkg_name"
    SKIPPED=$((SKIPPED+1))
    continue
  fi

  printf 'workspace\t%s\t%s\n' "$pkg_dir" "$pkg_name" >> "$TASKS_FILE"

# Find from REPO_ROOT using RELATIVE paths (cd + "find .") so the path-exclusion
# patterns match real subdirectories, not the repo root's own absolute path. This
# matters in a git worktree under .claude/worktrees/<id>/, where an absolute
# find would make every path match "*/.claude/*" and exclude the whole tree.
done < <(cd "$REPO_ROOT" && find . \
  -not -path "*/node_modules/*" \
  -not -path "*/.kb/*" \
  -not -path "*/e2e/*" \
  -not -path "*/.git/*" \
  -not -path "*/.claude/*" \
  -name "package.json" \
  | sort)

# These E2E-only registry packages are declared once and consumed by both the
# publisher and candidate source-fidelity validator.
while IFS= read -r extra; do
  fixture_dir="$REPO_ROOT/$(jq -r '.directory' <<< "$extra")"
  fixture_name="$(jq -r '.name' "$fixture_dir/package.json")"
  printf 'extra\t%s\t%s\n' "$fixture_dir" "$fixture_name" >> "$TASKS_FILE"
done < <(jq -c '.[]' "$REPO_ROOT/e2e/scripts/pack-extras.json")

pack_summary="$(node - "$TASKS_FILE" "$OUT_DIR" "$CONCURRENCY" <<'NODE'
const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');

const [tasksFile, outDir, concurrencyRaw] = process.argv.slice(2);
const concurrency = Number(concurrencyRaw);
const lines = readFileSync(tasksFile, 'utf8').split('\n').filter(Boolean);
const tasks = lines.map(line => {
  const [kind, dir, name] = line.split('\t');
  return { kind, dir, name };
});

function isoNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function packOne(task) {
  return new Promise(resolve => {
    const startedAt = isoNow();
    const startedMs = Date.now();
    const child = spawn('pnpm', ['pack', '--pack-destination', outDir, '--silent'], {
      cwd: task.dir,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const stderrChunks = [];
    child.stderr.on('data', chunk => stderrChunks.push(chunk));
    child.on('error', err => {
      resolve({
        ...task,
        startedAt,
        endedAt: isoNow(),
        elapsedSeconds: Math.round((Date.now() - startedMs) / 1000),
        ok: false,
        stderr: String(err),
      });
    });
    child.on('close', code => {
      resolve({
        ...task,
        startedAt,
        endedAt: isoNow(),
        elapsedSeconds: Math.round((Date.now() - startedMs) / 1000),
        ok: code === 0,
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

(async () => {
  const results = new Array(tasks.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < tasks.length) {
      const index = nextIndex++;
      results[index] = await packOne(tasks[index]);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker());
  await Promise.all(workers);

  let packed = 0;
  let failed = 0;
  let extraFailed = 0;
  for (const result of results) {
    process.stdout.write(`[${result.startedAt}] package-pack=start name=${result.name}\n`);
    if (result.ok) {
      packed += 1;
      process.stdout.write(`[${result.endedAt}] package-pack=complete name=${result.name} elapsed_seconds=${result.elapsedSeconds}\n`);
    } else {
      failed += 1;
      process.stdout.write(`[${result.endedAt}] package-pack=failed name=${result.name} elapsed_seconds=${result.elapsedSeconds}\n`);
      if (result.kind === 'extra') {
        extraFailed += 1;
        if (result.stderr) process.stderr.write(result.stderr);
        process.stdout.write(`ERROR: could not pack ${result.name}\n`);
      } else {
        process.stdout.write(`  WARN pack failed: ${result.name}\n`);
      }
    }
  }
  process.stderr.write(`PACK_COUNTS:${packed}:${failed}:${extraFailed}\n`);
  if (extraFailed > 0 || failed > 0) process.exitCode = 1;
})();
NODE
)" || pack_status=$?
pack_status="${pack_status:-0}"

PACKED=0
FAILED=0
while IFS= read -r line; do
  if [[ "$line" == PACK_COUNTS:* ]]; then
    IFS=: read -r _ PACKED FAILED _ <<< "$line"
  else
    printf '%s\n' "$line"
  fi
done <<< "$pack_summary"

echo ""
echo "==> Done: $PACKED packed, $SKIPPED skipped (private/not-built), $FAILED failed"
echo "    Output: $OUT_DIR ($(find "$OUT_DIR" -maxdepth 1 -type f -name '*.tgz' 2>/dev/null | wc -l | tr -d ' ') tarballs)"

if [ "$pack_status" -ne 0 ] || [ "$FAILED" -gt 0 ]; then
  echo "ERROR: $FAILED packages failed to pack"
  exit 1
fi

# A workspace reference is valid inside this monorepo but invalid after a
# package is published to Verdaccio/npm. Keep this invariant at the packaging
# boundary so a broken tarball cannot poison a registry snapshot or an E2E
# cache and only fail much later inside a customer's fresh install.
echo "==> Validating published package metadata"
package_validation_started=$SECONDS
if ! node - "$OUT_DIR" "$CONCURRENCY" <<'NODE'
const { spawn } = require('node:child_process');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');

const [outDir, concurrencyRaw] = process.argv.slice(2);
const concurrency = Number(concurrencyRaw);
const tarballs = readdirSync(outDir)
  .filter(name => name.endsWith('.tgz'))
  .sort()
  .map(name => ({ name, path: join(outDir, name) }));

function hasWorkspaceRef(value) {
  if (typeof value === 'string') return value.startsWith('workspace:');
  if (Array.isArray(value)) return value.some(hasWorkspaceRef);
  if (value && typeof value === 'object') return Object.values(value).some(hasWorkspaceRef);
  return false;
}

function validateOne(tarball) {
  return new Promise(resolve => {
    const child = spawn('tar', ['-xOzf', tarball.path, 'package/package.json'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const stdoutChunks = [];
    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.on('error', () => resolve({ name: tarball.name, valid: false }));
    child.on('close', code => {
      if (code !== 0) return resolve({ name: tarball.name, valid: false });
      try {
        const pkg = JSON.parse(Buffer.concat(stdoutChunks).toString('utf8'));
        resolve({ name: tarball.name, valid: !hasWorkspaceRef(pkg) });
      } catch {
        resolve({ name: tarball.name, valid: false });
      }
    });
  });
}

(async () => {
  const results = new Array(tarballs.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < tarballs.length) {
      const index = nextIndex++;
      results[index] = await validateOne(tarballs[index]);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, tarballs.length) }, () => worker());
  await Promise.all(workers);

  let invalid = 0;
  for (const result of results) {
    if (!result.valid) {
      process.stdout.write(`  ERROR: workspace dependency leaked into ${result.name}\n`);
      invalid += 1;
    }
  }
  if (invalid > 0) {
    process.stdout.write(`ERROR: ${invalid} published tarballs contain workspace:* references\n`);
    process.exitCode = 1;
  }
})();
NODE
then
  exit 1
fi
printf '[%s] package-metadata-validation=complete elapsed_seconds=%d\n' \
  "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$((SECONDS - package_validation_started))"
echo "    All published tarballs contain registry-resolvable dependencies"
