import * as React from 'react';
import { UIButton, UICheckbox, UIInput, UISelect, UIPopconfirm, UIIcon } from '@kb-labs/studio-ui-kit';
import { useSettings, type NavigationCategory } from '@/providers/settings-provider';
import { useNavigationItems } from '@/providers/navigation-items-provider';
import { mergeVisibleCategoryKeys } from './category-keys';
import styles from '../pages/settings.module.css';

export function NavigationSettings() {
  const { settings, updateSettings } = useSettings();
  const availableItems = useNavigationItems();
  const categories = settings.navigation.categories;
  const visibleKeys = React.useMemo(() => new Set(availableItems.map(item => item.key)), [availableItems]);
  const assignedKeys = new Set(categories.flatMap(category => category.itemKeys));

  const pinnedKeys = settings.navigation.pinnedKeys;
  const updateCategories = (next: NavigationCategory[]) =>
    updateSettings({ navigation: { ...settings.navigation, categories: next } });
  const togglePin = (key: string, checked: boolean) => {
    const next = checked ? [...new Set([...pinnedKeys, key])] : pinnedKeys.filter(item => item !== key);
    updateSettings({ navigation: { ...settings.navigation, pinnedKeys: next } });
  };
  const updateCategory = (id: string, updates: Partial<NavigationCategory>) =>
    updateCategories(categories.map(category => category.id === id ? { ...category, ...updates } : category));
  const moveCategory = (index: number, direction: -1 | 1) => {
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= categories.length) { return; }
    const next = [...categories];
    [next[index], next[nextIndex]] = [next[nextIndex]!, next[index]!];
    updateCategories(next.map((category, order) => ({ ...category, order })));
  };

  return (
    <>
    <section className={styles.section}>
      <h2>Pinned Apps</h2>
      <p>Pin contributed Apps to the sidebar for direct access. Their category assignments are saved.</p>
      {availableItems.length === 0 && <div className={styles.empty}>No contributed Apps available.</div>}
      {availableItems.map(item => (
        <div key={item.key} className={styles.pinRow}>
          <UICheckbox
            checked={pinnedKeys.includes(item.key)}
            onChange={checked => togglePin(item.key, checked)}>
            {`Pin ${item.label} to sidebar`}
          </UICheckbox>
        </div>
      ))}
    </section>
    <section className={styles.section}>
      <h2>App categories</h2>
      <p>Group contributed Apps in the sidebar. Apps without a category remain in the default list.</p>
      {categories.length === 0 && <div className={styles.empty}>No categories created yet.</div>}
      {categories.map((category, index) => (
        <div key={category.id} className={styles.category}>
          <div className={styles.categoryHeader}>
            <UIInput
              aria-label="Category name"
              value={category.label}
              placeholder="Category name"
              onChange={label => updateCategory(category.id, { label })}
            />
            <UIButton size="small" aria-label="Move category up" icon={<UIIcon name="ArrowUpOutlined" />}
              disabled={index === 0} onClick={() => moveCategory(index, -1)} />
            <UIButton size="small" aria-label="Move category down" icon={<UIIcon name="ArrowDownOutlined" />}
              disabled={index === categories.length - 1} onClick={() => moveCategory(index, 1)} />
            <UIPopconfirm title="Delete this category?" description="Its Apps will return to the default list."
              onConfirm={() => updateCategories(categories.filter(item => item.id !== category.id))}>
              <UIButton size="small" danger aria-label="Delete category" icon={<UIIcon name="DeleteOutlined" />} />
            </UIPopconfirm>
          </div>
          <UISelect
            aria-label="Apps in category"
            mode="multiple"
            value={category.itemKeys.filter(key => visibleKeys.has(key))}
            onChange={keys => {
              if (Array.isArray(keys) && keys.every((key): key is string => typeof key === 'string')) {
                updateCategory(category.id, {
                  itemKeys: mergeVisibleCategoryKeys(category.itemKeys, keys, visibleKeys),
                });
              }
            }}
            options={availableItems
              .filter(item => !assignedKeys.has(item.key) || category.itemKeys.includes(item.key))
              .map(item => ({ value: item.key, label: item.label }))}
            placeholder="Select Apps"
            optionFilterProp="label"
            style={{ width: '100%' }}
          />
        </div>
      ))}
      <div className={styles.actions}>
        <UIButton icon={<UIIcon name="PlusOutlined" />} onClick={() => updateCategories([
          ...categories, { id: `cat-${Date.now()}`, label: '', order: categories.length, itemKeys: [] },
        ])}>Add Category</UIButton>
        {(categories.length > 0 || pinnedKeys.length > 0) && (
          <UIPopconfirm title="Reset all navigation customizations?" description="All categories and pins will be removed."
            onConfirm={() => updateSettings({ navigation: { categories: [], pinnedKeys: [] } })}>
            <UIButton danger>Reset Navigation</UIButton>
          </UIPopconfirm>
        )}
      </div>
    </section>
    </>
  );
}
