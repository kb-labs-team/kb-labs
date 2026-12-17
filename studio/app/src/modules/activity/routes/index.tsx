import { FieldTimeOutlined } from '@ant-design/icons'
import type { RouteObject } from 'react-router-dom'
import type { NavigationItem } from '@/components/ui'
import { ErrorBoundary } from '@/components/error-boundary'
import { ActivityPage } from '../pages/activity-page'

export const activityRoutes: RouteObject[] = [
  { path: '/p/activity', element: <ActivityPage />, errorElement: <ErrorBoundary /> },
]
export const activityNavigation: NavigationItem = {
  key: 'activity', label: 'Activity', path: '/p/activity', icon: <FieldTimeOutlined />,
}
