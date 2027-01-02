/**
 * @module @kb-labs/studio-app/components/auth/email-collision-banner
 *
 * Dismissible authenticated shell banner displayed when `/auth/me` reports an
 * `email_collision` account warning, linking directly to `/account/identities`.
 */

import * as React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIAlert } from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import styles from './email-collision-banner.module.css';

export function EmailCollisionBanner() {
  const { t } = useLocale();
  const auth = useAuth();
  const location = useLocation();
  const [dismissed, setDismissed] = React.useState(false);

  const hasCollision =
    auth.status === 'authenticated' &&
    !location.pathname.startsWith('/account/identities') &&
    Boolean(auth.user.accountWarnings?.some((w) => w.code === 'email_collision'));

  if (!hasCollision || dismissed) {
    return null;
  }

  return (
    <div className={styles.bannerWrap} data-testid="email-collision-banner">
      <UIAlert
        variant="warning"
        showIcon
        closable
        onClose={() => setDismissed(true)}
        message={
          <span>
            {t(
              'auth.emailCollisionBanner.message',
              undefined,
              'An external SSO sign-in matched your email address and needs manual confirmation.',
            )}{' '}
            <Link to="/account/identities">
              {t('auth.emailCollisionBanner.action', undefined, 'Review sign-in methods')}
            </Link>
          </span>
        }
      />
    </div>
  );
}
