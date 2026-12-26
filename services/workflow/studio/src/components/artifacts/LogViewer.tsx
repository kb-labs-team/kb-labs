import { useMemo, useState } from 'react'
import { UIButton, UICopyButton, UIEmptyState, UIInput } from '@kb-labs/sdk/studio'
import { useWorkflowStudioI18n } from '../../i18n/messages'
import styles from './artifacts.module.css'

export function LogViewer({ data }: { data: unknown }) {
  const { t } = useWorkflowStudioI18n()
  const [search, setSearch] = useState('')
  const [wrapLines, setWrapLines] = useState(false)

  const fullText = useMemo(() => {
    if (typeof data === 'string') {return data}
    if (data == null) {return ''}
    try {
      return JSON.stringify(data, null, 2) ?? ''
    } catch {
      return String(data)
    }
  }, [data])

  const filteredText = useMemo(() => {
    if (!search.trim()) {return fullText}
    const needle = search.trim().toLowerCase()
    return fullText
      .split('\n')
      .filter((line) => line.toLowerCase().includes(needle))
      .join('\n')
  }, [fullText, search])

  if (!fullText) {
    return (
      <UIEmptyState
        title={t('workflow.logViewer.emptyTitle', undefined, 'No log output')}
        description={t('workflow.logViewer.emptyDescription', undefined, 'This artifact did not record any log lines.')}
      />
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <UIInput
          size="small"
          allowClear
          value={search}
          onChange={(val: string) => setSearch(val)}
          placeholder={t('workflow.logViewer.searchPlaceholder', undefined, 'Filter log lines…')}
          style={{ flex: '1 1 180px', maxWidth: 280 }}
        />
        <UIButton size="small" variant="text" onClick={() => setWrapLines((v) => !v)}>
          {wrapLines
            ? t('workflow.logViewer.unwrap', undefined, 'No wrap')
            : t('workflow.logViewer.wrap', undefined, 'Wrap lines')}
        </UIButton>
        <UICopyButton value={filteredText} disabled={!filteredText} size="small" />
      </div>
      {filteredText ? (
        <pre
          className={styles.logPre}
          style={{ whiteSpace: wrapLines ? 'pre-wrap' : 'pre', overflowX: 'auto' }}
        >
          {filteredText}
        </pre>
      ) : (
        <UIEmptyState
          description={t('workflow.logViewer.noMatches', { query: search }, 'No lines match “{query}”.')}
        />
      )}
    </div>
  )
}
