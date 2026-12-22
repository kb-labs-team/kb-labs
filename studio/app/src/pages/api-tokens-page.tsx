import * as React from 'react';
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
  UITimestamp,
} from '@kb-labs/studio-ui-kit';
import { authClient } from '../auth/shared-client.js';
import styles from './account-pages.module.css';

interface ApiToken {
  tokenId: string;
  name: string;
  issuedAt: number;
  expiresAt?: number;
  revokedAt?: number;
}

interface TokenList {
  tokens: ApiToken[];
}

export function ApiTokensPage() {
  const [tokens, setTokens] = React.useState<ApiToken[]>([]);
  const [name, setName] = React.useState('');
  const [expiresInDays, setExpiresInDays] = React.useState('');
  const [newToken, setNewToken] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = React.useState<ApiToken | null>(null);
  const [revoking, setRevoking] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      setTokens((await authClient.fetch<TokenList>('/auth/tokens')).tokens);
    } catch {
      setError('Could not load API tokens. Refresh the page and try again.');
    }
  }, []);

  React.useEffect(() => { void load(); }, [load]);

  const create = async () => {
    if (!name.trim()) {
      setError('Enter a name for the API token.');
      return;
    }
    try {
      const result = await authClient.fetch<{ token: string }>('/auth/tokens', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          ...(expiresInDays ? { expiresInDays: Number(expiresInDays) } : {}),
        }),
      });
      setNewToken(result.token);
      setName('');
      setError(null);
      await load();
    } catch {
      setError('Could not create the API token. Check your connection and try again.');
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
      setError(`Could not revoke ${revokeTarget.name}. Refresh the list and try again.`);
    } finally {
      setRevoking(false);
    }
  };

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title="API tokens"
        description="Create personal tokens for agents and CI. They use your current account permissions. Expiry is optional."
      />

      {error && (
        <div className={styles.formError}>
          <UIAlert variant="error" showIcon message={error} />
        </div>
      )}

      {newToken && (
        <section aria-label="New API token" className={styles.tokenReveal}>
          <p className={styles.tokenRevealText}>
            Copy this token now. It will not be shown again.
          </p>
          <div className={styles.tokenCodeRow}>
            <code className={styles.tokenCode}>{newToken}</code>
            <UIButton
              size="small"
              onClick={() => void navigator.clipboard.writeText(newToken)}
            >
              Copy
            </UIButton>
          </div>
        </section>
      )}

      <div className={styles.tokenForm}>
        <UIField label="Token name" htmlFor="api-token-name">
          <UIInput
            id="api-token-name"
            value={name}
            onChange={setName}
            maxLength={80}
            placeholder="e.g. nightly CI"
          />
        </UIField>

        <UIField label="Expiry" htmlFor="api-token-expiry">
          <UISelect
            id="api-token-expiry"
            style={{ width: '100%', minWidth: 140 }}
            value={expiresInDays}
            onChange={(value) => setExpiresInDays(String(value ?? ''))}
            options={[
              { value: '', label: 'Never' },
              { value: '30', label: '30 days' },
              { value: '90', label: '90 days' },
              { value: '365', label: '365 days' },
            ]}
          />
        </UIField>

        <UIButton variant="primary" onClick={() => void create()}>
          Create token
        </UIButton>
      </div>

      <h2 className={styles.sectionHeading}>Your tokens</h2>
      {tokens.length === 0 ? (
        <UIEmptyState
          title="No API tokens"
          description="Create a token above to authenticate agents or CI jobs."
        />
      ) : (
        <ul className={styles.tokenList}>
          {tokens.map((token) => (
            <li key={token.tokenId} className={styles.tokenRow}>
              <span>
                {token.name} ·{' '}
                {token.expiresAt ? (
                  <>expires <UITimestamp value={token.expiresAt} mode="compact" /></>
                ) : (
                  'no expiry'
                )}
              </span>
              {token.revokedAt ? (
                <UIStatusMark tone="error" label="Revoked" />
              ) : (
                <UIButton size="small" danger onClick={() => setRevokeTarget(token)}>
                  Revoke
                </UIButton>
              )}
            </li>
          ))}
        </ul>
      )}

      <UIConfirmModal
        open={revokeTarget !== null}
        title={revokeTarget ? `Revoke "${revokeTarget.name}"?` : 'Revoke token?'}
        description="Agents or CI jobs using this token will immediately lose access."
        confirmLabel="Revoke"
        danger
        loading={revoking}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={confirmRevoke}
      />
    </UIPage>
  );
}
