/** Preserve the manifest's declared permission values for review before installation. */
export function permissionLabels(value: unknown, prefix = ''): string[] {
  if (value === undefined || value === null || value === false) return [];
  if (Array.isArray(value)) return value.flatMap((item) => permissionLabels(item, prefix));
  if (typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => permissionLabels(item, prefix ? `${prefix}.${key}` : key));
  }
  return [value === true ? prefix : `${prefix}: ${String(value)}`];
}
