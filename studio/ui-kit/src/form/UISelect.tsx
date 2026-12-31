/**
 * UISelect component - Dropdown select with icon support
 *
 * Wraps Ant Design Select with enhanced options.
 * NO hardcoded colors, uses Ant Design theme.
  * @demoArgs {"options":[{"label":"Development","value":"dev"},{"label":"Production","value":"prod"}],"defaultValue":"dev","placeholder":"Select environment","allowClear":true,"showSearch":true,"size":"middle"}
 */

import * as React from 'react';
import { Select as AntSelect } from 'antd';
import type { SelectProps as AntSelectProps } from 'antd';
import clsx from 'clsx';
import { toAntSize } from '../core/UISize';
import type { UICompatibleSize } from '../core/UISize';
import styles from './UISelect.module.css';

export interface UISelectOption {
  /** Option label */
  label: string;
  /** Option value */
  value: string | number;
  /** Optional icon */
  icon?: React.ReactNode;
  /** Disabled option */
  disabled?: boolean;
  /** Option description */
  description?: string;
}

export type UISelectWidth = 'sm' | 'md' | 'lg' | 'full' | number | string;

const WIDTH_PRESETS: Record<'sm' | 'md' | 'lg' | 'full', number | string> = {
  sm: 120,
  md: 168,
  lg: 240,
  full: '100%',
};

function resolveWidth(width?: UISelectWidth, fullWidth?: boolean): number | string | undefined {
  if (width !== undefined) {
    return typeof width === 'string' && width in WIDTH_PRESETS
      ? WIDTH_PRESETS[width as keyof typeof WIDTH_PRESETS]
      : width;
  }
  return fullWidth ? '100%' : undefined;
}

export interface UISelectProps extends Omit<AntSelectProps, 'options' | 'onChange' | 'size'> {
  /** Select options */
  options: UISelectOption[];
  /** Wrap long selected labels and options within the control and popup. */
  wrapLabels?: boolean;
  /** Fill the available width of the containing column (alias for width="full"). */
  fullWidth?: boolean;
  /** Control width preset or explicit CSS width value. */
  width?: UISelectWidth;
  /** Selected value */
  value?: string | number | (string | number)[];
  /** Default value */
  defaultValue?: string | number | (string | number)[];
  /** Placeholder */
  placeholder?: string;
  /** Disabled state */
  disabled?: boolean;
  /** Loading state */
  loading?: boolean;
  /** Allow clear */
  allowClear?: boolean;
  /** Enable search */
  showSearch?: boolean;
  /** Multiple selection */
  mode?: 'multiple' | 'tags';
  /** Change handler (returns value, not event) */
  onChange?: (value: string | number | (string | number)[]) => void;
  /** Shared size scale. Ant Design values remain accepted as aliases. */
  size?: UICompatibleSize;
}

/**
 * UISelect - Dropdown select
 *
 * @example
 * ```tsx
 * <UISelect
 *   options={[
 *     { label: 'Option 1', value: 1 },
 *     { label: 'Option 2', value: 2, icon: <Icon /> },
 *   ]}
 *   placeholder="Select option"
 * />
 *
 * <UISelect
 *   mode="multiple"
 *   options={options}
 *   showSearch
 *   allowClear
 * />
 * ```
 */
export function UISelect({
  options = [],
  fullWidth = false,
  width,
  wrapLabels = false,
  className,
  classNames,
  popupMatchSelectWidth = false,
  maxTagCount,
  optionRender,
  labelRender,
  virtual,
  value,
  defaultValue,
  placeholder,
  disabled,
  loading,
  allowClear,
  showSearch,
  mode,
  size,
  onChange,
  style,
  ...rest
}: UISelectProps) {
  const resolvedWidth = resolveWidth(width, fullWidth);
  const hasExplicitWidth = resolvedWidth !== undefined || style?.width !== undefined;
  const isMulti = mode === 'multiple' || mode === 'tags';

  const { optionMap, transformedOptions, hasIcons } = React.useMemo(() => {
    const map = new Map<string | number, UISelectOption>();
    let anyIcon = false;
    const mapped = options.map((opt) => {
      map.set(opt.value, opt);
      if (opt.icon) {
        anyIcon = true;
      }
      return {
        label: opt.label,
        value: opt.value,
        disabled: opt.disabled,
      };
    });
    return { optionMap: map, transformedOptions: mapped, hasIcons: anyIcon };
  }, [options]);

  const resolvedOptionRender: NonNullable<AntSelectProps['optionRender']> = (option) => {
    const opt = optionMap.get(option.value as string | number);
    if (!opt || (!opt.icon && !opt.description)) {
      return option.label;
    }
    return (
      <div className={styles.optionRow}>
        {opt.icon && <span className={styles.optionIcon}>{opt.icon}</span>}
        <span className={styles.optionLabel}>{opt.label}</span>
        {opt.description && (
          <span className={styles.optionDescription}>
            {opt.description}
          </span>
        )}
      </div>
    );
  };

  const resolvedLabelRender: AntSelectProps['labelRender'] = labelRender ?? (hasIcons
    ? (item) => {
        const opt = optionMap.get(item.value);
        if (!opt?.icon) {
          return item.label;
        }
        return (
          <span className={styles.selectedLabel}>
            <span className={styles.optionIcon}>{opt.icon}</span>
            <span className={styles.selectedLabelText}>{opt.label}</span>
          </span>
        );
      }
    : undefined);

  const mergedClassNames: AntSelectProps['classNames'] = {
    ...classNames,
    popup: {
      ...classNames?.popup,
      root: clsx(styles.popup, wrapLabels && styles.wrapPopup, classNames?.popup?.root),
    },
  };

  return (
    <AntSelect
      className={clsx(
        styles.select,
        !hasExplicitWidth && styles.defaultMinWidth,
        wrapLabels && styles.wrapLabels,
        className,
      )}
      classNames={mergedClassNames}
      popupMatchSelectWidth={popupMatchSelectWidth}
      maxTagCount={maxTagCount ?? (isMulti ? 'responsive' : undefined)}
      optionRender={optionRender ?? resolvedOptionRender}
      labelRender={resolvedLabelRender}
      virtual={wrapLabels ? false : virtual}
      style={{ ...(resolvedWidth !== undefined ? { width: resolvedWidth } : {}), ...style }}
      options={transformedOptions}
      value={value}
      defaultValue={defaultValue}
      placeholder={placeholder}
      disabled={disabled}
      loading={loading}
      allowClear={allowClear}
      showSearch={showSearch}
      mode={mode}
      size={toAntSize(size)}
      onChange={onChange}
      {...rest}
    />
  );
}
