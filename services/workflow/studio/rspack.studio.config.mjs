import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const baseConfig = await createStudioRemoteConfig({
  name: 'workflowPlugin',
  exposes: {
    './WorkflowStudioPage': './src/pages/WorkflowStudioPage.tsx',
    './NavigationPanel': './src/panels/NavigationPanel.tsx',
  },
});

export default {
  ...baseConfig,
  resolve: {
    ...(baseConfig.resolve ?? {}),
    alias: {
      ...((baseConfig.resolve && 'alias' in baseConfig.resolve
        ? baseConfig.resolve.alias
        : {}) ?? {}),
      '@kb-labs/plugin-contracts$': path.resolve(__dirname, 'src/browser-plugin-contracts.ts'),
    },
  },
};
