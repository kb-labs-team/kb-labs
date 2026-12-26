import type { ManifestV3 } from '@kb-labs/sdk';

export const WORKFLOW_STUDIO_PLUGIN_ID = '@kb-labs/workflow-studio' as const;
export const WORKFLOW_STUDIO_REMOTE_NAME = 'workflowPlugin' as const;

export const manifest = {
  schema: 'kb.plugin/3' as const,
  id: WORKFLOW_STUDIO_PLUGIN_ID,
  version: '2.122.0',
  display: {
    name: 'Workflows',
    description:
      'Domain-owned Visual Workflow Studio for lossless YAML authoring, multi-job DAGs, simulation, and governed runs.',
    tags: ['workflow', 'automation', 'dag', 'studio'],
  },
  i18n: {
    locales: ['en', 'ru'],
  },
  studio: {
    version: 2 as const,
    remoteName: WORKFLOW_STUDIO_REMOTE_NAME,
    navigation: {
      section: 'work' as const,
    },
    panel: {
      entry: './NavigationPanel',
    },
    pages: [
      {
        id: 'workflow.studio',
        title: 'Studio',
        icon: 'ApartmentOutlined',
        route: '/p/workflows/studio',
        entry: './WorkflowStudioPage',
        queryKeys: ['mode', 'run', 'yaml'],
        order: 1,
      },
      {
        id: 'workflow.studio.detail',
        title: 'Workflow Studio',
        icon: 'ApartmentOutlined',
        route: '/p/workflows/studio/:workflowId',
        entry: './WorkflowStudioPage',
        queryKeys: ['mode', 'run', 'yaml'],
        order: 2,
      },
    ],
    menus: [
      {
        id: 'workflows',
        label: 'Workflows',
        icon: 'ApartmentOutlined',
        target: 'workflow.studio',
        order: 25,
      },
      {
        id: 'workflow.studio',
        label: 'Studio',
        parentId: 'workflows',
        target: 'workflow.studio',
        order: 1,
      },
    ],
  },
} satisfies ManifestV3;

export default manifest;
