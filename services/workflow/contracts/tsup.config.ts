import { defineConfig } from 'tsup'
import nodePreset from '@kb-labs/devkit/tsup/node'

export default defineConfig({
  ...nodePreset,
  tsconfig: "tsconfig.build.json", // Use build-specific tsconfig without paths
  entry: {
    index: 'src/index.ts',
    'rest-api': 'src/rest-api.ts',
    routes: 'src/routes.ts',
    'service-commands': 'src/service-commands.ts',
    authoring: 'src/authoring/index.ts',
  },
})
