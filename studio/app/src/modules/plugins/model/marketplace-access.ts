import { WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import type { AuthState } from '@/auth/auth-provider';
import { getKindDescriptor, type PackageKind } from './marketplace-catalog';

export function canManagePackage(auth: AuthState, kind: PackageKind): boolean {
  return (
    auth.status === 'authenticated' &&
    (auth.permissions.has(WILDCARD_PERMISSION) ||
      auth.permissions.has(getKindDescriptor(kind).writePermission))
  );
}
