import { clsx, type ClassValue } from 'clsx';

export function cn(...inputs: ClassValue[]) {
  return clsx(inputs);
}

function normalizeScopePath(path: string | undefined): string {
  if (!path) {
    return '';
  }
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? '';
  return withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, '') : withoutQuery;
}

export function isGlobalScopePath(currentPath: string | undefined): boolean {
  const path = normalizeScopePath(currentPath);
  if (!path) {
    return false;
  }
  if (path === '/settings/access' || path.startsWith('/settings/access/')) {
    return false;
  }
  return (
    path === '/admin' ||
    path.startsWith('/admin/') ||
    path === '/account' ||
    path.startsWith('/account/') ||
    path === '/settings' ||
    path.startsWith('/settings/')
  );
}

