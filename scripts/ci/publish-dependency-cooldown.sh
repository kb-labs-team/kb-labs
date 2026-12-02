#!/usr/bin/env bash
set -euo pipefail

patch=${1:?Usage: publish-dependency-cooldown.sh <verified-patch>}
base=${BASE_BRANCH:?Missing default branch}
branch=verify/dependency-cleanup-proof-20261202
subject='chore(deps): remove expired dependency exceptions'

# The patch was verified against the checkout SHA. If master has advanced,
# the next run must recompute the plan against the new base.
git fetch --no-tags origin "refs/heads/$base"
if [[ $(git rev-parse HEAD) != $(git rev-parse FETCH_HEAD) ]]; then
  echo 'Default branch advanced while verifying cleanup. Rerun against the new base.' >&2
  exit 1
fi
git apply --index "$patch"
if git diff --cached --quiet; then
  echo 'No dependency exceptions to clean up.'
  exit 0
fi
while IFS= read -r -d '' file; do
  case "$file" in
    pnpm-workspace.yaml|pnpm-lock.yaml|scripts/ci/dependency-cooldown.json) ;;
    *) echo "Unexpected generated file: $file" >&2; exit 1 ;;
  esac
done < <(git diff --cached --name-only --no-renames -z)
git diff --cached --check

existing_pr=$(gh pr list --state open --base "$base" --head "$branch" \
  --json number,isCrossRepository --jq '.[] | select(.isCrossRepository | not) | .number')
remote_ref=$(git ls-remote --heads origin "refs/heads/$branch")
bot_head=''
if [[ -n "$remote_ref" ]]; then
  git fetch --no-tags origin "refs/heads/$branch"
  bot_head=$(git rev-parse FETCH_HEAD)
  if [[ $(git show -s --format=%s "$bot_head") != "$subject" ]]; then
    echo "Refusing to overwrite an unrelated branch: $branch" >&2
    exit 1
  fi
fi

tree=$(git write-tree)
if [[ -z "$bot_head" || $(git rev-parse "$bot_head^{tree}") != "$tree" ]]; then
  parents=(-p HEAD)
  if [[ -n "$bot_head" ]] && ! git merge-base --is-ancestor "$bot_head" HEAD; then
    parents+=(-p "$bot_head")
  fi
  commit=$(git commit-tree "$tree" "${parents[@]}" -m "$subject")
  git push origin "$commit:refs/heads/$branch"
fi

if [[ -n "$existing_pr" ]]; then
  gh pr view "$existing_pr" --json url --jq .url
else
  gh pr create --draft --base "$base" --head "$branch" --title "$subject" --body-file - <<'BODY'
## What

Remove expired exact pnpm release-age exceptions and eligible temporary overrides.

## Why

The tracked replacement versions have cleared the workspace's seven-day release-age window.

## How verified

Dependency maintenance regenerated the lockfile with scripts disabled, checked the resulting lockfile, and compared the dependency audit with the base commit.

## Plan / Reference

Workspace dependency maintenance case S-324.4.

## Checklist

- [x] Generated diff and lockfile verified.
- [ ] Required pull request checks passed.
BODY
fi
