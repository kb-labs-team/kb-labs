import type { TranslateFn, StudioLocale } from '../i18n/messages';

export interface EventCatalogSampleVariant {
  id: string;
  label: string;
  payload: Record<string, unknown>;
}

export interface EventCatalogSchemaProperty {
  type?: string | string[];
  description?: string;
  title?: string;
  enum?: unknown[];
}

export interface EventCatalogSchema {
  type?: string;
  required?: string[];
  properties?: Record<string, EventCatalogSchemaProperty>;
}

export interface EventCatalogEntry {
  source: string;
  producerIdentity?: string;
  pluginId?: string;
  event: string;
  version?: string | number;
  fingerprint?: string;
  title?: string;
  description?: string;
  primary?: boolean;
  tier?: 'primary' | 'detailed' | 'secondary';
  schema?: EventCatalogSchema;
  sample?: Record<string, unknown>;
  sampleVariants?: EventCatalogSampleVariant[];
}

export interface TriggerSchemaDiffField {
  field: string;
  change: 'added' | 'removed' | 'changed';
  previousType?: string;
  nextType?: string;
  detail?: string;
}

export interface TriggerSchemaDiff {
  previousFingerprint?: string;
  nextFingerprint?: string;
  previousVersion?: string | number;
  nextVersion?: string | number;
  fields: TriggerSchemaDiffField[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeSampleVariants(raw: unknown): EventCatalogSampleVariant[] {
  if (Array.isArray(raw)) {
    const out: EventCatalogSampleVariant[] = [];
    raw.forEach((item, index) => {
      if (!isRecord(item)) {
        return;
      }
      const payloadCandidate = isRecord(item.payload)
        ? item.payload
        : isRecord(item.data)
          ? item.data
          : undefined;
      if (!payloadCandidate) {
        return;
      }
      const id =
        typeof item.id === 'string' && item.id.trim()
          ? item.id.trim()
          : typeof item.name === 'string' && item.name.trim()
            ? item.name.trim()
            : `variant-${index + 1}`;
      const label =
        typeof item.label === 'string' && item.label.trim()
          ? item.label.trim()
          : typeof item.name === 'string' && item.name.trim()
            ? item.name.trim()
            : id;
      out.push({ id, label, payload: payloadCandidate });
    });
    return out;
  }
  if (isRecord(raw)) {
    const out: EventCatalogSampleVariant[] = [];
    for (const [key, value] of Object.entries(raw)) {
      if (isRecord(value)) {
        const nested = isRecord(value.payload)
          ? value.payload
          : isRecord(value.data)
            ? value.data
            : value;
        const label =
          typeof value.label === 'string' && value.label.trim()
            ? value.label.trim()
            : typeof value.labelKey === 'string' && value.labelKey.trim()
              ? value.labelKey.trim()
              : key;
        out.push({ id: key, label, payload: nested });
      }
    }
    return out;
  }
  return [];
}

function normalizeSchema(raw: unknown): EventCatalogSchema | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const properties: Record<string, EventCatalogSchemaProperty> = {};
  if (isRecord(raw.properties)) {
    for (const [key, prop] of Object.entries(raw.properties)) {
      if (!isRecord(prop)) {
        continue;
      }
      const entry: EventCatalogSchemaProperty = {};
      if (typeof prop.type === 'string' || Array.isArray(prop.type)) {
        entry.type = prop.type as string | string[];
      }
      if (typeof prop.description === 'string') {
        entry.description = prop.description;
      }
      if (typeof prop.title === 'string') {
        entry.title = prop.title;
      }
      if (Array.isArray(prop.enum)) {
        entry.enum = prop.enum;
      }
      properties[key] = entry;
    }
  }
  const required = Array.isArray(raw.required)
    ? raw.required.filter((item): item is string => typeof item === 'string')
    : undefined;
  return {
    ...(typeof raw.type === 'string' ? { type: raw.type } : {}),
    ...(required ? { required } : {}),
    ...(Object.keys(properties).length > 0 ? { properties } : {}),
  };
}

export function normalizeEventCatalogResponse(raw: unknown): EventCatalogEntry[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.events)
      ? raw.events
      : isRecord(raw) && Array.isArray(raw.entries)
        ? raw.entries
        : isRecord(raw) && Array.isArray(raw.items)
          ? raw.items
          : [];

