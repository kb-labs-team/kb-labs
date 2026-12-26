import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

const baseConfig = await createStudioRemoteConfig({
  name: 'workflowPlugin',
  exposes: {
    './NavigationPanel': './src/panels/NavigationPanel.tsx',
    './WorkflowsIndexPage': './src/pages/WorkflowsIndexPage.tsx',
    './WorkflowsRunsPage': './src/pages/WorkflowsRuns.tsx',
    './WorkflowRunDetailPage': './src/pages/WorkflowRunDetail.tsx',
    './WorkflowsDefinitionsPage': './src/pages/WorkflowsDefinitions.tsx',
    './WorkflowDefinitionDetailPage': './src/pages/WorkflowDefinitionDetail.tsx',
    './WorkflowsJobsPage': './src/pages/WorkflowsJobs.tsx',
    './WorkflowsTriggersPage': './src/pages/WorkflowsTriggers.tsx',
    './WorkflowsCronsPage': './src/pages/WorkflowsCrons.tsx',
    './WorkflowStudioPage': './src/pages/WorkflowStudioPage.tsx',
  },
});

export default baseConfig;
