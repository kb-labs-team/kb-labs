/**
 * Legacy `/p/release/versions` redirect — keeps old bookmarks and `?promote=`
 * deep links working cleanly after unifying Versions into `/p/release`.
 */

import * as React from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';

function VersionsPage() {
  const [searchParams] = useSearchParams();
  const qs = searchParams.toString();
  return <Navigate to={qs ? `/p/release?${qs}` : '/p/release'} replace />;
}

export default VersionsPage;
