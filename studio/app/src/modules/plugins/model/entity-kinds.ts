/**
 * Extensible Marketplace entity kind registry (`S-434.3`).
 *
 * Today only contract-backed `plugin` and `adapter` kinds are active in UI.
 * Future kinds (`workflow`, `skill`, `connector`, `template`) register a
 * descriptor here to appear across filters, routing, and detail views without
 * rewriting Marketplace layout.
 */

export interface EntityKindDescriptor {
  readonly id: string;
  readonly labelKey: string;
  readonly defaultLabel: string;
  readonly pluralLabelKey: string;
  readonly defaultPluralLabel: string;
  readonly active: boolean;
}

const DEFAULT_ENTITY_KINDS: readonly EntityKindDescriptor[] = [
  {
    id: 'plugin',
    labelKey: 'plugins.kind.plugin',
    defaultLabel: 'Plugin',
    pluralLabelKey: 'plugins.kind.plugins',
    defaultPluralLabel: 'Plugins',
    active: true,
  },
  {
    id: 'adapter',
    labelKey: 'plugins.kind.adapter',
    defaultLabel: 'Adapter',
    pluralLabelKey: 'plugins.kind.adapters',
    defaultPluralLabel: 'Adapters',
    active: true,
  },
];

const registry = new Map<string, EntityKindDescriptor>(
  DEFAULT_ENTITY_KINDS.map((descriptor) => [descriptor.id, descriptor]),
);

export function registerEntityKind(descriptor: EntityKindDescriptor): void {
  registry.set(descriptor.id, descriptor);
}

export function unregisterEntityKind(id: string): void {
  if (id === 'plugin' || id === 'adapter') { return; }
  registry.delete(id);
}

export function getActiveEntityKinds(): EntityKindDescriptor[] {
  return [...registry.values()].filter((descriptor) => descriptor.active);
}

export function getEntityKindDescriptor(id: string): EntityKindDescriptor | undefined {
  return registry.get(id);
}

export function isRegisteredEntityKind(id: string): boolean {
  const found = registry.get(id);
  return Boolean(found?.active);
}
