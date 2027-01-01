import * as React from 'react';
import { Link } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { useProjects } from '@kb-labs/studio-data-client';
import {
  UIAlert,
  UIButton,
  UICard,
  UIConfirmModal,
  UICopyButton,
  UIEmptyState,
  UIField,
  UIInput,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UIStatusMark,
  UITimestamp,
} from '@kb-labs/studio-ui-kit';
import {
  McpPermissionPicker,
  filterGrantablePermissions,
  normalizeCatalogPermissions,
  type RawRbacCatalog,
} from '@/modules/admin/mcp-permission-picker';
import { useAuth } from '../auth/auth-provider';
import { getStudioAccess } from '../auth/studio-access';
import {
  useApiTokensQuery,
  useCreateApiTokenMutation,
  useRevokeApiTokenMutation,
} from '../auth/use-auth-queries.js';
import { useDataSources } from '@/providers/data-sources-provider';
import { authClient } from '../auth/shared-client.js';
import styles from './account-pages.module.css';

interface ApiToken {
  tokenId: string;
  name: string;
  issuedAt: number;
  expiresAt?: number;
  revokedAt?: number;
  realm?: 'local' | 'secured';
  allowedProjectIds?: string[] | null;
  allowedPermissions?: string[] | null;
  profileId?: string;
  purpose?: 'ci' | 'mcp' | 'agent' | 'cli';
}

interface TokenList {
  tokens: ApiToken[];
}

interface RoleOption {
  id: string;
  roleId: string;
  slug: string;
  title: string;
  scope: string;
  permissions: string[];
}

interface TokenProfilesResponse {
  profiles: Array<{ id: string; label: string; description?: string }>;
  roles: RoleOption[];
  catalog?: RawRbacCatalog;
}

type ScopeMode = 'role' | 'permissions' | 'all';

