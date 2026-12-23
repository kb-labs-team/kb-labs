import * as React from 'react';
import type { StudioPluginI18nV2 } from '@kb-labs/plugin-contracts/i18n';

export interface PluginScopeContextValue {
  pluginId: string;
  pluginVersion?: string;
  projectId: string | null;
  i18n?: StudioPluginI18nV2;
}

const PluginScopeContext = React.createContext<PluginScopeContextValue | null>(null);

/**
 * Shared plugin scope mounted by both `PageContainer` and `PluginPanelContainer`
 * so SDK hooks (including `usePluginI18n`) behave identically across pages and panels.
 */
export function PluginScopeProvider({
  value,
  children,
}: {
  value: PluginScopeContextValue;
  children: React.ReactNode;
}) {
  return (
    <PluginScopeContext.Provider value={value}>
      {children}
    </PluginScopeContext.Provider>
  );
}

export function usePluginScope(): PluginScopeContextValue | null {
  return React.useContext(PluginScopeContext);
}
