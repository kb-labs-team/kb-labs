import React, { useEffect, useMemo, useState } from 'react';
import {
  UIAlert,
  UIButton,
  UICheckbox,
  UIDrawer,
  UIIcon,
  UIModalConfirm,
  UISkeletonList,
  UITypographyText,
  useData,
  useMutateData,
  usePluginI18n,
  useUITheme,
} from '@kb-labs/sdk/studio';
import {
  formatBytes,
  isForbiddenApiError,
  isRuLocale,
  type StorageBreakdownResponse,
  type StorageDeleteResponse,
} from '../quota-display.js';
import styles from './StorageCleanupDrawer.module.css';

export interface StorageCleanupDrawerProps {
  open: boolean;
  projectId: string | null | undefined;
  onClose: () => void;
  onCleaned?: () => void;
}

export function StorageCleanupDrawer({
  open,
  projectId,
  onClose,
  onCleaned,
}: StorageCleanupDrawerProps) {
  const { token } = useUITheme();
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const ru = isRuLocale(locale);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [feedback, setFeedback] = useState<{ variant: 'success' | 'error'; message: string } | null>(null);

  const encodedProjectId = projectId ? encodeURIComponent(projectId) : '';
  const breakdownUrl =
    open && projectId
      ? `/api/v1/projects/${encodedProjectId}/quotas/storage-breakdown`
      : '';

  const breakdown = useData<StorageBreakdownResponse>(breakdownUrl, {
    enabled: open && !!projectId,
    retry: false,
    staleTime: 0,
  });

  const deleteMutation = useMutateData<{ prefixes: string[] }, StorageDeleteResponse>(
    projectId ? `/api/v1/projects/${encodedProjectId}/quotas/storage-prefixes` : '',
    'DELETE',
  );

  useEffect(() => {
    if (!open) {
      setSelected(new Set());
      setFeedback(null);
    }
  }, [open]);

  const prefixes = breakdown.data?.prefixes ?? [];
  const canDelete = breakdown.data?.canDeletePrefixes === true;
  const isForbidden = breakdown.isError && isForbiddenApiError(breakdown.error);

  const selectedBytes = useMemo(() => {
    let total = 0n;
    for (const row of prefixes) {
      if (selected.has(row.prefix) && /^\d+$/.test(row.bytes.trim())) {
        total += BigInt(row.bytes.trim());
      }
    }
    return total.toString();
  }, [prefixes, selected]);

  const togglePrefix = (prefix: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(prefix);
      } else {
        next.delete(prefix);
      }
      return next;
    });
  };

  const handleConfirmDelete = () => {
    if (!canDelete || selected.size === 0 || !projectId) {
      return;
    }
    const targetPrefixes = [...selected];
    const formattedBytes = formatBytes(selectedBytes, locale);

    UIModalConfirm({
      title: t(
        'quota.storage.confirmTitle',
        { count: targetPrefixes.length },
        ru
          ? `Удалить выбранные префиксы (${targetPrefixes.length})?`
          : `Delete ${targetPrefixes.length} selected storage prefix${targetPrefixes.length === 1 ? '' : 'es'}?`,
      ),
      content: t(
        'quota.storage.confirmBody',
        { size: formattedBytes },
        ru
          ? `Это освободит примерно ${formattedBytes} в хранилище проекта. Действие необратимо.`
          : `This will permanently remove files and free approximately ${formattedBytes} in project storage.`,
      ),
      okText: t('quota.storage.deleteSelected', undefined, ru ? 'Удалить выбранные' : 'Delete selected'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel', undefined, ru ? 'Отмена' : 'Cancel'),
      onOk: async () => {
        setFeedback(null);
        try {
          const result = await deleteMutation.mutateAsync({ prefixes: targetPrefixes });
          setSelected(new Set());
          const reclaimed = formatBytes(result.reclaimedBytes, locale);
          setFeedback({
            variant: 'success',
            message: t(
              'quota.storage.deletedSuccess',
              { count: result.deletedPrefixes.length, size: reclaimed },
              ru
                ? `Удалено префиксов: ${result.deletedPrefixes.length} · освобождено ${reclaimed}`
                : `Deleted ${result.deletedPrefixes.length} prefix${result.deletedPrefixes.length === 1 ? '' : 'es'} · reclaimed ${reclaimed}`,
            ),
          });
          await breakdown.refetch();
          onCleaned?.();
        } catch (err) {
          setFeedback({
            variant: 'error',
            message:
              err instanceof Error
                ? err.message
                : t(
                    'quota.storage.deleteError',
                    undefined,
                    ru ? 'Не удалось удалить выбранные файлы' : 'Could not delete selected files',
                  ),
          });
        }
      },
    });
  };

  const title = t(
    'quota.storage.drawerTitle',
    undefined,
    ru ? 'Очистка хранилища проекта' : 'Manage project storage',
  );

  return (
    <UIDrawer
      open={open}
      onClose={onClose}
      title={title}
      placement="right"
      width={460}
      mobileBottomSheet
    >
      <div className={styles.body}>
        {feedback && (
          <UIAlert
            variant={feedback.variant}
            showIcon
            closable
            onClose={() => setFeedback(null)}
            message={feedback.message}
          />
        )}

        {!projectId && (
          <UIAlert
            variant="info"
            showIcon
            message={t(
              'quota.storage.noProject',
              undefined,
              ru ? 'Выберите проект для просмотра использования хранилища.' : 'Select a project to inspect storage usage.',
            )}
          />
        )}

        {projectId && breakdown.isLoading && (
          <UISkeletonList rows={4} trailing="badge" bordered={false} compact />
        )}

        {projectId && !breakdown.isLoading && isForbidden && (
          <UIAlert
            variant="warning"
            showIcon
            title={t(
              'quota.storage.forbiddenTitle',
              undefined,
              ru ? 'Недостаточно прав для просмотра' : 'Access denied',
            )}
            message={t(
              'quota.storage.forbiddenBody',
              undefined,
              ru
                ? 'У вас нет прав projects:read или quotas:read для просмотра разбивки хранилища в этом проекте. Обратитесь к администратору проекта.'
                : 'You do not have effective projects:read or quotas:read access to inspect storage breakdown for this project. Ask a project administrator for access.',
            )}
          />
        )}

        {projectId && !breakdown.isLoading && breakdown.isError && !isForbidden && (
          <UIAlert
            variant="error"
            showIcon
            title={t(
              'quota.storage.loadErrorTitle',
              undefined,
              ru ? 'Не удалось загрузить данные хранилища' : 'Failed to load storage breakdown',
            )}
            message={t(
              'quota.storage.loadErrorBody',
              undefined,
              ru ? 'Проверьте соединение и повторите попытку.' : 'Check your connection and try again.',
            )}
            action={
              <UIButton size="small" onClick={() => void breakdown.refetch()}>
                {t('common.retry', undefined, ru ? 'Повторить' : 'Retry')}
              </UIButton>
            }
          />
        )}

        {projectId && !breakdown.isLoading && !breakdown.isError && breakdown.data && (
          <>
            <div
              className={styles.summaryBar}
              style={{
                background: token.colorFillSecondary,
                border: `1px solid ${token.colorBorderSecondary}`,
              }}
            >
              <UITypographyText type="secondary">
                {t('quota.storage.totalUsed', undefined, ru ? 'Всего занято' : 'Total used')}
              </UITypographyText>
              <span className={styles.summaryValue} style={{ color: token.colorText }}>
                {formatBytes(breakdown.data.totalBytes, locale)}
              </span>
            </div>

            {!canDelete && (
              <UIAlert
                variant="info"
                showIcon
                title={t(
                  'quota.storage.readOnlyTitle',
                  undefined,
                  ru ? 'Режим только чтения' : 'Read-only view',
                )}
                message={t(
                  'quota.storage.readOnlyBody',
                  undefined,
                  ru
                    ? 'Для удаления файлов и освобождения места требуется право projects:write. Обратитесь к разработчику или администратору проекта.'
                    : 'Deleting files to free space requires effective projects:write permission in this project. Ask a developer or project administrator to remove unused prefixes.',
                )}
              />
            )}

            {prefixes.length === 0 ? (
              <div className={styles.emptyState}>
                <UIIcon name="FolderOpenOutlined" style={{ color: token.colorTextTertiary, fontSize: 22 }} />
                <div>
                  <UITypographyText type="secondary">
                    {t(
                      'quota.storage.empty',
                      undefined,
                      ru ? 'Нет префиксов хранилища для отображения.' : 'No storage prefixes found.',
                    )}
                  </UITypographyText>
                </div>
              </div>
            ) : (
              <div
                className={styles.prefixList}
                role="list"
                aria-label={t(
                  'quota.storage.prefixListAria',
                  undefined,
                  ru ? 'Разбивка хранилища по префиксам' : 'Storage breakdown by prefix',
                )}
              >
                {prefixes.map((row) => {
                  const isChecked = selected.has(row.prefix);
                  return (
                    <div
                      key={row.prefix}
                      role="listitem"
                      className={styles.prefixRow}
                      style={{
                        border: `1px solid ${token.colorBorderSecondary}`,
                        background: isChecked ? token.colorFillTertiary : 'transparent',
                      }}
                    >
                      <div className={styles.prefixLeft}>
                        {canDelete && (
                          <UICheckbox
                            checked={isChecked}
                            disabled={deleteMutation.isLoading}
                            onChange={(checked) => togglePrefix(row.prefix, checked)}
                          >
                            <span className={styles.prefixName}>{row.prefix}</span>
                          </UICheckbox>
                        )}
                        {!canDelete && <span className={styles.prefixName}>{row.prefix}</span>}
                      </div>
                      <div className={styles.prefixMeta}>
                        <span className={styles.prefixBytes} style={{ color: token.colorText }}>
                          {formatBytes(row.bytes, locale)}
                        </span>
                        <span className={styles.prefixCount} style={{ color: token.colorTextSecondary }}>
                          {t(
                            'quota.storage.objectCount',
                            { count: row.objectCount },
                            ru
                              ? `${row.objectCount} obj.`
                              : `${row.objectCount} ${row.objectCount === 1 ? 'object' : 'objects'}`,
                          )}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {canDelete && prefixes.length > 0 && (
              <div
                className={styles.footerBar}
                style={{ borderTop: `1px solid ${token.colorBorderSecondary}` }}
              >
                <span className={styles.selectionSummary} style={{ color: token.colorTextSecondary }}>
                  {selected.size > 0
                    ? t(
                        'quota.storage.selectedSummary',
                        { count: selected.size, size: formatBytes(selectedBytes, locale) },
                        ru
                          ? `Выбрано: ${selected.size} · ${formatBytes(selectedBytes, locale)}`
                          : `${selected.size} selected · ${formatBytes(selectedBytes, locale)}`,
                      )
                    : t(
                        'quota.storage.selectPrompt',
                        undefined,
                        ru ? 'Выберите префиксы для удаления' : 'Select prefixes to delete',
                      )}
                </span>
                <UIButton
                  danger
                  variant="primary"
                  size="small"
                  className={styles.actionButton}
                  disabled={selected.size === 0 || deleteMutation.isLoading}
                  loading={deleteMutation.isLoading}
                  onClick={handleConfirmDelete}
                >
                  {t('quota.storage.deleteSelected', undefined, ru ? 'Удалить выбранные' : 'Delete selected')}
                </UIButton>
              </div>
            )}
          </>
        )}
      </div>
    </UIDrawer>
  );
}
