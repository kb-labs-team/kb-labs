import { createStudioRemoteConfig } from '@kb-labs/sdk/studio-build';

export default await createStudioRemoteConfig({
  name: 'analyticsPlugin',
  exposes: {
    './OverviewPage': './src/studio/overview-page.tsx',
    './EventsPage': './src/studio/events-page.tsx',
    './LlmPage': './src/studio/llm-page.tsx',
    './EmbeddingsPage': './src/studio/embeddings-page.tsx',
  },
});
