export interface DependentTriggerSummary {
  subscriptionId: string;
  name: string;
  event: string;
  enabled: boolean;
  workflowRef?: string;
  status?: string;
}

export interface DependentTriggersResult {
  triggers: DependentTriggerSummary[];
  count: number;
  hasEvents: boolean;
}

const EMPTY_RESULT: DependentTriggersResult = {
  triggers: [],
  count: 0,
  hasEvents: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeTriggerItem(raw: unknown): DependentTriggerSummary | null {
  if (!isRecord(raw)) {
    return null;
  }
  const subscriptionId =
    typeof raw.subscriptionId === 'string' && raw.subscriptionId.trim()
      ? raw.subscriptionId.trim()
      : typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : '';
  const event = typeof raw.event === 'string' ? raw.event.trim() : '';
  const workflowRef = typeof raw.workflowRef === 'string' ? raw.workflowRef.trim() : undefined;
  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : workflowRef || subscriptionId || event;
  if (!name && !subscriptionId) {
    return null;
  }
  return {
    subscriptionId: subscriptionId || name,
    name: name || subscriptionId,
    event,
    enabled: raw.enabled !== false,
    ...(workflowRef ? { workflowRef } : {}),
    ...(typeof raw.status === 'string' ? { status: raw.status } : {}),
  };
}

export function normalizeDependentTriggersResponse(raw: unknown): DependentTriggersResult {
  const container = isRecord(raw) && isRecord(raw.data) ? raw.data : raw;
  const list = Array.isArray(container)
    ? container
    : isRecord(container) && Array.isArray(container.triggers)
      ? container.triggers
      : [];
  const triggers = list
    .map(normalizeTriggerItem)
    .filter((item): item is DependentTriggerSummary => item !== null);
  const explicitCount =
    isRecord(container) && typeof container.count === 'number' && Number.isFinite(container.count)
      ? container.count
      : triggers.length;
  const hasEvents =
    isRecord(container) && typeof container.hasEvents === 'boolean'
      ? container.hasEvents
      : isRecord(container) && Array.isArray(container.events) && container.events.length > 0
        ? true
        : triggers.length > 0;
  return {
    triggers,
    count: Math.max(explicitCount, triggers.length),
    hasEvents,
  };
}

/**
 * Fetches triggers depending on a plugin's domain events.
 * Gracefully returns an empty result on 404 or network errors so older hosts
 * never block plugin settings or disable/uninstall flows.
 */
export async function fetchDependentTriggers(
  projectId: string,
  pluginId: string,
  signal?: AbortSignal,
): Promise<DependentTriggersResult> {
  if (!projectId || !pluginId) {
    return EMPTY_RESULT;
  }
  try {
    const res = await fetch(
      `/api/v1/projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(pluginId)}/dependent-triggers`,
      {
        method: 'GET',
        credentials: 'include',
        ...(signal ? { signal } : {}),
      },
    );
    if (!res.ok) {
      return EMPTY_RESULT;
    }
    const payload: unknown = await res.json();
    return normalizeDependentTriggersResponse(payload);
  } catch {
    return EMPTY_RESULT;
  }
}

export function manifestDeclaresEvents(manifest: unknown): boolean {
  if (!isRecord(manifest) || !isRecord(manifest.exports)) {
    return false;
  }
  const events = manifest.exports.events;
  return Array.isArray(events) && events.length > 0;
}
