import * as React from 'react';
import { STUDIO_NAVIGATION_SECTIONS } from '@kb-labs/plugin-contracts/studio-navigation';
import { UIButton, UICheckbox, UIConfirmModal, UIIcon, UIInput, UISelect } from '@kb-labs/studio-ui-kit';
import { useSettings, type CustomNavigationSection } from '@/providers/settings-provider';
import { useNavigationItems } from '@/providers/navigation-items-provider';
import { EMPTY_NAVIGATION_PREFERENCES } from '@/utils/navigation-settings-migration';
import { getOrderedSections } from '@/utils/build-apps-navigation';
import styles from '../pages/settings.module.css';

const DEFAULT_SECTION_VALUE = '__default__';

const BUILTIN_SECTION_LABELS = new Map<string, string>(
  STUDIO_NAVIGATION_SECTIONS.map((section) => [section.id, section.label]),
);

export function NavigationSettings() {
  const { settings, updateSettings } = useSettings();
  const availableItems = useNavigationItems();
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

  const toggleHidden = (key: string, checked: boolean) => {
    const next = checked
      ? [...new Set([...nav.hidden, key])]
      : nav.hidden.filter((item) => item !== key);
    updateNav({ hidden: next });
  };

  return (
    <>
      <section className={styles.section}>
        <h2>Sections</h2>
        <p>Reorder built-in sections or add personal sections inside Apps. Empty sections are omitted.</p>
        {orderedSections.map((section, index) => {
          const custom = customSectionById.get(section.id);
          return (
            <div key={section.id} className={styles.sectionRow}>
              <div className={styles.sectionRowLabel}>
                {custom ? (
                  <UIInput
                    aria-label="Section name"
                    value={custom.label}
                    placeholder="Section name"
                    onChange={(label) => renameCustomSection(custom.id, label)}
                  />
                ) : (
                  <span>{section.label}</span>
                )}
              </div>
              <div className={styles.sectionRowControls}>
                <UIButton
                  size="small"
                  aria-label={`Move ${section.label} up`}
                  icon={<UIIcon name="ArrowUpOutlined" />}
                  disabled={index === 0}
                  onClick={() => moveSection(index, -1)}
                />
                <UIButton
                  size="small"
                  aria-label={`Move ${section.label} down`}
                  icon={<UIIcon name="ArrowDownOutlined" />}
                  disabled={index === orderedSections.length - 1}
                  onClick={() => moveSection(index, 1)}
                />
                {custom && (
                  <UIButton
                    size="small"
                    danger
                    aria-label={`Delete section ${section.label}`}
                    icon={<UIIcon name="DeleteOutlined" />}
                    onClick={() => setDeleteSectionTarget({ id: custom.id, label: section.label })}
                  />
                )}
              </div>
            </div>
          );
        })}
        <div className={styles.actions}>
          <UIButton icon={<UIIcon name="PlusOutlined" />} onClick={addCustomSection}>
            Add section
          </UIButton>
        </div>
      </section>

      <section className={styles.section}>
        <h2>Apps</h2>
        <p>Choose each App&apos;s section, pin it to the rail, or hide it from Apps. Changes are stored locally.</p>
        {availableItems.length === 0 && (
          <div className={styles.empty}>No contributed Apps available.</div>
        )}
        {availableItems.length > 0 && (
          <div className={`${styles.appRow} ${styles.appRowHeader}`} aria-hidden="true">
            <span>App</span>
            <span>Section</span>
            <span>Pin</span>
            <span>Hide</span>
          </div>
        )}
        {availableItems.map((item) => {
          const declaredLabel = BUILTIN_SECTION_LABELS.get(item.section) ?? 'Other';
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
                {isHidden && <span className={styles.muted}>Hidden from Apps</span>}
              </div>
              <div className={styles.appRowControls}>
                <UISelect
                  aria-label={`Section for ${item.label}`}
                  className={styles.appRowSelect}
                  value={selectValue}
                  onChange={(value) => {
                    if (typeof value === 'string') {
                      setAppPlacement(item.key, value);
                    }
                  }}
                  options={[
                    { value: DEFAULT_SECTION_VALUE, label: `Default (${declaredLabel})` },
                    ...orderedSections.map((section) => ({
                      value: section.id,
                      label: section.label,
                    })),
                  ]}
                />
                <UICheckbox
                  checked={isPinned}
                  onChange={(checked) => togglePin(item.key, checked)}
                >
                  Pin<span className={styles.srOnly}>{` ${item.label} to sidebar`}</span>
                </UICheckbox>
                <UICheckbox
                  checked={isHidden}
                  onChange={(checked) => toggleHidden(item.key, checked)}
                >
                  Hide<span className={styles.srOnly}>{` ${item.label}`}</span>
                </UICheckbox>
              </div>
            </div>
          );
        })}
        {hasCustomizations && (
          <div className={styles.actions}>
            <UIButton danger onClick={() => setResetOpen(true)}>Reset navigation</UIButton>
          </div>
        )}
      </section>

      <UIConfirmModal
        open={deleteSectionTarget !== null}
        title="Delete this section?"
        description="Its Apps will return to their default sections."
        confirmLabel="Delete"
        cancelLabel="Cancel"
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
        title="Reset all navigation customizations?"
        description="All personal sections, placements, ordering, pins, hidden Apps, and expanded state will be cleared."
        confirmLabel="Reset"
        cancelLabel="Cancel"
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
