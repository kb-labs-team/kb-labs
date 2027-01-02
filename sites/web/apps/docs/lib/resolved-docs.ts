import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import { uiKitCatalog } from '@kb-labs/sdk/studio/catalog';

import sitemapConfig from '../sitemap.config.json';
import generatedDocSources from '../generated/doc-source-snippets.json';
import generatedErrorsCatalog from '../generated/errors-catalog.json';
import generatedCliReference from '../generated/cli-reference.json';
import generatedSdkExports from '../generated/sdk-exports.json';

import {
  computeSourceHash,
  syncDocSources,
  type DocSnapshots,
  type GeneratedDocSources,
} from './expand-doc-sources.mjs';
import { KB_CREATE_ERRORS } from './kb-create-errors';
import { createHeadingSlugger, stripInlineMarkdown } from './slugify.mjs';
import { uiKitComponentSlug } from './ui-kit-docs';

export const SITE_URL = sitemapConfig.siteUrl ?? 'https://docs.kblabs.ru';

const SHARED_RU_META: Record<string, { title: string; description: string }> = {
  'reference/errors': {
    title: 'Коды ошибок платформы',
    description: 'Каталог кодов ошибок CLI, API, плагинов и воркфлоу с HTTP-статусами и подсказками.',
  },
  'reference/cli': {
    title: 'Команды CLI',
    description: 'Системные команды CLI, команды Marketplace и воркфлоу с флагами и примерами.',
  },
  'reference/sdk-api': {
    title: 'Экспорты SDK',
    description: 'Публичный API пакетов @kb-labs/sdk, @kb-labs/sdk/adapters и @kb-labs/platform-client.',
  },
  'reference/ui-kit': {
    title: 'Studio UI Kit',
    description: 'Каталог компонентов Studio UI Kit с пропсами и примерами.',
  },
  'reference/configuration': {
    title: 'Конфигурация и окружение',
    description: 'Справочник kb.config.jsonc, слоёв настроек и переменных окружения KB_*.',
  },
};

export type DocLocale = 'en' | 'ru';
export type DocMaturity = 'stable' | 'beta';
export type TabId = 'use' | 'deploy' | 'build' | 'architecture' | 'reference';
export type TranslationPolicy = 'required' | 'optional' | 'shared';

export type Frontmatter = {
  title: string;
  description?: string;
  updatedAt?: string;
  order?: number;
  hidden?: boolean;
  maturity?: DocMaturity;
  translation?: TranslationPolicy;
  sourceHash?: string;
  caseRefs?: string[];
  keywords?: string[];
};

export type HeadingItem = {
  id: string;
  text: string;
  level: 2 | 3;
};

export type TabDefinition = {
  id: TabId;
  order: number;
  label: { en: string; ru: string };
  description: { en: string; ru: string };
  defaultHref: string;
};

export type CanonicalPageEntry = {
  slug: string;
  urlSlug: string;
  tab: TabId;
  type: 'auto' | 'hybrid' | 'manual';
  maturity: DocMaturity;
  navGroup?: string;
  translation: TranslationPolicy;
  priority: number;
  owners: string[];
  caseRefs: string[];
  updatedAt?: string;
  isVirtual?: boolean;
};

export type NavItem = {
  label: string;
  href: string;
  untranslated?: boolean;
  children?: NavItem[];
};

export type NavGroup = {
  title: string;
  items: NavItem[];
};

export type ResolvedDocPage = {
  locale: DocLocale;
  slug: string[];
  sitemapSlug: string;
  urlSlug: string;
  tab: TabId;
  maturity: DocMaturity;
  frontmatter: Frontmatter;
  rawBody: string;
  resolvedMarkdown: string;
  headings: HeadingItem[];
  isFallback: boolean;
  isOutdatedTranslation: boolean;
  isIndex: boolean;
  translationPolicy: TranslationPolicy;
  editUrl: string;
  prevPage?: { label: string; href: string };
  nextPage?: { label: string; href: string };
  breadcrumbs: Array<{ label: string; href: string }>;
};

export type SearchRecord = {
  slug: string;
  title: string;
  description: string;
  body: string;
  tab: string;
};

export const TABS: TabDefinition[] = sitemapConfig.tabs as TabDefinition[];

const contentRoot = path.resolve(process.cwd(), 'content');
const docSnapshots: DocSnapshots = {
  errorsCatalog: generatedErrorsCatalog as DocSnapshots['errorsCatalog'],
  cliReference: generatedCliReference as DocSnapshots['cliReference'],
  sdkExports: generatedSdkExports as DocSnapshots['sdkExports'],
};

