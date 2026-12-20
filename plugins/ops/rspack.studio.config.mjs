import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

export default await createStudioRemoteConfig({
  name: 'opsPlugin',
  exposes: {
    './OverviewPage': './src/studio/overview-page.tsx',
    './ContainersPage': './src/studio/containers-page.tsx',
    './BackupsPage': './src/studio/backups-page.tsx',
    './EndpointsPage': './src/studio/endpoints-page.tsx',
    './NavigationPanel': './src/studio/navigation-panel.tsx',
    './Attention': './src/studio/attention.ts',
  },
});
