/**
 * @module @kb-labs/studio-app/components/auth/owner-step-up-modal
 *
 * Owner reauthentication modal (`S-506.7`) supporting:
 * - Password step-up via `POST /api/auth/reauthenticate`
 * - SSO-only step-up redirect preserving a non-secret draft in `sessionStorage`
 *   under `kb.auth.pendingDraft` with a 10-minute TTL (never storing `clientSecret`).
 */

import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIDivider,
  UIField,
  UIInputPassword,
  UIModal,
  UIText,
} from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import { authAdminClient, extractGatewayError } from '@/auth/auth-admin-client';

export const PENDING_AUTH_DRAFT_KEY = 'kb.auth.pendingDraft';
export const PENDING_AUTH_DRAFT_TTL_MS = 10 * 60_000;

export interface PendingAuthDraft {
  readonly savedAt: number;
  readonly expiresAt: number;
  readonly returnPath: string;
  readonly kind: 'oidc-create' | 'oidc-edit' | 'provisioning' | 'toggle-provider';
  readonly providerId?: string;
  readonly draft: Record<string, unknown>;
}

const SECRET_FIELD_NAMES = new Set([
  'clientSecret',
  'secret',
  'secretValue',
  'password',
  'token',
  'caCertPem',
]);

function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripSecrets);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_FIELD_NAMES.has(k)) {
      continue;
    }
    out[k] = stripSecrets(v);
  }
  return out;
}

