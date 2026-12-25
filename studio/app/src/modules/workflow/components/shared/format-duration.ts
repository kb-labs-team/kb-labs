/**
 * Locale-aware duration formatter for Workflow Studio views.
 * Produces compact EN/RU units (`3.6s` / `3.6 с`, `420ms` / `420 мс`, `3m 19s` / `3 мин 19 с`).
 */

export function formatWorkflowDuration(
  ms?: number | null,
  locale?: string,
  options?: { decimals?: boolean },
): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return null;
  }
  const isRu = Boolean(locale && locale.toLowerCase().startsWith('ru'));
  if (ms < 1000) {
    const rounded = Math.round(ms);
    return isRu ? `${rounded} мс` : `${rounded}ms`;
  }
  const secondsFloat = ms / 1000;
  if (secondsFloat < 60) {
    const formatted = options?.decimals ? secondsFloat.toFixed(1) : String(Math.floor(secondsFloat));
    return isRu ? `${formatted} с` : `${formatted}s`;
  }
  const totalSeconds = Math.floor(secondsFloat);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    if (isRu) {
      return `${minutes} мин ${seconds} с`;
    }
    return `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return isRu ? `${hours} ч ${remainingMinutes} мин` : `${hours}h ${remainingMinutes}m`;
}
