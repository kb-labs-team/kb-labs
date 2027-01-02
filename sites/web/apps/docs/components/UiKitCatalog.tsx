'use client';

import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { ConfigProvider } from 'antd';
import {
  ArrowRight,
  Check,
  Copy,
  House,
  Monitor,
  Moon,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sun,
  Tablet,
  X,
} from 'lucide-react';
import { uiKitCatalog } from '@kb-labs/sdk/studio/catalog';
import * as UIKit from '@kb-labs/studio-ui-kit';
import { MemoryRouter } from 'react-router-dom';
import { createDocsStudioTheme } from '@/lib/studio-antd-theme';
import {
  getOrderedUiKitCatalog,
  getUiKitCategories,
  getUiKitSizeProp,
  getUiKitVariantProp,
  sanitizeUiKitDescription,
  UI_KIT_CATEGORY_LABELS,
  uiKitComponentSlug,
} from '@/lib/ui-kit-docs';
import { HighlightedCode } from './HighlightedCode';
import { useTheme } from './ThemeProvider';
import './UiKitPreview.css';

type PropManifest = {
  name: string;
  type: string;
  required: boolean;
  description: string;
  kind: 'string' | 'number' | 'boolean' | 'enum' | 'json' | 'node' | 'callback';
  options: readonly string[];
};

type Manifest = {
  name: string;
  category: string;
  description: string;
  source?: string;
  props: readonly PropManifest[];
  examples: readonly string[];
  args: Readonly<Record<string, unknown>>;
};

type ViewportPreset = 'full' | 'tablet' | 'mobile';

const OVERLAY_TRIGGER_COMPONENTS = new Set(['UIModal', 'UIConfirmModal', 'UIDrawer', 'UICommandPalette']);
const POPOVER_WRAP_COMPONENTS = new Set(['UIPopover', 'UIPopconfirm', 'UITooltip']);

const INLINE_CENTER_COMPONENTS = new Set([
  'UIButton',
  'UIBadge',
  'UITag',
  'UIKbd',
  'UIAvatar',
  'UICopyButton',
  'UIStatusMark',
  'UIIcon',
  'UIShimmerText',
  'UIDrawer',
  'UIModal',
  'UIConfirmModal',
  'UICommandPalette',
  'UIPopover',
  'UIPopconfirm',
  'UITooltip',
  'UISwitch',
  'UICheckbox',
  'UISpinner',
  'UIRadio',
]);

const DEFAULT_FALLBACK_ARGS: Record<string, Record<string, unknown>> = {
  UIKbd: { children: '⌘K' },
  UIActionBar: {
    groups: [
      {
        id: 'primary',
        items: [
          { id: 'run', label: 'Run', variant: 'primary' },
          { id: 'export', label: 'Export' },
        ],
      },
    ],
  },
  UIActionOverflow: {
    collapseBelow: 'md',
    items: [
      { key: 'duplicate', label: 'Duplicate' },
      { key: 'export', label: 'Export JSON' },
      { key: 'delete', label: 'Delete', danger: true },
    ],
  },
  UIChoiceGroup: {
    label: 'Deployment mode',
    value: 'solo',
    layout: 'cards',
    options: [
      { value: 'solo', label: 'Solo', description: 'Local workspace on one machine' },
      { value: 'team', label: 'Team', description: 'Shared gateway with RBAC and node fleet' },
      { value: 'enterprise', label: 'Enterprise', description: 'SSO, private perimeter, and audit logs' },
    ],
  },
  UICommandPalette: {
    open: false,
    placeholder: 'Search commands, plugins, or pages…',
    items: [
      { id: 'new-run', label: 'Start workflow run', section: 'Workflows', shortcut: '⌘R' },
      { id: 'search-code', label: 'Semantic code search', section: 'Mind', shortcut: '⌘K' },
      { id: 'open-settings', label: 'Workspace settings', section: 'System', shortcut: '⌘,' },
    ],
  },
  UIConfirmModal: {
    open: false,
    title: 'Delete workspace cache?',
    description: 'Cached runs and local indexes will be cleared. Source files stay untouched.',
    confirmLabel: 'Delete',
    cancelLabel: 'Cancel',
    danger: true,
  },
  UIField: {
    label: 'Project slug',
    hint: 'Lowercase letters, numbers, and hyphens.',
    required: true,
  },
  UIFullscreenContainer: {
    fullscreen: false,
  },
};

function categoryLabel(category: string, locale: string): string {
  const entry = UI_KIT_CATEGORY_LABELS[category];
  if (!entry) return category;
  return locale === 'ru' ? entry.ru : entry.en;
}

function CopySnippetBtn({
  text,
  label,
  copiedLabel,
  className,
  iconOnly = false,
}: {
  text: string;
  label: string;
  copiedLabel: string;
  className?: string;
  iconOnly?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  const onCopy = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button
      type="button"
      className={className ?? 'uiKitBtn'}
      onClick={onCopy}
      aria-label={copied ? copiedLabel : label}
      title={copied ? copiedLabel : label}
    >
      {copied ? (
        <Check size={14} strokeWidth={1.75} aria-hidden="true" />
      ) : (
        <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
      )}
      {!iconOnly && <span>{copied ? copiedLabel : label}</span>}
    </button>
  );
}

/* ─── Category grid used inside /build/studio-ui-kit ──────────────── */
export function UiKitCategories() {
  const locale = useLocale();
  const categories = useMemo(() => getUiKitCategories(), []);

  return (
    <div className="uiKitCatGrid">
      {categories.map((category) => {
        const items = uiKitCatalog.filter((component) => component.category === category);
        const sample = items.slice(0, 3).map((c) => c.name).join(', ');
        const more = items.length > 3 ? ` +${items.length - 3}` : '';
        return (
          <Link
            key={category}
            href={`/${locale}/reference/ui-kit?category=${category}`}
            className="uiKitCatCard"
          >
            <div className="uiKitCatCard__top">
              <span className="uiKitCatCard__title">{categoryLabel(category, locale)}</span>
              <span className="uiKitCountBadge">{items.length}</span>
            </div>
            <p className="uiKitCatCard__sample">
              {sample}{more}
            </p>
            <span className="uiKitCatCard__cta">
              <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
            </span>
          </Link>
        );
      })}
    </div>
  );
}

