import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

export default await createStudioRemoteConfig({
  name: 'videoPlugin',
  exposes: {
    './VideoOverview': './src/studio/pages/VideoOverview.tsx',
    './VideoPlayerSurface': './src/studio/surfaces/VideoPlayerSurface.tsx',
  },
});
