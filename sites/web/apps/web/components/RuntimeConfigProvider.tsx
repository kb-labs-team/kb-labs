'use client';

import { createContext, useContext, useEffect, useState } from 'react';
import {
  DEFAULT_RUNTIME_CONFIG,
  mergeRuntimeConfig,
  type RuntimeConfig,
} from '@/lib/runtime-config';
import { setAnalyticsRuntimeFlags } from '@/lib/analytics';

const RuntimeConfigContext = createContext<RuntimeConfig>(DEFAULT_RUNTIME_CONFIG);

export function RuntimeConfigProvider({ children }: { children: React.ReactNode }) {
  const [config, setConfig] = useState<RuntimeConfig>(DEFAULT_RUNTIME_CONFIG);

  useEffect(() => {
    let cancelled = false;

    void fetch('/api/config')
      .then(async (res) => {
        if (!res.ok) return;
        const data: unknown = await res.json();
        const next = mergeRuntimeConfig(data);
        if (cancelled) return;
        setConfig(next);
        setAnalyticsRuntimeFlags({
          enabled: next.features.analyticsEnabled,
          anonymousEnabled: next.features.anonymousAnalyticsEnabled,
        });
      })
      .catch(() => {
        // Silently keep defaults if /api/config is unreachable.
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <RuntimeConfigContext.Provider value={config}>
      {children}
    </RuntimeConfigContext.Provider>
  );
}

export function useRuntimeConfig(): RuntimeConfig {
  return useContext(RuntimeConfigContext);
}