/* ─── Main searchable component catalog (/reference/ui-kit) ────────── */
export function UiKitCatalog({ category }: { category?: string }) {
  const locale = useLocale();
  const t = useTranslations('uiKit');
  const [query, setQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<string>(category ?? 'all');

  useEffect(() => {
    if (category) return;
    const params = new URLSearchParams(window.location.search);
    const paramCat = params.get('category');
    if (paramCat && getUiKitCategories().includes(paramCat)) {
      setActiveCategory(paramCat);
    }
  }, [category]);

  const ordered = useMemo(() => getOrderedUiKitCatalog(), []);
  const categories = useMemo(() => getUiKitCategories(), []);

  const counts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const item of ordered) {
      map[item.category] = (map[item.category] ?? 0) + 1;
    }
    return map;
  }, [ordered]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ordered.filter((comp) => {
      if (activeCategory !== 'all' && comp.category !== activeCategory) return false;
      if (!q) return true;
      const cleanDesc = sanitizeUiKitDescription(comp.description, comp.name).toLowerCase();
      if (comp.name.toLowerCase().includes(q)) return true;
      if (comp.category.toLowerCase().includes(q)) return true;
      if (categoryLabel(comp.category, locale).toLowerCase().includes(q)) return true;
      if (cleanDesc.includes(q)) return true;
      return comp.props.some((p) => p.name.toLowerCase().includes(q));
    });
  }, [ordered, activeCategory, query, locale]);

  const showGrouped = activeCategory === 'all' && !query.trim();

  const renderCard = (component: Manifest) => {
    const cleanDesc = sanitizeUiKitDescription(component.description, component.name);
    const variantProp = getUiKitVariantProp(component);
    const importLine = `import { ${component.name} } from '@kb-labs/sdk/studio';`;
    return (
      <Link
        key={component.name}
        href={`/${locale}/reference/ui-kit/${component.category}/${uiKitComponentSlug(component.name)}`}
        className="uiKitCard"
      >
        <div className="uiKitCard__head">
          <span className="uiKitCard__name">{component.name}</span>
          <CopySnippetBtn
            text={importLine}
            label={t('copyImport', { name: component.name })}
            copiedLabel={t('copiedImport')}
            className="uiKitIconBtn"
            iconOnly
          />
        </div>
        <p className="uiKitCard__desc">
          {cleanDesc || t('fallbackDesc', {
            category: categoryLabel(component.category, locale),
            count: component.props.length,
          })}
        </p>
        <div className="uiKitCard__foot">
          <div className="uiKitCard__meta">
            <span className="uiKitMetaPill">{t('propsCount', { count: component.props.length })}</span>
            {variantProp && (
              <span className="uiKitMetaPill">{t('variantsCount', { count: variantProp.options.length })}</span>
            )}
          </div>
          <ArrowRight size={14} strokeWidth={1.75} className="uiKitCard__arrow" aria-hidden="true" />
        </div>
      </Link>
    );
  };

  return (
    <div className="uiKitCatalog">
      <div className="uiKitCatalog__toolbar">
        <div className="uiKitCatalog__searchWrap">
          <Search size={14} strokeWidth={1.75} className="uiKitCatalog__searchIcon" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            className="uiKitCatalog__searchInput"
          />
          {query && (
            <button
              type="button"
              className="uiKitCatalog__clearBtn"
              onClick={() => setQuery('')}
              aria-label={t('clearSearch')}
            >
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
        </div>
        <span className="uiKitCatalog__counter">
          {t('catalogCount', { shown: filtered.length, total: ordered.length })}
        </span>
      </div>

      <div className="uiKitCatalog__chips" role="tablist" aria-label={t('allCategories')}>
        <button
          type="button"
          className={`uiKitChip${activeCategory === 'all' ? ' uiKitChip--active' : ''}`}
          onClick={() => setActiveCategory('all')}
        >
          <span>{t('allCategories')}</span>
          <span className="uiKitChip__count">{ordered.length}</span>
        </button>
        {categories.map((cat) => (
          <button
            key={cat}
            type="button"
            className={`uiKitChip${activeCategory === cat ? ' uiKitChip--active' : ''}`}
            onClick={() => setActiveCategory(activeCategory === cat ? 'all' : cat)}
          >
            <span>{categoryLabel(cat, locale)}</span>
            <span className="uiKitChip__count">{counts[cat] ?? 0}</span>
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className="uiKitEmpty">{t('emptyCatalog')}</div>
      ) : showGrouped ? (
        <div className="uiKitCatalog__sections">
          {categories.map((cat) => {
            const items = filtered.filter((c) => c.category === cat);
            if (items.length === 0) return null;
            return (
              <section key={cat} id={cat} className="uiKitCatalog__section">
                <header className="uiKitCatalog__sectionHead">
                  <h2>{categoryLabel(cat, locale)}</h2>
                  <span className="uiKitCountBadge">{items.length}</span>
                </header>
                <div className="uiKitCardGrid">{items.map(renderCard)}</div>
              </section>
            );
          })}
        </div>
      ) : (
        <div className="uiKitCardGrid">{filtered.map(renderCard)}</div>
      )}
    </div>
  );
}

/* ─── Individual component playground & reference page ─────────────── */
export function UiKitComponentPage({ component }: { component: Manifest }) {
  const locale = useLocale();
  const t = useTranslations('uiKit');
  const { theme: docsTheme } = useTheme();
  const [stageThemeOverride, setStageThemeOverride] = useState<'dark' | 'light' | null>(null);
  const isDark = stageThemeOverride ? stageThemeOverride === 'dark' : docsTheme === 'dark';

  const editableProps = useMemo(
    () => component.props.filter((prop) => prop.kind !== 'callback'),
    [component.props],
  );
  const hasEditableProps = editableProps.length > 0;

  const baseValues = useMemo(
    () => initialProps(component.name, component.props, component.args),
    [component.name, component.props, component.args],
  );

  const [values, setValues] = useState<Record<string, unknown>>(baseValues);
  const [view, setView] = useState<'preview' | 'code'>('preview');
  const [showControls, setShowControls] = useState(hasEditableProps);
  const [viewport, setViewport] = useState<ViewportPreset>('full');
  const [codeDrawerOpen, setCodeDrawerOpen] = useState(false);

  const studioTheme = useMemo(() => createDocsStudioTheme(isDark), [isDark]);
  const isDirty = useMemo(
    () => JSON.stringify(values) !== JSON.stringify(baseValues),
    [values, baseValues],
  );

  const importLine = `import { ${component.name} } from '@kb-labs/sdk/studio';`;
  const code = useMemo(
    () => componentCode(component.name, component.props, values),
    [component.name, component.props, values],
  );

  const variantProp = useMemo(() => getUiKitVariantProp(component), [component]);
  const sizeProp = useMemo(() => getUiKitSizeProp(component), [component]);
  const showVariantsSection = Boolean(variantProp || sizeProp);

  const isInline = INLINE_CENTER_COMPONENTS.has(component.name);

  const updateProp = (name: string, nextValue: unknown) => {
    setValues((current) => ({ ...current, [name]: nextValue }));
  };

  const applySpecimen = (patch: Record<string, unknown>) => {
    setValues((current) => ({ ...current, ...patch }));
    setView('preview');
    document.getElementById('playground')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div className="uiKitDetail">
      {/* Import & metadata strip */}
      <div className="uiKitMetaStrip">
        <div className="uiKitMetaStrip__badges">
          <Link
            href={`/${locale}/reference/ui-kit?category=${component.category}`}
            className="uiKitMetaLink"
          >
            {categoryLabel(component.category, locale)}
          </Link>
          {component.source && (
            <span className="uiKitSourceTag" title={t('sourceLabel')}>
              {component.source}
            </span>
          )}
        </div>
        <div className="uiKitImportBar">
          <code>{importLine}</code>
          <CopySnippetBtn
            text={importLine}
            label={t('copyImport', { name: component.name })}
            copiedLabel={t('copiedImport')}
            className="uiKitIconBtn"
            iconOnly
          />
        </div>
      </div>

      {/* Section 1: Interactive Playground */}
      <section id="playground" className="uiKitSection">
        <h2 className="uiKitSectionTitle">{t('sectionPlayground')}</h2>
        <div className="uiKitPg" data-stage-theme={stageThemeOverride ?? undefined}>
          <div className="uiKitPg__surface">
            <header className="uiKitPg__toolbar">
              <div className="uiKitSeg" role="tablist" aria-label={t('viewAria')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'preview'}
                  className={view === 'preview' ? 'is-active' : undefined}
                  onClick={() => setView('preview')}
                >
                  {t('preview')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'code'}
                  className={view === 'code' ? 'is-active' : undefined}
                  onClick={() => setView('code')}
                >
                  {t('code')}
                </button>
              </div>

              <div className="uiKitPg__actions">
                <div className="uiKitSeg uiKitPg__viewport" role="group" aria-label="Viewport">
                  <button
                    type="button"
                    aria-pressed={viewport === 'full'}
                    aria-label={t('viewportFull')}
                    title={t('viewportFull')}
                    className={viewport === 'full' ? 'is-active' : undefined}
                    onClick={() => setViewport('full')}
                  >
                    <Monitor size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-pressed={viewport === 'tablet'}
                    aria-label={t('viewportTablet')}
                    title={t('viewportTablet')}
                    className={viewport === 'tablet' ? 'is-active' : undefined}
                    onClick={() => setViewport('tablet')}
                  >
                    <Tablet size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-pressed={viewport === 'mobile'}
                    aria-label={t('viewportMobile')}
                    title={t('viewportMobile')}
                    className={viewport === 'mobile' ? 'is-active' : undefined}
                    onClick={() => setViewport('mobile')}
                  >
                    <Smartphone size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </div>

                {isDirty && (
                  <button
                    type="button"
                    className="uiKitToolBtn"
                    onClick={() => setValues(baseValues)}
                    title={t('resetProps')}
                    aria-label={t('resetProps')}
                  >
                    <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span className="uiKitToolBtn__label">{t('resetProps')}</span>
                  </button>
                )}

                {hasEditableProps && (
                  <button
                    type="button"
                    className={`uiKitToolBtn${showControls ? ' is-active' : ''}`}
                    aria-expanded={showControls}
                    aria-pressed={showControls}
                    onClick={() => setShowControls((v) => !v)}
                  >
                    <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span className="uiKitToolBtn__label">{t('controls')}</span>
                  </button>
                )}

                <button
                  type="button"
                  className="uiKitToolBtn uiKitToolBtn--icon"
                  aria-label={isDark ? t('switchToLight') : t('switchToDark')}
                  title={isDark ? t('switchToLight') : t('switchToDark')}
                  onClick={() => setStageThemeOverride(isDark ? 'light' : 'dark')}
                >
                  {isDark ? (
                    <Sun size={14} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <Moon size={14} strokeWidth={1.75} aria-hidden="true" />
                  )}
                </button>

                <CopySnippetBtn
                  text={code}
                  label={t('copyCode')}
                  copiedLabel={t('copied')}
                  className="uiKitToolBtn"
                />
              </div>
            </header>

            <div className="uiKitPg__workspace" data-with-controls={showControls && view === 'preview'}>
              <div className="uiKitPg__canvas">
                {view === 'code' ? (
                  <div className="uiKitPg__codeFull">
                    <HighlightedCode code={code} />
                  </div>
                ) : (
                  <div className="uiKitPg__stage" data-stage-theme={stageThemeOverride ?? undefined}>
                    <div
                      className={`uiKitPg__frame uiKitPg__frame--${viewport}${isInline ? ' uiKitPg__frame--inline' : ''}`}
                    >
                      <ConfigProvider theme={studioTheme} wave={{ disabled: true }}>
                        <MemoryRouter>
                          <ComponentRenderer
                            name={component.name}
                            values={values}
                            props={component.props}
                            openOverlayLabel={t('openOverlay', { name: component.name })}
                            onChange={updateProp}
                          />
                        </MemoryRouter>
                      </ConfigProvider>
                    </div>
                  </div>
                )}
              </div>

              {showControls && view === 'preview' && (
                <aside className="uiKitPg__controls" aria-label={t('controls')}>
                  <header className="uiKitPg__controlsHead">
                    <strong>{t('controls')}</strong>
                    <span>{t('propsHint')}</span>
                  </header>
                  <div className="uiKitPg__fields">
                    {!hasEditableProps && (
                      <p className="uiKitPg__emptyControls">{t('noEditableProps')}</p>
                    )}
                    {editableProps
                      .filter((prop) => prop.name !== 'children')
                      .map((prop) => (
                        <PropControl
                          key={prop.name}
                          prop={prop}
                          value={values[prop.name]}
                          requiredLabel={t('required')}
                          invalidJsonLabel={t('invalidJson')}
                          onChange={(val) => updateProp(prop.name, val)}
                        />
                      ))}
                    {editableProps.some((prop) => prop.name === 'children') && (
                      <label className="uiKitField">
                        <span className="uiKitField__label">children</span>
                        <textarea
                          className="uiKitField__textarea"
                          value={typeof values.children === 'string' ? values.children : ''}
                          onChange={(e) => updateProp('children', e.target.value)}
                          rows={2}
                        />
                      </label>
                    )}
                  </div>
                </aside>
              )}
            </div>

            {view === 'preview' && (
              <div className="uiKitPg__codeBar">
                <button
                  type="button"
                  className="uiKitPg__codeBarToggle"
                  onClick={() => setCodeDrawerOpen((v) => !v)}
                  aria-expanded={codeDrawerOpen}
                >
                  <span className="uiKitPg__codeBarTitle">{t('liveCodeLabel')}</span>
                  <code className="uiKitPg__codeBarPreview">{code.split('\n').pop() ?? code}</code>
                </button>
                {codeDrawerOpen && (
                  <div className="uiKitPg__codeBarBody">
                    <HighlightedCode code={code} />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Section 2: Variants & Sizes Specimen Grid */}
      {showVariantsSection && (
        <section id="variants" className="uiKitSection">
          <h2 className="uiKitSectionTitle">{t('sectionVariants')}</h2>
          <p className="uiKitSectionHint">{t('variantsHint')}</p>
          <ConfigProvider theme={studioTheme} wave={{ disabled: true }}>
            <MemoryRouter>
              {variantProp && (
                <div className="uiKitSpecimenGrid" data-stage-theme={stageThemeOverride ?? undefined}>
                  {variantProp.options.map((opt) => {
                    const isSelected = values[variantProp.name] === opt;
                    const specimenValues = { ...baseValues, [variantProp.name]: opt };
                    return (
                      <div
                        key={opt}
                        role="button"
                        tabIndex={0}
                        className={`uiKitSpecimen${isSelected ? ' is-selected' : ''}`}
                        onClick={() => applySpecimen({ [variantProp.name]: opt })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            applySpecimen({ [variantProp.name]: opt });
                          }
                        }}
                      >
                        <div className="uiKitSpecimen__stage">
                          <div className={isInline ? 'uiKitSpecimen__inline' : 'uiKitSpecimen__block'}>
                            <ComponentRenderer
                              name={component.name}
                              values={specimenValues}
                              props={component.props}
                              openOverlayLabel={t('openOverlay', { name: component.name })}
                              onChange={() => {}}
                            />
                          </div>
                        </div>
                        <span className="uiKitSpecimen__label">
                          {variantProp.name}=&quot;{opt}&quot;
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}

              {sizeProp && (
                <div className="uiKitSizeRow" data-stage-theme={stageThemeOverride ?? undefined}>
                  {sizeProp.options.map((opt) => {
                    const isSelected = values[sizeProp.name] === opt;
                    const specimenValues = { ...baseValues, [sizeProp.name]: opt };
                    return (
                      <div
                        key={opt}
                        role="button"
                        tabIndex={0}
                        className={`uiKitSizeCell${isSelected ? ' is-selected' : ''}`}
                        onClick={() => applySpecimen({ [sizeProp.name]: opt })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            applySpecimen({ [sizeProp.name]: opt });
                          }
                        }}
                      >
                        <div className="uiKitSpecimen__stage">
                          <ComponentRenderer
                            name={component.name}
                            values={specimenValues}
                            props={component.props}
                            openOverlayLabel={t('openOverlay', { name: component.name })}
                            onChange={() => {}}
                          />
                        </div>
                        <span className="uiKitSpecimen__label">
                          {sizeProp.name}=&quot;{opt}&quot;
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </MemoryRouter>
          </ConfigProvider>
        </section>
      )}

      {/* Section 3: Usage Examples */}
      {component.examples.length > 0 && (
        <section id="examples" className="uiKitSection">
          <h2 className="uiKitSectionTitle">{t('sectionExamples')}</h2>
          <div className="uiKitExamples">
            {component.examples.map((example, idx) => (
              <div key={idx} className="uiKitExampleCard">
                <div className="uiKitExampleCard__head">
                  <span className="uiKitExampleCard__lang">TSX</span>
                  <CopySnippetBtn
                    text={example}
                    label={t('copyCode')}
                    copiedLabel={t('copied')}
                    className="uiKitToolBtn"
                  />
                </div>
                <div className="uiKitExampleCard__body">
                  <HighlightedCode code={example} />
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Section 4: Props API Reference Table */}
      {component.props.length > 0 && (
        <section id="props-api" className="uiKitSection">
          <h2 className="uiKitSectionTitle">{t('sectionPropsApi')}</h2>
          <div className="uiKitTableWrap">
            <table className="uiKitTable">
              <thead>
                <tr>
                  <th>{t('colProp')}</th>
                  <th>{t('colType')}</th>
                  <th>{t('colDefault')}</th>
                  <th>{t('colDescription')}</th>
                </tr>
              </thead>
              <tbody>
                {component.props.map((prop) => {
                  const defaultVal = component.args[prop.name];
                  const formattedDefault = defaultVal === undefined
                    ? '—'
                    : typeof defaultVal === 'string'
                      ? JSON.stringify(defaultVal)
                      : typeof defaultVal === 'object'
                        ? '{…}'
                        : String(defaultVal);
                  return (
                    <tr key={prop.name}>
                      <td>
                        <div className="uiKitPropName">
                          <code>{prop.name}</code>
                          {prop.required && (
                            <span className="uiKitRequiredPill">{t('required')}</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <code className="uiKitTypeCode">{prop.type}</code>
                      </td>
                      <td>
                        <code className="uiKitDefaultCode">{formattedDefault}</code>
                      </td>
                      <td className="uiKitPropDesc">{prop.description || '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

/* ─── Helpers ──────────────────────────────────────────────────────── */
function initialProps(
  name: string,
  props: readonly PropManifest[],
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const supported = new Set(props.map((prop) => prop.name));
  const merged = { ...(DEFAULT_FALLBACK_ARGS[name] ?? {}), ...args };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (supported.has(key) || key in (DEFAULT_FALLBACK_ARGS[name] ?? {})) {
      out[key] = structuredClone(value);
    }
  }
  if (OVERLAY_TRIGGER_COMPONENTS.has(name)) {
    out.open = false;
  }
  return out;
}

function PropControl({
  prop,
  value,
  requiredLabel,
  invalidJsonLabel,
  onChange,
}: {
  prop: PropManifest;
  value: unknown;
  requiredLabel: string;
  invalidJsonLabel: string;
  onChange: (value: unknown) => void;
}) {
  const [jsonError, setJsonError] = useState(false);

  if (prop.kind === 'boolean') {
    const checked = Boolean(value);
    return (
      <div className="uiKitField uiKitField--row">
        <div className="uiKitField__meta">
          <span className="uiKitField__label">
            {prop.name}
            {prop.required && <em className="uiKitRequiredPill">{requiredLabel}</em>}
          </span>
          {prop.description && <small className="uiKitField__hint">{prop.description}</small>}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={prop.name}
          className={`uiKitSwitch${checked ? ' is-on' : ''}`}
          onClick={() => onChange(!checked)}
        >
          <span className="uiKitSwitch__thumb" />
        </button>
      </div>
    );
  }

  const useSegmented = prop.kind === 'enum'
    && prop.options.length >= 2
    && prop.options.length <= 4
    && prop.options.every((o) => o.length <= 12);

  return (
    <label className="uiKitField">
      <span className="uiKitField__label">
        {prop.name}
        {prop.required && <em className="uiKitRequiredPill">{requiredLabel}</em>}
      </span>
      {prop.description && <small className="uiKitField__hint">{prop.description}</small>}
      {useSegmented ? (
        <div className="uiKitEnumPills" role="group" aria-label={prop.name}>
          {prop.options.map((option) => (
            <button
              key={option}
              type="button"
              className={String(value ?? '') === option ? 'is-active' : undefined}
              onClick={() => onChange(option)}
            >
              {option}
            </button>
          ))}
        </div>
      ) : prop.kind === 'enum' ? (
        <select
          className="uiKitField__select"
          value={String(value ?? '')}
          onChange={(e) => onChange(e.target.value)}
        >
          {prop.options.map((option) => (
            <option key={option} value={option}>{option}</option>
          ))}
        </select>
      ) : prop.kind === 'number' ? (
        <input
          type="number"
          className="uiKitField__input"
          value={value === undefined ? '' : String(value)}
          onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
        />
      ) : prop.kind === 'json' ? (
        <>
          <textarea
            className="uiKitField__textarea uiKitField__textarea--mono"
            defaultValue={JSON.stringify(value ?? {}, null, 2)}
            rows={4}
            onChange={(e) => {
              try {
                const parsed = JSON.parse(e.target.value);
                setJsonError(false);
                onChange(parsed);
              } catch {
                setJsonError(true);
              }
            }}
          />
          {jsonError && <span className="uiKitField__error">{invalidJsonLabel}</span>}
        </>
      ) : (
        <input
          type="text"
          className="uiKitField__input"
          value={String(value ?? '')}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </label>
  );
}

function componentCode(name: string, props: readonly PropManifest[], values: Record<string, unknown>): string {
  if (name === 'UIDrawer') {
    const title = String(values.title ?? 'Drawer title');
    const placement = String(values.placement ?? 'right');
    const width = typeof values.width === 'number' ? values.width : 360;
    const children = String(values.children ?? 'Drawer content');
    return `import { useState } from 'react';
import { UIButton, UIDrawer } from '@kb-labs/sdk/studio';

function DrawerExample() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <UIButton onClick={() => setOpen(true)}>Open drawer</UIButton>
      <UIDrawer
        open={open}
        onClose={() => setOpen(false)}
        title=${JSON.stringify(title)}
        placement=${JSON.stringify(placement)}
        width={${width}}
      >
        ${children}
      </UIDrawer>
    </>
  );
}`;
  }
  if (name === 'UIModal' || name === 'UIConfirmModal') {
    const title = String(values.title ?? 'Confirm action');
    const children = String(values.children ?? 'Are you sure you want to continue?');
    return `import { useState } from 'react';
import { UIButton, ${name} } from '@kb-labs/sdk/studio';

function ModalExample() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <UIButton onClick={() => setOpen(true)}>Open ${name}</UIButton>
      <${name}
        open={open}
        onCancel={() => setOpen(false)}
        onOk={() => setOpen(false)}
        title=${JSON.stringify(title)}
      >
        ${children}
      </${name}>
    </>
  );
}`;
  }
  if (name === 'UICommandPalette') {
    const placeholder = String(values.placeholder ?? 'Search commands, plugins, or pages…');
    return `import { useState } from 'react';
import { UIButton, UICommandPalette } from '@kb-labs/sdk/studio';

const items = [
  { id: 'new-run', label: 'Start workflow run', section: 'Workflows', shortcut: '⌘R', onSelect: () => {} },
  { id: 'search-code', label: 'Semantic code search', section: 'Mind', shortcut: '⌘K', onSelect: () => {} },
  { id: 'open-settings', label: 'Workspace settings', section: 'System', shortcut: '⌘,', onSelect: () => {} },
];

function CommandPaletteExample() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <UIButton variant="primary" onClick={() => setOpen(true)}>Open command palette</UIButton>
      <UICommandPalette
        open={open}
        onClose={() => setOpen(false)}
        placeholder=${JSON.stringify(placeholder)}
        items={items}
      />
    </>
  );
}`;
  }
  const template = componentCodeTemplates[name];
  if (template) return template;
  const attrs = props
    .filter((prop) => prop.name !== 'children' && (values[prop.name] !== undefined || (prop.required && prop.kind === 'callback')))
    .map((prop) => {
      const value = values[prop.name];
      if (prop.kind === 'callback' && value === undefined) return `${prop.name}={() => {}}`;
      switch (typeof value) {
        case 'boolean': return value ? prop.name : '';
        case 'number': return `${prop.name}={${value}}`;
        case 'string': return prop.options.length > 0 && prop.options.every((option) => /^\d+(?:\.\d+)?$/.test(option))
          ? `${prop.name}={${Number(value)}}`
          : `${prop.name}=${JSON.stringify(value)}`;
        case 'function': return `${prop.name}={() => {}}`;
        default: return `${prop.name}={${JSON.stringify(value)}}`;
      }
    })
    .filter(Boolean);
  const children = values.children;
  const opening = `<${name}${attrs.length ? ` ${attrs.join(' ')}` : ''}`;
  const element = children ? `${opening}>${String(children)}</${name}>` : `${opening} />`;
  return `import { ${name} } from '@kb-labs/sdk/studio';\n\n${element}`;
}

const componentCodeTemplates: Record<string, string> = {
  UITypography: `import { UITypographyText, UITypographyParagraph, UITypographyLink } from '@kb-labs/sdk/studio';

<>
  <UITypographyText strong>Typography text</UITypographyText>
  <UITypographyText type="secondary">Secondary text for supporting information</UITypographyText>
  <UITypographyText code>const status = "ready";</UITypographyText>
  <UITypographyParagraph>Paragraphs handle longer descriptions with the same typography system.</UITypographyParagraph>
  <UITypographyLink href="#typography-example">A typography link</UITypographyLink>
</>`,
};

function ComponentRenderer({
  name,
  values,
  props,
  openOverlayLabel,
  onChange,
}: {
  name: string;
  values: Record<string, unknown>;
  props: readonly PropManifest[];
  openOverlayLabel: string;
  onChange: (name: string, value: unknown) => void;
}) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useEffect(() => {
    UIKit.registerIconRenderer((iconName) => {
      const Icon = documentationIcons[iconName];
      return Icon ? <Icon size={16} strokeWidth={1.75} aria-hidden="true" /> : null;
    });
  }, []);

  const resetKey = useMemo(() => {
    try {
      return `${name}:${JSON.stringify(values)}`;
    } catch {
      return name;
    }
  }, [name, values]);

  if (!mounted) {
    return <div className="uiKitPg__skeleton" aria-hidden="true" />;
  }

  const Preview = previewRenderers[name];
  if (Preview) {
    return (
      <PreviewBoundary resetKey={resetKey}>
        <Preview
          name={name}
          values={values}
          openOverlayLabel={openOverlayLabel}
          onChange={onChange}
        />
      </PreviewBoundary>
    );
  }

  const candidate = UIKit[name as keyof typeof UIKit];
  const isComponent = typeof candidate === 'function'
    || (typeof candidate === 'object' && candidate !== null && '$$typeof' in candidate);
  if (!isComponent) return <p className="uiKitPg__emptyControls">This component has no standalone preview.</p>;

  const Component = candidate as React.ElementType;
  return (
    <PreviewBoundary resetKey={resetKey}>
      <UIKitComponent name={name} component={Component} values={values} props={props} />
    </PreviewBoundary>
  );
}

type PreviewRendererProps = {
  name: string;
  values: Record<string, unknown>;
  openOverlayLabel: string;
  onChange: (name: string, value: unknown) => void;
};

const previewRenderers: Record<string, React.ComponentType<PreviewRendererProps>> = {
  UITypography: TypographyPreview,
  UIDrawer: DrawerPreview,
  UIModal: ModalPreview,
  UIConfirmModal: ModalPreview,
  UICommandPalette: CommandPalettePreview,
  UIActionOverflow: ActionOverflowPreview,
  UIChoiceGroup: ChoiceGroupPreview,
  UIFilterBar: FilterBarPreview,
  UIDropzone: DropzonePreview,
  UIForm: FormPreview,
  UIField: FieldPreview,
  UIAuthShell: AuthShellPreview,
  UIFullscreenContainer: FullscreenContainerPreview,
};

const documentationIcons: Readonly<Record<string, React.ComponentType<{ size?: number; strokeWidth?: number }>>> = {
  HomeOutlined: House,
  SearchOutlined: Search,
  SettingOutlined: Settings,
  SafetyOutlined: ShieldCheck,
};

function TypographyPreview() {
  const { UITypographyText, UITypographyParagraph, UITypographyLink } = UIKit;
  return (
    <div className="uiKitPg__typographyDemo">
      <UITypographyText strong>Typography text</UITypographyText>
      <UITypographyText type="secondary">Secondary text for supporting information</UITypographyText>
      <UITypographyText code>const status = &quot;ready&quot;;</UITypographyText>
      <UITypographyParagraph style={{ marginBottom: 0 }}>
        Paragraphs handle longer descriptions with the same typography system.
      </UITypographyParagraph>
      <UITypographyLink href="#typography-example">A typography link</UITypographyLink>
    </div>
  );
}

function DrawerPreview({ values, openOverlayLabel, onChange }: PreviewRendererProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const { UIButton, UIDrawer } = UIKit;
  const open = values.open !== undefined ? Boolean(values.open) : internalOpen;
  const setOpen = (next: boolean) => {
    setInternalOpen(next);
    onChange('open', next);
  };

  return (
    <>
      <UIButton variant="primary" onClick={() => setOpen(true)}>{openOverlayLabel}</UIButton>
      <UIDrawer
        open={open}
        onClose={() => setOpen(false)}
        title={String(values.title ?? 'Drawer title')}
        placement={String(values.placement ?? 'right') as 'right' | 'left' | 'top' | 'bottom'}
        width={typeof values.width === 'number' ? values.width : 360}
      >
        {String(values.children ?? 'Drawer content')}
      </UIDrawer>
    </>
  );
}

function ModalPreview({ name, values, openOverlayLabel, onChange }: PreviewRendererProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const { UIButton } = UIKit;
  const candidate = UIKit[name as keyof typeof UIKit] as React.ElementType;
  const open = values.open !== undefined ? Boolean(values.open) : internalOpen;
  const setOpen = (next: boolean) => {
    setInternalOpen(next);
    onChange('open', next);
  };

  const modalProps: Record<string, unknown> = {
    ...values,
    open,
    onCancel: () => setOpen(false),
    onClose: () => setOpen(false),
    onOk: () => setOpen(false),
    onConfirm: () => setOpen(false),
  };

  return (
    <>
      <UIButton variant="primary" onClick={() => setOpen(true)}>{openOverlayLabel}</UIButton>
      {React.createElement(candidate, modalProps)}
    </>
  );
}

function CommandPalettePreview({ values, openOverlayLabel, onChange }: PreviewRendererProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const { UIButton, UICommandPalette } = UIKit;
  const open = values.open !== undefined ? Boolean(values.open) : internalOpen;
  const setOpen = (next: boolean) => {
    setInternalOpen(next);
    onChange('open', next);
  };
  const rawItems = Array.isArray(values.items)
    ? values.items
    : (DEFAULT_FALLBACK_ARGS.UICommandPalette.items as Record<string, unknown>[]);
  const safeItems = rawItems
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item, index) => ({
      id: String(item.id ?? `cmd-${index}`),
      label: String(item.label ?? `Command ${index + 1}`),
      section: String(item.section ?? 'General'),
      description: item.description ? String(item.description) : undefined,
      shortcut: item.shortcut ? String(item.shortcut) : undefined,
      onSelect: () => setOpen(false),
    }));

  return (
    <>
      <UIButton variant="primary" onClick={() => setOpen(true)}>{openOverlayLabel}</UIButton>
      <UICommandPalette
        open={open}
        onClose={() => setOpen(false)}
        placeholder={String(values.placeholder ?? 'Search commands, plugins, or pages…')}
        items={safeItems}
      />
    </>
  );
}

function ActionOverflowPreview({ values }: PreviewRendererProps) {
  const { UIActionOverflow, UIButton } = UIKit;
  const rawItems = Array.isArray(values.items)
    ? values.items
    : (DEFAULT_FALLBACK_ARGS.UIActionOverflow.items as Record<string, unknown>[]);
  const safeItems = rawItems
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item, index) => ({
      key: String(item.key ?? `action-${index}`),
      label: String(item.label ?? `Action ${index + 1}`),
      danger: Boolean(item.danger),
      disabled: Boolean(item.disabled),
      onClick: () => {},
    }));
  const collapseBelow = values.collapseBelow === 'sm' ? 'sm' : 'md';

  return (
    <UIActionOverflow
      primary={<UIButton variant="primary">Run workflow</UIButton>}
      items={safeItems}
      collapseBelow={collapseBelow}
      menuLabel={typeof values.menuLabel === 'string' ? values.menuLabel : undefined}
    />
  );
}

function ChoiceGroupPreview({ values, onChange }: PreviewRendererProps) {
  const { UIChoiceGroup } = UIKit;
  const fallbackOptions = DEFAULT_FALLBACK_ARGS.UIChoiceGroup.options as Array<{
    value: string;
    label: string;
    description?: string;
  }>;
  const rawOptions = Array.isArray(values.options) ? values.options : fallbackOptions;
  const safeOptions = rawOptions
    .filter((opt): opt is Record<string, unknown> => Boolean(opt) && typeof opt === 'object')
    .map((opt, index) => ({
      value: String(opt.value ?? `option-${index}`),
      label: String(opt.label ?? `Option ${index + 1}`),
      description: opt.description ? String(opt.description) : undefined,
      disabled: Boolean(opt.disabled),
    }));
  const layout = values.layout === 'compact' ? 'compact' : 'cards';

  return (
    <UIChoiceGroup
      label={String(values.label ?? 'Deployment mode')}
      value={String(values.value ?? safeOptions[0]?.value ?? 'solo')}
      options={safeOptions}
      layout={layout}
      onChange={(next) => onChange('value', next)}
    />
  );
}

function FilterBarPreview({ values }: PreviewRendererProps) {
  const { UIButton, UIFilterBar, UIInput, UISegmented, UIText } = UIKit;
  return (
    <UIFilterBar
      activeFilterCount={typeof values.activeFilterCount === 'number' ? values.activeFilterCount : 0}
      drawerTitle={typeof values.drawerTitle === 'string' ? values.drawerTitle : undefined}
      showDesktopReset={Boolean(values.showDesktopReset)}
      search={<UIInput placeholder="Filter runs…" />}
      primary={<UISegmented size="sm" defaultValue="All" options={['All', 'Running', 'Failed']} />}
      meta={<UIText variant="caption" color="secondary">12 results</UIText>}
      actions={<UIButton variant="primary" size="sm">New run</UIButton>}
    />
  );
}

function DropzonePreview({ values }: PreviewRendererProps) {
  const { UIButton, UIDropzone } = UIKit;
  const [picked, setPicked] = useState<string[]>([]);
  return (
    <UIDropzone
      label={typeof values.label === 'string' ? values.label : 'Drop files here'}
      disabled={Boolean(values.disabled)}
      accept={typeof values.accept === 'string' ? values.accept : undefined}
      multiple={Boolean(values.multiple)}
      onFiles={(files) => setPicked(files.map((file) => file.name))}
    >
      {({ openFilePicker }) => (
        <div className="uiKitPg__dropDemo">
          <span>Drop files here or pick from disk</span>
          <UIButton size="sm" onClick={openFilePicker}>Choose files</UIButton>
          {picked.length > 0 && <small>{picked.join(', ')}</small>}
        </div>
      )}
    </UIDropzone>
  );
}

function FormPreview({ values }: PreviewRendererProps) {
  const { UIButton, UIForm, UIFormItem, UIInput, UISelect } = UIKit;
  const layout = values.layout === 'horizontal' || values.layout === 'inline' ? values.layout : 'vertical';
  return (
    <UIForm layout={layout}>
      <UIFormItem label="Workspace name" name="name">
        <UIInput placeholder="acme-platform" />
      </UIFormItem>
      <UIFormItem label="Region" name="region">
        <UISelect
          defaultValue="eu-central"
          options={[
            { label: 'EU Central', value: 'eu-central' },
            { label: 'US East', value: 'us-east' },
          ]}
        />
      </UIFormItem>
      <UIFormItem>
        <UIButton variant="primary">Save changes</UIButton>
      </UIFormItem>
    </UIForm>
  );
}

function FieldPreview({ values }: PreviewRendererProps) {
  const { UIField, UIInput } = UIKit;
  return (
    <UIField
      label={values.label ? String(values.label) : 'Project slug'}
      hint={values.hint ? String(values.hint) : undefined}
      error={values.error ? String(values.error) : undefined}
      required={Boolean(values.required)}
    >
      <UIInput placeholder="kb-labs-app" />
    </UIField>
  );
}

function AuthShellPreview({ values }: PreviewRendererProps) {
  const { UIAuthShell, UIButton, UIInput } = UIKit;
  return (
    <UIAuthShell
      title={typeof values.title === 'string' ? values.title : 'Welcome back'}
      description={typeof values.description === 'string' ? values.description : 'Sign in to continue to KB Labs Studio.'}
      showBrand={values.showBrand !== undefined ? Boolean(values.showBrand) : true}
      maxWidth={typeof values.maxWidth === 'number' ? values.maxWidth : 400}
      grid={false}
    >
      <div style={{ display: 'grid', gap: 10 }}>
        <UIInput placeholder="you@company.com" />
        <UIButton variant="primary" block>Continue</UIButton>
      </div>
    </UIAuthShell>
  );
}

function FullscreenContainerPreview({ values, onChange }: PreviewRendererProps) {
  const { UIButton, UIFullscreenContainer } = UIKit;
  const fullscreen = Boolean(values.fullscreen);
  return (
    <UIFullscreenContainer fullscreen={fullscreen}>
      <div className="uiKitPg__fsDemo">
        <span>Container content</span>
        <UIButton size="sm" onClick={() => onChange('fullscreen', !fullscreen)}>
          {fullscreen ? 'Exit fullscreen' : 'Toggle fullscreen'}
        </UIButton>
      </div>
    </UIFullscreenContainer>
  );
}

class PreviewBoundary extends React.Component<
  React.PropsWithChildren<{ resetKey: string }>,
  { error: boolean }
> {
  state = { error: false };
  static getDerivedStateFromError() { return { error: true }; }
  componentDidUpdate(prevProps: Readonly<React.PropsWithChildren<{ resetKey: string }>>) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: false });
    }
  }
  render() {
    return this.state.error
      ? <p role="alert" className="uiKitPg__emptyControls">This prop combination cannot be rendered. Adjust the props to continue.</p>
      : this.props.children;
  }
}

function UIKitComponent({
  name,
  component,
  values,
  props,
}: {
  name: string;
  component: React.ElementType;
  values: Record<string, unknown>;
  props: readonly PropManifest[];
}) {
  const componentValues = { ...values };
  for (const prop of props) {
    if (prop.required && prop.kind === 'callback' && componentValues[prop.name] === undefined) {
      componentValues[prop.name] = () => undefined;
    }
  }
  if (POPOVER_WRAP_COMPONENTS.has(name) && (typeof componentValues.children === 'string' || !componentValues.children)) {
    const label = typeof componentValues.children === 'string' ? componentValues.children : name;
    componentValues.children = React.createElement(UIKit.UIButton, { size: 'sm' }, label);
  }
  return React.createElement(component, componentValues);
}
