import { useState } from 'react';
import { UIButton, UICard, UIInput, UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from '../components/marketplace-install-dialog';
import { MarketplaceBackLink } from '../components/marketplace-detail-helpers';
import { useAuth } from '@/auth/auth-provider';
import { canManagePackage } from '../model/marketplace-access';

export function DirectInstallPage() {
  const canInstall = canManagePackage(useAuth(), 'plugin');
  const [spec, setSpec] = useState('');
  const [request, setRequest] = useState<MarketplaceInstallRequest | null>(null);
  return <UIPage>
    <UIPageHeader title="Install a plugin" description="Install a package specification into the selected project." />
    <MarketplaceBackLink />
    <UICard title="Package specification">
      <form onSubmit={(event) => {
        event.preventDefault();
        const identity = spec.trim();
        if (identity && canInstall) setRequest({ kind: 'plugin', identity, name: identity, source: 'direct' });
      }}>
        <label htmlFor="plugin-spec">Package specification</label>
        <UIInput id="plugin-spec" value={spec} onChange={setSpec} placeholder="@scope/plugin" />
        <UIButton variant="primary" htmlType="submit" disabled={!spec.trim() || !canInstall}>Review install</UIButton>
      </form>
    </UICard>
    {request && <MarketplaceInstallDialog request={request} onClose={() => setRequest(null)} />}
  </UIPage>;
}
