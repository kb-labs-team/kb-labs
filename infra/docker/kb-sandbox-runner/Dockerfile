# syntax=docker/dockerfile:1
# Golden isolated runner image for untrusted/sandboxed KB Labs plugins (S-386.3).
# Pin to @sha256:... digest when promoting in kb-labs-infra.
# Example: FROM node:24.18.1-bookworm-slim@sha256:<64-hex-digest>
FROM node:24.18.1-bookworm-slim

LABEL org.opencontainers.image.title="kb-sandbox-runner" \
      org.opencontainers.image.source="https://github.com/kb-labs-team/kb-labs" \
      org.opencontainers.image.description="Hardened unprivileged sandbox runner for KB Labs plugins with package managers removed"

ENV NODE_ENV=production

# Create dedicated unprivileged user/group (UID/GID 10001, no login shell),
# remove npm/npx/corepack so sandboxed plugins cannot self-install packages,
# and prepare read-only rootfs compatible /sandbox and /tmp mountpoints.
RUN groupadd --gid 10001 kbsandbox && \
    useradd --uid 10001 --gid 10001 --shell /sbin/nologin --no-create-home --home-dir /sandbox kbsandbox && \
    rm -rf \
      /usr/local/bin/npm \
      /usr/local/bin/npx \
      /usr/local/bin/corepack \
      /usr/local/bin/yarn \
      /usr/local/bin/yarnpkg \
      /opt/yarn* \
      /usr/local/lib/node_modules/npm \
      /usr/local/lib/node_modules/corepack && \
    mkdir -p /sandbox /tmp && \
    chown 10001:10001 /sandbox && \
    chmod 1777 /tmp

WORKDIR /sandbox

USER 10001:10001

# Required runtime flags when launching plugin sandboxes:
#   --read-only
#   --tmpfs /tmp:rw,noexec,nosuid,size=64m
#   --cap-drop=ALL
#   --security-opt=no-new-privileges:true
#   --pids-limit=128
#   --network=none
#   -v /path/to/plugin:/sandbox/plugin:ro
