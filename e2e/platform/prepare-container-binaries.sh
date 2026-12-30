#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
output="$root/.journey/e2e-platform-binaries"
dist_dir="$root/dist"
rm -rf "$dist_dir"
mkdir -p "$output" "$dist_dir"
version="$(node -p 'require("./core/runtime/package.json").version')"
commit="$(git rev-parse HEAD 2>/dev/null || printf 'unknown')"
build_date="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
base_ldflags="-s -w -X main.version=${version} -X main.commit=${commit} -X main.date=${build_date}"
kb_create_ldflags="${base_ldflags} -X github.com/kb-labs/create/v2/catalog.pinnedReleaseIndexKey=${KB_CREATE_RELEASE_INDEX_PUBLIC_KEY:-}"

# Build only the linux/amd64 binaries copied into e2e/platform/Dockerfile (plus
# the host sealer) instead of running the full 20-binary GoReleaser matrix.
pids=()
(cd tools/kb-create && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "$kb_create_ldflags" -o "$dist_dir/kb-create-linux-amd64" .) &
pids+=($!)
(cd tools/kb-dev && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "$base_ldflags" -o "$dist_dir/kb-dev-linux-amd64" .) &
pids+=($!)
(cd tools/kb-devkit && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "$base_ldflags" -o "$dist_dir/kb-devkit-linux-amd64" .) &
pids+=($!)
(cd tools/kb-create && CGO_ENABLED=0 go build -trimpath -o "$output/kb-create-release-index" ./v2/cmd/kb-create-release-index) &
pids+=($!)

build_failed=0
for pid in "${pids[@]}"; do
  if ! wait "$pid"; then
    build_failed=1
  fi
done
if ((build_failed != 0)); then
  exit 1
fi

node --input-type=module - "$dist_dir" <<'NODE'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const distDir = process.argv[2];
const targets = [
  { binary: 'kb-create', name: 'kb-create-linux-amd64' },
  { binary: 'kb-dev', name: 'kb-dev-linux-amd64' },
  { binary: 'kb-devkit', name: 'kb-devkit-linux-amd64' },
];
const artifacts = [];
const checksums = [];
for (const { binary, name } of targets) {
  const filePath = join(distDir, name);
  const sha256 = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  checksums.push(`${sha256}  ${name}`);
  artifacts.push({
    type: 'Binary',
    name,
    path: filePath,
    goos: 'linux',
    goarch: 'amd64',
    extra: {
      Binary: binary,
      Checksum: `sha256:${sha256}`,
    },
  });
}
writeFileSync(join(distDir, 'checksums.txt'), `${checksums.join('\n')}\n`);
writeFileSync(join(distDir, 'artifacts.json'), `${JSON.stringify(artifacts, null, 2)}\n`);
NODE

bash scripts/prepare-candidate-binaries.sh manifest \
  --artifacts dist/artifacts.json --checksums dist/checksums.txt \
  --repository kb-labs-team/kb-labs --release-tag journey-candidate \
  --version "$version" --asset-base-url http://origin:8080/journey-candidate \
  --output "$output/binary-manifest.json"
node e2e/platform/stage-release-binaries.mjs dist/artifacts.json "$output"
