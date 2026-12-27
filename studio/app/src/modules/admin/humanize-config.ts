/**
 * @module @kb-labs/studio-app/modules/admin/humanize-config
 *
 * Human-friendly labels and numeric step inference for Studio configuration
 * screens (Platform Adapters & Plugin Settings). Never exposes raw camelCase
 * identifiers as primary UI headings.
 */

import enAdmin from '@/i18n/locales/en/admin.json';
import ruAdmin from '@/i18n/locales/ru/admin.json';

const FIELD_LABEL_OVERRIDES: Readonly<Record<string, string>> = {
  apiKey: 'API key',
  baseURL: 'Base URL',
  baseUrl: 'Base URL',
  baseDir: 'Base directory',
  botToken: 'Bot token',
  chatId: 'Chat ID',
  dbPath: 'Database path',
  retentionDays: 'Retention (days)',
  maxTokens: 'Max tokens',
  reasoningEffortSupported: 'Reasoning effort',
  timeout: 'Timeout (ms)',
  timeoutMs: 'Timeout (ms)',
  maxRetries: 'Max retries',
  maxConnections: 'Max connections',
  batchSize: 'Batch size',
  maxSize: 'Max size',
  flushInterval: 'Flush interval (ms)',
  autoStage: 'Auto-stage changes',
  protectedBranches: 'Protected branches',
  confirmBeforePush: 'Confirm before push',
  conventionalFormat: 'Conventional Commits',
  defaultBranch: 'Default branch',
  namespace: 'Key namespace',
  pretty: 'Pretty logs',
  streaming: 'Log streaming',
  level: 'Log level',
  temperature: 'Temperature',
  model: 'Model',
  enabled: 'Enabled',
  scopes: 'Scopes',
  maxFiles: 'Max files',
  maxDiffSize: 'Max diff size',
  collection: 'Collection',
  retention: 'Retention',
  services: 'Services',
  directory: 'Directory',
  filename: 'Filename',
  default: 'Default',
  url: 'URL',
  collectionName: 'Collection name',
  host: 'Host',
  port: 'Port',
  vectorSize: 'Vector size',
  distance: 'Distance metric',
  region: 'Region',
  bucket: 'Bucket',
  endpoint: 'Endpoint',
};

const FIELD_LABEL_OVERRIDES_RU: Readonly<Record<string, string>> = {
  apiKey: 'API-ключ',
  baseURL: 'Базовый URL',
  baseUrl: 'Базовый URL',
  baseDir: 'Каталог хранения',
  botToken: 'Токен бота',
  chatId: 'ID чата',
  dbPath: 'Путь к базе данных',
  retentionDays: 'Срок хранения (дни)',
  maxTokens: 'Макс. токенов',
  reasoningEffortSupported: 'Режим рассуждения',
  timeout: 'Таймаут (мс)',
  timeoutMs: 'Таймаут (мс)',
  maxRetries: 'Макс. повторов',
  maxConnections: 'Макс. соединений',
  batchSize: 'Размер пачки',
  maxSize: 'Макс. размер',
  flushInterval: 'Интервал сброса (мс)',
  autoStage: 'Автоматически добавлять в индекс',
  protectedBranches: 'Защищённые ветки',
  confirmBeforePush: 'Подтверждать перед push',
  conventionalFormat: 'Формат Conventional Commits',
  defaultBranch: 'Ветка по умолчанию',
  namespace: 'Префикс ключей',
  pretty: 'Форматированный вывод',
  streaming: 'Потоковые логи',
  level: 'Уровень логирования',
  temperature: 'Температура',
  model: 'Модель',
  enabled: 'Включено',
  scopes: 'Области (scopes)',
  maxFiles: 'Макс. файлов',
  maxDiffSize: 'Макс. размер diff',
  collection: 'Коллекция',
  retention: 'Срок хранения',
  services: 'Сервисы',
  directory: 'Каталог',
  filename: 'Имя файла',
  default: 'По умолчанию',
  url: 'URL',
  collectionName: 'Имя коллекции',
  host: 'Хост',
  port: 'Порт',
  vectorSize: 'Размер вектора',
  distance: 'Метрика расстояния',
  region: 'Регион',
  bucket: 'Бакет',
  endpoint: 'Эндпоинт',
};

