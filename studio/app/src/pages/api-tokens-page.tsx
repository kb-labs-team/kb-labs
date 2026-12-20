import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIEmptyState,
  UIInput,
  UIPage,
  UIPageHeader,
  UIStatusMark,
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

  const revoke = async (token: ApiToken) => {
    try {
      await authClient.fetch(`/auth/tokens/${token.tokenId}/revoke`, { method: 'POST' });
      await load();
    } catch {
      setError(`Could not revoke ${token.name}. Refresh the list and try again.`);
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
        <div className={styles.field} style={{ marginBottom: 0 }}>
          <label htmlFor="api-token-name" className={styles.label}>
            Token name
          </label>
          <UIInput
            id="api-token-name"
            value={name}
            onChange={setName}
            maxLength={80}
            placeholder="e.g. nightly CI"
          />
        </div>

        <div className={styles.field} style={{ marginBottom: 0 }}>
          <label htmlFor="api-token-expiry" className={styles.label}>
            Expiry
          </label>
          <select
            id="api-token-expiry"
            className={styles.nativeSelect}
            value={expiresInDays}
            onChange={(event) => setExpiresInDays(event.target.value)}
          >
            <option value="">Never</option>
            <option value="30">30 days</option>
            <option value="90">90 days</option>
            <option value="365">365 days</option>
          </select>
        </div>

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
                {token.name} · {token.expiresAt ? `expires ${new Date(token.expiresAt).toLocaleDateString()}` : 'no expiry'}
              </span>
              {token.revokedAt ? (
                <UIStatusMark tone="error" label="revoked" />
              ) : (
                <UIButton size="small" danger onClick={() => void revoke(token)}>
                  Revoke
                </UIButton>
              )}
            </li>
          ))}
        </ul>
      )}
    </UIPage>
  );
}
