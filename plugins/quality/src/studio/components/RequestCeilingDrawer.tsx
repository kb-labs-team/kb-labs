import * as React from 'react';
import {
  UIButton,
  UIDrawer,
  UIField,
  UIInput,
  useAsyncAction,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import {
  QUALITY_BASE_PATH,
  QUALITY_ROUTES,
  type CreateRatchetExceptionRequest,
  type CreateRatchetExceptionResponse,
  type QualityStandardEntry,
} from '../../contracts/index.js';
import { getLocalizedStandardTitle } from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface RequestCeilingDrawerProps {
  standard: QualityStandardEntry | null;
  onClose: () => void;
  onSubmitted?: () => void;
}

export function RequestCeilingDrawer({
  standard,
  onClose,
  onSubmitted,
}: RequestCeilingDrawerProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/quality');
  const [reason, setReason] = React.useState('');

  React.useEffect(() => {
    if (standard) {
      setReason('');
    }
  }, [standard]);

  const requestMutation = useMutateData<
    CreateRatchetExceptionRequest,
    CreateRatchetExceptionResponse
  >(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.RATCHET_REQUESTS}`, 'POST');

  const submitAction = useAsyncAction(
    async () => {
      if (!standard) {
        return undefined;
      }
      const res = await requestMutation.mutateAsync({
        standardId: standard.id,
        reason: reason.trim(),
      });
      onSubmitted?.();
      onClose();
      return res;
    },
    {
      successMessage: t(
        'standards.requestDrawer.submittedToast',
        undefined,
        'Sent debt-ceiling request to Activity inbox',
      ),
    },
  );

  const localizedTitle = standard ? getLocalizedStandardTitle(standard, t) : '';
  const isReasonValid = reason.trim().length >= 3;

  return (
    <UIDrawer
      open={Boolean(standard)}
      onClose={onClose}
      width={500}
      mobileBottomSheet
      title={t('standards.requestDrawer.title', undefined, 'Request debt-ceiling approval')}
      footer={
        standard ? (
          <div className={styles.drawerFooterBar}>
            <UIButton variant="default" onClick={onClose}>
              {t('common.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton
              variant="primary"
              disabled={!isReasonValid}
              loading={submitAction.isPending}
              onClick={() => void submitAction.run()}
            >
              {t('standards.requestDrawer.submit', undefined, 'Send to Activity inbox')}
            </UIButton>
          </div>
        ) : undefined
      }
    >
      {standard && (
        <div className={styles.drawerStack}>
          <p className={styles.standardRationale}>
            {t(
              'standards.requestDrawer.desc',
              {
                title: localizedTitle,
                count: standard.currentCount,
              },
              `Opens an operator decision in Activity → For you to freeze ${String(standard.currentCount)} violation(s) under a shrink-only debt ceiling for "${localizedTitle}".`,
            )}
          </p>

          <UIField
            label={t('standards.requestDrawer.reasonLabel', undefined, 'Engineering justification')}
            htmlFor="quality-request-ceiling-reason"
            hint={t(
              'standards.requestDrawer.reasonHint',
              undefined,
              'Explain why immediate decomposition is blocked so a project admin can approve or decline in Activity.',
            )}
          >
            <UIInput
              id="quality-request-ceiling-reason"
              value={reason}
              placeholder={t(
                'standards.requestDrawer.reasonPlaceholder',
                undefined,
                'e.g. Temporary migration bridge until Wave 2 split lands',
              )}
              onChange={(val) => setReason(val)}
            />
          </UIField>
        </div>
      )}
    </UIDrawer>
  );
}
