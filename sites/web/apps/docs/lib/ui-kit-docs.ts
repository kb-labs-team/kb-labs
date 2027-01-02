import { uiKitCatalog } from '@kb-labs/sdk/studio/catalog';

export type UiKitCatalogEntry = (typeof uiKitCatalog)[number];

export const UI_KIT_CATEGORY_ORDER = [
  'core',
  'form',
  'composite',
  'navigation',
  'feedback',
  'overlay',
  'content',
  'primitives',
  'layout',
] as const;

export const UI_KIT_CATEGORY_LABELS: Record<string, { en: string; ru: string }> = {
  core: { en: 'Core', ru: 'Базовые' },
  form: { en: 'Forms', ru: 'Формы' },
  composite: { en: 'Composite', ru: 'Композитные' },
  navigation: { en: 'Navigation', ru: 'Навигация' },
  feedback: { en: 'Feedback', ru: 'Обратная связь' },
  overlay: { en: 'Overlays', ru: 'Оверлеи' },
  content: { en: 'Content', ru: 'Контент' },
  primitives: { en: 'Primitives', ru: 'Примитивы' },
  layout: { en: 'Layout', ru: 'Макет' },
};

const OVERLAY_SKIP_VARIANTS = new Set([
  'UIModal',
  'UIConfirmModal',
  'UIDrawer',
  'UICommandPalette',
  'UIPopover',
  'UIPopconfirm',
  'UITooltip',
]);

const REDUNDANT_PREFIX_RE = /^(?:UI[A-Za-z]+|Badge|Box|Flex|Text)\s*(?:components?)?\s*[-—–:]\s*/i;

export function uiKitComponentSlug(name: string): string {
  return name.replace(/^UI/, '').replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

export function sanitizeUiKitDescription(desc: string | undefined, componentName: string): string {
  if (!desc) return '';
  const cleaned = desc
    .replace(/@demoArgs[\s\S]*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.toLowerCase() === componentName.toLowerCase()) return '';
  const stripped = cleaned.replace(REDUNDANT_PREFIX_RE, '').trim();
  if (!stripped || stripped.toLowerCase() === componentName.toLowerCase()) return '';
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

export function getUiKitCategories(): string[] {
  const present = new Set(uiKitCatalog.map((component) => component.category));
  const ordered: string[] = UI_KIT_CATEGORY_ORDER.filter((cat) => present.has(cat));
  for (const cat of [...present].sort()) {
    if (!ordered.includes(cat)) ordered.push(cat);
  }
  return ordered;
}

export function getOrderedUiKitCatalog(): UiKitCatalogEntry[] {
  const rank = new Map<string, number>(
    UI_KIT_CATEGORY_ORDER.map((cat, idx) => [cat, idx]),
  );
  return [...uiKitCatalog].sort((a, b) => {
    const ra = rank.get(a.category) ?? 999;
    const rb = rank.get(b.category) ?? 999;
    if (ra !== rb) return ra - rb;
    return a.name.localeCompare(b.name);
  });
}

export function getAllUiKitComponentSlugs(): string[][] {
  return getOrderedUiKitCatalog().map((component) => [
    'reference',
    'ui-kit',
    component.category,
    uiKitComponentSlug(component.name),
  ]);
}

export function findUiKitComponent(slug: string[] | undefined): UiKitCatalogEntry | undefined {
  if (!slug || slug.length !== 4 || slug[0] !== 'reference' || slug[1] !== 'ui-kit') return undefined;
  const category = slug[2];
  return uiKitCatalog.find(
    (component) => component.category === category && uiKitComponentSlug(component.name) === slug[3],
  );
}

export function getUiKitPrevNext(
  componentName: string,
  locale: 'en' | 'ru',
): { prevPage?: { label: string; href: string }; nextPage?: { label: string; href: string } } {
  const ordered = getOrderedUiKitCatalog();
  const idx = ordered.findIndex((item) => item.name === componentName);
  if (idx < 0) return {};
  const prev = idx > 0 ? ordered[idx - 1] : undefined;
  const next = idx < ordered.length - 1 ? ordered[idx + 1] : undefined;
  return {
    ...(prev
      ? {
          prevPage: {
            label: prev.name,
            href: `/${locale}/reference/ui-kit/${prev.category}/${uiKitComponentSlug(prev.name)}`,
          },
        }
      : {}),
    ...(next
      ? {
          nextPage: {
            label: next.name,
            href: `/${locale}/reference/ui-kit/${next.category}/${uiKitComponentSlug(next.name)}`,
          },
        }
      : {}),
  };
}

export function getUiKitVariantProp(component: {
  name: string;
  props: readonly { name: string; kind: string; options: readonly string[] }[];
}) {
  if (OVERLAY_SKIP_VARIANTS.has(component.name)) return undefined;
  const preferred = ['variant', 'tone', 'status'] as const;
  for (const key of preferred) {
    const match = component.props.find(
      (p) => p.name === key && p.kind === 'enum' && p.options.length >= 2 && p.options.length <= 6,
    );
    if (match) return match;
  }
  return undefined;
}

export function getUiKitSizeProp(component: {
  name: string;
  props: readonly { name: string; kind: string; options: readonly string[] }[];
}) {
  if (OVERLAY_SKIP_VARIANTS.has(component.name)) return undefined;
  return component.props.find(
    (p) => p.name === 'size' && p.kind === 'enum' && p.options.length >= 2 && p.options.length <= 5,
  );
}

export function hasUiKitVariantsShowcase(component: {
  name: string;
  props: readonly { name: string; kind: string; options: readonly string[] }[];
}): boolean {
  return Boolean(getUiKitVariantProp(component) || getUiKitSizeProp(component));
}
