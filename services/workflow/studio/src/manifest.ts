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
      'Domain-owned Workflows UI for runs, definitions, jobs, triggers, schedules, and Visual Workflow Studio.',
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
        id: 'workflows.index',
        title: 'Workflows',
        icon: 'PlayCircleOutlined',
        route: '/p/workflows',
        entry: './WorkflowsIndexPage',
        order: 0,
      },
      {
        id: 'workflows.runs',
        title: 'Runs',
        icon: 'PlayCircleOutlined',
        route: '/p/workflows/runs',
        entry: './WorkflowsRunsPage',
        order: 1,
      },
      {
        id: 'workflows.runs.detail',
        title: 'Workflow Run',
        icon: 'PlayCircleOutlined',
        route: '/p/workflows/runs/:runId',
        entry: './WorkflowRunDetailPage',
        order: 2,
      },
      {
        id: 'workflows.definitions',
        title: 'Definitions',
        icon: 'AppstoreOutlined',
        route: '/p/workflows/definitions',
        entry: './WorkflowsDefinitionsPage',
        order: 3,
      },
      {
        id: 'workflows.definitions.detail',
        title: 'Workflow Definition',
        icon: 'AppstoreOutlined',
        route: '/p/workflows/definitions/:workflowId',
        entry: './WorkflowDefinitionDetailPage',
        order: 4,
      },
      {
        id: 'workflows.jobs',
        title: 'Jobs',
        icon: 'UnorderedListOutlined',
        route: '/p/workflows/jobs',
        entry: './WorkflowsJobsPage',
        order: 5,
      },
      {
        id: 'workflows.triggers',
        title: 'Triggers',
        icon: 'ThunderboltOutlined',
        route: '/p/workflows/triggers',
        entry: './WorkflowsTriggersPage',
        queryKeys: ['tab'],
        order: 6,
      },
      {
        id: 'workflows.crons',
        title: 'Schedules',
        icon: 'ClockCircleOutlined',
        route: '/p/workflows/crons',
        entry: './WorkflowsCronsPage',
        order: 7,
      },
      {
        id: 'workflow.studio',
        title: 'Studio',
        icon: 'ApartmentOutlined',
        route: '/p/workflows/studio',
        entry: './WorkflowStudioPage',
        queryKeys: ['mode', 'run', 'yaml'],
        order: 8,
      },
      {
        id: 'workflow.studio.detail',
        title: 'Workflow Studio',
        icon: 'ApartmentOutlined',
        route: '/p/workflows/studio/:workflowId',
        entry: './WorkflowStudioPage',
        queryKeys: ['mode', 'run', 'yaml'],
        order: 9,
      },
    ],
    menus: [
      {
        id: 'workflows',
        label: 'Workflows',
        icon: 'ApartmentOutlined',
        target: 'workflows.runs',
        order: 25,
      },
      {
        id: 'workflows.runs',
        label: 'Runs',
        parentId: 'workflows',
        target: 'workflows.runs',
        order: 1,
      },
      {
        id: 'workflows.definitions',
        label: 'Definitions',
        parentId: 'workflows',
        target: 'workflows.definitions',
        order: 2,
      },
      {
        id: 'workflows.jobs',
        label: 'Jobs',
        parentId: 'workflows',
        target: 'workflows.jobs',
        order: 3,
      },
      {
        id: 'workflows.triggers',
        label: 'Triggers',
        parentId: 'workflows',
        target: 'workflows.triggers',
        order: 4,
      },
      {
        id: 'workflow.studio',
        label: 'Studio',
        parentId: 'workflows',
        target: 'workflow.studio',
        order: 5,
      },
    ],
  },
} satisfies ManifestV3;

export default manifest;
