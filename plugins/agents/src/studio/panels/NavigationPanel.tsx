import React from 'react';
import { type StudioPanelProps } from '@kb-labs/sdk/studio';
import { ChatList } from '../components/ChatList';

const CORE_INSPECTOR_TABS = new Set(['changes', 'plan', 'runs', 'context']);

export default function NavigationPanel({ projectId, destinations, search, navigate }: StudioPanelProps) {
  const destination = destinations.find(item => item.queryKeys?.includes('session'));
  if (!projectId || !destination) { return null; }
  const params = new URLSearchParams(search);
  const sessionId = params.get('session');
  const inspector = params.get('inspector');
  const preservedInspector = inspector && CORE_INSPECTOR_TABS.has(inspector) ? inspector : null;
  return <ChatList selected={sessionId} settingsSelected={params.get('view') === 'settings'}
    onSelect={id => navigate(destination.id, {
      session: id,
      ...(preservedInspector ? { inspector: preservedInspector } : {}),
    })}
    onNew={() => navigate(destination.id)} onSettings={() => navigate(destination.id, { ...(sessionId ? { session: sessionId } : {}), view: 'settings' })} />;
}
