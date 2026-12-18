#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
test "$(git rev-parse HEAD)" = "$RELEASE_COMMIT"
mkdir -p .kb/release/oci-sidecar
bash tools/release/prepare-platform-image-deploys.sh all
while read -r image dockerfile; do
  docker buildx build --platform linux/amd64 --provenance=false \
    --label "org.opencontainers.image.source=https://github.com/kb-labs-team/kb-labs" \
    --file "$dockerfile" --metadata-file ".kb/release/oci-sidecar/$image.metadata.json" \
    --output "type=oci,dest=.kb/release/oci-sidecar/$image.oci.tar" .
  digest="$(node -p "require('./.kb/release/oci-sidecar/$image.metadata.json')['containerimage.digest']")"
  python3 tools/release/verify-oci-archive.py ".kb/release/oci-sidecar/$image.oci.tar" "$digest"
done <<'EOF'
kb-state-daemon services/state/daemon/Dockerfile
kb-gateway services/gateway/app/Dockerfile
kb-marketplace services/marketplace/app/Dockerfile
kb-rest-api services/rest-api/app/Dockerfile
kb-studio studio/app/Dockerfile
kb-workflow services/workflow/daemon/Dockerfile
kb-mcp services/mcp/app/Dockerfile
kb-marketplace-registry services/marketplace-registry/app/Dockerfile
EOF
node tools/release/seal-oci-sidecar.mjs .kb/release/oci-sidecar
