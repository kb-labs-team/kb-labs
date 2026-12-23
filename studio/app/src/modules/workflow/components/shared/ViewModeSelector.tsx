import { useLocale } from '@kb-labs/studio-hooks';
import { UISegmented } from '@kb-labs/studio-ui-kit';

/**
 * Generic view mode selector — segmented control for switching between views.
 * Used on both runs list page and run detail page.
 */

interface ViewDef {
  label: string
  icon?: string
}
interface ViewModeSelectorProps<T extends string> {
  views: Record<T, ViewDef>
  current: T
  onChange: (mode: T) => void
}

export function ViewModeSelector<T extends string>({
  views,
  current,
  onChange,
}: ViewModeSelectorProps<T>) {
  const { t } = useLocale()
  const entries = Object.entries(views) as [T, ViewDef][]

  return (
    <UISegmented
      aria-label={t('workflow.views.viewMode', undefined, 'View mode')}
      options={entries.map(([key, def]) => ({ label: def.label, value: key }))}
      value={current}
      onChange={(value) => onChange(value as T)}
    />
  )
}
