import React, { useEffect, useRef, useState } from 'react';
import { UIButton, UIDropdown, UIIcon, UIInput, UITypographyText, useData, useMutateData, usePluginI18n, useUIMessage, useUITheme } from '@kb-labs/sdk/studio';
import type { AgentSessionInfo } from '../../contracts/index.js';
import { filterChats } from '../chat-workspace';

type Chat = AgentSessionInfo & { pinned?: boolean; archived?: boolean; unread?: boolean; runStatus?: string };

export function ChatList({ selected, settingsSelected, onSelect, onNew, onSettings }: {
  selected: string | null;
  settingsSelected: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onSettings: () => void;
}) {
  const { token } = useUITheme();
  const { t } = usePluginI18n('@kb-labs/agents');
  const [hovered, setHovered] = useState<string | null>(null);
  const [messageApi, holder] = useUIMessage();
  const [search, setSearch] = useState('');
  const [archived, setArchived] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState('');
  const markingRead = useRef<string | null>(null);
  const { data, isLoading, isError, refetch } = useData<{ sessions: Chat[] }>(
    '/v1/plugins/agents/sessions?limit=1000', { pollingMs: 15000 });
  const organize = useMutateData<{ id: string; changes: { name?: string; pinned?: boolean; archived?: boolean } }, { session: Chat }>(
    input => `/v1/plugins/agents/sessions/${input.id}/organization`, {
      method: 'PATCH', mapBody: input => input.changes,
    });
  const read = useMutateData<{ id: string }, { session: Chat }>(input => `/v1/plugins/agents/sessions/${input.id}/read`, 'POST');

  const change = async (id: string, changes: { name?: string; pinned?: boolean; archived?: boolean }) => {
    try {
      await organize.mutateAsync({ id, changes });
      setRenaming(null);
      if (changes.archived && selected === id) { onNew(); }
      await refetch();
    } catch (error) { messageApi.error(error instanceof Error ? error.message : t('chatList.updateError', undefined, 'Could not update chat')); }
  };
  useEffect(() => {
    const chat = data?.sessions.find(item => item.id === selected);
    if (!chat?.unread) { markingRead.current = null; return; }
    if (markingRead.current === chat.id) { return; }
    markingRead.current = chat.id;
    void read.mutateAsync({ id: chat.id }).then(() => refetch()).catch(() => {
      markingRead.current = null;
      messageApi.error(t('chatList.markReadError', undefined, 'Could not mark chat as read'));
    });
  }, [selected, data, read.mutateAsync, refetch, messageApi]);

  const select = (chat: Chat) => { onSelect(chat.id); };
  const chats = filterChats(data?.sessions ?? [], search, archived);
  const groups = archived ? [{ name: t('chatList.groupArchived', undefined, 'Archived'), chats }] : [
    { name: t('chatList.groupPinned', undefined, 'Pinned'), chats: chats.filter(chat => chat.pinned) },
    { name: t('chatList.groupRecent', undefined, 'Recent'), chats: chats.filter(chat => !chat.pinned) },
  ];
  const navButton: React.CSSProperties = {
    display: 'flex', justifyContent: 'flex-start', alignItems: 'center', gap: 8,
    width: '100%', height: 32, padding: '0 8px', borderRadius: 6, fontSize: 13,
    fontWeight: 500, color: token.colorText,
  };
  return (
    <nav aria-label={t('chatList.ariaLabel', undefined, 'Agent chats')} style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0, boxSizing: 'border-box', padding: 8 }}>
      {holder}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingBottom: 12 }}>
        <UIButton style={navButton} variant="text" icon={<UIIcon name="PlusOutlined" />} onClick={onNew}>{t('chatList.newChat', undefined, 'New chat')}</UIButton>
        <UIInput placeholder={t('chatList.searchPlaceholder', undefined, 'Search chats')} aria-label={t('chatList.searchPlaceholder', undefined, 'Search chats')} value={search} onChange={setSearch}
          prefix={<UIIcon name="SearchOutlined" style={{ color: token.colorTextTertiary }} />} allowClear />
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', scrollbarWidth: 'thin' }}>
      {isLoading && <UITypographyText type="secondary">{t('chatList.loading', undefined, 'Loading chats…')}</UITypographyText>}
      {isError && <UIButton onClick={() => void refetch()}>{t('chatList.retry', undefined, 'Retry chats')}</UIButton>}
      {!isLoading && !isError && !chats.length && <UITypographyText type="secondary">{t('chatList.empty', undefined, 'No chats found')}</UITypographyText>}
      {groups.filter(group => group.chats.length > 0).map((group, groupIndex) => <section key={group.name} style={{ marginTop: groupIndex ? 12 : 0 }} aria-label={group.name}>
        <div style={{ padding: '4px 8px', color: token.colorTextTertiary, fontSize: 12, fontWeight: 500, lineHeight: '20px' }}>{group.name}</div>
        {group.chats.map(chat => {
        const label = chat.name || chat.task || t('chatList.untitled', undefined, 'Untitled');
        const statusLabel = chat.runStatus ? t(`chatList.status.${chat.runStatus}`, undefined, chat.runStatus) : '';
        return (
          <div key={chat.id} onMouseEnter={() => setHovered(chat.id)} onMouseLeave={() => setHovered(null)}
            style={{ display: 'flex', alignItems: 'center', minWidth: 0, minHeight: 32, height: renaming === chat.id ? 'auto' : 32, paddingRight: 2, borderRadius: 6,
              background: !settingsSelected && selected === chat.id ? token.colorFillSecondary : hovered === chat.id ? token.colorFillTertiary : 'transparent' }}>
            {renaming === chat.id ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: 4, width: '100%', minWidth: 0 }}>
                <UIInput aria-label={t('chatList.chatNameAria', undefined, 'Chat name')} value={name} onChange={setName} />
                <UIButton size="small" aria-label={t('chatList.saveNameAria', undefined, 'Save name')} disabled={!name.trim()} onClick={() => void change(chat.id, { name: name.trim() })}>{t('common.save', undefined, 'Save')}</UIButton>
                <UIButton size="small" variant="text" onClick={() => setRenaming(null)}>{t('common.cancel', undefined, 'Cancel')}</UIButton>
              </div>
            ) : (
              <>
                <UIButton variant="text" aria-label={label} aria-current={!settingsSelected && selected === chat.id ? 'page' : undefined}
                  style={{ display: 'flex', justifyContent: 'flex-start', flex: '1 1 0', minWidth: 0, height: 32,
                    padding: '0 4px 0 8px', textAlign: 'left', overflow: 'hidden', fontSize: 13,
                    color: !settingsSelected && selected === chat.id ? token.colorText : token.colorTextSecondary,
                    fontWeight: !settingsSelected && selected === chat.id ? 500 : 400 }}
                  onClick={() => select(chat)}><span title={label} style={{ display: 'block', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span></UIButton>
                {chat.unread && selected !== chat.id && <span title={t('chatList.unread', undefined, 'Unread')} style={{ flexShrink: 0, fontSize: 10, color: token.colorTextTertiary }}>{t('chatList.unread', undefined, 'Unread')}</span>}
                {chat.runStatus && <span title={statusLabel} aria-label={statusLabel} role="status" style={{ flex: '0 0 6px', height: 6, margin: '0 3px', borderRadius: '50%',
                  background: chat.runStatus === 'running' ? token.colorPrimary : chat.runStatus === 'failed' ? token.colorError : token.colorTextTertiary }} />}
                <UIDropdown trigger={['click']} menu={{ items: [
                  { key: 'pin', icon: <UIIcon name="StarOutlined" />, label: chat.pinned ? t('chatList.unpin', undefined, 'Unpin chat') : t('chatList.pin', undefined, 'Pin chat'), onClick: () => void change(chat.id, { pinned: !chat.pinned }) },
                  { key: 'rename', icon: <UIIcon name="EditOutlined" />, label: t('chatList.rename', undefined, 'Rename chat'), onClick: () => { setRenaming(chat.id); setName(label); } },
                  { key: 'archive', icon: <UIIcon name="FolderOutlined" />, label: chat.archived ? t('chatList.restore', undefined, 'Restore chat') : t('chatList.archive', undefined, 'Archive chat'), onClick: () => void change(chat.id, { archived: !chat.archived }) },
                ] }}>
                  <UIButton variant="text" aria-label={t('chatList.actionsAria', { label }, `Chat actions for ${label}`)} icon={<UIIcon name="MoreOutlined" />}
                    style={{ flex: '0 0 26px', width: 26, height: 26, padding: 0, borderRadius: 5, color: token.colorTextTertiary }} />
                </UIDropdown>
              </>
            )}
          </div>
        );
      })}</section>)}
      </div>
      <div style={{ paddingTop: 8, marginTop: 8, borderTop: `1px solid ${token.colorBorderSecondary}` }}>
        <UIButton style={navButton} variant="text" icon={<UIIcon name="FolderOutlined" />} onClick={() => setArchived(value => !value)}>
          {archived ? t('chatList.activeChats', undefined, 'Active chats') : t('chatList.archivedChats', undefined, 'Archived chats')}
        </UIButton>
        <UIButton style={{ ...navButton, background: settingsSelected ? token.colorFillSecondary : undefined }}
          aria-current={settingsSelected ? 'page' : undefined} variant="text" icon={<UIIcon name="SettingOutlined" />} onClick={onSettings}>{t('chatList.settings', undefined, 'Agent settings')}</UIButton>
      </div>
    </nav>
  );
}
