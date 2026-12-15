/** Optional capabilities that may be selected for a local platform install. */
export const PLATFORM_COMPONENTS = ["workflow", "mcp", "studio"] as const;
export type PlatformComponent = (typeof PLATFORM_COMPONENTS)[number];

/**
 * Read the platform-wide component selection. An omitted/null value leaves
 * development workspace configuration unrestricted; an empty array is an
 * explicit CLI-only selection written by the installer.
 */
export function resolvePlatformComponents(
  value: unknown,
): readonly PlatformComponent[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error("Invalid platform.components: expected an array of component ids.");
  }
  const selected: PlatformComponent[] = [];
  for (const component of value) {
    if (typeof component !== "string" || !(PLATFORM_COMPONENTS as readonly string[]).includes(component)) {
      throw new Error(`Unknown component in platform.components: ${String(component)}.`);
    }
    if (!selected.includes(component as PlatformComponent)) {
      selected.push(component as PlatformComponent);
    }
  }
  return selected;
}

/** An unrestricted development workspace includes each optional capability. */
export function platformHasComponent(
  components: readonly PlatformComponent[] | undefined,
  component: PlatformComponent,
): boolean {
  return components === undefined || components.includes(component);
}
