import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

const config = await createStudioRemoteConfig({
  name: 'releasePlugin',
  exposes: {
    './ReleasePage': './src/studio/pages/ReleasePage.tsx',
  },
});

for (const rule of config.module?.rules ?? []) {
  if (rule && typeof rule === 'object' && rule.test instanceof RegExp && rule.test.test('ReleasePage.css')) {
    rule.sideEffects = true;
  }
}

export default config;