const FIELD_DESC_OVERRIDES: Readonly<Record<string, { en: string; ru: string }>> = {
  baseURL: {
    en: 'Base HTTP endpoint of the provider server.',
    ru: 'Базовый HTTP-адрес сервера провайдера.',
  },
  baseUrl: {
    en: 'Base HTTP endpoint of the provider server.',
    ru: 'Базовый HTTP-адрес сервера провайдера.',
  },
  apiKey: {
    en: 'Environment variable reference used to authenticate requests.',
    ru: 'Ссылка на переменную окружения для аутентификации запросов.',
  },
  model: {
    en: 'Default model identifier used by platform workflows and plugins.',
    ru: 'Идентификатор модели по умолчанию для воркфлоу и плагинов платформы.',
  },
  timeout: {
    en: 'Maximum time to wait for a provider response before failing.',
    ru: 'Максимальное время ожидания ответа провайдера до ошибки.',
  },
  timeoutMs: {
    en: 'Maximum time to wait for a provider response before failing.',
    ru: 'Максимальное время ожидания ответа провайдера до ошибки.',
  },
  reasoningEffortSupported: {
    en: 'Enable adaptive reasoning effort when supported by the routed model.',
    ru: 'Включить адаптивный уровень рассуждений, если его поддерживает модель.',
  },
  level: {
    en: 'Minimum severity written to structured logs.',
    ru: 'Минимальный уровень событий, записываемых в структурированные логи.',
  },
  pretty: {
    en: 'Format logs in human-readable style for local development.',
    ru: 'Форматировать логи в читаемый вид для локальной разработки.',
  },
  streaming: {
    en: 'Live log streaming pipeline settings.',
    ru: 'Параметры потоковой передачи логов в реальном времени.',
  },
  dbPath: {
    en: 'File path used to store the local database.',
    ru: 'Путь к файлу локальной базы данных.',
  },
  retentionDays: {
    en: 'How many days historical records are kept before cleanup.',
    ru: 'Сколько дней хранить исторические записи до очистки.',
  },
  baseDir: {
    en: 'Directory where artifacts and uploaded files are persisted.',
    ru: 'Каталог, в котором сохраняются артефакты и файлы платформы.',
  },
  namespace: {
    en: 'Prefix isolating cache keys for this installation.',
    ru: 'Префикс, изолирующий ключи кэша этой установки.',
  },
  botToken: {
    en: 'Environment variable reference for the bot authentication token.',
    ru: 'Ссылка на переменную окружения с токеном бота.',
  },
  chatId: {
    en: 'Target channel or chat identifier for outgoing notifications.',
    ru: 'Идентификатор чата или канала для отправки уведомлений.',
  },
  enabled: {
    en: 'Enable or disable this capability for the current scope.',
    ru: 'Включить или отключить эту возможность для выбранной области.',
  },
  temperature: {
    en: 'Controls randomness in generated output (lower is more deterministic).',
    ru: 'Степень случайности генерации (ниже — стабильнее результат).',
  },
  maxTokens: {
    en: 'Upper limit on tokens generated per request.',
    ru: 'Максимальное количество токенов, генерируемых за один запрос.',
  },
  autoStage: {
    en: 'Automatically stage modified files before generating a commit plan.',
    ru: 'Автоматически добавлять изменённые файлы в индекс перед созданием плана коммита.',
  },
  protectedBranches: {
    en: 'Branches that require extra confirmation before pushing.',
    ru: 'Ветки, для отправки в которые требуется дополнительное подтверждение.',
  },
  confirmBeforePush: {
    en: 'Ask for explicit confirmation before pushing commits to remote.',
    ru: 'Запрашивать подтверждение перед отправкой коммитов в удалённый репозиторий.',
  },
  conventionalFormat: {
    en: 'Format commit messages according to the Conventional Commits spec.',
    ru: 'Форматировать сообщения коммитов по спецификации Conventional Commits.',
  },
  defaultBranch: {
    en: 'Default target branch for comparisons and commit workflows.',
    ru: 'Ветка по умолчанию для сравнений и сценариев коммитов.',
  },
  scopes: {
    en: 'Allowed commit scopes used to categorize changes.',
    ru: 'Допустимые области (scopes) для классификации изменений.',
  },
  maxFiles: {
    en: 'Maximum number of files included in a single analysis pass.',
    ru: 'Максимальное число файлов за один проход анализа.',
  },
  maxDiffSize: {
    en: 'Maximum diff size sent to the model per request.',
    ru: 'Максимальный размер diff, отправляемого модели за один запрос.',
  },
  directory: {
    en: 'Project-relative directory used to store plugin files and drafts.',
    ru: 'Относительный каталог проекта для хранения файлов и черновиков плагина.',
  },
  default: {
    en: 'Default value selected when no explicit scope is specified.',
    ru: 'Значение по умолчанию, если область явно не указана.',
  },
  url: {
    en: 'Service server URL (for example, http://localhost:6333).',
    ru: 'URL сервера сервиса (например, http://localhost:6333).',
  },
  collectionName: {
    en: 'Name of the collection used to store vectors.',
    ru: 'Название коллекции для хранения векторов.',
  },
  host: {
    en: 'Server hostname or IP address.',
    ru: 'Имя хоста или IP-адрес сервера.',
  },
  port: {
    en: 'TCP port used to connect to the server.',
    ru: 'TCP-порт для подключения к серверу.',
  },
  vectorSize: {
    en: 'Dimension count of stored embedding vectors.',
    ru: 'Размерность сохраняемых векторов эмбеддингов.',
  },
  distance: {
    en: 'Similarity metric used when comparing vectors.',
    ru: 'Метрика близости при сравнении векторов.',
  },
  region: {
    en: 'Cloud region identifier for the storage service.',
    ru: 'Регион облачного хранилища.',
  },
  bucket: {
    en: 'Target object storage bucket name.',
    ru: 'Имя бакета в объектном хранилище.',
  },
  endpoint: {
    en: 'Custom endpoint URL for the service.',
    ru: 'Пользовательский URL эндпоинта сервиса.',
  },
};

