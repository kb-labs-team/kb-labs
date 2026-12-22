import { UIEmptyState, UIButton, UIFlex, UIIcon } from '@kb-labs/studio-ui-kit';

interface DashboardEmptyProps {
  onAddWidget: () => void;
}

export function DashboardEmpty({ onAddWidget }: DashboardEmptyProps) {
  return (
    <UIFlex align="center" justify="center" style={{ minHeight: '400px' }}>
      <UIEmptyState
        useDefaultImage
        description="No widgets added yet"
        action={
          <UIButton variant="primary" icon={<UIIcon name="plus" size="sm" />} onClick={onAddWidget}>
            Add Widget
          </UIButton>
        }
      />
    </UIFlex>
  );
}
