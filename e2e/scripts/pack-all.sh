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

echo "==> Packing all @kb-labs/* packages → $OUT_DIR"

CONCURRENCY="${PACK_CONCURRENCY:-6}"
if ! [[ "$CONCURRENCY" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: PACK_CONCURRENCY must be a positive integer (got '$CONCURRENCY')" >&2
  exit 2
fi

STATUS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kb-pack-all.XXXXXXXX")"
trap 'rm -rf "$STATUS_DIR"' EXIT

PACKED=0
SKIPPED=0
FAILED=0
QUEUE_FILE="$STATUS_DIR/pack-queue.nul"
: > "$QUEUE_FILE"
EXTRAS_QUEUE="$STATUS_DIR/extras-queue.nul"
: > "$EXTRAS_QUEUE"

idx=0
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

  idx=$((idx+1))
  printf '%05d\0%s\0%s\0' "$idx" "$pkg_dir" "$pkg_name" >> "$QUEUE_FILE"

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

if [ -s "$QUEUE_FILE" ]; then
  xargs -0 -n 3 -P "$CONCURRENCY" bash -c '
    out_dir="$1"
    status_dir="$2"
    item_idx="$3"
    pkg_dir="$4"
    pkg_name="$5"
    package_started=$SECONDS
    printf "[%s] package-pack=start name=%s\n" "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$pkg_name"
    if (cd "$pkg_dir" && pnpm pack --pack-destination "$out_dir" --silent 2>/dev/null); then
      printf "ok\t%s\n" "$pkg_name" > "$status_dir/pack-${item_idx}.status"
      printf "[%s] package-pack=complete name=%s elapsed_seconds=%d\n" \
        "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$pkg_name" "$((SECONDS - package_started))"
    else
      printf "fail\t%s\n" "$pkg_name" > "$status_dir/pack-${item_idx}.status"
      printf "[%s] package-pack=failed name=%s elapsed_seconds=%d\n" \
        "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$pkg_name" "$((SECONDS - package_started))"
    fi
  ' _ "$OUT_DIR" "$STATUS_DIR" < "$QUEUE_FILE"
fi

for status_file in "$STATUS_DIR"/pack-*.status; do
  [ -f "$status_file" ] || continue
  IFS=$'\t' read -r state pkg_name < "$status_file"
  if [ "$state" = "ok" ]; then
    PACKED=$((PACKED+1))
  else
    echo "  WARN pack failed: $pkg_name"
    FAILED=$((FAILED+1))
  fi
done

# These E2E-only registry packages are declared once and consumed by both the
# publisher and candidate source-fidelity validator.
extra_idx=0
while IFS= read -r extra; do
  fixture_dir="$REPO_ROOT/$(jq -r '.directory' <<< "$extra")"
  fixture_name="$(jq -r '.name' "$fixture_dir/package.json")"
  extra_idx=$((extra_idx+1))
  printf '%05d\0%s\0%s\0' "$extra_idx" "$fixture_dir" "$fixture_name" >> "$EXTRAS_QUEUE"
done < <(jq -c '.[]' "$REPO_ROOT/e2e/scripts/pack-extras.json")

if [ -s "$EXTRAS_QUEUE" ]; then
  xargs -0 -n 3 -P "$CONCURRENCY" bash -c '
    out_dir="$1"
    status_dir="$2"
    item_idx="$3"
    fixture_dir="$4"
    fixture_name="$5"
    package_started=$SECONDS
    printf "[%s] package-pack=start name=%s\n" "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$fixture_name"
    if (cd "$fixture_dir" && pnpm pack --pack-destination "$out_dir" --silent); then
      printf "ok\t%s\n" "$fixture_name" > "$status_dir/extra-${item_idx}.status"
      printf "[%s] package-pack=complete name=%s elapsed_seconds=%d\n" \
        "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$fixture_name" "$((SECONDS - package_started))"
    else
      printf "fail\t%s\n" "$fixture_name" > "$status_dir/extra-${item_idx}.status"
      printf "[%s] package-pack=failed name=%s elapsed_seconds=%d\n" \
        "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$fixture_name" "$((SECONDS - package_started))"
    fi
  ' _ "$OUT_DIR" "$STATUS_DIR" < "$EXTRAS_QUEUE"
fi

for status_file in "$STATUS_DIR"/extra-*.status; do
  [ -f "$status_file" ] || continue
  IFS=$'\t' read -r state fixture_name < "$status_file"
  if [ "$state" = "ok" ]; then
    PACKED=$((PACKED+1))
  else
    echo "ERROR: could not pack $fixture_name"
    exit 1
  fi
done

echo ""
echo "==> Done: $PACKED packed, $SKIPPED skipped (private/not-built), $FAILED failed"
echo "    Output: $OUT_DIR ($(find "$OUT_DIR" -maxdepth 1 -type f -name '*.tgz' 2>/dev/null | wc -l | tr -d ' ') tarballs)"

if [ "$FAILED" -gt 0 ]; then
  echo "ERROR: $FAILED packages failed to pack"
  exit 1
fi

# A workspace reference is valid inside this monorepo but invalid after a
# package is published to Verdaccio/npm. Keep this invariant at the packaging
# boundary so a broken tarball cannot poison a registry snapshot or an E2E
# cache and only fail much later inside a customer's fresh install.
echo "==> Validating published package metadata"
package_validation_started=$SECONDS
VALIDATE_QUEUE="$STATUS_DIR/validate-queue.nul"
: > "$VALIDATE_QUEUE"
val_idx=0
for tarball in "$OUT_DIR"/*.tgz; do
  [ -f "$tarball" ] || continue
  val_idx=$((val_idx+1))
  printf '%05d\0%s\0' "$val_idx" "$tarball" >> "$VALIDATE_QUEUE"
done

if [ -s "$VALIDATE_QUEUE" ]; then
  xargs -0 -n 2 -P "$CONCURRENCY" bash -c '
    status_dir="$1"
    item_idx="$2"
    tarball="$3"
    if ! tar -xOzf "$tarball" package/package.json 2>/dev/null \
      | jq -e "[.. | strings | select(startswith(\"workspace:\"))] | length == 0" >/dev/null; then
      printf "%s\n" "$(basename "$tarball")" > "$status_dir/invalid-${item_idx}.txt"
    fi
  ' _ "$STATUS_DIR" < "$VALIDATE_QUEUE"
fi

INVALID=0
for invalid_file in "$STATUS_DIR"/invalid-*.txt; do
  [ -f "$invalid_file" ] || continue
  echo "  ERROR: workspace dependency leaked into $(cat "$invalid_file")"
  INVALID=$((INVALID+1))
done
if [ "$INVALID" -gt 0 ]; then
  echo "ERROR: $INVALID published tarballs contain workspace:* references"
  exit 1
fi
printf '[%s] package-metadata-validation=complete elapsed_seconds=%d\n' \
  "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$((SECONDS - package_validation_started))"
echo "    All published tarballs contain registry-resolvable dependencies"
