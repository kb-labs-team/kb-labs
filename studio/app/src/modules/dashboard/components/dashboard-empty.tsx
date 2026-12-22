import { useLocale } from '@kb-labs/studio-hooks';
import { UIEmptyState, UIButton, UIFlex, UIIcon } from '@kb-labs/studio-ui-kit';

interface DashboardEmptyProps {
  onAddWidget: () => void;
}

export function DashboardEmpty({ onAddWidget }: DashboardEmptyProps) {
  const { t } = useLocale();
  return (
    <UIFlex align="center" justify="center" style={{ minHeight: '400px' }}>
      <UIEmptyState
        useDefaultImage
        description={t('dashboard.empty.description', undefined, 'No widgets added yet')}
        action={
          <UIButton variant="primary" icon={<UIIcon name="plus" size="sm" />} onClick={onAddWidget}>
            {t('dashboard.empty.addWidget', undefined, 'Add Widget')}
          </UIButton>
        }
      />
    </UIFlex>
  );
}
