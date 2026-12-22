import * as React from 'react';

function readMatch(query: string, defaultValue: boolean): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return defaultValue;
  }
  return window.matchMedia(query).matches;
}

/** Internal matchMedia hook keeping ui-kit independent of studio-hooks. */
export function useUiKitMediaQuery(query: string, defaultValue = false): boolean {
  const [matches, setMatches] = React.useState<boolean>(() => readMatch(query, defaultValue));

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia(query);
    setMatches(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, [query]);

  return matches;
}
