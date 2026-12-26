import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

const baseConfig = await createStudioRemoteConfig({
  name: 'workflowPlugin',
  exposes: {
    './WorkflowStudioPage': './src/pages/WorkflowStudioPage.tsx',
    './NavigationPanel': './src/panels/NavigationPanel.tsx',
  },
});

export default baseConfig;
