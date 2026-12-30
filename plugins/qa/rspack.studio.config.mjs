import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

export default await createStudioRemoteConfig({
  name: 'qaPlugin',
  exposes: {
    './QAPage': './src/studio/pages/QAPage.tsx',
    './Attention': './src/studio/panels/Attention.ts',
  },
});