  const out: EventCatalogEntry[] = [];
  for (const item of list) {
    if (!isRecord(item)) {
      continue;
    }
    const eventName =
      typeof item.event === 'string' && item.event.trim()
        ? item.event.trim()
        : typeof item.type === 'string' && item.type.trim()
          ? item.type.trim()
          : '';
    if (!eventName) {
      continue;
    }
    const pluginId =
      typeof item.pluginId === 'string' && item.pluginId.trim()
        ? item.pluginId.trim()
        : typeof item.producerIdentity === 'string' && item.producerIdentity.trim()
          ? item.producerIdentity.trim()
          : typeof item.producer === 'string' && item.producer.trim()
            ? item.producer.trim()
            : undefined;
    const source =
      typeof item.source === 'string' && item.source.trim()
        ? item.source.trim()
        : pluginId
          ? `plugin:${pluginId}`
          : eventName.split('.')[0] || 'internal';
    const rawTier =
      item.tier === 'primary' || item.tier === 'detailed' || item.tier === 'secondary'
        ? item.tier
        : item.granularity === 'primary'
          ? 'primary'
          : item.granularity === 'detail' || item.granularity === 'detailed'
            ? 'detailed'
            : undefined;
    const isPrimary =
      typeof item.primary === 'boolean'
        ? item.primary
        : rawTier === 'primary'
          ? true
          : rawTier === 'detailed' || rawTier === 'secondary'
            ? false
            : true;
    const schema = normalizeSchema(item.schema);
    const sample = isRecord(item.sample) ? item.sample : undefined;
    const sampleVariants = normalizeSampleVariants(item.sampleVariants);
    out.push({
      source,
      ...(typeof item.producerIdentity === 'string' ? { producerIdentity: item.producerIdentity } : {}),
      ...(pluginId ? { pluginId } : {}),
      event: eventName,
      ...(typeof item.version === 'string' || typeof item.version === 'number' ? { version: item.version } : {}),
      ...(typeof item.fingerprint === 'string'
        ? { fingerprint: item.fingerprint }
        : typeof item.schemaDigest === 'string'
          ? { fingerprint: item.schemaDigest }
          : {}),
      ...(typeof item.title === 'string' ? { title: item.title } : {}),
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      primary: isPrimary,
      tier: rawTier ?? (isPrimary ? 'primary' : 'detailed'),
      ...(schema ? { schema } : {}),
      ...(sample ? { sample } : {}),
      ...(sampleVariants.length > 0 ? { sampleVariants } : {}),
    });
  }
  return out;
}

export function groupCatalogEvents(entries: readonly EventCatalogEntry[]): {
  primary: EventCatalogEntry[];
  detailed: EventCatalogEntry[];
} {
  const primary: EventCatalogEntry[] = [];
  const detailed: EventCatalogEntry[] = [];
  for (const entry of entries) {
    if (entry.primary === false || entry.tier === 'detailed' || entry.tier === 'secondary') {
      detailed.push(entry);
    } else {
      primary.push(entry);
    }
  }
  return { primary, detailed };
}

