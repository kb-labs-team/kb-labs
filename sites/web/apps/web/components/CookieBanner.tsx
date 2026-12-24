'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { CONSENT_EVENT, clearConsentedStorage } from '@/lib/analytics';

export function CookieBanner() {
  const [visible, setVisible] = useState(false);
  const locale = useLocale();
  const t = useTranslations('cookieBanner');

  useEffect(() => {
    try {
      if (!localStorage.getItem('cookie-consent')) {
        setVisible(true);
      }
    } catch {
      // Ignore storage access errors in restricted browser contexts.
    }
  }, []);

  function accept() {
    try {
      localStorage.setItem('cookie-consent', 'accepted');
    } catch {}
    setVisible(false);
    window.dispatchEvent(new CustomEvent(CONSENT_EVENT));
  }

  function decline() {
    try {
      localStorage.setItem('cookie-consent', 'declined');
    } catch {}
    clearConsentedStorage();
    setVisible(false);
    window.dispatchEvent(new CustomEvent(CONSENT_EVENT));
  }

  if (!visible) return null;

  return (
    <div className="cookie-banner" role="dialog" aria-label={t('ariaLabel')}>
      <div className="cookie-inner">
        <div className="cookie-text">
          <span className="cookie-title">{t('title')}</span>
          <span className="cookie-desc">
            {t('description')}{' '}
            <Link href={`/${locale}/legal/privacy`} className="cookie-link">
              {t('privacyLink')}
            </Link>
          </span>
        </div>
        <div className="cookie-actions">
          <button className="cookie-btn-decline" onClick={decline}>
            {t('decline')}
          </button>
          <button className="cookie-btn-accept" onClick={accept}>
            {t('accept')}
          </button>
        </div>
      </div>
    </div>
  );
}
