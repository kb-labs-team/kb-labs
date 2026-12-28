/**
 * Dedicated Reliability page (`/p/release/reliability`).
 * Repo-wide analytics view: zero primary inverse CTAs, no workspace scope selector.
 */

import * as React from 'react';
import { UIPage, UIPageHeader, usePluginI18n } from '@kb-labs/sdk/studio';
import { ReliabilityTab } from '../components/ReliabilityTab';
import './ReleasePage.css';

function ReliabilityPage() {
  const { t } = usePluginI18n('@kb-labs/release');

  return (
    <UIPage width="wide">
      <UIPageHeader
        title={t('page.reliability.title', undefined, 'Reliability')}
        description={t(
          'page.reliability.description',
          undefined,
          'First-pass reliability, retry recovery, failure taxonomy, and execution history',
        )}
      />
      <ReliabilityTab />
    </UIPage>
  );
}

export default ReliabilityPage;
