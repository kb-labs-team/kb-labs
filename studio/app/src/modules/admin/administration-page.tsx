import type { ReactNode } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { UIIcon, UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import type { Permission } from '@kb-labs/core-contracts';
import { useAuth } from '../../auth/auth-provider';
import { ForbiddenPage, RequireAuth, RequirePermission } from '../../auth/guards';
import { getStudioAccess } from '../../auth/studio-access';
import { PLATFORM_ADMIN_PATHS } from './platform-paths';
import styles from './administration-page.module.css';

function WorkspaceLink() {
  return (
    <Link className={styles.backLink} to="/">
      <UIIcon name="arrow-left" size="sm" /> Back to workspace
    </Link>
  );
}

export function AdministrationPage() {
  const auth = useAuth();
  const access = getStudioAccess(auth);

  if (auth.status === 'loading') return null;
  if (!access.canAdminister) return <ForbiddenPage />;

  const destination = access.canViewPlatform
    ? PLATFORM_ADMIN_PATHS.OVERVIEW
    : access.canViewUsers
      ? '/admin/users'
      : access.canViewRoles
        ? '/admin/roles'
        : '/admin/invites';
  return <Navigate to={destination} replace />;
}

function HumanAccountRequired({ account = false, local = false }: { account?: boolean; local?: boolean }) {
  const subject = account ? 'Account management' : 'User management';
  return (
    <UIPage>
      <UIPageHeader
        title={account ? 'Account settings' : 'User management'}
        description={local ? `${subject} requires secured mode.` : `${subject} requires a human account.`}
      />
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
