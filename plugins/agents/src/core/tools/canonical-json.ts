/** Stable identity for JSON tool arguments, independent of object key order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {return JSON.stringify(value);}
  if (Array.isArray(value)) {return '[' + value.map(canonicalJson).join(',') + ']';}
  const keys = Object.keys(value as object).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson((value as Record<string, unknown>)[k])).join(',') + '}';
}
