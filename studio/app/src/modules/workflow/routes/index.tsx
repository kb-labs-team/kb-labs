import { UIIcon } from '@kb-labs/studio-ui-kit';
import { Navigate, type RouteObject } from 'react-router-dom';
import type { NavigationItem } from '@/components/ui';
import { ErrorBoundary } from '@/components/error-boundary';
import WorkflowsCrons from '../pages/WorkflowsCrons';
import WorkflowsTriggers from '../pages/WorkflowsTriggers';
import WorkflowsDefinitions from '../pages/WorkflowsDefinitions';
import WorkflowDefinitionDetail from '../pages/WorkflowDefinitionDetail';
import WorkflowsJobs from '../pages/WorkflowsJobs';
import WorkflowRunDetail from '../pages/WorkflowRunDetail';
import WorkflowsRuns from '../pages/WorkflowsRuns';

export const workflowRoutes: RouteObject[] = [
  { path: '/p/workflows', element: <Navigate to="/p/workflows/runs" replace /> },
  { path: '/p/workflows/runs', element: <WorkflowsRuns />, errorElement: <ErrorBoundary /> },
  { path: '/p/workflows/runs/:runId', element: <WorkflowRunDetail />, errorElement: <ErrorBoundary /> },
  { path: '/p/workflows/definitions', element: <WorkflowsDefinitions />, errorElement: <ErrorBoundary /> },
  { path: '/p/workflows/definitions/:workflowId', element: <WorkflowDefinitionDetail />, errorElement: <ErrorBoundary /> },
  { path: '/p/workflows/jobs', element: <WorkflowsJobs />, errorElement: <ErrorBoundary /> },
  { path: '/p/workflows/triggers', element: <WorkflowsTriggers />, errorElement: <ErrorBoundary /> },
  { path: '/p/workflows/crons', element: <WorkflowsCrons />, errorElement: <ErrorBoundary /> },
];

export const workflowNavigation: NavigationItem = {
  key: 'workflows',
  label: 'Workflows',
  icon: <UIIcon name="workflow" />,
  children: [
    { key: 'workflows.runs', label: 'Runs', icon: <UIIcon name="play" size="base" />, path: '/p/workflows/runs' },
    { key: 'workflows.definitions', label: 'Definitions', icon: <UIIcon name="network" size="base" />, path: '/p/workflows/definitions' },
    { key: 'workflows.jobs', label: 'Jobs', icon: <UIIcon name="list" size="base" />, path: '/p/workflows/jobs' },
    { key: 'workflows.triggers', label: 'Triggers', icon: <UIIcon name="zap" size="base" />, path: '/p/workflows/triggers' },
    { key: 'workflows.studio', label: 'Studio', icon: <UIIcon name="workflow" size="base" />, path: '/p/workflows/studio' },
  ],
};
