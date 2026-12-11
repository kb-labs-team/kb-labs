/** Whether an optional capability is exposed by this installed platform. */
export function studioComponentEnabled(env: Record<string, string | undefined>, component: string): boolean {
  const raw = env.KB_PLATFORM_COMPONENTS;
  if (raw === undefined) { return true; } // Standalone development Studio.
  try {
    const components: unknown = JSON.parse(raw);
    return Array.isArray(components) && components.every((value: unknown) => typeof value === 'string')
      && components.includes(component);
  } catch {
    return false;
  }
}