const CONFIG_PREFIX_LABELS: Readonly<Record<string, { en: string; ru: string }>> = {
  llm: { en: 'Language model', ru: 'Языковая модель' },
  logger: { en: 'Logging', ru: 'Логирование' },
  logRingBuffer: { en: 'Log buffer', ru: 'Буфер логов' },
  logPersistence: { en: 'Log storage', ru: 'Хранение логов' },
  analytics: { en: 'Analytics', ru: 'Аналитика' },
  cache: { en: 'Cache', ru: 'Кэш' },
  documentDatabase: { en: 'Document database', ru: 'Документная БД' },
  kvStore: { en: 'Key-value store', ru: 'KV-хранилище' },
  serviceTransport: { en: 'Service transport', ru: 'Транспорт сервисов' },
  storage: { en: 'File storage', ru: 'Файловое хранилище' },
};

const HEALTH_CHECK_LABELS: Readonly<Record<string, { en: string; ru: string }>> = {
  'adapter:llm': { en: 'Language model adapter', ru: 'Адаптер языковой модели' },
  'adapter:cache': { en: 'Cache adapter', ru: 'Адаптер кэша' },
  'adapter:analytics': { en: 'Analytics adapter', ru: 'Адаптер аналитики' },
  'adapter:vectorStore': { en: 'Vector store adapter', ru: 'Адаптер векторного хранилища' },
  'adapter:embeddings': { en: 'Embeddings adapter', ru: 'Адаптер эмбеддингов' },
  'adapter:storage': { en: 'Storage adapter', ru: 'Адаптер файлового хранилища' },
  'adapter:logger': { en: 'Logger adapter', ru: 'Адаптер логирования' },
  'adapter:notifier': { en: 'Notifications adapter', ru: 'Адаптер уведомлений' },
  'upstream:marketplace': { en: 'Marketplace service', ru: 'Сервис маркетплейса' },
  'upstream:state': { en: 'State Broker service', ru: 'Сервис State Broker' },
};

const HEALTH_STATUS_LABELS: Readonly<Record<string, { en: string; ru: string }>> = {
  healthy: { en: 'Healthy', ru: 'В норме' },
  degraded: { en: 'Degraded', ru: 'Деградация' },
  unhealthy: { en: 'Unhealthy', ru: 'Ошибка' },
  ok: { en: 'OK', ru: 'В норме' },
  warn: { en: 'Warning', ru: 'Предупреждение' },
  error: { en: 'Error', ru: 'Ошибка' },
};

const SECTION_LABEL_OVERRIDES: Readonly<Record<string, { en: string; ru: string }>> = {
  llm: { en: 'AI & Model', ru: 'ИИ и модель' },
  git: { en: 'Git & Safety', ru: 'Git и безопасность' },
  scope: { en: 'Scopes & Paths', ru: 'Области и пути' },
  storage: { en: 'Storage', ru: 'Хранилище' },
  format: { en: 'Formatting', ru: 'Форматирование' },
  push: { en: 'Push & Branches', ru: 'Push и ветки' },
  commit: { en: 'Commit behavior', ru: 'Поведение коммитов' },
  general: { en: 'General', ru: 'Основные' },
  notifications: { en: 'Notifications', ru: 'Уведомления' },
  limits: { en: 'Limits', ru: 'Лимиты' },
};

