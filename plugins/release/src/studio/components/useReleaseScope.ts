/**
 * Shared scope-selection hook for scope-aware Release Manager pages
 * (`Overview` and `Prepare`). Repo-wide pages (`Versions`, `Reliability`,
 * `Settings`) must NOT mount this selector.
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import { useData } from '@kb-labs/sdk/studio';
import type { ReleaseScopeInfo, ScopesResponse, VersionsListResponse } from '../../contracts/index.js';
import { resolveDisplayCurrentVersion } from './release-ui-logic';

export interface ScopeOption {
  label: string;
  value: string;
}

export function resolveDefaultScopeId(scopes: ReleaseScopeInfo[] | undefined): string {
  if (!scopes || scopes.length === 0) {
    return '';
  }
  const rootScope = scopes.find((s) => s.id === 'root');
  return rootScope?.id ?? scopes[0]?.id ?? '';
}

export function buildScopeOptions(
  scopes: ReleaseScopeInfo[] | undefined,
  workspaceFallback: string,
): ScopeOption[] {
  return (scopes ?? []).map((s) => ({
    label: s.id === 'root' ? (s.name || workspaceFallback) : s.name,
    value: s.id,
  }));
}

export function useReleaseScope(workspaceFallback = 'Workspace') {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlScope = searchParams.get('scope') ?? '';

  const { data: scopesData, isLoading: scopesLoading } = useData<ScopesResponse>('/v1/plugins/release/scopes');
  const { data: versionsData } = useData<VersionsListResponse>('/v1/plugins/release/versions');

  const resolvedDefaultScope = React.useMemo(
    () => resolveDefaultScopeId(scopesData?.scopes),
    [scopesData?.scopes],
  );

  const selectedScope = urlScope || resolvedDefaultScope;

  React.useEffect(() => {
    if (!urlScope && resolvedDefaultScope) {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set('scope', resolvedDefaultScope);
        return next;
      }, { replace: true });
    }
  }, [urlScope, resolvedDefaultScope, setSearchParams]);

  const setSelectedScope = React.useCallback(
    (scope: string) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set('scope', scope);
        next.delete('step');
        return next;
      });
    },
    [setSearchParams],
  );

  const currentScope = React.useMemo(
    () => scopesData?.scopes?.find((s) => s.id === selectedScope),
    [scopesData?.scopes, selectedScope],
  );

  const currentScopeVersion = React.useMemo(
    () =>
      resolveDisplayCurrentVersion({
        scopeVersion: currentScope?.currentVersion,
        scopeType: currentScope?.type,
        versions: versionsData?.versions,
        channels: versionsData?.channels,
      }),
    [currentScope?.currentVersion, currentScope?.type, versionsData?.versions, versionsData?.channels],
  );

  const scopeOptions = React.useMemo(
    () => buildScopeOptions(scopesData?.scopes, workspaceFallback),
    [scopesData?.scopes, workspaceFallback],
  );

  return {
    scopesData,
    scopesLoading,
    selectedScope,
    setSelectedScope,
    currentScope,
    currentScopeVersion,
    scopeOptions,
    versionsData,
  };
}
