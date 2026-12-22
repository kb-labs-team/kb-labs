import { defineConfig } from 'tsup'
import dualPreset from '@kb-labs/devkit/tsup/node'

export default defineConfig({
  ...dualPreset,
  format: ['esm', 'cjs'], // Add CJS for compatibility with bundled CLI
  tsconfig: "tsconfig.build.json",
  entry: {
    index: 'src/index.ts',
    'project-service-path': 'src/project-service-path.ts',
    'studio-navigation': 'src/studio-navigation.ts',
    i18n: 'src/i18n.ts',
  },
  external: ['@kb-labs/core-contracts'],
})