const typedDocSources = generatedDocSources as GeneratedDocSources;

function normalizeSitemapSlug(urlParts: string[]): string {
  return urlParts.length === 0 ? '' : urlParts.join('/');
}

function toUrlSlug(sitemapSlug: string): string {
  return sitemapSlug.replace(/\/index$/, '').replace(/^index$/, '');
}

function findPageConfig(slugParts: string[]): CanonicalPageEntry | undefined {
  const joined = normalizeSitemapSlug(slugParts);
  const all = getAllCanonicalPages({ includeVirtual: false });
  return all.find((entry) => entry.urlSlug === joined || entry.slug === joined || entry.slug === `${joined}/index`);
}

function resolveFilePath(locale: DocLocale, slugParts: string[]): { filePath: string; isIndex: boolean } | null {
  const base = path.join(contentRoot, locale, ...slugParts);
  const direct = `${base}.mdx`;
  if (fs.existsSync(direct)) return { filePath: direct, isIndex: false };
  const idx = path.join(base, 'index.mdx');
  if (fs.existsSync(idx)) return { filePath: idx, isIndex: true };
  return null;
}

function readRawDoc(filePath: string): { frontmatter: Frontmatter; body: string } {
  const raw = fs.readFileSync(filePath, 'utf8');
  const { data, content } = matter(raw);
  return { frontmatter: data as Frontmatter, body: content };
}

