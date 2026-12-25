import * as React from 'react';
import { Link } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { useProjects } from '@kb-labs/studio-data-client';
import {
  UIAlert,
  UIButton,
  UICard,
  UIConfirmModal,
  UIEmptyState,
  UIField,
  UIInput,
  UIPage,
  UIPageHeader,
  UISelect,
  UIStatusMark,
  UITag,
  UITimestamp,
} from '@kb-labs/studio-ui-kit';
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
}

interface CatalogPermissionEntry {
  id?: string;
  permissionId?: string;
  title?: string;
}

interface RawCatalogResponse {
  platformPermissions?: CatalogPermissionEntry[];
  plugins?: Array<{
    pluginId: string;
    accessPermission?: CatalogPermissionEntry;
    accessPermissionId?: string;
    capabilities?: CatalogPermissionEntry[];
  }>;
}

type ScopeMode = 'role' | 'permissions' | 'all';

function flattenCatalogPermissions(catalog: RawCatalogResponse): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = [];
  const seen = new Set<string>();
  const push = (id: string | undefined, label?: string) => {
    if (!id || id === '*' || seen.has(id)) {
      return;
    }
    seen.add(id);
    out.push({ value: id, label: label ? `${label} (${id})` : id });
  };
  for (const p of catalog.platformPermissions ?? []) {
    push(p.id ?? p.permissionId, p.title);
  }
  for (const plugin of catalog.plugins ?? []) {
    push(
      plugin.accessPermissionId ?? plugin.accessPermission?.id ?? plugin.accessPermission?.permissionId,
      `${plugin.pluginId} access`,
    );
    for (const cap of plugin.capabilities ?? []) {
      push(cap.id ?? cap.permissionId, `${plugin.pluginId}: ${cap.title ?? cap.id ?? cap.permissionId}`);
    }
  }
  return out;
}