export function savePendingAuthDraft(input: {
  returnPath: string;
  kind: PendingAuthDraft['kind'];
  providerId?: string;
  draft: Record<string, unknown>;
}): void {
  if (typeof window === 'undefined' || !window.sessionStorage) {
    return;
  }
  const now = Date.now();
  const payload: PendingAuthDraft = {
    savedAt: now,
    expiresAt: now + PENDING_AUTH_DRAFT_TTL_MS,
    returnPath: input.returnPath,
    kind: input.kind,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    draft: stripSecrets(input.draft) as Record<string, unknown>,
  };
  try {
    window.sessionStorage.setItem(PENDING_AUTH_DRAFT_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

export function loadPendingAuthDraft(): PendingAuthDraft | null {
  if (typeof window === 'undefined' || !window.sessionStorage) {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(PENDING_AUTH_DRAFT_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<PendingAuthDraft>;
    if (
      !parsed ||
      typeof parsed.expiresAt !== 'number' ||
      parsed.expiresAt <= Date.now() ||
      !parsed.draft ||
      typeof parsed.draft !== 'object'
    ) {
      window.sessionStorage.removeItem(PENDING_AUTH_DRAFT_KEY);
      return null;
    }
    return parsed as PendingAuthDraft;
  } catch {
    window.sessionStorage.removeItem(PENDING_AUTH_DRAFT_KEY);
    return null;
  }
}

export function clearPendingAuthDraft(): void {
  if (typeof window === 'undefined' || !window.sessionStorage) {
    return;
  }
  try {
    window.sessionStorage.removeItem(PENDING_AUTH_DRAFT_KEY);
  } catch {
    // Ignore storage errors cleanly.
  }
}

export interface StepUpSsoProvider {
  readonly id: string;
  readonly label: string;
}

export interface OwnerStepUpModalProps {
  open: boolean;
  onClose: () => void;
  onVerified: () => void;
  returnPath?: string;
  ssoProviders?: readonly StepUpSsoProvider[];
  passwordEnabled?: boolean;
  pendingDraft?: {
    kind: PendingAuthDraft['kind'];
    providerId?: string;
    draft: Record<string, unknown>;
  } | null;
  _onRedirect?: (url: string) => void;
}

export function OwnerStepUpModal({
  open,
  onClose,
  onVerified,
  returnPath = '/admin/authentication',
  ssoProviders = [],
  passwordEnabled = true,
  pendingDraft = null,
  _onRedirect,
}: OwnerStepUpModalProps) {
  const { t } = useLocale();
  const auth = useAuth();
  const [password, setPassword] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setPassword('');
      setError(null);
      setSubmitting(false);
    }
  }, [open]);

  const canUsePassword =
    passwordEnabled && (auth.status !== 'authenticated' || auth.user.hasPassword !== false);

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) {
      setError(t('admin.auth.stepUp.passwordRequired', undefined, 'Enter your password to verify.'));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await authAdminClient.reauthenticatePassword(password);
      await auth.refreshSession?.();
      setPassword('');
      onVerified();
      onClose();
    } catch (err) {
      const parsed = extractGatewayError(err);
      setError(
        parsed.message ??
          t('admin.auth.stepUp.failed', undefined, 'Verification failed. Check your password and retry.'),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleSsoStepUp = (providerId: string) => {
    if (pendingDraft) {
      savePendingAuthDraft({
        returnPath,
        kind: pendingDraft.kind,
        providerId: pendingDraft.providerId,
        draft: pendingDraft.draft,
      });
    }
    const targetUrl = `/api/auth/oauth/${encodeURIComponent(providerId)}/start?stepUp=1&returnTo=${encodeURIComponent(returnPath)}`;
    if (_onRedirect) {
      _onRedirect(targetUrl);
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.assign(targetUrl);
    }
  };

  return (
    <UIModal
      open={open}
      onCancel={onClose}
      title={t('admin.auth.stepUp.title', undefined, 'Verify owner session')}
      footer={null}
      width={440}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <UIText as="p" size="sm" color="secondary" mb={0}>
          {t(
            'admin.auth.stepUp.description',
            undefined,
            'Security-sensitive authentication changes require a fresh owner verification.',
          )}
        </UIText>

        {error && <UIAlert variant="error" message={error} showIcon />}

        {canUsePassword && (
          <form
            onSubmit={(e) => {
              void handlePasswordSubmit(e);
            }}
            style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
            noValidate
          >
            <UIField
              label={t('admin.auth.stepUp.passwordLabel', undefined, 'Current password')}
              htmlFor="owner-step-up-password"
              required
            >
              <UIInputPassword
                id="owner-step-up-password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={submitting}
              />
            </UIField>
            {ssoProviders.length > 0 ? (
              <UIButton
                htmlType="submit"
                variant="primary"
                loading={submitting}
                style={{ width: '100%' }}
              >
                {t('admin.auth.stepUp.verify', undefined, 'Verify session')}
              </UIButton>
            ) : (
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <UIButton onClick={onClose} disabled={submitting}>
                  {t('common.cancel', undefined, 'Cancel')}
                </UIButton>
                <UIButton htmlType="submit" variant="primary" loading={submitting}>
                  {t('admin.auth.stepUp.verify', undefined, 'Verify session')}
                </UIButton>
              </div>
            )}
          </form>
        )}

        {ssoProviders.length > 0 && (
          <>
            {canUsePassword && <UIDivider>{t('auth.login.orContinueWith', undefined, 'or')}</UIDivider>}
            <UIText as="p" size="xs" color="secondary" mb={0}>
              {pendingDraft
                ? t(
                    'admin.auth.stepUp.ssoDraftHint',
                    undefined,
                    'Non-secret draft fields will be restored after SSO verification. Secrets are never saved in the browser.',
                  )
                : t(
                    'admin.auth.stepUp.ssoHint',
                    undefined,
                    'Re-verify using your connected SSO provider.',
                  )}
            </UIText>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {ssoProviders.map((p) => (
                <UIButton
                  key={p.id}
                  variant={canUsePassword ? 'default' : 'primary'}
                  onClick={() => handleSsoStepUp(p.id)}
                >
                  {t('admin.auth.stepUp.continueWithSso', { provider: p.label }, 'Verify with {provider}')}
                </UIButton>
              ))}
            </div>
          </>
        )}

        {!canUsePassword && ssoProviders.length === 0 && (
          <UIAlert
            variant="warning"
            message={t(
              'admin.auth.stepUp.noMethods',
              undefined,
              'No operational verification method is available on this session.',
            )}
            showIcon
          />
        )}
      </div>
    </UIModal>
  );
}
