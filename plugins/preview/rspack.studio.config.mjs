import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

export default await createStudioRemoteConfig({
  name: 'previewPlugin',
  exposes: {
    './PreviewPage': './src/studio/pages/PreviewPage.tsx',
  },
});
