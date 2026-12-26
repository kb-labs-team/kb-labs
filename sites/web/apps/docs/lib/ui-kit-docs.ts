import { uiKitCatalog } from '@kb-labs/sdk/studio/catalog';

export function uiKitComponentSlug(name: string): string {
  return name.replace(/^UI/, '').replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

export function getUiKitCategories(): string[] {
  return [...new Set(uiKitCatalog.map((component) => component.category))].sort();
}

export function getAllUiKitComponentSlugs(): string[][] {
  return uiKitCatalog.map((component) => [
    'reference',
    'ui-kit',
    component.category,
    uiKitComponentSlug(component.name),
  ]);
}

export function findUiKitComponent(slug: string[] | undefined) {
  if (!slug || slug.length !== 4 || slug[0] !== 'reference' || slug[1] !== 'ui-kit') return undefined;
  const category = slug[2];
  return uiKitCatalog.find(
    (component) => component.category === category && uiKitComponentSlug(component.name) === slug[3],
  );
}
