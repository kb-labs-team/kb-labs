import { Navigate, useParams } from 'react-router-dom';
import { RegistryPackageDetailPage } from './registry-package-detail-page';

/** Compatibility entry for the former Registry catalog route. */
export function MarketplaceCatalogPage() {
  const { handle, name } = useParams();
  if (handle && name) return <RegistryPackageDetailPage />;
  return <Navigate to="/marketplace?tab=discover&source=registry" replace />;
}