export function ApiTokensPage() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { data: projects } = useProjects(sources.projects);
  const [tokens, setTokens] = React.useState<ApiToken[]>([]);
  const [roleOptions, setRoleOptions] = React.useState<RoleOption[]>([]);
  const [catalogOptions, setCatalogOptions] = React.useState<Array<{ value: string; label: string }>>([]);
  const [catalogUnavailable, setCatalogUnavailable] = React.useState(false);
  const [name, setName] = React.useState('');
  const [expiresInDays, setExpiresInDays] = React.useState('');
  const [scopeMode, setScopeMode] = React.useState<ScopeMode>('role');
  const [selectedRoleProfile, setSelectedRoleProfile] = React.useState('role:viewer');
  const [selectedPermissions, setSelectedPermissions] = React.useState<string[]>([]);
  const [projectId, setProjectId] = React.useState('');
  const [purpose, setPurpose] = React.useState('mcp');
  const [newToken, setNewToken] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = React.useState<ApiToken | null>(null);
  const [revoking, setRevoking] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      setTokens((await authClient.fetch<TokenList>('/auth/tokens')).tokens);
    } catch {
      setError(t('auth.tokens.loadError', undefined, 'Could not load API tokens. Refresh the page and try again.'));
    }
  }, [t]);

  React.useEffect(() => {
    void load();
    void authClient.fetch<TokenProfilesResponse>('/auth/token-profiles')
      .then((res) => {
        const list = res.roles ?? [];
        setRoleOptions(list);
        if (list.length > 0 && !list.some((r) => r.id === selectedRoleProfile)) {
          const viewer = list.find((r) => r.roleId === 'viewer' || r.slug === 'viewer');
          setSelectedRoleProfile((viewer ?? list[0]!).id);
        }
      })
      .catch(() => {
        // Roles endpoint may be unavailable in restricted contexts.
      });
    void authClient.fetch<RawCatalogResponse>('/v1/admin/rbac/catalog')
      .then((catalog) => {
        setCatalogOptions(flattenCatalogPermissions(catalog));
        setCatalogUnavailable(false);
      })
      .catch(() => {
        // Catalog may be restricted for non-admin users.
        setCatalogUnavailable(true);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const create = async () => {
    if (!name.trim()) {
      setError(t('auth.tokens.nameRequired', undefined, 'Enter a name for the API token.'));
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
      const result = await authClient.fetch<{ token: string }>('/auth/tokens', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setNewToken(result.token);
      setName('');
      setError(null);
      await load();
    } catch {
      setError(t('auth.tokens.createError', undefined, 'Could not create the API token. Check your connection and try again.'));
    }
  };

  const confirmRevoke = async () => {
    if (!revokeTarget) {
      return;
    }
    setRevoking(true);
    try {
      await authClient.fetch(`/auth/tokens/${revokeTarget.tokenId}/revoke`, { method: 'POST' });
      setRevokeTarget(null);
      await load();
    } catch {
      setError(
        t('auth.tokens.revokeError', { name: revokeTarget.name }, 'Could not revoke {name}. Refresh the list and try again.'),
      );
    } finally {
      setRevoking(false);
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
            <UIButton
              size="small"
              onClick={() => void navigator.clipboard.writeText(newToken)}
            >
              {t('auth.tokens.copy', undefined, 'Copy')}
            </UIButton>
          </div>
        </section>
      )}

      <UICard
        className={styles.tokenCreateCard}
        footer={
          <div className={styles.tokenFormFooterRow}>
            <p className={styles.tokenFormHint}>
              {t('auth.tokens.manageRolesHint', undefined, 'Need a custom permission bundle?')}{' '}
              <Link to="/admin/roles">{t('auth.tokens.manageRolesLink', undefined, 'Manage roles')}</Link>
            </p>
            <UIButton variant="primary" onClick={() => void create()}>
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

          <UIField label={t('auth.tokens.scopeModeLabel', undefined, 'Permissions')} htmlFor="api-token-scope-mode">
            <UISelect
              id="api-token-scope-mode"
              style={{ width: '100%' }}
              value={scopeMode}
              onChange={(value) => setScopeMode((value as ScopeMode) ?? 'role')}
              options={[
                { value: 'role', label: t('auth.tokens.modeRole', undefined, 'By role') },
                { value: 'permissions', label: t('auth.tokens.modePermissions', undefined, 'Custom permissions') },
                { value: 'all', label: t('auth.tokens.modeAll', undefined, 'Full access') },
              ]}
            />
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
                    label: `${r.title} (${scopeLabel}) · ${t('auth.tokens.permsCount', { count: r.permissions.length }, '{count} perms')}`,
                  };
                })}
              />
            </UIField>
          )}

          {scopeMode === 'permissions' && (
            <div className={styles.tokenFormSpanFull}>
              <UIField label={t('auth.tokens.permissionsLabel', undefined, 'Explicit permissions')} htmlFor="api-token-permissions">
                {catalogUnavailable ? (
                  <p className={styles.hint}>
                    {t(
                      'auth.tokens.catalogUnavailable',
                      undefined,
                      "Individual permission selection isn't available for this account. Choose a role instead.",
                    )}
                  </p>
                ) : (
                  <UISelect
                    id="api-token-permissions"
                    mode="multiple"
                    style={{ width: '100%' }}
                    placeholder={t('auth.tokens.permissionsPlaceholder', undefined, 'Select permissions from catalog')}
                    value={selectedPermissions}
                    onChange={(value) => setSelectedPermissions(Array.isArray(value) ? value.map(String) : [])}
                    options={catalogOptions}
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
            {tokens.map((token) => (
              <li key={token.tokenId} className={styles.tokenRow}>
                <div className={styles.tokenRowMeta}>
                  <div className={styles.tokenRowTop}>
                    <span className={styles.tokenName}>{token.name}</span>
                    {token.profileId && <UITag>{token.profileId}</UITag>}
                    {token.purpose && <UITag>{token.purpose.toUpperCase()}</UITag>}
                    {token.allowedProjectIds && token.allowedProjectIds.length > 0 && (
                      <UITag>{token.allowedProjectIds.join(', ')}</UITag>
                    )}
                    {token.allowedPermissions !== undefined && token.allowedPermissions !== null && (
                      <UITag>{t('auth.tokens.permsCount', { count: token.allowedPermissions.length }, '{count} perms')}</UITag>
                    )}
                  </div>
                  <span className={styles.tokenExpiry}>
                    {token.expiresAt ? (
                      <>{t('auth.tokens.expires', undefined, 'expires')} <UITimestamp value={token.expiresAt} mode="compact" /></>
                    ) : (
                      t('auth.tokens.noExpiry', undefined, 'no expiry')
                    )}
                  </span>
                </div>
                {token.revokedAt ? (
                  <UIStatusMark tone="error" label={t('auth.tokens.revoked', undefined, 'Revoked')} />
                ) : (
                  <UIButton size="small" danger onClick={() => setRevokeTarget(token)}>
                    {t('auth.tokens.revoke', undefined, 'Revoke')}
                  </UIButton>
                )}
              </li>
            ))}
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
