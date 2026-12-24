import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { useProjects } from '@kb-labs/studio-data-client';
import {
  UIAlert,
  UIButton,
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
  allowedProjectIds?: string[] | null;
  allowedPermissions?: string[] | null;
  profileId?: string;
  purpose?: 'ci' | 'mcp' | 'agent' | 'cli';
}

interface TokenList {
  tokens: ApiToken[];
}

interface TokenProfileOption {
  id: string;
  label: string;
  description?: string;
}

interface TokenProfilesResponse {
  profiles: TokenProfileOption[];
  roles: Array<{ id: string; title: string; scope: string }>;
}

export function ApiTokensPage() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { data: projects } = useProjects(sources.projects);
  const [tokens, setTokens] = React.useState<ApiToken[]>([]);
  const [profileOptions, setProfileOptions] = React.useState<TokenProfileOption[]>([
    { id: 'all', label: 'All' },
    { id: 'read-only', label: 'Read-only' },
    { id: 'dev', label: 'Developer' },
    { id: 'ci', label: 'CI' },
  ]);
  const [name, setName] = React.useState('');
  const [expiresInDays, setExpiresInDays] = React.useState('');
  const [profile, setProfile] = React.useState('all');
  const [projectId, setProjectId] = React.useState('');
  const [purpose, setPurpose] = React.useState('ci');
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
        const merged: TokenProfileOption[] = [
          ...res.profiles.map((p) => ({ id: p.id, label: p.label, description: p.description })),
          ...res.roles.map((r) => ({ id: r.id, label: `${r.title} (${r.scope})` })),
        ];
        if (merged.length > 0) {
          setProfileOptions(merged);
        }
      })
      .catch(() => {
        // Keep built-in defaults if profiles endpoint is unavailable.
      });
  }, [load]);

  const create = async () => {
    if (!name.trim()) {
      setError(t('auth.tokens.nameRequired', undefined, 'Enter a name for the API token.'));
      return;
    }
    try {
      const result = await authClient.fetch<{ token: string }>('/auth/tokens', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          ...(expiresInDays ? { expiresInDays: Number(expiresInDays) } : {}),
          ...(profile ? { profile } : {}),
          ...(projectId ? { allowedProjectIds: [projectId] } : {}),
          ...(purpose ? { purpose } : {}),
        }),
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
          'Create personal tokens for agents and CI. They use your current account permissions. Expiry is optional.',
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

      <div className={styles.tokenForm}>
        <UIField label={t('auth.tokens.nameLabel', undefined, 'Token name')} htmlFor="api-token-name">
          <UIInput
            id="api-token-name"
            value={name}
            onChange={setName}
            maxLength={80}
            placeholder={t('auth.tokens.namePlaceholder', undefined, 'e.g. nightly CI')}
          />
        </UIField>

        <UIField label={t('auth.tokens.profileLabel', undefined, 'Access profile')} htmlFor="api-token-profile">
          <UISelect
            id="api-token-profile"
            style={{ width: '100%', minWidth: 150 }}
            value={profile}
            onChange={(value) => setProfile(String(value ?? 'all'))}
            options={profileOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
          />
        </UIField>

        <UIField label={t('auth.tokens.projectLabel', undefined, 'Project scope')} htmlFor="api-token-project">
          <UISelect
            id="api-token-project"
            style={{ width: '100%', minWidth: 160 }}
            value={projectId}
            onChange={(value) => setProjectId(String(value ?? ''))}
            options={[
              { value: '', label: t('auth.tokens.allProjects', undefined, 'All projects') },
              ...(projects ?? []).map((proj) => ({ value: proj.id, label: proj.name ?? proj.id })),
            ]}
          />
        </UIField>

        <UIField label={t('auth.tokens.purposeLabel', undefined, 'Purpose')} htmlFor="api-token-purpose">
          <UISelect
            id="api-token-purpose"
            style={{ width: '100%', minWidth: 120 }}
            value={purpose}
            onChange={(value) => setPurpose(String(value ?? 'ci'))}
            options={[
              { value: 'ci', label: 'CI' },
              { value: 'mcp', label: 'MCP' },
              { value: 'agent', label: 'Agent' },
              { value: 'cli', label: 'CLI' },
            ]}
          />
        </UIField>

        <UIField label={t('auth.tokens.expiryLabel', undefined, 'Expiry')} htmlFor="api-token-expiry">
          <UISelect
            id="api-token-expiry"
            style={{ width: '100%', minWidth: 140 }}
            value={expiresInDays}
            onChange={(value) => setExpiresInDays(String(value ?? ''))}
            options={[
              { value: '', label: t('auth.tokens.expiryNever', undefined, 'Never') },
              { value: '30', label: t('auth.tokens.expiry30', undefined, '30 days') },
              { value: '90', label: t('auth.tokens.expiry90', undefined, '90 days') },
              { value: '365', label: t('auth.tokens.expiry365', undefined, '365 days') },
            ]}
          />
        </UIField>

        <UIButton variant="primary" onClick={() => void create()}>
          {t('auth.tokens.create', undefined, 'Create token')}
        </UIButton>
      </div>

      <h2 className={styles.sectionHeading}>{t('auth.tokens.sectionHeading', undefined, 'Your tokens')}</h2>
      {tokens.length === 0 ? (
        <UIEmptyState
          title={t('auth.tokens.emptyTitle', undefined, 'No API tokens')}
          description={t('auth.tokens.emptyDescription', undefined, 'Create a token above to authenticate agents or CI jobs.')}
        />
      ) : (
        <ul className={styles.tokenList}>
          {tokens.map((token) => (
            <li key={token.tokenId} className={styles.tokenRow}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span>
                  {token.name} ·{' '}
                  {token.expiresAt ? (
                    <>{t('auth.tokens.expires', undefined, 'expires')} <UITimestamp value={token.expiresAt} mode="compact" /></>
                  ) : (
                    t('auth.tokens.noExpiry', undefined, 'no expiry')
                  )}
                </span>
                {token.profileId && <UITag>{token.profileId}</UITag>}
                {token.purpose && <UITag>{token.purpose}</UITag>}
                {token.allowedProjectIds && token.allowedProjectIds.length > 0 && (
                  <UITag>{token.allowedProjectIds.join(', ')}</UITag>
                )}
              </span>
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
