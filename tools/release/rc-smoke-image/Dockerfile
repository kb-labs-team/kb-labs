# Both digests identify the multi-platform image index.
FROM golang:1.26.12-bookworm@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff AS go-builder
WORKDIR /src
COPY tools/clikit /src/clikit
COPY tools/kb-create/go.mod tools/kb-create/go.sum /src/kb-create/
COPY tools/kb-create/v2 /src/kb-create/v2
WORKDIR /src/kb-create
RUN CGO_ENABLED=0 GOWORK=off go test -c -trimpath -o /out/smoke ./v2/e2e

FROM node:24.21.0-bookworm@sha256:3d27e5c11e5786e309ec3e03f93ae536eb36e6e5eb3714d5eb3300a36157add0
WORKDIR /opt/kb-rc
COPY tools/release/rc-smoke-image/package.json tools/release/rc-smoke-image/package-lock.json ./
ENV COREPACK_HOME=/opt/kb-rc/corepack
RUN npm ci --ignore-scripts --no-audit --no-fund \
    && ln -sf /opt/kb-rc/node_modules/.bin/corepack /usr/local/bin/corepack \
    && node_modules/.bin/corepack enable --install-directory /usr/local/bin pnpm \
    && node_modules/.bin/corepack prepare pnpm@11.4.0+sha512.f0febc7e37552ab485494a914241b338e0b3580b93d54ce31f00933015880863129038a1b4ae4e414a0ee63ac35bf21197e990172c4a68256450b5636310968f --activate \
    && chmod -R a+rX /opt/kb-rc
# Preserve the official registry signature metadata for Corepack. Verify the
# original tarball against the independent pnpm integrity pin before use.
RUN npm view pnpm@11.4.0 --json > pnpm.json \
    && npm pack pnpm@11.4.0 --ignore-scripts --pack-destination . \
    && node -e "const fs=require('fs'),c=require('crypto');const b=fs.readFileSync('pnpm-11.4.0.tgz');if(c.createHash('sha512').update(b).digest('hex')!=='f0febc7e37552ab485494a914241b338e0b3580b93d54ce31f00933015880863129038a1b4ae4e414a0ee63ac35bf21197e990172c4a68256450b5636310968f') process.exit(1)"
COPY --from=go-builder /out/smoke /opt/kb-rc/smoke
COPY tools/release/run-isolated-rc.mjs tools/release/candidate-package-registry.mjs tools/release/offline-candidate-dependencies.mjs /opt/kb-rc/
ENTRYPOINT ["node", "/opt/kb-rc/run-isolated-rc.mjs", "--inside"]
