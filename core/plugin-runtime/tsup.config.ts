import { defineConfig } from 'tsup'
import { execFile } from 'node:child_process'
import { builtinModules } from 'node:module'
import { promisify } from 'node:util'
import nodePreset from '@kb-labs/devkit/tsup/node'

const execFileAsync = promisify(execFile)
const nodeBuiltins = [...new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)])]

export default defineConfig([
  {
    ...nodePreset,
    tsconfig: 'tsconfig.build.json',
    // package.json runs pnpm clean first; clean: true races cleanDtsFiles against sibling tsup configs
    clean: false,
    entry: {
      index: 'src/index.ts',
      'sandbox/index': 'src/sandbox/index.ts',
    },
    onSuccess: undefined,
  },
  {
    ...nodePreset,
    tsconfig: 'tsconfig.build.json',
    clean: false,
    splitting: false,
    dts: true,
    entry: {
      'sandbox/bootstrap': 'src/sandbox/bootstrap.ts',
    },
    // Bootstrap must be fully self-contained when mounted into a container (/kb-runtime)
    // without access to host node_modules or @kb-labs/* packages (P0-6).
    external: nodeBuiltins,
    noExternal: [/.*/],
    banner: {
      js: "import { createRequire as __kbCreateRequire } from 'node:module'; const require = __kbCreateRequire(import.meta.url);",
    },
    onSuccess: async () => {
      await nodePreset.onSuccess?.()
      await execFileAsync(process.execPath, ['scripts/emit-adapter-roles.mjs'])
    },
  },
  {
    ...nodePreset,
    tsconfig: 'tsconfig.build.json',
    clean: false,
    splitting: false,
    dts: true,
    format: ['esm'],
    entry: {
      'sandbox/esm-loader-hooks': 'src/sandbox/esm-loader-hooks.ts',
    },
    // Loader hooks run inside Node's module loader worker thread and must be
    // fully self-contained without workspace dependencies at runtime.
    external: nodeBuiltins,
    noExternal: [/.*/],
    onSuccess: undefined,
  },
])