function splitIdentifier(raw: string): string {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (!spaced) {
    return raw;
  }
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

export function humanizeFieldKey(key: string, locale: string = 'en'): string {
  const leaf = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
  if (locale === 'ru' && leaf in FIELD_LABEL_OVERRIDES_RU) {
    return FIELD_LABEL_OVERRIDES_RU[leaf]!;
  }
  if (leaf in FIELD_LABEL_OVERRIDES) {
    return FIELD_LABEL_OVERRIDES[leaf]!;
  }
  return splitIdentifier(leaf);
}

export function humanizeSectionKey(key: string, locale: string = 'en'): string {
  const entry = SECTION_LABEL_OVERRIDES[key];
  if (entry) {
    return locale === 'ru' ? entry.ru : entry.en;
  }
  return splitIdentifier(key);
}

/**
 * Infers a clean numeric input step so integer timeouts render as `120000`,
 * never `120000.0`, while fractional knobs like `temperature` keep `0.1`.
 */
export function smartNumberStep(
  key: string,
  field: { integer?: boolean; maximum?: number },
  value: unknown,
): number {
  if (field.integer === true) {
    return 1;
  }
  const leaf = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
  if (leaf === 'temperature' || (field.maximum !== undefined && field.maximum <= 2)) {
    return 0.1;
  }
  if (typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value)) {
    return 0.1;
  }
  return 1;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function humanizeFieldDescription(
  keyOrPath: string,
  fallback: string | undefined,
  locale: string = 'en',
): string | undefined {
  const leaf = keyOrPath.includes('.') ? keyOrPath.slice(keyOrPath.lastIndexOf('.') + 1) : keyOrPath;
  const entry = FIELD_DESC_OVERRIDES[leaf];
  if (entry) {
    return locale === 'ru' ? entry.ru : entry.en;
  }
  return fallback;
}

export function humanizeConfigPath(path: string, locale: string = 'en'): string {
  const dot = path.indexOf('.');
  if (dot < 0) {
    return humanizeFieldKey(path, locale);
  }
  const prefix = path.slice(0, dot);
  const rest = path.slice(dot + 1);
  const prefixLabel = CONFIG_PREFIX_LABELS[prefix]
    ? (locale === 'ru' ? CONFIG_PREFIX_LABELS[prefix]!.ru : CONFIG_PREFIX_LABELS[prefix]!.en)
    : splitIdentifier(prefix);
  const restLabel = humanizeFieldKey(rest, locale);
  return `${prefixLabel} · ${restLabel}`;
}

export function formatConfigValueWithUnit(
  path: string,
  value: string,
  locale: string = 'en',
): string {
  const leaf = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1) : path;
  if (/^\d+(\.\d+)?$/.test(value)) {
    if (leaf === 'flushInterval' || leaf === 'timeout' || leaf === 'timeoutMs') {
      const template = (locale === 'ru' ? ruAdmin : enAdmin).humanize.milliseconds;
      return template.replace('{value}', value);
    }
    if (leaf === 'retentionDays') {
      const template = (locale === 'ru' ? ruAdmin : enAdmin).humanize.retentionDays;
      return template.replace('{value}', value);
    }
  }
  return value;
}

export function humanizeHealthCheckId(id: string, locale: string = 'en'): string {
  const entry = HEALTH_CHECK_LABELS[id];
  if (entry) {
    return locale === 'ru' ? entry.ru : entry.en;
  }
  const colon = id.indexOf(':');
  if (colon > 0) {
    const scope = id.slice(0, colon);
    const name = splitIdentifier(id.slice(colon + 1));
    const humanizeDict = (locale === 'ru' ? ruAdmin : enAdmin).humanize;
    if (scope === 'adapter') {
      return humanizeDict.adapterScope.replace('{name}', name);
    }
    if (scope === 'upstream') {
      return humanizeDict.serviceScope.replace('{name}', name);
    }
  }
  return id;
}

export function humanizeHealthStatus(status: string, locale: string = 'en'): string {
  const entry = HEALTH_STATUS_LABELS[status.toLowerCase()];
  if (entry) {
    return locale === 'ru' ? entry.ru : entry.en;
  }
  return status;
}
