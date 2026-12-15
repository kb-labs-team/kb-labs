/** Retain saved entries that are unavailable in the current Apps list. */
export function mergeVisibleCategoryKeys(
  previous: string[],
  selected: string[],
  visible: ReadonlySet<string>,
): string[] {
  return [...previous.filter(key => !visible.has(key)), ...selected];
}