function readDirMeta(dirAbs: string): { title?: string; order?: number } {
  const metaPath = path.join(dirAbs, '_meta.json');
  if (!fs.existsSync(metaPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { title?: string; order?: number };
  } catch {
    return {};
  }
}

function stripMarkdownForSearch(md: string): string {
  return md
    .replace(/@demoArgs[\s\S]*$/gim, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/[*_]{1,3}([^*_]+)[*_]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractHeadingsFromMarkdown(markdown: string): HeadingItem[] {
  const headings: HeadingItem[] = [];
  const nextSlug = createHeadingSlugger();
  let inCode = false;

  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const h2 = line.match(/^##\s+(.+?)\s*#*\s*$/);
    const h3 = line.match(/^###\s+(.+?)\s*#*\s*$/);
    if (h2) {
      const text = h2[1].trim();
      headings.push({ id: nextSlug(text), text: stripInlineMarkdown(text), level: 2 });
    } else if (h3) {
      const text = h3[1].trim();
      headings.push({ id: nextSlug(text), text: stripInlineMarkdown(text), level: 3 });
    } else {
      const other = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
      if (other) nextSlug(other[1].trim());
    }
  }

  return headings;
}

export function getAllCanonicalPages(options?: { includeVirtual?: boolean }): CanonicalPageEntry[] {
  const includeVirtual = options?.includeVirtual ?? true;
  const entries: CanonicalPageEntry[] = [];

  for (const section of sitemapConfig.sections ?? []) {
    const tab = (section.tab ?? section.id) as TabId;
    for (const page of section.pages ?? []) {
      const urlSlug = toUrlSlug(page.slug);
      const enPath = resolveFilePath('en', urlSlug ? urlSlug.split('/') : []);
      const enDoc = enPath ? readRawDoc(enPath.filePath) : undefined;
      const rawPage = page as Record<string, unknown>;
      const pageMaturity = rawPage.maturity === 'beta' || enDoc?.frontmatter.maturity === 'beta' ? 'beta' : 'stable';
      entries.push({
        slug: page.slug,
        urlSlug,
        tab,
        type: page.type as CanonicalPageEntry['type'],
        maturity: pageMaturity,
        ...(typeof rawPage.navGroup === 'string' ? { navGroup: rawPage.navGroup } : {}),
        translation: (page.translation ?? 'optional') as TranslationPolicy,
        priority: typeof page.priority === 'number' ? page.priority : 0.7,
        owners: page.owners ?? [],
        caseRefs: page.caseRefs ?? [],
        updatedAt: enDoc?.frontmatter.updatedAt,
      });
    }
  }

  if (includeVirtual) {
    const uiKitRef = entries.find((entry) => entry.urlSlug === 'reference/ui-kit');
    for (const component of uiKitCatalog) {
      entries.push({
        slug: `reference/ui-kit/${component.category}/${uiKitComponentSlug(component.name)}`,
        urlSlug: `reference/ui-kit/${component.category}/${uiKitComponentSlug(component.name)}`,
        tab: 'reference',
        type: 'auto',
        maturity: 'stable',
        translation: 'shared',
        priority: 0.55,
        owners: ['studio/ui-kit/src/catalog.generated.ts'],
        caseRefs: [],
        updatedAt: uiKitRef?.updatedAt,
        isVirtual: true,
      });
    }
  }

  return entries;
}

export function hasLocaleTranslation(locale: DocLocale, urlSlug: string): boolean {
  if (locale === 'en') return resolveFilePath('en', urlSlug ? urlSlug.split('/') : []) !== null;
  return resolveFilePath(locale, urlSlug ? urlSlug.split('/') : []) !== null;
}

export function getTabForSlug(slugParts: string[]): TabId {
  const first = slugParts[0];
  if (
    first === 'use'
    || first === 'deploy'
    || first === 'build'
    || first === 'architecture'
    || first === 'reference'
    || first === 'errors'
  ) {
    return first === 'errors' ? 'reference' : first;
  }
  return 'use';
}

export function getTabDefinition(tabId: TabId): TabDefinition {
  return TABS.find((t) => t.id === tabId) ?? TABS[0]!;
}

export function getTabNavigation(locale: DocLocale, activeTab: TabId): NavGroup[] {
  const tabDef = getTabDefinition(activeTab);
  const enTabDir = path.join(contentRoot, 'en', activeTab);
  const localeTabDir = path.join(contentRoot, locale, activeTab);
  const localeMeta = readDirMeta(localeTabDir);
  const enMeta = readDirMeta(enTabDir);
  const groupTitle = localeMeta.title ?? enMeta.title ?? tabDef.label[locale];

  const pages = getAllCanonicalPages({ includeVirtual: false }).filter((entry) => entry.tab === activeTab);
  const items: Array<{ item: NavItem; order: number }> = [];

  for (const page of pages) {
    const slugParts = page.urlSlug.split('/');
    const localeFile = resolveFilePath(locale, slugParts);
    const enFile = resolveFilePath('en', slugParts);
    const sourceFile = localeFile ?? enFile;
    if (!sourceFile) continue;

    const { frontmatter } = readRawDoc(sourceFile.filePath);
    if (frontmatter.hidden) continue;

    const isFallback = locale !== 'en' && !localeFile;
    const untranslated = isFallback && page.translation !== 'shared';
    const ruOverride = locale === 'ru' && isFallback && page.translation === 'shared'
      ? SHARED_RU_META[page.urlSlug]
      : undefined;

    const item: NavItem = {
      label: ruOverride?.title ?? frontmatter.title ?? page.urlSlug,
      href: `/${locale}/${page.urlSlug}`,
      ...(untranslated ? { untranslated: true } : {}),
    };

    if (page.urlSlug === 'reference/ui-kit') {
      const categories = [...new Set(uiKitCatalog.map((c) => c.category))].sort();
      item.children = categories.map((category) => ({
        label: category.charAt(0).toUpperCase() + category.slice(1),
        href: `/${locale}/reference/ui-kit/${category}/${uiKitComponentSlug(uiKitCatalog.find((c) => c.category === category)!.name)}`,
        children: uiKitCatalog
          .filter((c) => c.category === category)
          .map((c) => ({
            label: c.name,
            href: `/${locale}/reference/ui-kit/${c.category}/${uiKitComponentSlug(c.name)}`,
          })),
      }));
    }

    const defaultOrder = page.slug.endsWith('/index') ? -1 : Number.POSITIVE_INFINITY;
    items.push({ item, order: frontmatter.order ?? defaultOrder });
  }

  // Expose the 81 kb-create error pages right inside the Reference sidebar
  if (activeTab === 'reference') {
    items.push({
      item: {
        label: locale === 'ru' ? 'Коды ошибок kb-create' : 'kb-create Error Codes',
        href: `/${locale}/errors`,
      },
      order: 6,
    });
  }

  const sortedItems = items
    .sort((a, b) => a.order - b.order || a.item.label.localeCompare(b.item.label))
    .map((entry) => entry.item);

  return [{ title: groupTitle, items: sortedItems }];
}

export function getFullDocsNavigation(locale: DocLocale): NavGroup[] {
  const isRu = locale === 'ru';
  const useGroup = getTabNavigation(locale, 'use')[0];
  const deployGroup = getTabNavigation(locale, 'deploy')[0];
  const buildGroup = getTabNavigation(locale, 'build')[0];
  const archGroup = getTabNavigation(locale, 'architecture')[0];
  const refGroup = getTabNavigation(locale, 'reference')[0];

  const groups: NavGroup[] = [];

  if (useGroup) {
    const usePages = getAllCanonicalPages({ includeVirtual: false }).filter((entry) => entry.tab === 'use');
    const fallbackStartSlugs = new Set([
      'use',
      'use/quick-start',
      'use/join-team-server',
      'use/installation',
      'use/install-and-update',
      'use/projects',
      'use/manage-projects',
      'use/settings-and-diagnostics',
    ]);
    const startHrefs = new Set(
      usePages
        .filter((entry) => (entry.navGroup ? entry.navGroup === 'start' : fallbackStartSlugs.has(entry.urlSlug)))
        .map((entry) => `/${locale}/${entry.urlSlug}`),
    );
    const startItems = useGroup.items.filter((item) => startHrefs.has(item.href));
    const pluginItems = useGroup.items.filter((item) => !startHrefs.has(item.href));

    if (startItems.length > 0) {
      groups.push({ title: isRu ? 'Начало работы' : 'Get Started', items: startItems });
    }
    if (pluginItems.length > 0) {
      groups.push({ title: isRu ? 'Плагины и сценарии' : 'Plugins & Workflows', items: pluginItems });
    }
  }

  if (deployGroup) groups.push(deployGroup);
  if (buildGroup) groups.push(buildGroup);
  if (archGroup) groups.push(archGroup);
  if (refGroup) groups.push(refGroup);

  return groups;
}

export function getResolvedPage(locale: DocLocale, slugParts: string[]): ResolvedDocPage | null {
  const enResolved = resolveFilePath('en', slugParts);
  const localeResolved = locale === 'en' ? enResolved : resolveFilePath(locale, slugParts);
  if (!enResolved && !localeResolved) return null;

  const chosen = localeResolved ?? enResolved!;
  const isFallback = locale !== 'en' && !localeResolved;
  const { frontmatter, body } = readRawDoc(chosen.filePath);

  const pageConfig = findPageConfig(slugParts);
  const tab = pageConfig?.tab ?? getTabForSlug(slugParts);
  const tabDef = getTabDefinition(tab);
  const translationPolicy = frontmatter.translation ?? pageConfig?.translation ?? 'optional';

  const urlSlug = slugParts.join('/');
  const ruOverride = locale === 'ru' && isFallback && translationPolicy === 'shared'
    ? SHARED_RU_META[urlSlug]
    : undefined;
  const resolvedFrontmatter: Frontmatter = ruOverride
    ? { ...frontmatter, title: ruOverride.title, description: ruOverride.description }
    : frontmatter;

  let isOutdatedTranslation = false;
  if (locale === 'ru' && localeResolved && enResolved) {
    const enDoc = readRawDoc(enResolved.filePath);
    const expectedHash = computeSourceHash(enDoc.frontmatter, enDoc.body);
    isOutdatedTranslation = Boolean(frontmatter.sourceHash !== expectedHash);
  }

  const relDocPath = path.relative(process.cwd(), chosen.filePath);
  const resolvedMarkdown = syncDocSources(body, relDocPath, typedDocSources, docSnapshots);
  const headings = extractHeadingsFromMarkdown(resolvedMarkdown);

  const editLocale: DocLocale = isFallback ? 'en' : locale;
  const editFilePath = chosen.isIndex ? `${urlSlug}/index` : urlSlug;
  const editUrl = `https://github.com/kb-labs-team/kb-labs/blob/master/sites/web/apps/docs/content/${editLocale}/${editFilePath}.mdx`;

  const tabNav = getTabNavigation(locale, tab)[0]?.items ?? [];
  const currentHref = `/${locale}/${urlSlug}`;
  const currentIdx = tabNav.findIndex((item) => item.href === currentHref);
  const prevPage = currentIdx > 0 ? { label: tabNav[currentIdx - 1]!.label, href: tabNav[currentIdx - 1]!.href } : undefined;
  const nextPage = currentIdx >= 0 && currentIdx < tabNav.length - 1
    ? { label: tabNav[currentIdx + 1]!.label, href: tabNav[currentIdx + 1]!.href }
    : undefined;

  const breadcrumbs: Array<{ label: string; href: string }> = [
    { label: 'KB Labs', href: `/${locale}` },
    { label: tabDef.label[locale], href: `/${locale}${tabDef.defaultHref}` },
  ];
  if (urlSlug !== tab) {
    breadcrumbs.push({ label: resolvedFrontmatter.title, href: currentHref });
  }

  const maturity: DocMaturity = resolvedFrontmatter.maturity === 'beta' || pageConfig?.maturity === 'beta'
    ? 'beta'
    : 'stable';

  return {
    locale,
    slug: slugParts,
    sitemapSlug: pageConfig?.slug ?? (chosen.isIndex ? `${urlSlug}/index` : urlSlug),
    urlSlug,
    tab,
    maturity,
    frontmatter: resolvedFrontmatter,
    rawBody: body,
    resolvedMarkdown,
    headings,
    isFallback,
    isOutdatedTranslation,
    isIndex: chosen.isIndex,
    translationPolicy,
    editUrl,
    prevPage,
    nextPage,
    breadcrumbs,
  };
}

export function getFullSearchIndex(locale: DocLocale): SearchRecord[] {
  const records: SearchRecord[] = [];
  const pages = getAllCanonicalPages({ includeVirtual: false });

  for (const page of pages) {
    const resolved = getResolvedPage(locale, page.urlSlug.split('/'));
    if (!resolved || resolved.frontmatter.hidden) continue;
    const rawText = stripMarkdownForSearch(resolved.resolvedMarkdown);
    const body = rawText.length > 25000 ? rawText.slice(0, 25000) : rawText;

    records.push({
      slug: `/${locale}/${page.urlSlug}`,
      title: resolved.frontmatter.title,
      description: resolved.frontmatter.description ?? '',
      body,
      tab: getTabDefinition(page.tab).label[locale],
    });
  }

  const refLabel = getTabDefinition('reference').label[locale];
  for (const component of uiKitCatalog) {
    records.push({
      slug: `/${locale}/reference/ui-kit/${component.category}/${uiKitComponentSlug(component.name)}`,
      title: component.name,
      description: component.description ?? '',
      body: `${component.name} ${component.category} ${component.description ?? ''} Studio UI Kit component`,
      tab: refLabel,
    });
  }

  for (const err of KB_CREATE_ERRORS) {
    records.push({
      slug: `/${locale}/errors/${err.code}`,
      title: err.code,
      description: err.summary,
      body: `${err.code} ${err.stage} ${err.summary} ${err.cause} ${err.fixCommands.join(' ')}`,
      tab: refLabel,
    });
  }

  return records;
}

export function buildLlmsTxt(): string {
  const lines: string[] = [
    '# KB Labs Documentation',
    '',
    '> Self-hosted infrastructure for AI agents, plugins, and developer workflows (Apache-2.0). Local setup with CLI, optional Studio, Workflows, MCP, and SDK.',
    '',
    'Append `.md` to any documentation URL (for example `/en/use/quick-start.md`) to fetch clean Markdown with generated tables and snippets expanded.',
    '',
    `Read-only Docs MCP server (Streamable HTTP): ${SITE_URL}/mcp (tools: \`search_docs\`, \`get_doc\`, \`lookup_error\`).`,
    '',
  ];

  for (const tab of TABS) {
    lines.push(`## ${tab.label.en}`, '', `${tab.description.en}`, '');
    const pages = getAllCanonicalPages({ includeVirtual: false }).filter((entry) => entry.tab === tab.id);
    for (const page of pages) {
      const resolved = getResolvedPage('en', page.urlSlug.split('/'));
      if (!resolved || resolved.frontmatter.hidden) continue;
      const mdUrl = `${SITE_URL}/en/${page.urlSlug}.md`;
      const desc = resolved.frontmatter.description ? `: ${resolved.frontmatter.description}` : '';
      lines.push(`- [${resolved.frontmatter.title}](${mdUrl})${desc}`);
    }
    if (tab.id === 'reference') {
      lines.push(`- [kb-create Error Codes](${SITE_URL}/en/errors): ${KB_CREATE_ERRORS.length} actionable installer error pages with recovery commands.`);
    }
    lines.push('');
  }

  lines.push(
    '## Links',
    '',
    `- [English HTML Home](${SITE_URL}/en)`,
    `- [Russian HTML Home](${SITE_URL}/ru)`,
    `- [Read-only Docs MCP](${SITE_URL}/mcp)`,
    `- [Sitemap](${SITE_URL}/sitemap.xml)`,
    '',
  );

  return lines.join('\n');
}
