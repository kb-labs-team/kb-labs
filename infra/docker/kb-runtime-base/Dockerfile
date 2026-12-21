# syntax=docker/dockerfile:1
# Golden runtime base image for KB Labs production services (S-386.3).
# Pin to @sha256:... digest when promoting in kb-labs-infra.
# Example: FROM node:24.18.1-bookworm-slim@sha256:<64-hex-digest>
FROM node:24.18.1-bookworm-slim

LABEL org.opencontainers.image.title="kb-runtime-base" \
      org.opencontainers.image.source="https://github.com/kb-labs-team/kb-labs" \
      org.opencontainers.image.description="Minimal non-root Node.js runtime base image for KB Labs services"

ENV NODE_ENV=production

# Minimal runtime dependencies only; no compilers or build tools in final layer.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates tini && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /app && \
    chown node:node /app

WORKDIR /app

# Immutable service COPY pattern (no writable host source bind-mounts in production):
#   1. Produce self-contained prod bundle in CI:
#        pnpm deploy --filter @kb-labs/<service> --prod .kb/deploy/<service>
#   2. Copy read-only runtime artifacts into /app with non-root ownership:
#        COPY --chown=node:node .kb/deploy/<service>/node_modules ./node_modules
#        COPY --chown=node:node .kb/deploy/<service>/dist ./dist
#        COPY --chown=node:node .kb/deploy/image-default/kb.config.json /app/.kb/kb.config.json
#   3. Mount only explicit persistent data volumes or :ro config overlays at runtime.

USER node

ENTRYPOINT ["/usr/bin/tini", "--"]
