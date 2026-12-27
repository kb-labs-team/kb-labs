import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

const config = await createStudioRemoteConfig({
  name: 'releasePlugin',
  exposes: {
    './NavigationPanel': './src/studio/NavigationPanel.tsx',
    './ReleasePage': './src/studio/pages/ReleasePage.tsx',
    './VersionsPage': './src/studio/pages/VersionsPage.tsx',
    './ReliabilityPage': './src/studio/pages/ReliabilityPage.tsx',
    './PreparePage': './src/studio/pages/PreparePage.tsx',
    './SettingsPage': './src/studio/pages/SettingsPage.tsx',
  },
});

for (const rule of config.module?.rules ?? []) {
  if (rule && typeof rule === 'object' && rule.test instanceof RegExp && rule.test.test('ReleasePage.css')) {
    rule.sideEffects = true;
  }
}

export default config;
