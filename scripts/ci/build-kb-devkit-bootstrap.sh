#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root/tools/kb-devkit"
mkdir -p "$repo_root/go-tools-cache"

# This CI-only binary is cacheable across equivalent source trees. Keep its
# metadata neutral so a cache hit never reports another checkout's Git commit.
go build -trimpath -buildvcs=false \
  -ldflags '-s -w -X main.version=ci-bootstrap -X main.commit=none -X main.date=unknown' \
  -o "$repo_root/go-tools-cache/kb-devkit" .
chmod +x "$repo_root/go-tools-cache/kb-devkit"
