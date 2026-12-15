import React from 'react';
import { type StudioPanelProps } from '@kb-labs/sdk/studio';
import { ChatList } from '../components/ChatList';

export default function NavigationPanel({ projectId, destinations, search, navigate }: StudioPanelProps) {
  const destination = destinations.find(item => item.queryKeys?.includes('session'));
  if (!projectId || !destination) { return null; }
  const params = new URLSearchParams(search);
  const sessionId = params.get('session');
  return <ChatList selected={sessionId} settingsSelected={params.get('view') === 'settings'}
    onSelect={id => navigate(destination.id, { session: id })}
    onNew={() => navigate(destination.id)} onSettings={() => navigate(destination.id, { ...(sessionId ? { session: sessionId } : {}), view: 'settings' })} />;
}
