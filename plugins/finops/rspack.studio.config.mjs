import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

export default await createStudioRemoteConfig({
  name: 'finopsPlugin',
  exposes: {
    './OverviewPage': './src/studio/overview-page.tsx',
    './RenewalsPage': './src/studio/renewals-page.tsx',
    './CiCostPage': './src/studio/ci-cost-page.tsx',
    './NavigationPanel': './src/studio/navigation-panel.tsx',
    './Attention': './src/studio/attention.ts',
  },
});