export function ApiTokensPage() {
  const { locale, t } = useLocale();
  const auth = useAuth();
  const access = React.useMemo(() => getStudioAccess(auth), [auth]);
  const sources = useDataSources();
  const { data: projects } = useProjects(sources.projects);
  const tokensQuery = useApiTokensQuery();
  const createTokenMutation = useCreateApiTokenMutation();
  const revokeTokenMutation = useRevokeApiTokenMutation();
  const tokens = tokensQuery.data ?? [];
  const projectNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects ?? []) {
      map.set(p.id, p.name ?? p.id);
    }
    return map;
  }, [projects]);
  const formatPermsCount = (count: number) => {
    if (locale === 'ru') {
      const rule = new Intl.PluralRules('ru').select(count);
      const word = rule === 'one' ? 'право' : rule === 'few' ? 'права' : 'прав';
      return `${count} ${word}`;
    }
    return t('auth.tokens.permsCount', { count }, count === 1 ? '1 perm' : '{count} perms');
  };
  const [roleOptions, setRoleOptions] = React.useState<RoleOption[]>([]);
  const [rawCatalog, setRawCatalog] = React.useState<RawRbacCatalog | null>(null);
  const [catalogFromFallback, setCatalogFromFallback] = React.useState(false);
  const catalogOptions = React.useMemo(() => {
    if (!rawCatalog) {
      return [];
    }
    const normalized = normalizeCatalogPermissions(rawCatalog, locale);
    if (catalogFromFallback && auth.status === 'authenticated') {
      return filterGrantablePermissions(normalized, auth.permissions);
    }
    return normalized;
  }, [rawCatalog, locale, catalogFromFallback, auth]);
  const [catalogUnavailable, setCatalogUnavailable] = React.useState(false);
  const [name, setName] = React.useState('');
  const [expiresInDays, setExpiresInDays] = React.useState('');
  const [scopeMode, setScopeMode] = React.useState<ScopeMode>('role');
  const [selectedRoleProfile, setSelectedRoleProfile] = React.useState('role:viewer');
  const [selectedPermissions, setSelectedPermissions] = React.useState<string[]>([]);
  const [projectId, setProjectId] = React.useState('');
  const [purpose, setPurpose] = React.useState('mcp');
  const [newToken, setNewToken] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = React.useState<ApiToken | null>(null);
  const revoking = revokeTokenMutation.isPending;
  const error = actionError ?? (tokensQuery.isError
    ? t('auth.tokens.loadError', undefined, 'Could not load API tokens. Refresh the page and try again.')
    : null);

  React.useEffect(() => {
    let cancelled = false;
    const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    void (async () => {
      let receivedCatalog = false;
      try {
        const res = await authClient.fetch<TokenProfilesResponse>(`/auth/token-profiles${query}`);
        if (cancelled) {
          return;
        }
        const list = res.roles ?? [];
        setRoleOptions(list);
        if (list.length > 0 && !list.some((r) => r.id === selectedRoleProfile)) {
          const viewer = list.find((r) => r.roleId === 'viewer' || r.slug === 'viewer');
          setSelectedRoleProfile((viewer ?? list[0]!).id);
        }
        if (res.catalog) {
          receivedCatalog = true;
          setRawCatalog(res.catalog);
          setCatalogFromFallback(false);
          setCatalogUnavailable(false);
        }
      } catch {
        // Roles endpoint may be unavailable in restricted contexts.
      }
      if (!receivedCatalog && !cancelled) {
        try {
          const catalog = await authClient.fetch<RawRbacCatalog>('/v1/admin/rbac/catalog');
          if (!cancelled) {
            setRawCatalog(catalog);
            setCatalogFromFallback(true);
            setCatalogUnavailable(false);
          }
        } catch {
          if (!cancelled) {
            setCatalogUnavailable(true);
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  React.useEffect(() => {
    if (selectedPermissions.length === 0) {
      return;
    }
    const allowed = new Set(catalogOptions.map((opt) => opt.value));
    const pruned = selectedPermissions.filter((perm) => allowed.has(perm));
    if (pruned.length !== selectedPermissions.length) {
      setSelectedPermissions(pruned);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogOptions]);

  const create = async () => {
    if (!name.trim()) {
      setActionError(t('auth.tokens.nameRequired', undefined, 'Enter a name for the API token.'));
      return;
    }
    const payload: Record<string, unknown> = {
      name: name.trim(),
      ...(expiresInDays ? { expiresInDays: Number(expiresInDays) } : {}),
      ...(projectId ? { allowedProjectIds: [projectId] } : {}),
      ...(purpose ? { purpose } : {}),
    };
    if (scopeMode === 'all') {
      payload.profile = 'all';
    } else if (scopeMode === 'role') {
      payload.profile = selectedRoleProfile;
    } else {
      payload.allowedPermissions = selectedPermissions;
    }
    try {
      const result = await createTokenMutation.mutateAsync(payload);
      setNewToken(result.token);
      setName('');
      setActionError(null);
    } catch {
      setActionError(t('auth.tokens.createError', undefined, 'Could not create the API token. Check your connection and try again.'));
    }
  };

  const confirmRevoke = async () => {
    if (!revokeTarget) {
      return;
    }
    try {
      await revokeTokenMutation.mutateAsync(revokeTarget.tokenId);
      setRevokeTarget(null);
      setActionError(null);
    } catch {
      setActionError(
        t('auth.tokens.revokeError', { name: revokeTarget.name }, 'Could not revoke {name}. Refresh the list and try again.'),
      );
    }
  };

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('auth.tokens.title', undefined, 'API tokens')}
        description={t(
          'auth.tokens.description',
          undefined,
          'Create tokens for agents and CI using a role, specific permissions, or full access matching your account.',
        )}
      />

      {error && (
        <div className={styles.formError}>
          <UIAlert variant="error" showIcon message={error} />
        </div>
      )}

      {newToken && (
        <section aria-label={t('auth.tokens.newTokenAriaLabel', undefined, 'New API token')} className={styles.tokenReveal}>
          <p className={styles.tokenRevealText}>
            {t('auth.tokens.copyNow', undefined, 'Copy this token now. It will not be shown again.')}
          </p>
          <div className={styles.tokenCodeRow}>
            <code className={styles.tokenCode}>{newToken}</code>
            <UICopyButton
              variant="default"
              size="small"
              value={newToken}
              label={t('auth.tokens.copy', undefined, 'Copy')}
            />
          </div>
        </section>
      )}

      <UICard
        className={styles.tokenCreateCard}
        footer={
          <div className={styles.tokenFormFooterRow}>
            {scopeMode === 'permissions' && selectedPermissions.length === 0 ? (
              <p className={styles.tokenFormHint}>
                {t('auth.tokens.selectAtLeastOnePerm', undefined, 'Select at least one permission to continue.')}
              </p>
            ) : scopeMode === 'all' ? (
              <p className={styles.tokenFormHint}>
                {t('auth.tokens.scopeAllHint', undefined, 'Token inherits all of your permissions in the selected scope.')}
              </p>
            ) : access.canViewRoles ? (
              <p className={styles.tokenFormHint}>
                {t('auth.tokens.manageRolesHint', undefined, 'Need a custom permission bundle?')}{' '}
                <Link to="/admin/roles" style={{ color: 'var(--text-primary)', textDecoration: 'underline' }}>
                  {t('auth.tokens.manageRolesLink', undefined, 'Manage roles')}
                </Link>
              </p>
            ) : <span />}
            <UIButton
              variant="primary"
              disabled={
                !name.trim()
                || (scopeMode === 'permissions' && selectedPermissions.length === 0)
                || createTokenMutation.isPending
              }
              loading={createTokenMutation.isPending}
              onClick={() => void create()}
            >
              {t('auth.tokens.create', undefined, 'Create token')}
            </UIButton>
          </div>
        }
      >
        <div className={styles.tokenFormGrid}>
          <UIField label={t('auth.tokens.nameLabel', undefined, 'Token name')} htmlFor="api-token-name">
            <UIInput
              id="api-token-name"
              value={name}
              onChange={setName}
              maxLength={80}
              placeholder={t('auth.tokens.namePlaceholder', undefined, 'e.g. nightly CI')}
            />
          </UIField>

          <UIField label={t('auth.tokens.projectLabel', undefined, 'Project scope')} htmlFor="api-token-project">
            <UISelect
              id="api-token-project"
              style={{ width: '100%' }}
              value={projectId}
              onChange={(value) => setProjectId(String(value ?? ''))}
              options={[
                { value: '', label: t('auth.tokens.allProjects', undefined, 'All projects') },
                ...(projects ?? []).map((proj) => ({ value: proj.id, label: proj.name ?? proj.id })),
              ]}
            />
          </UIField>

          <UIField label={t('auth.tokens.scopeModeLabel', undefined, 'Permissions')}>
            <div className={styles.segmentedScroll}>
              <UISegmented
                value={scopeMode}
                onChange={(value) => setScopeMode(value as ScopeMode)}
                options={[
                  { value: 'role', label: t('auth.tokens.modeRole', undefined, 'By role') },
                  { value: 'permissions', label: t('auth.tokens.modePermissionsShort', undefined, 'Custom') },
                  { value: 'all', label: t('auth.tokens.modeAllShort', undefined, 'Full access') },
                ]}
              />
            </div>
          </UIField>

          {scopeMode === 'role' && (
            <UIField label={t('auth.tokens.roleLabel', undefined, 'Role')} htmlFor="api-token-role">
              <UISelect
                id="api-token-role"
                style={{ width: '100%' }}
                value={selectedRoleProfile}
                onChange={(value) => setSelectedRoleProfile(String(value ?? 'role:viewer'))}
                options={roleOptions.map((r) => {
                  const scopeLabel = r.scope === 'organization'
                    ? t('auth.tokens.scopeOrganization', undefined, 'organization')
                    : t('auth.tokens.scopeProject', undefined, 'project');
                  return {
                    value: r.id,
                    label: `${r.title} (${scopeLabel}) · ${formatPermsCount(r.permissions.length)}`,
                  };
                })}
              />
            </UIField>
          )}

          {scopeMode === 'permissions' && (
            <div className={styles.tokenFormSpanFull}>
              <UIField label={t('auth.tokens.permissionsLabel', undefined, 'Allowed permissions')}>
                {catalogUnavailable ? (
                  <UIAlert
                    variant="info"
                    message={t(
                      'auth.tokens.catalogUnavailable',
                      undefined,
                      "Individual permission selection isn't available for this account. Choose a role instead.",
                    )}
                  />
                ) : (
                  <McpPermissionPicker
                    options={catalogOptions}
                    selected={selectedPermissions}
                    onChange={setSelectedPermissions}
                  />
                )}
              </UIField>
            </div>
          )}

          <UIField label={t('auth.tokens.purposeLabel', undefined, 'Purpose')} htmlFor="api-token-purpose">
            <UISelect
              id="api-token-purpose"
              style={{ width: '100%' }}
              value={purpose}
              onChange={(value) => setPurpose(String(value ?? 'mcp'))}
              options={[
                { value: 'mcp', label: t('auth.tokens.purposeMcp', undefined, 'MCP') },
                { value: 'agent', label: t('auth.tokens.purposeAgent', undefined, 'Agent') },
                { value: 'ci', label: t('auth.tokens.purposeCi', undefined, 'CI') },
                { value: 'cli', label: t('auth.tokens.purposeCli', undefined, 'CLI') },
              ]}
            />
          </UIField>

          <UIField label={t('auth.tokens.expiryLabel', undefined, 'Expiry')} htmlFor="api-token-expiry">
            <UISelect
              id="api-token-expiry"
              style={{ width: '100%' }}
              value={expiresInDays}
              onChange={(value) => setExpiresInDays(String(value ?? ''))}
              options={[
                { value: '', label: t('auth.tokens.expiryNever', undefined, 'Never') },
                { value: '7', label: t('auth.tokens.expiry7', undefined, '7 days') },
                { value: '30', label: t('auth.tokens.expiry30', undefined, '30 days') },
                { value: '90', label: t('auth.tokens.expiry90', undefined, '90 days') },
                { value: '365', label: t('auth.tokens.expiry365', undefined, '365 days') },
              ]}
            />
          </UIField>
        </div>
      </UICard>

      <h2 className={styles.sectionHeading}>{t('auth.tokens.sectionHeading', undefined, 'Your tokens')}</h2>
      <div className={styles.panel}>
        {tokens.length === 0 ? (
          <div className={styles.emptyPanel}>
            <UIEmptyState
              title={t('auth.tokens.emptyTitle', undefined, 'No API tokens')}
              description={t('auth.tokens.emptyDescription', undefined, 'Create a token above to authenticate agents or CI jobs.')}
            />
          </div>
        ) : (
          <ul className={styles.tokenList}>
            {tokens.map((token) => {
              const roleLabel = token.profileId
                ? (roleOptions.find((r) => r.id === token.profileId)?.title ?? token.profileId)
                : null;
              const scopeNames = token.allowedProjectIds && token.allowedProjectIds.length > 0
                ? token.allowedProjectIds.map((id) => projectNameById.get(id) ?? id).join(', ')
                : null;
              const detailParts: string[] = [];
              if (roleLabel) detailParts.push(roleLabel);
              if (token.purpose) detailParts.push(token.purpose.toUpperCase());
              if (token.allowedPermissions !== undefined && token.allowedPermissions !== null) {
                detailParts.push(formatPermsCount(token.allowedPermissions.length));
              }
              return (
                <li key={token.tokenId} className={styles.tokenRow}>
                  <div className={styles.tokenRowMeta}>
                    <div className={styles.tokenRowTop}>
                      <span className={token.revokedAt ? styles.tokenNameMuted : styles.tokenName}>{token.name}</span>
                      {token.revokedAt && (
                        <UIStatusMark tone="error" label={t('auth.tokens.revoked', undefined, 'Revoked')} muted />
                      )}
                    </div>
                    {(scopeNames || detailParts.length > 0) && (
                      <div className={styles.tokenSummary}>
                        {scopeNames && <span className={styles.tokenScope}>{scopeNames}</span>}
                        {scopeNames && detailParts.length > 0 && (
                          <span className={styles.tokenDot} aria-hidden="true">·</span>
                        )}
                        {detailParts.length > 0 && <span>{detailParts.join(' · ')}</span>}
                      </div>
                    )}
                    <span className={styles.tokenExpiry}>
                      {token.expiresAt ? (
                        <>{t('auth.tokens.expires', undefined, 'expires')} <UITimestamp value={token.expiresAt} mode="compact" /></>
                      ) : (
                        t('auth.tokens.noExpiry', undefined, 'no expiry')
                      )}
                    </span>
                  </div>
                  {!token.revokedAt && (
                    <div className={styles.tokenRowActions}>
                      <UIButton size="small" variant="text" danger onClick={() => setRevokeTarget(token)}>
                        {t('auth.tokens.revoke', undefined, 'Revoke')}
                      </UIButton>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <UIConfirmModal
        open={revokeTarget !== null}
        title={revokeTarget
          ? t('auth.tokens.confirmRevokeTitle', { name: revokeTarget.name }, 'Revoke "{name}"?')
          : t('auth.tokens.confirmRevokeFallbackTitle', undefined, 'Revoke token?')}
        description={t('auth.tokens.confirmRevokeDescription', undefined, 'Agents or CI jobs using this token will immediately lose access.')}
        confirmLabel={t('auth.tokens.revoke', undefined, 'Revoke')}
        danger
        loading={revoking}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={confirmRevoke}
      />
    </UIPage>
  );
}
