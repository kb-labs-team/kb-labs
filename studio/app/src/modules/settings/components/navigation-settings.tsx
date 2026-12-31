import * as React from 'react';
import { Link } from 'react-router-dom';
import { STUDIO_NAVIGATION_SECTIONS } from '@kb-labs/plugin-contracts/studio-navigation';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIAlert, UIButton, UICheckbox, UIConfirmModal, UIIcon, UIInput, UISelect } from '@kb-labs/studio-ui-kit';
import { useSettings, type CustomNavigationSection } from '@/providers/settings-provider';
import { useNavigationItems } from '@/providers/navigation-items-provider';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { EMPTY_NAVIGATION_PREFERENCES } from '@/utils/navigation-settings-migration';
import { getOrderedSections } from '@/utils/build-apps-navigation';
import { splitPinnedNavigation } from '@/utils/navigation-pins';
import styles from '../pages/settings.module.css';

const DEFAULT_SECTION_VALUE = '__default__';

const BUILTIN_SECTION_LABELS = new Map<string, string>(
  STUDIO_NAVIGATION_SECTIONS.map((section) => [section.id, section.label]),
);

export function NavigationSettings() {
  const { t } = useLocale();
  const { settings, updateSettings } = useSettings();
  const availableItems = useNavigationItems();
  const { error: registryError, refreshRegistry } = useRegistryV2();
  const nav = settings.navigation;
  const orderedSections = React.useMemo(() => getOrderedSections(nav), [nav]);
  const customSectionById = React.useMemo(
    () => new Map(nav.customSections.map((section) => [section.id, section])),
    [nav.customSections],
  );
  const validSectionIds = React.useMemo(
    () => new Set(orderedSections.map((section) => section.id)),
    [orderedSections],
  );
  const [deleteSectionTarget, setDeleteSectionTarget] = React.useState<{ id: string; label: string } | null>(null);
  const [resetOpen, setResetOpen] = React.useState(false);
  const [draggedPinKey, setDraggedPinKey] = React.useState<string | null>(null);
  const [dropTargetPinKey, setDropTargetPinKey] = React.useState<string | null>(null);

  const pinnedItems = React.useMemo(
    () => splitPinnedNavigation(availableItems as Parameters<typeof splitPinnedNavigation>[0], nav.pinnedKeys).pinned,
    [availableItems, nav.pinnedKeys],
  );

  const hasCustomizations =
    nav.pinnedKeys.length > 0 ||
    nav.customSections.length > 0 ||
    nav.sectionOrder.length > 0 ||
    Object.keys(nav.placement).length > 0 ||
    nav.hidden.length > 0 ||
    nav.expanded.length > 0;

  const updateNav = (updates: Partial<typeof nav>) =>
    updateSettings({ navigation: { ...nav, ...updates } });

  const moveSection = (index: number, direction: -1 | 1) => {
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= orderedSections.length) { return; }
    const nextOrder = orderedSections.map((section) => section.id);
    const current = nextOrder[index]!;
    nextOrder[index] = nextOrder[nextIndex]!;
    nextOrder[nextIndex] = current;
    updateNav({ sectionOrder: nextOrder });
  };

  const addCustomSection = () => {
    const id = `custom-${Date.now()}`;
    const nextCustom: CustomNavigationSection[] = [...nav.customSections, { id, label: '' }];
    const nextOrder = [...orderedSections.map((section) => section.id), id];
    updateNav({ customSections: nextCustom, sectionOrder: nextOrder });
  };

  const renameCustomSection = (id: string, label: string) => {
    updateNav({
      customSections: nav.customSections.map((section) =>
        section.id === id ? { ...section, label } : section,
      ),
    });
  };

  const deleteCustomSection = (id: string) => {
    const nextPlacement = { ...nav.placement };
    for (const [key, sectionId] of Object.entries(nextPlacement)) {
      if (sectionId === id) { delete nextPlacement[key]; }
    }
    updateNav({
      customSections: nav.customSections.filter((section) => section.id !== id),
      sectionOrder: nav.sectionOrder.filter((sectionId) => sectionId !== id),
      placement: nextPlacement,
    });
  };

  const setAppPlacement = (itemKey: string, value: string) => {
    const nextPlacement = { ...nav.placement };
    if (value === DEFAULT_SECTION_VALUE) {
      delete nextPlacement[itemKey];
    } else {
      nextPlacement[itemKey] = value;
    }
    updateNav({ placement: nextPlacement });
  };

  const togglePin = (key: string, checked: boolean) => {
    const next = checked
      ? [...new Set([...nav.pinnedKeys, key])]
      : nav.pinnedKeys.filter((item) => item !== key);
    updateNav({ pinnedKeys: next });
  };

  const applyPinnedOrder = (nextVisibleKeys: string[]) => {
    const visibleSet = new Set(availableItems.map((item) => item.key));
    const hiddenPinnedKeys = nav.pinnedKeys.filter((key) => !visibleSet.has(key));
    updateNav({ pinnedKeys: [...new Set([...nextVisibleKeys, ...hiddenPinnedKeys])] });
  };

  const movePinned = (index: number, direction: -1 | 1) => {
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= pinnedItems.length) { return; }
    const nextKeys = pinnedItems.map((item) => item.key);
    const current = nextKeys[index]!;
    nextKeys[index] = nextKeys[nextIndex]!;
    nextKeys[nextIndex] = current;
    applyPinnedOrder(nextKeys);
  };

  const reorderPinned = (fromKey: string, toKey: string) => {
    if (fromKey === toKey) { return; }
    const keys = pinnedItems.map((item) => item.key);
    const fromIndex = keys.indexOf(fromKey);
    const toIndex = keys.indexOf(toKey);
    if (fromIndex === -1 || toIndex === -1) { return; }
    const [moved] = keys.splice(fromIndex, 1);
    keys.splice(toIndex, 0, moved!);
    applyPinnedOrder(keys);
  };

  const toggleHidden = (key: string, checked: boolean) => {
    const next = checked
      ? [...new Set([...nav.hidden, key])]
      : nav.hidden.filter((item) => item !== key);
    updateNav({ hidden: next });
  };

  return (
    <>
      <section className={styles.panelSection}>
        <div className={styles.panelSectionHeader}>
          <h2>{t('settings.navigation.sectionsHeading', undefined, 'Sections')}</h2>
          <p>{t('settings.navigation.sectionsDescription', undefined, 'Reorder built-in sections or add personal sections inside Apps. Empty sections are omitted.')}</p>
        </div>
        <div className={styles.panel}>
          {orderedSections.map((section, index) => {
            const custom = customSectionById.get(section.id);
            const sectionLabel = custom ? section.label : t(`nav.sections.${section.id}`, undefined, section.label);
            return (
              <div key={section.id} className={styles.sectionRow}>
                <div className={styles.sectionRowLabel}>
                  {custom ? (
                    <UIInput
                      aria-label={t('settings.navigation.sectionNamePlaceholder', undefined, 'Section name')}
                      value={custom.label}
                      placeholder={t('settings.navigation.sectionNamePlaceholder', undefined, 'Section name')}
                      onChange={(label) => renameCustomSection(custom.id, label)}
                    />
                  ) : (
                    <span>{sectionLabel}</span>
                  )}
                </div>
                <div className={styles.sectionRowControls}>
                  <UIButton
                    size="small"
                    aria-label={t('settings.navigation.moveSectionUp', { label: sectionLabel }, 'Move {label} up')}
                    icon={<UIIcon name="ArrowUpOutlined" />}
                    disabled={index === 0}
                    onClick={() => moveSection(index, -1)}
                  />
                  <UIButton
                    size="small"
                    aria-label={t('settings.navigation.moveSectionDown', { label: sectionLabel }, 'Move {label} down')}
                    icon={<UIIcon name="ArrowDownOutlined" />}
                    disabled={index === orderedSections.length - 1}
                    onClick={() => moveSection(index, 1)}
                  />
                  {custom && (
                    <UIButton
                      size="small"
                      danger
                      aria-label={t('settings.navigation.deleteSectionAria', { label: sectionLabel }, 'Delete section {label}')}
                      icon={<UIIcon name="DeleteOutlined" />}
                      onClick={() => setDeleteSectionTarget({ id: custom.id, label: sectionLabel })}
                    />
                  )}
                </div>
              </div>
            );
          })}
          <div className={styles.panelRowFooter}>
            <UIButton icon={<UIIcon name="PlusOutlined" />} onClick={addCustomSection}>
              {t('settings.navigation.addSection', undefined, 'Add section')}
            </UIButton>
          </div>
        </div>
      </section>

      {pinnedItems.length > 0 && (
        <section className={styles.panelSection}>
          <div className={styles.panelSectionHeader}>
            <h2>{t('settings.navigation.pinnedHeading', undefined, 'Pinned on rail')}</h2>
            <p>{t('settings.navigation.pinnedDescription', undefined, 'Reorder apps pinned to the sidebar rail and mobile dock. Drag rows or use the arrows.')}</p>
          </div>
          <div className={styles.panel}>
            {pinnedItems.map((item, index) => {
              const isDragging = draggedPinKey === item.key;
              const isDropTarget = dropTargetPinKey === item.key && draggedPinKey !== item.key;
              const rowClassName = [
                styles.pinnedRow,
                isDragging ? styles.pinnedRowDragging : '',
                isDropTarget ? styles.pinnedRowDropTarget : '',
              ].filter(Boolean).join(' ');
              return (
                <div
                  key={item.key}
                  data-testid="pinned-nav-row"
                  className={rowClassName}
                  draggable
                  onDragStart={(event) => {
                    setDraggedPinKey(item.key);
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/plain', item.key);
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    if (dropTargetPinKey !== item.key) {
                      setDropTargetPinKey(item.key);
                    }
                  }}
                  onDragLeave={() => {
                    if (dropTargetPinKey === item.key) {
                      setDropTargetPinKey(null);
                    }
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const sourceKey = draggedPinKey || event.dataTransfer.getData('text/plain');
                    if (sourceKey) {
                      reorderPinned(sourceKey, item.key);
                    }
                    setDraggedPinKey(null);
                    setDropTargetPinKey(null);
                  }}
                  onDragEnd={() => {
                    setDraggedPinKey(null);
                    setDropTargetPinKey(null);
                  }}
                >
                  <div className={styles.pinnedRowLead}>
                    <span
                      className={styles.pinnedDragHandle}
                      aria-label={t('settings.navigation.dragPinnedAria', { label: item.label }, 'Drag {label} to reorder')}
                    >
                      <UIIcon name="grip-vertical" size="sm" />
                    </span>
                    <span className={styles.pinnedRowIndex}>{index + 1}</span>
                    {item.icon && <span className={styles.pinnedRowIcon}>{item.icon}</span>}
                    <span className={styles.pinnedRowTitle}>{item.label}</span>
                  </div>
                  <div className={styles.sectionRowControls}>
                    <UIButton
                      size="small"
                      aria-label={t('settings.navigation.movePinnedUp', { label: item.label }, 'Move pinned {label} up')}
                      icon={<UIIcon name="ArrowUpOutlined" />}
                      disabled={index === 0}
                      onClick={() => movePinned(index, -1)}
                    />
                    <UIButton
                      size="small"
                      aria-label={t('settings.navigation.movePinnedDown', { label: item.label }, 'Move pinned {label} down')}
                      icon={<UIIcon name="ArrowDownOutlined" />}
                      disabled={index === pinnedItems.length - 1}
                      onClick={() => movePinned(index, 1)}
                    />
                    <UIButton
                      size="small"
                      aria-label={t('settings.navigation.unpinApp', { label: item.label }, 'Unpin {label}')}
                      icon={<UIIcon name="CloseOutlined" />}
                      onClick={() => togglePin(item.key, false)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className={styles.panelSection}>
        <div className={styles.panelSectionHeader}>
          <h2>{t('settings.navigation.appsHeading', undefined, 'Apps')}</h2>
          <p>{t('settings.navigation.appsDescription', undefined, "Choose each App's section, pin it to the rail, or hide it from Apps. Changes are stored locally.")}</p>
        </div>
        <div className={styles.panel}>
          {availableItems.length === 0 && registryError && (
            <div className={styles.panelEmpty}>
              <UIAlert
                variant="error"
                showIcon
                message={t('settings.navigation.loadError', undefined, 'Could not load installed apps.')}
                description={
                  <UIButton size="small" onClick={() => void refreshRegistry()}>
                    {t('common.retry', undefined, 'Retry')}
                  </UIButton>
                }
              />
            </div>
          )}
          {availableItems.length === 0 && !registryError && (
            <div className={styles.panelEmpty}>
              <span>{t('settings.navigation.emptyApps', undefined, 'No installed apps yet.')}</span>{' '}
              <Link to="/marketplace">{t('settings.navigation.openMarketplace', undefined, 'Browse Marketplace')}</Link>
            </div>
          )}
          {availableItems.length > 0 && (
            <div className={`${styles.appRow} ${styles.appRowHeader}`} aria-hidden="true">
              <span>{t('settings.navigation.headerApp', undefined, 'App')}</span>
              <span>{t('settings.navigation.headerSection', undefined, 'Section')}</span>
              <span>{t('settings.navigation.headerPin', undefined, 'Pin')}</span>
              <span>{t('settings.navigation.headerHide', undefined, 'Hide')}</span>
            </div>
          )}
          {availableItems.map((item) => {
            const declaredLabel = BUILTIN_SECTION_LABELS.get(item.section) ?? 'Other';
            const localizedDeclaredLabel = t(`nav.sections.${item.section}`, undefined, declaredLabel);
            const override = nav.placement[item.key];
            const selectValue = override && validSectionIds.has(override)
              ? override
              : DEFAULT_SECTION_VALUE;
            const isPinned = nav.pinnedKeys.includes(item.key);
            const isHidden = nav.hidden.includes(item.key);

            return (
              <div key={item.key} className={styles.appRow}>
                <div className={styles.appRowInfo}>
                  <span className={styles.appRowTitle}>{item.label}</span>
                  {isHidden && <span className={styles.muted}>{t('settings.navigation.hiddenFromApps', undefined, 'Hidden from Apps')}</span>}
                </div>
                <div className={styles.appRowControls}>
                  <UISelect
                    aria-label={t('settings.navigation.sectionForApp', { label: item.label }, 'Section for {label}')}
                    className={styles.appRowSelect}
                    value={selectValue}
                    onChange={(value) => {
                      if (typeof value === 'string') {
                        setAppPlacement(item.key, value);
                      }
                    }}
                    options={[
                      {
                        value: DEFAULT_SECTION_VALUE,
                        label: t('settings.navigation.defaultSection', { section: localizedDeclaredLabel }, 'Default ({section})'),
                      },
                      ...orderedSections.map((section) => ({
                        value: section.id,
                        label: customSectionById.has(section.id)
                          ? section.label
                          : t(`nav.sections.${section.id}`, undefined, section.label),
                      })),
                    ]}
                  />
                  <UICheckbox
                    className={styles.appRowCheckbox}
                    checked={isPinned}
                    onChange={(checked) => togglePin(item.key, checked)}
                  >
                    {t('settings.navigation.headerPin', undefined, 'Pin')}
                    <span className={styles.srOnly}>{` ${t('settings.navigation.pinSrOnly', { label: item.label }, '{label} to sidebar')}`}</span>
                  </UICheckbox>
                  <UICheckbox
                    className={styles.appRowCheckbox}
                    checked={isHidden}
                    onChange={(checked) => toggleHidden(item.key, checked)}
                  >
                    {t('settings.navigation.headerHide', undefined, 'Hide')}
                    <span className={styles.srOnly}>{` ${t('settings.navigation.hideSrOnly', { label: item.label }, '{label}')}`}</span>
                  </UICheckbox>
                </div>
              </div>
            );
          })}
        </div>
        {hasCustomizations && (
          <div className={styles.actions}>
            <UIButton danger onClick={() => setResetOpen(true)}>
              {t('settings.navigation.resetNavigation', undefined, 'Reset navigation')}
            </UIButton>
          </div>
        )}
      </section>

      <UIConfirmModal
        open={deleteSectionTarget !== null}
        title={t('settings.navigation.deleteSectionTitle', undefined, 'Delete this section?')}
        description={t('settings.navigation.deleteSectionDescription', undefined, 'Its Apps will return to their default sections.')}
        confirmLabel={t('common.delete', undefined, 'Delete')}
        cancelLabel={t('common.cancel', undefined, 'Cancel')}
        danger
        onCancel={() => setDeleteSectionTarget(null)}
        onConfirm={() => {
          if (deleteSectionTarget) {
            deleteCustomSection(deleteSectionTarget.id);
          }
          setDeleteSectionTarget(null);
        }}
      />

      <UIConfirmModal
        open={resetOpen}
        title={t('settings.navigation.resetTitle', undefined, 'Reset all navigation customizations?')}
        description={t(
          'settings.navigation.resetDescription',
          undefined,
          'All personal sections, placements, ordering, pins, hidden Apps, and expanded state will be cleared.',
        )}
        confirmLabel={t('common.reset', undefined, 'Reset')}
        cancelLabel={t('common.cancel', undefined, 'Cancel')}
        danger
        onCancel={() => setResetOpen(false)}
        onConfirm={() => {
          updateSettings({ navigation: EMPTY_NAVIGATION_PREFERENCES });
          setResetOpen(false);
        }}
      />
    </>
  );
}
