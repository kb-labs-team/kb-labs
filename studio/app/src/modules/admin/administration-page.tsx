import type { ReactNode } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIIcon, UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import type { Permission } from '@kb-labs/core-contracts';
import { useAuth } from '../../auth/auth-provider';
import { ForbiddenPage, isAuthSettling, RequireAuth, RequirePermission } from '../../auth/guards';
import { getStudioAccess } from '../../auth/studio-access';
import { PLATFORM_ADMIN_PATHS } from './platform-paths';
import styles from './administration-page.module.css';

function WorkspaceLink() {
  const { t } = useLocale();
  return (
    <Link className={styles.backLink} to="/">
      <UIIcon name="arrow-left" size="sm" /> {t('admin.guard.backToWorkspace', undefined, 'Back to workspace')}
    </Link>
  );
}

export function AdministrationPage() {
  const auth = useAuth();
  const access = getStudioAccess(auth);

  if (isAuthSettling(auth)) return null;
  if (!access.canAdminister) return <ForbiddenPage />;

  const destination = access.canViewPlatform
    ? PLATFORM_ADMIN_PATHS.OVERVIEW
    : access.canViewAudit
      ? '/admin/audit'
      : access.canViewUsers
        ? '/admin/users'
        : access.canViewRoles
          ? '/admin/roles'
          : '/admin/invites';
  return <Navigate to={destination} replace />;
}

function HumanAccountRequired({ account = false, local = false }: { account?: boolean; local?: boolean }) {
  const { t } = useLocale();
  const title = account
    ? t('admin.guard.accountTitle', undefined, 'Account settings')
    : t('admin.guard.userTitle', undefined, 'User management');
  const description = account
    ? local
      ? t('admin.guard.accountSecuredMode', undefined, 'Account management requires secured mode.')
      : t('admin.guard.accountHumanAccount', undefined, 'Account management requires a human account.')
    : local
      ? t('admin.guard.userSecuredMode', undefined, 'User management requires secured mode.')
      : t('admin.guard.userHumanAccount', undefined, 'User management requires a human account.');
  return (
    <UIPage>
      <UIPageHeader title={title} description={description} />
      <WorkspaceLink />
    </UIPage>
  );
}

export function UserAdministrationGuard({
  children,
  permission = 'users:read',
}: {
  children: ReactNode;
  permission?: Extract<Permission, 'users:read' | 'invites:read' | 'iam:roles:manage' | 'project:members:manage'>;
}) {
  const auth = useAuth();
  const access = getStudioAccess(auth);
  if (access.isMachine) {
    return (
      <HumanAccountRequired
        local={auth.status === 'authenticated' && auth.user.namespaceId === 'local'}
      />
    );
  }

  return <RequirePermission permission={permission}>{children}</RequirePermission>;
}

export function AuditLogGuard({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const access = getStudioAccess(auth);
  if (auth.status === 'loading') return null;
  if (access.isLocal) return <>{children}</>;
  if (access.isMachine) {
    return <HumanAccountRequired local={false} />;
  }
  return <RequirePermission permission="audit:read">{children}</RequirePermission>;
}

export function HumanOnlyGuard({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const access = getStudioAccess(auth);
  if (access.isMachine) {
    return (
      <HumanAccountRequired
        local={auth.status === 'authenticated' && auth.user.namespaceId === 'local'}
      />
    );
  }

  return <RequireAuth>{children}</RequireAuth>;
}

export function AccountGuard({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const access = getStudioAccess(auth);
  if (access.isMachine) {
    return (
      <HumanAccountRequired
        account
        local={auth.status === 'authenticated' && auth.user.namespaceId === 'local'}
      />
    );
  }

  return <RequireAuth>{children}</RequireAuth>;
}

export function RoleManagementGuard({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const access = getStudioAccess(auth);
  if (isAuthSettling(auth)) return null;
  if (access.canManageRoles) {
    return <>{children}</>;
  }
  if (auth.status === 'authenticated' && auth.user.capabilities?.manageRoles === false) {
    return <ForbiddenPage />;
  }
  if (access.isMachine) {
    return (
      <HumanAccountRequired
        local={auth.status === 'authenticated' && auth.user.namespaceId === 'local'}
      />
    );
  }

  return <RequirePermission permission="iam:roles:manage">{children}</RequirePermission>;
}

export function TokenManagementGuard({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const access = getStudioAccess(auth);
  if (isAuthSettling(auth)) return null;
  if (access.canManageApiTokens) {
    return <>{children}</>;
  }
  if (auth.status === 'authenticated' && auth.user.capabilities?.manageApiTokens === false) {
    return <ForbiddenPage />;
  }
  if (access.isMachine) {
    return (
      <HumanAccountRequired
        account
        local={auth.status === 'authenticated' && auth.user.namespaceId === 'local'}
      />
    );
  }

  return <RequireAuth>{children}</RequireAuth>;
}

export function PersonalConnectionsGuard({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const access = getStudioAccess(auth);
  if (auth.status === 'loading') return null;
  if (access.canManagePersonalConnections) {
    return <>{children}</>;
  }
  if (access.isMachine) {
    return (
      <HumanAccountRequired
        account
        local={auth.status === 'authenticated' && auth.user.namespaceId === 'local'}
      />
    );
  }

  return <RequireAuth>{children}</RequireAuth>;
}
