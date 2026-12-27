/**
 * Dedicated Versions & Channels page (`/p/release/versions`).
 * Repo-wide read-first view: zero primary inverse CTAs, no workspace scope selector.
 */

import * as React from 'react';
import { UIPage, UIPageHeader, usePluginI18n } from '@kb-labs/sdk/studio';
import { VersionsTab } from '../components/VersionsTab';
import './ReleasePage.css';

function VersionsPage() {
  const { t } = usePluginI18n('@kb-labs/release');

  return (
    <UIPage width="wide">
      <UIPageHeader
        title={t('page.versions.title', undefined, 'Versions')}
        description={t(
          'page.versions.description',
          undefined,
          'Published registry & GitHub snapshot, smoke status, and promotion controls',
        )}
      />
      <VersionsTab />
    </UIPage>
  );
}

export default VersionsPage;