export function pluginSourceLabel(source: string): string {
  const raw = source.startsWith('plugin:') ? source.slice('plugin:'.length) : source;
  const short = raw.replace(/^@[^/]+\//, '').replace(/[-_.]+/g, ' ').trim();
  if (!short) {
    return source;
  }
  return short
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

const KNOWN_FIELD_LABELS_EN: Record<string, string> = {
  version: 'Version',
  channel: 'Channel',
  package: 'Package',
  packageId: 'Package',
  commitSha: 'Commit SHA',
  head_sha: 'Commit SHA',
  sha: 'SHA',
  trainId: 'Train ID',
  receiptId: 'Receipt ID',
  entityId: 'Entity ID',
  repository: 'Repository',
  branch: 'Branch',
  head_branch: 'Branch',
  app: 'App',
  revision: 'Revision',
  issueId: 'Issue ID',
  id: 'ID',
  title: 'Title',
  eventId: 'Event ID',
  source: 'Source',
  level: 'Level',
  health: 'Health',
  conclusion: 'Conclusion',
  prNumber: 'PR number',
  schedule: 'Schedule',
};

const KNOWN_FIELD_LABELS_RU: Record<string, string> = {
  version: 'Версия',
  channel: 'Канал',
  package: 'Пакет',
  packageId: 'Пакет',
  commitSha: 'Commit SHA',
  head_sha: 'Commit SHA',
  sha: 'SHA',
  trainId: 'Поезд релиза',
  receiptId: 'Receipt ID',
  entityId: 'Объект',
  repository: 'Репозиторий',
  branch: 'Ветка',
  head_branch: 'Ветка',
  app: 'Приложение',
  revision: 'Ревизия',
  issueId: 'Задача',
  id: 'ID',
  title: 'Заголовок',
  eventId: 'ID события',
  source: 'Источник',
  level: 'Уровень',
  health: 'Состояние',
  conclusion: 'Результат',
  prNumber: 'Номер PR',
  schedule: 'Расписание',
};

const KNOWN_DOMAIN_LABELS_EN: Record<string, string> = {
  release: 'Release',
  marketplace: 'Marketplace',
  ops: 'Operations',
  workflow: 'Workflow',
  metering: 'Budget',
  github: 'GitHub',
  argocd: 'ArgoCD',
  sentry: 'Sentry',
};

const KNOWN_DOMAIN_LABELS_RU: Record<string, string> = {
  release: 'Релиз',
  marketplace: 'Маркетплейс',
  ops: 'Операции',
  workflow: 'Сценарий',
  metering: 'Бюджет',
  github: 'GitHub',
  argocd: 'ArgoCD',
  sentry: 'Sentry',
};

const PREFERRED_AUTO_MAP_FIELDS = [
  'version',
  'channel',
  'package',
  'packageId',
  'commitSha',
  'trainId',
  'receiptId',
  'entityId',
  'repository',
  'branch',
  'app',
  'revision',
  'title',
] as const;

export function humanizeFieldName(field: string, locale: StudioLocale): string {
  const dict = locale === 'ru' ? KNOWN_FIELD_LABELS_RU : KNOWN_FIELD_LABELS_EN;
  const direct = dict[field];
  if (direct) {
    return direct;
  }
  const spaced = field
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .trim();
  if (!spaced) {
    return field;
  }
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function eventDomainLabel(
  eventName: string,
  source: string,
  locale: StudioLocale,
  catalogTitle?: string,
): string {
  const dict = locale === 'ru' ? KNOWN_DOMAIN_LABELS_RU : KNOWN_DOMAIN_LABELS_EN;
  const prefix = eventName.split('.')[0]?.toLowerCase() ?? '';
  if (prefix && dict[prefix]) {
    return dict[prefix]!;
  }
  if (dict[source.toLowerCase()]) {
    return dict[source.toLowerCase()]!;
  }
  if (source.startsWith('plugin:')) {
    return pluginSourceLabel(source);
  }
  if (catalogTitle && catalogTitle.trim()) {
    const first = catalogTitle.split(/[·—–-]/)[0]?.trim();
    if (first && first.length <= 20) {
      return first;
    }
  }
  return prefix ? prefix.charAt(0).toUpperCase() + prefix.slice(1) : source;
}

export function buildAutoInputMapFromSchema(schema?: EventCatalogSchema): Record<string, string> {
  const props = schema?.properties;
  if (!props) {
    return {};
  }
  const keys = Object.keys(props);
  if (keys.length === 0) {
    return {};
  }
  const requiredSet = new Set(schema.required ?? []);
  const ordered = [
    ...PREFERRED_AUTO_MAP_FIELDS.filter((key) => key in props),
    ...keys.filter((key) => requiredSet.has(key) && !(PREFERRED_AUTO_MAP_FIELDS as readonly string[]).includes(key)),
    ...keys.filter((key) => !requiredSet.has(key) && !(PREFERRED_AUTO_MAP_FIELDS as readonly string[]).includes(key)),
  ];
  const map: Record<string, string> = {};
  for (const field of ordered) {
    map[field] = `{{event.data.${field}}}`;
  }
  return map;
}

export function formatInputPillLabel(
  key: string,
  expression: string,
  eventName: string,
  source: string,
  locale: StudioLocale,
  catalogTitle?: string,
): string {
  const dataMatch = /\{\{\s*event\.data\.([a-zA-Z0-9_.-]+)\s*\}\}/.exec(expression);
  const rawField = dataMatch?.[1]?.split('.').pop() ?? key;
  const fieldLabel = humanizeFieldName(rawField, locale);
  if (expression.includes('event.id')) {
    return locale === 'ru' ? 'Событие · ID события' : 'Event · Event ID';
  }
  if (expression.includes('event.source')) {
    return locale === 'ru' ? 'Событие · Источник' : 'Event · Source';
  }
  const domain = eventDomainLabel(eventName, source, locale, catalogTitle);
  return `${domain} · ${fieldLabel}`;
}

export function computeAutoMapSummary(
  inputMap: Record<string, string>,
  schema?: EventCatalogSchema,
): { mappedCount: number; totalCount: number; missingRequired: string[] } {
  const required = schema?.required ?? [];
  const schemaKeys = Object.keys(schema?.properties ?? {});
  const mappedKeys = Object.keys(inputMap).filter((key) => Boolean(inputMap[key]?.trim()));
  const missingRequired = required.filter((field) => !inputMap[field]?.trim());
  const totalCount = schemaKeys.length > 0 ? Math.max(schemaKeys.length, mappedKeys.length) : mappedKeys.length;
  return {
    mappedCount: mappedKeys.length,
    totalCount,
    missingRequired,
  };
}

export function extractPluginIdFromSource(source: string): string | null {
  if (!source.startsWith('plugin:')) {
    return null;
  }
  const id = source.slice('plugin:'.length).trim();
  return id || null;
}

export function marketplacePluginUrl(pluginId: string): string {
  const cleaned = pluginId.trim();
  if (cleaned.startsWith('@') && cleaned.includes('/')) {
    return `/marketplace/package/${cleaned}`;
  }
  return `/marketplace/package/${encodeURIComponent(cleaned)}`;
}

export function normalizeSchemaDiff(raw: unknown): TriggerSchemaDiff | null {
  if (!isRecord(raw)) {
    return null;
  }
  const fields: TriggerSchemaDiffField[] = [];
  if (Array.isArray(raw.fields)) {
    for (const item of raw.fields) {
      if (!isRecord(item) || typeof item.field !== 'string') {
        continue;
      }
      const change =
        item.change === 'added' || item.change === 'removed' || item.change === 'changed'
          ? item.change
          : 'changed';
      fields.push({
        field: item.field,
        change,
        ...(typeof item.previousType === 'string' ? { previousType: item.previousType } : {}),
        ...(typeof item.nextType === 'string' ? { nextType: item.nextType } : {}),
        ...(typeof item.detail === 'string' ? { detail: item.detail } : {}),
      });
    }
  } else {
    const pushList = (list: unknown, change: 'added' | 'removed' | 'changed') => {
      if (!Array.isArray(list)) {
        return;
      }
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) {
          fields.push({ field: item.trim(), change });
        } else if (isRecord(item) && typeof item.field === 'string') {
          fields.push({
            field: item.field,
            change,
            ...(typeof item.previousType === 'string' ? { previousType: item.previousType } : {}),
            ...(typeof item.nextType === 'string' ? { nextType: item.nextType } : {}),
            ...(typeof item.detail === 'string' ? { detail: item.detail } : {}),
          });
        } else if (isRecord(item) && typeof item.path === 'string') {
          const prevStr = item.from === undefined ? undefined : String(item.from);
          const nextStr = item.to === undefined ? undefined : String(item.to);
          fields.push({
            field: item.path,
            change,
            ...(prevStr ? { previousType: prevStr } : {}),
            ...(nextStr ? { nextType: nextStr } : {}),
            ...(item.breaking === true ? { detail: 'breaking' } : {}),
          });
        }
      }
    };
    pushList(raw.added, 'added');
    pushList(raw.removed, 'removed');
    pushList(raw.changed, 'changed');
  }
  return {
    ...(typeof raw.previousFingerprint === 'string' ? { previousFingerprint: raw.previousFingerprint } : {}),
    ...(typeof raw.nextFingerprint === 'string' ? { nextFingerprint: raw.nextFingerprint } : {}),
    ...(typeof raw.previousVersion === 'string' || typeof raw.previousVersion === 'number'
      ? { previousVersion: raw.previousVersion }
      : {}),
    ...(typeof raw.nextVersion === 'string' || typeof raw.nextVersion === 'number'
      ? { nextVersion: raw.nextVersion }
      : {}),
    fields,
  };
}

export function formatDeliveryPlainReason(
  statusInput: string,
  rawReason: string | undefined,
  t: TranslateFn,
): { variant: 'success' | 'warning' | 'error' | 'info' | 'default'; label: string; reason: string } {
  const status = statusInput.toLowerCase();
  const reason = (rawReason ?? '').toLowerCase();

  if (reason.includes('causation_cycle') || reason.includes('loop') || reason.includes('causation')) {
    return {
      variant: 'warning',
      label: t('workflow.triggers.delivery.label.stopped', undefined, 'Stopped'),
      reason: t(
        'workflow.triggers.delivery.reason.causationCycle',
        undefined,
        'Stopped automatically to prevent a trigger loop.',
      ),
    };
  }
  if (reason.includes('concurrency_skip') || reason.includes('concurrency: skip') || reason.includes('concurrency_limit')) {
    return {
      variant: 'default',
      label: t('workflow.triggers.delivery.label.skipped', undefined, 'Skipped'),
      reason: t(
        'workflow.triggers.delivery.reason.concurrencySkip',
        undefined,
        'Skipped because another run for this group is already in progress.',
      ),
    };
  }
  if (reason.includes('source_unavailable')) {
    return {
      variant: 'error',
      label: t('workflow.triggers.delivery.label.unavailable', undefined, 'Source unavailable'),
      reason: t(
        'workflow.triggers.delivery.reason.sourceUnavailable',
        undefined,
        'Event source plugin is unavailable or uninstalled.',
      ),
    };
  }
  if (reason.includes('missed_while_paused')) {
    return {
      variant: 'default',
      label: t('workflow.triggers.delivery.label.skipped', undefined, 'Skipped'),
      reason: t(
        'workflow.triggers.delivery.reason.missedWhilePaused',
        undefined,
        'Missed while this trigger was paused. Replay if still needed.',
      ),
    };
  }
  if (reason.includes('admission_paused') || reason.includes('finops') || reason.includes('budget')) {
    return {
      variant: 'warning',
      label: t('workflow.triggers.delivery.label.pausedByBudget', undefined, 'Paused by budget'),
      reason: t(
        'workflow.triggers.delivery.reason.admissionPaused',
        undefined,
        'Held while paused by budget guard.',
      ),
    };
  }
  if (reason.includes('paused') || reason.includes('disabled')) {
    return {
      variant: 'default',
      label: t('workflow.triggers.delivery.label.skipped', undefined, 'Skipped'),
      reason: t('workflow.triggers.delivery.reason.paused', undefined, 'Skipped while the trigger was paused.'),
    };
  }
  if (reason.includes('cooldown') || reason.includes('rate')) {
    return {
      variant: 'default',
      label: t('workflow.triggers.delivery.label.skipped', undefined, 'Skipped'),
      reason: t(
        'workflow.triggers.delivery.reason.cooldown',
        undefined,
        'Skipped during the cooldown window to avoid duplicate runs.',
      ),
    };
  }
  if (reason.includes('filter') || reason.includes('mismatch')) {
    return {
      variant: 'default',
      label: t('workflow.triggers.delivery.label.filtered', undefined, 'Filtered'),
      reason: t('workflow.triggers.delivery.reason.filter', undefined, 'Event did not match the trigger filter.'),
    };
  }
  if (status === 'admitted' || status === 'delivered') {
    return {
      variant: 'success',
      label: t('workflow.triggers.delivery.label.delivered', undefined, 'Delivered'),
      reason: t('workflow.triggers.delivery.reason.delivered', undefined, 'Run queued successfully.'),
    };
  }
  if (status === 'suppressed') {
    return {
      variant: 'default',
      label: t('workflow.triggers.delivery.label.filtered', undefined, 'Filtered'),
      reason: t('workflow.triggers.delivery.reason.suppressed', undefined, 'Event was skipped by trigger rules.'),
    };
  }
  if (status === 'rejected') {
    return {
      variant: 'error',
      label: t('workflow.triggers.delivery.label.rejected', undefined, 'Rejected'),
      reason: t('workflow.triggers.delivery.reason.rejected', undefined, 'Security or payload validation failed.'),
    };
  }
  if (status === 'retry') {
    return {
      variant: 'warning',
      label: t('workflow.triggers.delivery.label.retrying', undefined, 'Retrying'),
      reason: t('workflow.triggers.delivery.reason.retry', undefined, 'An automatic retry is scheduled.'),
    };
  }
  if (status === 'dead_letter' || status === 'expired') {
    return {
      variant: 'error',
      label: t('workflow.triggers.delivery.label.failed', undefined, 'Failed'),
      reason: t(
        'workflow.triggers.delivery.reason.failed',
        undefined,
        'Could not start the workflow. You can replay it manually.',
      ),
    };
  }
  return {
    variant: 'info',
    label: t('workflow.triggers.delivery.label.queued', undefined, 'Queued'),
    reason: t('workflow.triggers.delivery.reason.queued', undefined, 'Waiting to run.'),
  };
}
