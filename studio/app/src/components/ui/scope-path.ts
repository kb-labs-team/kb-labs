function normalizePath(path: string | undefined): string {
  if (!path) {
    return '';
  }
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? '';
  return withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, '') : withoutQuery;
}

/**
 * Returns true for platform-global, organization-wide, or device-local routes
 * where showing the active project switcher in the header would be misleading.
 * Project-scoped Admin/Settings pages (MCP, Personal MCP, Project access) return false.
 */
export function isGlobalScopePath(currentPath: string | undefined): boolean {
  const path = normalizePath(currentPath);
  if (!path) {
    return false;
  }
  if (
    path === '/settings/access' ||
    path.startsWith('/settings/access/') ||
    path === '/admin/platform/mcp' ||
    path.startsWith('/admin/platform/mcp/') ||
    path === '/account/connections' ||
    path.startsWith('/account/connections/')
  ) {
    return false;
  }
  return (
    path === '/admin' ||
    path.startsWith('/admin/') ||
    path === '/observability/state-broker' ||
    path.startsWith('/observability/state-broker/') ||
    path === '/observability/system-events' ||
    path.startsWith('/observability/system-events/') ||
    path === '/account' ||
    path.startsWith('/account/') ||
    path === '/settings' ||
    path.startsWith('/settings/')
  );
}
