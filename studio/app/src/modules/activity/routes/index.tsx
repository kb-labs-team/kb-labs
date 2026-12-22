import { UIIcon } from '@kb-labs/studio-ui-kit'
import type { RouteObject } from 'react-router-dom'
import type { NavigationItem } from '@/components/ui'
import { ErrorBoundary } from '@/components/error-boundary'
import { ActivityPage } from '../pages/activity-page'

export const activityRoutes: RouteObject[] = [
  { path: '/p/activity', element: <ActivityPage />, errorElement: <ErrorBoundary /> },
]
export const activityNavigation: NavigationItem = {
  key: 'activity', label: 'Activity', path: '/p/activity', icon: <UIIcon name="activity" />,
}
