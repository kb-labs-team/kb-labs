# @kb-labs/sdk-studio-build

Modular build-time Studio tooling extracted from `@kb-labs/sdk/studio-build` (F-ARCH-03).

Re-exports `@kb-labs/studio-plugin-tools` (`createStudioRemoteConfig`,
`STUDIO_SHARED_DEPS`, `KbStudioRemoteOptions`).

Installed optionally by `@kb-labs/sdk` so runtime-only installs can omit
Rspack/Module Federation build dependencies via `npm install --omit=optional`.
