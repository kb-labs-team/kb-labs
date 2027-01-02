export type C4Locale = 'en' | 'ru';

export type C4DiagramId =
  | 'c1-context'
  | 'c2-containers'
  | 'c2-cloud-containers'
  | 'c3-execution'
  | 'c3-mcp-governance'
  | 'c3-node-fleet'
  | 'c4-mcp-sequence'
  | 'c4-restart-sequence'
  | 'c4-node-lease-sequence';

export type C4NodeKind = 'person' | 'system' | 'container' | 'component' | 'store' | 'external' | 'remote';

export interface LocalizedText {
  en: string;
  ru: string;
}

export interface C4GraphGroup {
  id: string;
  label: LocalizedText;
  sublabel?: LocalizedText;
  x: number;
  y: number;
  w: number;
  h: number;
  tone?: 'default' | 'accent' | 'remote';
}

export interface C4GraphNode {
  id: string;
  kind: C4NodeKind;
  title: LocalizedText;
  tech: string;
  desc: LocalizedText;
  paths: string[];
  symbols?: string[];
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface C4GraphEdge {
  id: string;
  from: string;
  to: string;
  label?: LocalizedText;
  protocol?: string;
  dashed?: boolean;
  /** Optional explicit SVG path d override when routing around boxes */
  path?: string;
  /** Optional explicit label position */
  lx?: number;
  ly?: number;
}

export interface C4GraphDiagram {
  id: C4DiagramId;
  level: 'C1' | 'C2' | 'C3';
  kind: 'graph';
  title: LocalizedText;
  subtitle: LocalizedText;
  width: number;
  height: number;
  groups: C4GraphGroup[];
  nodes: C4GraphNode[];
  edges: C4GraphEdge[];
}

export interface C4SequenceParticipant {
  id: string;
  label: LocalizedText;
  sublabel?: string;
}

export interface C4SequenceStep {
  id: string;
  num: string;
  from: string;
  to: string;
  label: LocalizedText;
  protocol: string;
  tone?: 'default' | 'accent' | 'warning' | 'danger' | 'success';
  dashed?: boolean;
  detail: LocalizedText;
  paths: string[];
  symbols?: string[];
}

export interface C4SequenceDiagram {
  id: C4DiagramId;
  level: 'C4';
  kind: 'sequence';
  title: LocalizedText;
  subtitle: LocalizedText;
  participants: C4SequenceParticipant[];
  steps: C4SequenceStep[];
}

export type C4DiagramSpec = C4GraphDiagram | C4SequenceDiagram;

export const C4_DIAGRAMS: Record<C4DiagramId, C4DiagramSpec> = {
  /* ─── C1: System Context ─────────────────────────────────────────── */
  'c1-context': {
    id: 'c1-context',
    level: 'C1',
    kind: 'graph',
    title: {
      en: 'System Context',
      ru: 'Контекст системы',
    },
    subtitle: {
      en: 'People, coding agents, external services, and repositories interacting with KB Labs.',
      ru: 'Пользователи, AI-агенты, внешние сервисы и репозитории, взаимодействующие с KB Labs.',
    },
    width: 920,
    height: 460,
    groups: [
      {
        id: 'trust-core',
        label: { en: 'KB Labs Trust Boundary', ru: 'Контур KB Labs' },
        sublabel: { en: 'Apache-2.0', ru: 'Apache-2.0' },
        x: 310,
        y: 146,
        w: 300,
        h: 170,
        tone: 'accent',
      },
    ],
    nodes: [
      {
        id: 'dev',
        kind: 'person',
        title: { en: 'Developer / Operator', ru: 'Разработчик / оператор' },
        tech: 'CLI · Browser · Tauri',
        desc: {
          en: 'Installs and manages KB Labs with kb-create, runs kb CLI commands, and works in Studio Web UI.',
          ru: 'Управляет жизненным циклом через kb-create, запускает команды kb CLI и работает в Studio.',
        },
        paths: ['tools/kb-create/v2', 'cli/bin', 'studio/app', 'studio/native'],
        x: 24,
        y: 72,
        w: 204,
        h: 82,
      },
      {
        id: 'agents',
        kind: 'person',
        title: { en: 'External AI Agents', ru: 'Внешние AI-агенты' },
        tech: 'Claude · Codex · Cursor · Gemini',
        desc: {
          en: 'Connect over Streamable HTTP MCP with project-scoped kbl_pat_* tokens; mutations require human approval.',
          ru: 'Подключаются по Streamable HTTP MCP с токенами kbl_pat_*; изменения конфигурации требуют подтверждения человека.',
        },
        paths: ['services/mcp/app', 'studio/app/src/modules/admin/platform-mcp-page.tsx'],
        x: 24,
        y: 288,
        w: 204,
        h: 82,
      },
      {
        id: 'kblabs',
        kind: 'system',
        title: { en: 'KB Labs Platform', ru: 'Платформа KB Labs' },
        tech: 'kb-host :4000 · GHCR Containers · K8s',
        desc: {
          en: 'Unified Capability Gateway, Studio SPA, plugin/workflow engine, and MCP registry. Runs host-managed (kb-create) or as 8 GHCR containers (Docker Compose / Helm), plus optional kb-host-agent workers.',
          ru: 'Единый шлюз возможностей, Studio SPA, рантайм плагинов и воркфлоу, реестр MCP. Работает на хосте (kb-create) или как 8 OCI-контейнеров из GHCR (Docker Compose / Helm) с опциональными нодами kb-host-agent.',
        },
        paths: ['services/host/app', 'services/gateway/app', 'services/project-runtime/app', 'infra/docker-compose.backend.yml'],
        symbols: ['HOST_APP_ID', 'PROJECT_RUNTIME_APP_ID', 'UnifiedPolicyDecisionPoint'],
        x: 336,
        y: 184,
        w: 248,
        h: 108,
      },
      {
        id: 'repos',
        kind: 'store',
        title: { en: 'User Git Repositories', ru: 'Git-репозитории проектов' },
        tech: '~/.kb/projects.json',
        desc: {
          en: 'Registered by canonical path with projectId = prj_<sha256>. Never writes .kb/ inside foreign repositories.',
          ru: 'Регистрируются по каноническому пути (projectId = prj_<sha256>). Внутри чужих репозиториев папка .kb/ не создаётся.',
        },
        paths: ['core/project-registry', 'core/workspace'],
        x: 358,
        y: 20,
        w: 204,
        h: 78,
      },
      {
        id: 'registry',
        kind: 'external',
        title: { en: 'Marketplace Registry', ru: 'Marketplace Registry' },
        tech: 'Ed25519 · SRI · npm fallback',
        desc: {
          en: 'Distributes signed official plugins and adapters from api.kblabs.ru with npm 7-day release cooldown fallback.',
          ru: 'Раздаёт подписанные официальные плагины и адаптеры из api.kblabs.ru с резервом npm (задержка 7 дней).',
        },
        paths: ['services/marketplace/npm', 'services/marketplace-registry'],
        x: 688,
        y: 24,
        w: 208,
        h: 78,
      },
      {
        id: 'llm',
        kind: 'external',
        title: { en: 'LLM & Embeddings', ru: 'Провайдеры LLM' },
        tech: 'OpenAI · Voyage · VibeProxy',
        desc: {
          en: 'Called outbound only through platform-level ILLM / IEmbeddings adapters and core/llm-router.',
          ru: 'Вызываются только через платформенные адаптеры ILLM / IEmbeddings и core/llm-router.',
        },
        paths: ['adapters/openai', 'adapters/vibeproxy', 'core/llm-router'],
        x: 688,
        y: 132,
        w: 208,
        h: 78,
      },
      {
        id: 'ext-mcp',
        kind: 'external',
        title: { en: 'External MCP Servers', ru: 'Внешние MCP-серверы' },
        tech: 'HTTP · SSE · local stdio',
        desc: {
          en: 'Outbound integrations invoked via governed useMcp() with DNS pinning, SSRF checks, and ${KB_MCP_*} refs.',
          ru: 'Внешние интеграции через управляемый useMcp() с DNS-pinning, SSRF-фильтром и ссылками ${KB_MCP_*}.',
        },
        paths: ['core/runtime/src/adapters/mcp-client-adapter.ts', 'core/config/src/mcp-target-policy.ts'],
        x: 688,
        y: 240,
        w: 208,
        h: 78,
      },
      {
        id: 'idp',
        kind: 'external',
        title: { en: 'Identity Providers', ru: 'Провайдеры входа (IdP)' },
        tech: 'OIDC · SAML · Proxy (optional)',
        desc: {
          en: 'Optional IAuthAdapter plugins for Team/Enterprise secured mode. Default is built-in email-password.',
          ru: 'Опциональные IAuthAdapter для режима secured. По умолчанию используется встроенный email-password.',
        },
        paths: ['services/gateway/auth'],
        x: 688,
        y: 348,
        w: 208,
        h: 78,
      },
    ],
    edges: [
      { id: 'e1', from: 'dev', to: 'kblabs', protocol: 'HTTP/WS :4000', path: 'M 228 113 L 274 113 L 274 220 L 336 220', lx: 274, ly: 102 },
      { id: 'e2', from: 'agents', to: 'kblabs', protocol: 'MCP · kbl_pat_*', path: 'M 228 329 L 274 329 L 274 258 L 336 258', lx: 274, ly: 344 },
      { id: 'e3', from: 'kblabs', to: 'repos', protocol: 'realpath / worktree', path: 'M 460 184 L 460 98', lx: 460, ly: 124 },
      { id: 'e4', from: 'kblabs', to: 'registry', protocol: 'HTTPS · SRI', path: 'M 584 205 L 642 205 L 642 63 L 688 63', lx: 642, ly: 52 },
      { id: 'e5', from: 'kblabs', to: 'llm', protocol: 'HTTPS', path: 'M 584 224 L 648 224 L 648 171 L 688 171', lx: 648, ly: 162 },
      { id: 'e6', from: 'kblabs', to: 'ext-mcp', protocol: 'JSON-RPC 2.0', path: 'M 584 250 L 688 279', lx: 640, ly: 256 },
      { id: 'e7', from: 'kblabs', to: 'idp', protocol: 'OIDC / SAML', dashed: true, path: 'M 584 272 L 642 272 L 642 387 L 688 387', lx: 642, ly: 401 },
    ],
  },

  /* ─── C2: Host-Managed Runtime Topology ──────────────────────────── */
  'c2-containers': {
    id: 'c2-containers',
    level: 'C2',
    kind: 'graph',
    title: {
      en: 'Host-Managed Runtime (kb-host · kb-create)',
      ru: 'Хостовый рантайм (kb-host · kb-create)',
    },
    subtitle: {
      en: 'Solo Local and single-host VPS topology: kb-host ingress, lazy per-project runtime behind FD-3 guard, SQLite/FS defaults, and optional kb-node workers.',
      ru: 'Топология для Solo Local и одиночного VPS: kb-host (:4000), ленивый рантайм проекта за FD-3 Guard, SQLite/FS по умолчанию и опциональные ноды kb-node.',
    },
    width: 980,
    height: 584,
    groups: [
      {
        id: 'clients',
        label: { en: 'Clients & Supervisor', ru: 'Клиенты и супервизор' },
        x: 16,
        y: 16,
        w: 232,
        h: 268,
      },
      {
        id: 'kb-host',
        label: { en: 'kb-host · single process', ru: 'kb-host · единый процесс' },
        sublabel: { en: 'Ingress :4000', ru: 'Вход :4000' },
        x: 274,
        y: 16,
        w: 400,
        h: 268,
        tone: 'accent',
      },
      {
        id: 'proj-rt',
        label: { en: 'kb-project-runtime · lazy', ru: 'kb-project-runtime · по проекту' },
        sublabel: { en: 'FD-3 guard', ru: 'FD-3 Guard' },
        x: 274,
        y: 306,
        w: 400,
        h: 260,
        tone: 'accent',
      },
      {
        id: 'stores',
        label: { en: 'State & Logs', ru: 'Данные и логи' },
        sublabel: { en: 'SQLite / FS', ru: 'SQLite / FS' },
        x: 700,
        y: 16,
        w: 264,
        h: 550,
      },
      {
        id: 'remote',
        label: { en: 'Remote Plane', ru: 'Удалённый контур' },
        sublabel: { en: 'off in local', ru: 'выкл. в local' },
        x: 16,
        y: 306,
        w: 232,
        h: 260,
        tone: 'remote',
      },
    ],
    nodes: [
      {
        id: 'kb-create',
        kind: 'container',
        title: { en: 'kb-create Launcher', ru: 'kb-create лаунчер' },
        tech: 'Go · control.json',
        desc: {
          en: 'Installs, updates, rolls back, and supervises kb-host. Exposes narrow loopback HTTP control channel for two-phase restarts.',
          ru: 'Устанавливает, обновляет, откатывает и контролирует kb-host через узкий loopback HTTP-канал управления.',
        },
        paths: ['tools/kb-create/v2/control/server.go', 'tools/kb-create/v2/supervisor/async_restart.go'],
        x: 32,
        y: 52,
        w: 200,
        h: 64,
      },
      {
        id: 'kb-cli',
        kind: 'container',
        title: { en: 'kb CLI', ru: 'kb CLI' },
        tech: 'Node.js · HTTP/SSE',
        desc: {
          en: 'Terminal client routing management calls through Gateway and executing local plugin commands via DiscoveryManager.',
          ru: 'Терминальный клиент: ходит в Gateway по HTTP/SSE и запускает локальные команды плагинов.',
        },
        paths: ['cli/bin', 'cli/runtime/src/gateway', 'cli/runtime/src/v3'],
        x: 32,
        y: 128,
        w: 200,
        h: 62,
      },
      {
        id: 'studio',
        kind: 'container',
        title: { en: 'Studio Web UI', ru: 'Studio Web UI' },
        tech: 'React · Rspack · MF v2',
        desc: {
          en: 'SPA served directly by Gateway with runtime config injection and strict same-origin CSP. Loads plugin pages via Module Federation.',
          ru: 'SPA, раздаётся самим Gateway с runtime-конфигом и строгим CSP. Подгружает страницы плагинов через Module Federation.',
        },
        paths: ['studio/app', 'studio/federation', 'services/gateway/app/src/studio/static.ts'],
        x: 32,
        y: 202,
        w: 200,
        h: 62,
      },
      {
        id: 'gateway',
        kind: 'container',
        title: { en: 'Gateway & Capability API', ru: 'Gateway и шлюз возможностей' },
        tech: 'Fastify · HTTP/WS/SSE :4000',
        desc: {
          en: 'Single ingress, auth/RBAC PDP, /platform/v1/:adapter/:method, AI Gateway /api/v1/llm/*, and dynamic project router.',
          ru: 'Единая точка входа, auth/RBAC PDP, /platform/v1/*, AI Gateway /api/v1/llm/* и роутер проектов.',
        },
        paths: ['services/gateway/app', 'services/gateway/auth', 'services/host/app'],
        symbols: ['UnifiedPolicyDecisionPoint', 'applyPluginGovernance'],
        x: 292,
        y: 52,
        w: 364,
        h: 82,
      },
      {
        id: 'marketplace',
        kind: 'container',
        title: { en: 'Marketplace Service', ru: 'Marketplace' },
        tech: '/api/v1/marketplace',
        desc: {
          en: 'Manages platform/project lockfiles, Ed25519 signature verification, npm fallback installs, and plugin enablement.',
          ru: 'Управляет lock-файлами платформы и проектов, проверкой подписей Ed25519 и установкой плагинов.',
        },
        paths: ['services/marketplace/app', 'services/marketplace/npm'],
        x: 292,
        y: 152,
        w: 176,
        h: 108,
      },
      {
        id: 'state-broker',
        kind: 'container',
        title: { en: 'StateBroker', ru: 'StateBroker' },
        tech: '/api/v1/state',
        desc: {
          en: 'Default in-memory + persisted state/cache broker so Redis is not required in single-machine local setups.',
          ru: 'Локальный брокер кэша и состояния по умолчанию — Redis для одиночной работы не требуется.',
        },
        paths: ['services/state/daemon', 'core/state-broker', 'adapters/state-broker'],
        x: 480,
        y: 152,
        w: 176,
        h: 108,
      },
      {
        id: 'guard',
        kind: 'container',
        title: { en: 'Runtime Guard', ru: 'Runtime Guard' },
        tech: 'x-kb-runtime-token (FD 3)',
        desc: {
          en: 'Verifies per-process shared secret via constant-time compare and stamps HMAC execution proof before forwarding.',
          ru: 'Проверяет секрет процесса по FD 3 (constant-time) и добавляет HMAC-доказательство перед проксированием.',
        },
        paths: ['services/project-runtime/app/src/guard.ts', 'services/host/app/src/project-runtime/manager.ts'],
        symbols: ['createRuntimeGuard', 'tokenMatches'],
        x: 292,
        y: 346,
        w: 364,
        h: 66,
      },
      {
        id: 'rest-api',
        kind: 'container',
        title: { en: 'REST API', ru: 'REST API' },
        tech: 'HTTP · SSE · WS',
        desc: {
          en: 'Hosts plugin REST/SSE/WS endpoints and runs handlers via core/plugin-runtime + execution backends.',
          ru: 'Обслуживает REST/SSE/WS роуты плагинов и запускает обработчики через core/plugin-runtime.',
        },
        paths: ['services/rest-api/app'],
        x: 292,
        y: 434,
        w: 114,
        h: 108,
      },
      {
        id: 'workflow',
        kind: 'container',
        title: { en: 'Workflow', ru: 'Workflow' },
        tech: 'Steps · Cron',
        desc: {
          en: 'Executes YAML workflows, job queues, cron schedules, and Activity Center approval gates.',
          ru: 'Выполняет YAML-воркфлоу, очереди задач, cron и точки подтверждения Activity Center.',
        },
        paths: ['services/workflow/daemon', 'services/workflow/engine', 'services/workflow/steps'],
        x: 417,
        y: 434,
        w: 114,
        h: 108,
      },
      {
        id: 'mcp-srv',
        kind: 'container',
        title: { en: 'Project MCP', ru: 'Project MCP' },
        tech: 'JSON-RPC 2.0',
        desc: {
          en: 'Streamable HTTP MCP server exposing RBAC-filtered plugin tools, diagnostics, and proposal tools.',
          ru: 'Streamable HTTP MCP-сервер с отфильтрованными по RBAC инструментами плагинов и запросами.',
        },
        paths: ['services/mcp/app/src/server.ts'],
        symbols: ['McpDaemonServer'],
        x: 542,
        y: 434,
        w: 114,
        h: 108,
      },
      {
        id: 'sqlite-db',
        kind: 'store',
        title: { en: 'SQLite Doc & KV', ru: 'SQLite Doc и KV' },
        tech: 'kb.sqlite (Mongo/Redis opt.)',
        desc: {
          en: 'Document and KV stores backed by better-sqlite3. Swappable to MongoDB / Redis with one config change.',
          ru: 'Документная БД и KV на better-sqlite3. Подменяются на MongoDB / Redis одной строкой конфига.',
        },
        paths: ['adapters/sqlite', 'adapters/mongodb', 'adapters/redis'],
        x: 718,
        y: 52,
        w: 228,
        h: 82,
      },
      {
        id: 'sqlite-vec',
        kind: 'store',
        title: { en: 'SQLite Vectors', ru: 'SQLite векторы' },
        tech: 'vectors.sqlite (Qdrant opt.)',
        desc: {
          en: 'Isolated per-project vector store for Mind RAG semantic code search.',
          ru: 'Изолированное векторное хранилище проекта для семантического поиска Mind RAG.',
        },
        paths: ['adapters/sqlite', 'adapters/qdrant'],
        x: 718,
        y: 152,
        w: 228,
        h: 82,
      },
      {
        id: 'sqlite-ana',
        kind: 'store',
        title: { en: 'SQLite Analytics', ru: 'SQLite аналитика' },
        tech: 'analytics.sqlite · WAL',
        desc: {
          en: 'Stores product events and model usage across restarts (90-day default retention). Swappable to DuckDB.',
          ru: 'Хранит события и расход моделей между рестартами (по умолчанию 90 дней). Подменяется на DuckDB.',
        },
        paths: ['adapters/analytics-sqlite'],
        x: 718,
        y: 252,
        w: 228,
        h: 82,
      },
      {
        id: 'fs-store',
        kind: 'store',
        title: { en: 'FS Storage', ru: 'Файловое хранилище' },
        tech: 'adapters-fs (S3/MinIO opt.)',
        desc: {
          en: 'Path-contained artifact and snapshot storage rooted under project state dir. Swappable to S3/MinIO.',
          ru: 'Хранилище артефактов и снапшотов с защитой от выхода за пределы каталога. Подменяется на S3/MinIO.',
        },
        paths: ['adapters/fs', 'adapters/s3'],
        x: 718,
        y: 352,
        w: 228,
        h: 82,
      },
      {
        id: 'logs',
        kind: 'store',
        title: { en: 'Structured Logs', ru: 'Структурированные логи' },
        tech: 'Pino · HybridLogReader',
        desc: {
          en: 'Secret-redacted JSON logs fanned out to ring buffer + document store, merged by HybridLogReader.',
          ru: 'JSON-логи с маскированием секретов: ring buffer + БД документов, склеиваются через HybridLogReader.',
        },
        paths: ['adapters/pino', 'adapters/log-ringbuffer', 'adapters/log-document', 'core/runtime/src/services/hybrid-log-reader.ts'],
        x: 718,
        y: 452,
        w: 228,
        h: 90,
      },
      {
        id: 'kb-node',
        kind: 'remote',
        title: { en: 'kb-host-agent (kb-node)', ru: 'kb-host-agent (kb-node)' },
        tech: 'Outbound WSS · pull-leases',
        desc: {
          en: 'Implemented remote execution plane worker (binary: kb-host-agent). Connects outbound via WSS and HTTPS pull-leases with epoch fencing; no inbound ports required.',
          ru: 'Реализованный воркер удалённого контура (бинарник kb-host-agent): исходящий WSS и HTTPS pull-leases с epoch fencing, без открытых входящих портов.',
        },
        paths: ['services/host-agent', 'services/gateway-host-agent'],
        x: 32,
        y: 348,
        w: 200,
        h: 88,
      },
      {
        id: 'capsules',
        kind: 'remote',
        title: { en: 'OS Capsules', ru: 'OS-капсулы изоляции' },
        tech: 'Docker · RO --network=none',
        desc: {
          en: 'Per-invocation hardened Docker cells (--read-only, --cap-drop=ALL, --network=none, UID 10001) with read-only .git and .kb overlays. Sysbox/MicroVM engines are on the roadmap.',
          ru: 'Усиленные одноразовые Docker-ячейки на каждый вызов (--read-only, --cap-drop=ALL, --network=none, UID 10001) с read-only оверлеями .git и .kb. Движки Sysbox/MicroVM запланированы далее.',
        },
        paths: ['core/plugin-execution-factory/src/container-spec.ts', 'adapters/environment-docker'],
        x: 32,
        y: 456,
        w: 200,
        h: 88,
      },
    ],
    edges: [
      { id: 'c2-e1', from: 'kb-create', to: 'gateway', protocol: 'control', path: 'M 232 84 L 292 84', lx: 262, ly: 72 },
      { id: 'c2-e2', from: 'kb-cli', to: 'gateway', path: 'M 232 159 L 254 159 L 254 100 L 292 100' },
      { id: 'c2-e3', from: 'studio', to: 'gateway', path: 'M 232 233 L 261 233 L 261 114 L 292 114' },
      { id: 'c2-e4', from: 'gateway', to: 'guard', protocol: 'HTTP + FD-3', path: 'M 474 134 L 474 346', lx: 474, ly: 295 },
      { id: 'c2-e5', from: 'guard', to: 'rest-api', path: 'M 349 412 L 349 434' },
      { id: 'c2-e6', from: 'guard', to: 'workflow', path: 'M 474 412 L 474 434' },
      { id: 'c2-e7', from: 'guard', to: 'mcp-srv', path: 'M 599 412 L 599 434' },
      { id: 'c2-e8', from: 'kb-node', to: 'gateway', protocol: 'WSS', dashed: true, path: 'M 132 348 L 132 295 L 268 295 L 268 126 L 292 126', lx: 204, ly: 295 },
      { id: 'c2-e9', from: 'kb-node', to: 'capsules', dashed: true, path: 'M 132 436 L 132 456' },
      { id: 'c2-e10', from: 'gateway', to: 'sqlite-db', path: 'M 656 93 L 718 93' },
      { id: 'c2-e11', from: 'rest-api', to: 'fs-store', path: 'M 656 488 L 686 488 L 686 393 L 718 393' },
    ],
  },

  /* ─── C2-Cloud: Containerized Cloud Topology (GHCR · Compose · K8s) ─ */
  'c2-cloud-containers': {
    id: 'c2-cloud-containers',
    level: 'C2',
    kind: 'graph',
    title: {
      en: 'Containerized Cloud Topology (GHCR · Compose · K8s)',
      ru: 'Контейнерная топология (GHCR · Compose · K8s)',
    },
    subtitle: {
      en: '8 OCI images on ghcr.io/kb-labs-team/* behind single-origin TLS, runtime ConfigMap/Secret injection (ADR-0037), Redis/MinIO, and optional kb-host-agent workers.',
      ru: '8 OCI-образов в ghcr.io/kb-labs-team/* за single-origin TLS, runtime-инъекция конфигов и секретов (ADR-0037), Redis/MinIO и опциональные ноды kb-host-agent.',
    },
    width: 980,
    height: 580,
    groups: [
      {
        id: 'edge',
        label: { en: 'Ingress & Config', ru: 'Вход и конфигурация' },
        x: 16,
        y: 16,
        w: 224,
        h: 256,
      },
      {
        id: 'control',
        label: { en: 'Control & UI Containers', ru: 'Контейнеры Control и UI' },
        sublabel: { en: 'ghcr.io/kb-labs-team/*', ru: 'ghcr.io/kb-labs-team/*' },
        x: 266,
        y: 16,
        w: 422,
        h: 256,
        tone: 'accent',
      },
      {
        id: 'workers',
        label: { en: 'Runtime & Protocol Containers', ru: 'Рантайм и протоколы' },
        sublabel: { en: 'ghcr.io/kb-labs-team/*', ru: 'ghcr.io/kb-labs-team/*' },
        x: 266,
        y: 294,
        w: 422,
        h: 268,
        tone: 'accent',
      },
      {
        id: 'backing',
        label: { en: 'Backing Stores & Registry', ru: 'Хранилища и реестр образов' },
        x: 714,
        y: 16,
        w: 250,
        h: 546,
      },
      {
        id: 'remote-cloud',
        label: { en: 'Execution Plane (optional)', ru: 'Контур исполнения (опц.)' },
        x: 16,
        y: 294,
        w: 224,
        h: 268,
        tone: 'remote',
      },
    ],
    nodes: [
      {
        id: 'tls-edge',
        kind: 'container',
        title: { en: 'Single-Origin TLS Proxy', ru: 'Single-Origin TLS прокси' },
        tech: 'nginx / K8s Ingress',
        desc: {
          en: 'Terminates TLS on one domain, proxies /api/, /auth/, /hosts/, and /plugins/ to kb-gateway:4000, disables buffering for SSE/WS/snapshots, and strips internal headers.',
          ru: 'Терминирует TLS на одном домене, проксирует /api/, /auth/, /hosts/ и /plugins/ в kb-gateway:4000, отключает буферизацию для SSE/WS и очищает внутренние заголовки.',
        },
        paths: ['infra/docker-compose.backend.yml', 'deploy/helm/kb-labs-platform/values.yaml'],
        x: 32,
        y: 56,
        w: 192,
        h: 86,
      },
      {
        id: 'config-inject',
        kind: 'component',
        title: { en: 'Config Overlay & Secrets', ru: 'Конфиг и секреты' },
        tech: '.kb/kb.config.override.json · ${VAR}',
        desc: {
          en: 'Baked *.default.json / *.default.lock apply only if no file is mounted. Recursive ${VAR} interpolation fails fast when NODE_ENV=production.',
          ru: 'Вшитые *.default.json / *.default.lock применяются, только если файл не смонтирован. Интерполяция ${VAR} падает на старте в NODE_ENV=production при отсутствии переменной.',
        },
        paths: ['core/config/src/env-interpolation.ts', 'core/runtime/src/config-loader.ts', 'deploy/helm/kb-labs-platform/values.yaml'],
        x: 32,
        y: 164,
        w: 192,
        h: 86,
      },
      {
        id: 'c-gateway',
        kind: 'container',
        title: { en: 'kb-gateway', ru: 'kb-gateway' },
        tech: ':4000 · auth / RBAC / AI',
        desc: {
          en: 'Single ingress, authentication and RBAC PDP, Capability Gateway (/platform/v1/*), AI Gateway, and quota enforcement in secured mode.',
          ru: 'Единая точка входа, аутентификация и RBAC PDP, Capability Gateway (/platform/v1/*), AI Gateway и контроль квот в режиме secured.',
        },
        paths: ['services/gateway/app/Dockerfile', 'infra/docker-compose.backend.yml'],
        x: 284,
        y: 56,
        w: 186,
        h: 86,
      },
      {
        id: 'c-studio',
        kind: 'container',
        title: { en: 'kb-studio', ru: 'kb-studio' },
        tech: ':3000 · RO · UID 1001',
        desc: {
          en: 'Stateless Studio SPA running as UID 1001 with read_only: true, cap_drop: ALL, and no-new-privileges:true (host :3002 in Compose).',
          ru: 'Stateless SPA Studio под UID 1001 с read_only: true, cap_drop: ALL и no-new-privileges:true (порт хоста :3002 в Compose).',
        },
        paths: ['studio/app/Dockerfile'],
        x: 486,
        y: 56,
        w: 186,
        h: 86,
      },
      {
        id: 'c-marketplace',
        kind: 'container',
        title: { en: 'kb-marketplace', ru: 'kb-marketplace' },
        tech: ':5070 · Ed25519 lock',
        desc: {
          en: 'Consumer-side daemon for plugin lockfiles, Ed25519 signature verification, artifact caching, and activation.',
          ru: 'Клиентский демон Marketplace: lock-файлы, проверка подписей Ed25519, кэш артефактов и активация плагинов.',
        },
        paths: ['services/marketplace/app/Dockerfile'],
        x: 284,
        y: 164,
        w: 186,
        h: 86,
      },
      {
        id: 'c-state',
        kind: 'container',
        title: { en: 'kb-state-daemon', ru: 'kb-state-daemon' },
        tech: ':7777 · StateBroker flock',
        desc: {
          en: 'StateBroker container holding an exclusive flock on /app/.kb/data/state (volume state_data).',
          ru: 'Контейнер StateBroker с эксклюзивной блокировкой flock на /app/.kb/data/state (том state_data).',
        },
        paths: ['services/state/daemon/Dockerfile'],
        x: 486,
        y: 164,
        w: 186,
        h: 86,
      },
      {
        id: 'c-rest',
        kind: 'container',
        title: { en: 'kb-rest-api', ru: 'kb-rest-api' },
        tech: ':5050 · REST / SSE / WS',
        desc: {
          en: 'Hosts plugin REST, SSE, and WebSocket endpoints behind GATEWAY_INTERNAL_SECRET authentication.',
          ru: 'Обслуживает REST, SSE и WebSocket эндпоинты плагинов за проверкой GATEWAY_INTERNAL_SECRET.',
        },
        paths: ['services/rest-api/app/Dockerfile'],
        x: 284,
        y: 334,
        w: 186,
        h: 90,
      },
      {
        id: 'c-workflow',
        kind: 'container',
        title: { en: 'kb-workflow', ru: 'kb-workflow' },
        tech: 'kb-workflow :7778 · replicas=1',
        desc: {
          en: 'Executes YAML workflows, cron schedules, and Activity Center approvals. Strictly single-replica (in-process JobBroker/CronScheduler).',
          ru: 'Исполняет YAML-воркфлоу, cron и подтверждения Activity Center. Строго 1 реплика (in-process JobBroker/CronScheduler).',
        },
        paths: ['services/workflow/daemon/Dockerfile'],
        x: 486,
        y: 334,
        w: 186,
        h: 90,
      },
      {
        id: 'c-mcp',
        kind: 'container',
        title: { en: 'kb-mcp', ru: 'kb-mcp' },
        tech: ':7779 · Streamable HTTP',
        desc: {
          en: 'Streamable HTTP MCP server exposing RBAC-filtered plugin tools and proposal workflows.',
          ru: 'Streamable HTTP MCP-сервер с отфильтрованными по RBAC инструментами плагинов и заявками.',
        },
        paths: ['services/mcp/app/Dockerfile'],
        x: 284,
        y: 446,
        w: 186,
        h: 90,
      },
      {
        id: 'c-registry',
        kind: 'container',
        title: { en: 'kb-marketplace-registry', ru: 'kb-marketplace-registry' },
        tech: ':5071 · optional profile',
        desc: {
          en: 'Optional publisher/storage registry (--profile registry in Compose; enabled: false by default in Helm, waits for state-daemon).',
          ru: 'Опциональный реестр публикации (--profile registry в Compose; выключен по умолчанию в Helm, ждёт state-daemon).',
        },
        paths: ['services/marketplace-registry/app/Dockerfile'],
        x: 486,
        y: 446,
        w: 186,
        h: 90,
      },
      {
        id: 'c-redis',
        kind: 'store',
        title: { en: 'Redis & MinIO', ru: 'Redis и MinIO' },
        tech: 'redis:7-alpine · minio · volumes',
        desc: {
          en: 'Backing Compose services with persistent volumes (redis_data, minio_data, gateway_data, state_data, registry_data).',
          ru: 'Вспомогательные сервисы Compose с томами (redis_data, minio_data, gateway_data, state_data, registry_data).',
        },
        paths: ['infra/docker-compose.backend.yml'],
        x: 730,
        y: 56,
        w: 218,
        h: 112,
      },
      {
        id: 'c-ext-stores',
        kind: 'store',
        title: { en: 'External Stores', ru: 'Внешние хранилища' },
        tech: 'MongoDB · Qdrant · S3 (opt.)',
        desc: {
          en: 'Drop-in scale-out adapters selected in kb.config.override.json via ${ENV_VAR} references without rebuilding images.',
          ru: 'Опциональные адаптеры масштабирования в kb.config.override.json через ${ENV_VAR} без пересборки образов.',
        },
        paths: ['adapters/mongodb', 'adapters/qdrant', 'adapters/s3'],
        x: 730,
        y: 210,
        w: 218,
        h: 112,
      },
      {
        id: 'c-ghcr',
        kind: 'external',
        title: { en: 'GHCR Release Images', ru: 'Образы в GHCR' },
        tech: 'ghcr.io/kb-labs-team/* @sha256',
        desc: {
          en: 'Published by publish-platform-images.yml with immutable tag digest guard, platform-images.json, and docker-compose.pinned.yml.',
          ru: 'Публикуются publish-platform-images.yml с защитой тегов по дайджесту, platform-images.json и docker-compose.pinned.yml.',
        },
        paths: ['.github/workflows/publish-platform-images.yml', 'infra/docker/golden-images.json'],
        x: 730,
        y: 364,
        w: 218,
        h: 112,
      },
      {
        id: 'c-node-agent',
        kind: 'remote',
        title: { en: 'kb-host-agent', ru: 'kb-host-agent' },
        tech: 'Outbound WSS · pull-leases',
        desc: {
          en: 'Optional remote worker nodes connecting outbound with kbl_host_* tokens; pairs with Compose, Helm, or kb-create gateways.',
          ru: 'Опциональные удалённые воркеры с исходящим WSS и токенами kbl_host_*; работают с Compose, Helm и kb-create.',
        },
        paths: ['services/host-agent', 'services/gateway-host-agent'],
        x: 32,
        y: 334,
        w: 192,
        h: 90,
      },
      {
        id: 'c-sandbox',
        kind: 'remote',
        title: { en: 'kb-sandbox-runner', ru: 'kb-sandbox-runner' },
        tech: 'UID 10001 · RO --network=none',
        desc: {
          en: 'Golden sandbox OCI image built from node:24.18.1-bookworm-slim with npm/yarn stripped, read-only rootfs, and cap-drop ALL.',
          ru: 'Эталонный OCI-образ песочницы на node:24.18.1-bookworm-slim без npm/yarn, read-only rootfs и cap-drop ALL.',
        },
        paths: ['infra/docker/kb-sandbox-runner/Dockerfile', 'infra/docker/kb-runtime-base/Dockerfile'],
        x: 32,
        y: 446,
        w: 192,
        h: 90,
      },
    ],
    edges: [
      { id: 'c2c-e1', from: 'tls-edge', to: 'c-gateway', protocol: 'HTTP/WS', path: 'M 224 99 L 284 99', lx: 254, ly: 108 },
      { id: 'c2c-e2', from: 'tls-edge', to: 'c-studio', protocol: 'SPA /', path: 'M 224 76 L 252 76 L 252 38 L 579 38 L 579 56', lx: 252, ly: 56 },
      { id: 'c2c-e3', from: 'config-inject', to: 'c-gateway', protocol: '${VAR}', dashed: true, path: 'M 224 207 L 253 207 L 253 122 L 284 122', lx: 253, ly: 198 },
      { id: 'c2c-e4', from: 'c-gateway', to: 'c-marketplace', path: 'M 377 142 L 377 164' },
      { id: 'c2c-e5', from: 'c-gateway', to: 'c-state', path: 'M 470 128 L 478 128 L 478 190 L 486 190' },
      { id: 'c2c-e6', from: 'c-gateway', to: 'c-rest', path: 'M 284 134 L 274 134 L 274 379 L 284 379' },
      { id: 'c2c-e7', from: 'c-gateway', to: 'c-workflow', path: 'M 470 142 L 478 142 L 478 283 L 579 283 L 579 334' },
      { id: 'c2c-e8', from: 'c-gateway', to: 'c-mcp', path: 'M 274 379 L 274 491 L 284 491' },
      { id: 'c2c-e9', from: 'c-registry', to: 'c-state', dashed: true, path: 'M 672 478 L 696 478 L 696 207 L 672 207' },
      { id: 'c2c-e10', from: 'c-registry', to: 'c-redis', dashed: true, path: 'M 672 504 L 702 504 L 702 140 L 730 140' },
      { id: 'c2c-e11', from: 'c-gateway', to: 'c-redis', path: 'M 470 86 L 478 86 L 478 44 L 702 44 L 702 96 L 730 96' },
      { id: 'c2c-e12', from: 'c-node-agent', to: 'c-gateway', protocol: 'WSS', dashed: true, path: 'M 128 334 L 128 283 L 266 283 L 266 112 L 284 112', lx: 196, ly: 277 },
      { id: 'c2c-e13', from: 'c-node-agent', to: 'c-sandbox', dashed: true, path: 'M 128 424 L 128 446' },
    ],
  },

  /* ─── C3-A: Plugin Execution & 3-Axis Trust Boundary ─────────────── */
  'c3-execution': {
    id: 'c3-execution',
    level: 'C3',
    kind: 'graph',
    title: {
      en: 'Plugin Execution & 3-Axis Trust Boundary',
      ru: 'Исполнение плагинов и 3 оси доверия',
    },
    subtitle: {
      en: 'Every call intersects Caller RBAC, Manifest Capability Governance, and transparent ExecutionScope before reaching a backend.',
      ru: 'Каждый вызов пересекает RBAC вызывающего, манифест прав плагина и прозрачный ExecutionScope до попадания в бэкенд исполнения.',
    },
    width: 920,
    height: 430,
    groups: [
      {
        id: 'axes',
        label: { en: 'Three Orthogonal Enforcement Axes', ru: 'Три ортогональных оси контроля' },
        x: 244,
        y: 22,
        w: 240,
        h: 386,
        tone: 'accent',
      },
      {
        id: 'backends',
        label: { en: 'Execution Backends (factory.ts)', ru: 'Бэкенды исполнения (factory.ts)' },
        x: 690,
        y: 22,
        w: 214,
        h: 386,
      },
    ],
    nodes: [
      {
        id: 'manifest',
        kind: 'component',
        title: { en: 'ManifestV3', ru: 'Манифест kb.plugin/3' },
        tech: 'PermissionSpec · settings',
        desc: {
          en: 'Declares fs, network, env, shell, invoke, state, quotas, platform.*, and settings.userOverridable upfront.',
          ru: 'Заранее объявляет права на fs, network, env, shell, invoke, state, квоты, platform.* и настройки.',
        },
        paths: ['core/plugin-contracts/src/manifest.ts', 'core/plugin-contracts/src/permissions.ts'],
        symbols: ['ManifestV3', 'PermissionSpec'],
        x: 18,
        y: 162,
        w: 196,
        h: 104,
      },
      {
        id: 'axis-b',
        kind: 'component',
        title: { en: 'Axis B · Caller RBAC', ru: 'Ось B · RBAC вызывающего' },
        tech: 'Tier 1 + Tier 2 PDP',
        desc: {
          en: 'Checks plugin:<id>:access perimeter plus granular requiredPermissions with optimistic policyRevision.',
          ru: 'Проверяет периметр plugin:<id>:access и гранулярные requiredPermissions с контролем policyRevision.',
        },
        paths: ['services/gateway/auth', 'core/plugin-runtime/src/platform'],
        symbols: ['UnifiedPolicyDecisionPoint'],
        x: 262,
        y: 62,
        w: 204,
        h: 92,
      },
      {
        id: 'axis-a',
        kind: 'component',
        title: { en: 'Axis A · Governance', ru: 'Ось A · Права плагина' },
        tech: 'applyPluginGovernance',
        desc: {
          en: 'Wraps ADAPTER_REGISTRY slots or substitutes createDeniedService stubs. Even Owner (*) never bypasses Axis A.',
          ru: 'Оборачивает слоты ADAPTER_REGISTRY или подставляет заглушки отказа. Даже Owner (*) не обходит ось A.',
        },
        paths: ['core/plugin-runtime/src/platform/pipeline.ts', 'core/plugin-runtime/src/platform/adapter-registry.ts'],
        symbols: ['applyPluginGovernance', 'createDeniedService'],
        x: 262,
        y: 172,
        w: 204,
        h: 92,
      },
      {
        id: 'axis-c',
        kind: 'component',
        title: { en: 'Axis C · ExecutionScope', ru: 'Ось C · ExecutionScope' },
        tech: 'v1/t:<t>/p:<p>/pl:<pl>/',
        desc: {
          en: 'Transparently prefixes cache, storage, vectors, and SHA-256 doc collections. Blocks sys__* and auth:* namespaces.',
          ru: 'Прозрачно префиксует кэш, файлы, векторы и SHA-256 коллекции БД. Блокирует sys__* и auth:*.',
        },
        paths: ['core/plugin-runtime/src/platform/execution-scope.ts', 'core/plugin-runtime/src/platform/database-governance.ts'],
        symbols: ['normalizeExecutionScope'],
        x: 262,
        y: 282,
        w: 204,
        h: 92,
      },
      {
        id: 'router',
        kind: 'container',
        title: { en: 'Execution Router', ru: 'Роутер исполнения' },
        tech: 'RoutingBackend',
        desc: {
          en: 'Dispatches auto/in-process/worker-pool/container. Standalone subprocess mode is retired in favor of worker-pool.',
          ru: 'Выбирает auto/in-process/worker-pool/container. Режим subprocess заменён на worker-pool.',
        },
        paths: ['core/plugin-execution-factory/src/factory.ts', 'core/plugin-execution-factory/src/isolated-backend.ts'],
        symbols: ['createIsolatedExecutionBackend', 'buildRoutingBackend', 'NormalizingExecutionBackend'],
        x: 510,
        y: 162,
        w: 156,
        h: 104,
      },
      {
        id: 'in-proc',
        kind: 'component',
        title: { en: 'in-process', ru: 'in-process' },
        tech: 'Trusted · fast local CLI',
        desc: {
          en: 'Runs inside the host/runtime Node.js process with ALS platformContext. Cooperative governance only.',
          ru: 'Запуск внутри процесса Node.js с ALS platformContext. Кооперативный контроль для доверенного кода.',
        },
        paths: ['core/plugin-execution-factory/src/backends/in-process.ts'],
        x: 708,
        y: 62,
        w: 178,
        h: 88,
      },
      {
        id: 'worker',
        kind: 'component',
        title: { en: 'worker-pool', ru: 'worker-pool' },
        tech: 'Trusted · IPC proxy',
        desc: {
          en: 'Pooled child workers talking to createHostGovernedIpcPlatform over StdioPlatformServer (allowlisted adapters only).',
          ru: 'Пул воркеров через StdioPlatformServer IPC к createHostGovernedIpcPlatform (только разрешённые адаптеры).',
        },
        paths: ['core/plugin-execution-factory/src/backends/worker-pool/backend.ts', 'core/plugin-runtime/src/platform/host-ipc-governance.ts'],
        symbols: ['computeAllowedIpcAdapters'],
        x: 708,
        y: 172,
        w: 178,
        h: 92,
      },
      {
        id: 'container',
        kind: 'remote',
        title: { en: 'container (OCI)', ru: 'container (OCI)' },
        tech: 'kb-sandbox-runner · UID 10001',
        desc: {
          en: 'Hardened sandbox: --read-only, --cap-drop=ALL, --network=none, 512m RAM, .git/hooks & .kb protected.',
          ru: 'Усиленная песочница: --read-only, --cap-drop=ALL, --network=none, 512m RAM, защита .git/hooks и .kb.',
        },
        paths: ['core/plugin-execution-factory/src/container-spec.ts', 'adapters/environment-docker/src/index.ts'],
        symbols: ['createContainerExecutionSpec'],
        x: 708,
        y: 286,
        w: 178,
        h: 92,
      },
    ],
    edges: [
      { id: 'c3e-1', from: 'manifest', to: 'axis-b', path: 'M 214 195 L 234 195 L 234 108 L 262 108' },
      { id: 'c3e-2', from: 'manifest', to: 'axis-a', path: 'M 214 214 L 262 214' },
      { id: 'c3e-3', from: 'manifest', to: 'axis-c', path: 'M 214 233 L 234 233 L 234 328 L 262 328' },
      { id: 'c3e-4', from: 'axis-b', to: 'router', path: 'M 466 108 L 488 108 L 488 195 L 510 195' },
      { id: 'c3e-5', from: 'axis-a', to: 'router', path: 'M 466 214 L 510 214' },
      { id: 'c3e-6', from: 'axis-c', to: 'router', path: 'M 466 328 L 488 328 L 488 233 L 510 233' },
      { id: 'c3e-7', from: 'router', to: 'in-proc', path: 'M 666 195 L 686 195 L 686 106 L 708 106' },
      { id: 'c3e-8', from: 'router', to: 'worker', path: 'M 666 214 L 708 214' },
      { id: 'c3e-9', from: 'router', to: 'container', path: 'M 666 233 L 686 233 L 686 332 L 708 332' },
    ],
  },

  /* ─── C3-B: Platform MCP Governance & Proposals ──────────────────── */
  'c3-mcp-governance': {
    id: 'c3-mcp-governance',
    level: 'C3',
    kind: 'graph',
    title: {
      en: 'Platform MCP Governance & Approvals',
      ru: 'Реестр MCP, права useMcp() и подтверждения',
    },
    subtitle: {
      en: 'Shared registry owned by the platform, additive personal connections, SSRF/DNS pinning, and human-only change approvals.',
      ru: 'Платформенный реестр MCP, аддитивные личные подключения, защита от SSRF/DNS-rebinding и ручное подтверждение правок.',
    },
    width: 920,
    height: 410,
    groups: [
      {
        id: 'gov-zone',
        label: { en: 'Governance & Policy Layer', ru: 'Слой политик и прав' },
        x: 244,
        y: 22,
        w: 412,
        h: 366,
        tone: 'accent',
      },
    ],
    nodes: [
      {
        id: 'plugin-hook',
        kind: 'component',
        title: { en: 'Plugin · useMcp()', ru: 'Плагин · useMcp()' },
        tech: '@kb-labs/sdk · useConfig()',
        desc: {
          en: 'Calls external MCP tools through IMcpClient without bundling @modelcontextprotocol/sdk or touching secrets.',
          ru: 'Вызывает внешние MCP-инструменты через IMcpClient без собственных секретов и SDK-зависимостей.',
        },
        paths: ['shared/command-kit/src/helpers/use-mcp.ts', 'shared/command-kit/src/helpers/use-config.ts'],
        symbols: ['useMcp', 'IMcpClient', 'useConfig'],
        x: 20,
        y: 78,
        w: 190,
        h: 88,
      },
      {
        id: 'ext-agent',
        kind: 'person',
        title: { en: 'Agent / MCP Client', ru: 'Внешний AI-агент' },
        tech: 'kb_mcp_propose_server',
        desc: {
          en: 'External agent cannot edit MCP config directly; submits proposals pinned to active projectId.',
          ru: 'Внешний агент не правит конфиг напрямую — отправляет запрос на изменение с привязкой к projectId.',
        },
        paths: ['services/mcp/app/src/mcp/mcp-propose-server.ts'],
        x: 20,
        y: 244,
        w: 190,
        h: 88,
      },
      {
        id: 'wrap',
        kind: 'component',
        title: { en: 'wrapMcpClient', ru: 'wrapMcpClient' },
        tech: 'McpProxy IPC · Intersection',
        desc: {
          en: 'Computes manifest grant ∩ caller RBAC ∩ policy ∩ server allowlist; gates user-scope personal servers.',
          ru: 'Пересекает права манифеста, RBAC, политику и allowlist сервера; проверяет допуск к личным серверам.',
        },
        paths: ['core/plugin-runtime/src/platform/mcp-governance.ts', 'core/ipc/src/proxy/mcp-proxy.ts'],
        symbols: ['wrapMcpClient', 'isEligibleForPersonalMcp'],
        x: 266,
        y: 54,
        w: 176,
        h: 92,
      },
      {
        id: 'client',
        kind: 'component',
        title: { en: 'PlatformMcpClient', ru: 'PlatformMcpClient' },
        tech: 'JSON-RPC 2.0 · 10s timeout',
        desc: {
          en: 'Reloads effective servers before every callTool, pins DNS addresses, blocks 3xx redirects, and sanitizes stdio env.',
          ru: 'Перечитывает конфиг перед каждым callTool, пинит DNS, блокирует 3xx и чистит env для stdio.',
        },
        paths: ['core/runtime/src/adapters/mcp-client-adapter.ts'],
        symbols: ['PlatformMcpClient', 'requestPinned'],
        x: 462,
        y: 54,
        w: 176,
        h: 92,
      },
      {
        id: 'store',
        kind: 'store',
        title: { en: '3-Scope Registry', ru: 'Реестр (3 уровня)' },
        tech: 'platform ⊕ project ∪ user',
        desc: {
          en: 'Platform (.kb/mcp-servers.json) overridden by project; additive user connections reject ID shadowing (409 KB_CONFIG_CONFLICT).',
          ru: 'Уровень platform дополняется project и аддитивным user (перекрытие общего ID отклоняется с 409 KB_CONFIG_CONFLICT).',
        },
        paths: ['core/config/src/mcp-servers-store.ts'],
        symbols: ['mergeEffectiveMcpServers', 'applyMcpServerChangeIfHashMatches'],
        x: 462,
        y: 166,
        w: 176,
        h: 92,
      },
      {
        id: 'policy',
        kind: 'component',
        title: { en: 'mcp-target-policy', ru: 'Политика целей SSRF' },
        tech: '${KB_MCP_*} refs only',
        desc: {
          en: 'Forbids stdio in secured mode; blocks loopback, private, link-local, NAT64, and metadata hosts before connecting.',
          ru: 'Запрещает stdio в secured; блокирует loopback, приватные, link-local, NAT64 и metadata-адреса.',
        },
        paths: ['core/config/src/mcp-target-policy.ts'],
        symbols: ['assertSafeMcpTarget', 'buildSanitizedStdioEnv'],
        x: 462,
        y: 276,
        w: 176,
        h: 92,
      },
      {
        id: 'proposals',
        kind: 'component',
        title: { en: 'Proposal Service', ru: 'Сервис запросов' },
        tech: 'operatorOnly · Activity',
        desc: {
          en: 'Opens human-only approval cards in Activity Center (host:mcp-server-approvals); writes via SHA-256 CAS on approve.',
          ru: 'Создаёт карточки operatorOnly в Activity Center; применяет правку по SHA-256 CAS только после одобрения человеком.',
        },
        paths: ['services/host/app/src/mcp-server-proposals.ts', 'services/host/app/src/platform-mcp-routes.ts'],
        symbols: ['McpServerProposalService', 'authorizeMcpProposalActor'],
        x: 266,
        y: 244,
        w: 176,
        h: 92,
      },
      {
        id: 'remote-mcp',
        kind: 'external',
        title: { en: 'External MCP Server', ru: 'Внешний MCP-сервер' },
        tech: 'HTTP · SSE · local stdio',
        desc: {
          en: 'Third-party tool server reached only after target policy validation, secret ref resolution, and tool allowlist check.',
          ru: 'Сторонний сервер инструментов; соединение открывается только после проверок SSRF, секретов и allowlist.',
        },
        paths: ['core/runtime/src/adapters/mcp-client-adapter.ts'],
        x: 694,
        y: 54,
        w: 204,
        h: 92,
      },
      {
        id: 'operator',
        kind: 'person',
        title: { en: 'Human Operator', ru: 'Оператор (Studio)' },
        tech: 'Activity Center · CSRF',
        desc: {
          en: 'Reviews and approves/declines MCP proposals in Studio Activity Center using a verified browser-operator session.',
          ru: 'Одобряет или отклоняет запросы в Activity Center с проверенной браузерной сессией.',
        },
        paths: ['studio/app/src/modules/admin/platform-mcp-page.tsx'],
        x: 694,
        y: 244,
        w: 204,
        h: 92,
      },
    ],
    edges: [
      { id: 'c3m-1', from: 'plugin-hook', to: 'wrap', path: 'M 210 108 L 266 108' },
      { id: 'c3m-2', from: 'wrap', to: 'client', path: 'M 442 100 L 462 100' },
      { id: 'c3m-3', from: 'client', to: 'remote-mcp', protocol: 'JSON-RPC', path: 'M 638 100 L 694 100', lx: 666, ly: 88 },
      { id: 'c3m-4', from: 'client', to: 'store', path: 'M 550 146 L 550 166' },
      { id: 'c3m-5', from: 'client', to: 'policy', path: 'M 638 130 L 650 130 L 650 322 L 638 322' },
      { id: 'c3m-6', from: 'ext-agent', to: 'proposals', protocol: 'propose', path: 'M 210 288 L 266 288', lx: 238, ly: 278 },
      { id: 'c3m-7', from: 'plugin-hook', to: 'proposals', dashed: true, path: 'M 210 142 L 236 142 L 236 270 L 266 270' },
      { id: 'c3m-8', from: 'proposals', to: 'store', protocol: 'CAS', path: 'M 442 268 L 452 268 L 452 212 L 462 212', lx: 452, ly: 200 },
      { id: 'c3m-9', from: 'operator', to: 'proposals', protocol: 'approve', dashed: true, path: 'M 694 290 L 664 290 L 664 380 L 354 380 L 354 336', lx: 508, ly: 394 },
    ],
  },

  /* ─── C4-A: Sequence — Inbound & Outbound MCP Tool Call ──────────── */
  'c4-mcp-sequence': {
    id: 'c4-mcp-sequence',
    level: 'C4',
    kind: 'sequence',
    title: {
      en: 'Sequence: Inbound & Outbound MCP Call',
      ru: 'Последовательность: входящий и исходящий вызов MCP',
    },
    subtitle: {
      en: 'Exact runtime path from an external coding agent request to a governed outbound MCP tool call.',
      ru: 'Полный путь запроса от внешнего AI-агента до управляемого вызова внешнего MCP-сервера.',
    },
    participants: [
      { id: 'agent', label: { en: 'AI Agent', ru: 'AI-агент' }, sublabel: 'kbl_pat_*' },
      { id: 'gw', label: { en: 'Gateway', ru: 'Gateway' }, sublabel: 'project-routing' },
      { id: 'guard', label: { en: 'Guard', ru: 'Guard' }, sublabel: 'FD-3 token' },
      { id: 'mcp', label: { en: 'McpDaemon', ru: 'McpDaemon' }, sublabel: 'services/mcp' },
      { id: 'plugin', label: { en: 'Plugin', ru: 'Плагин' }, sublabel: 'useMcp()' },
      { id: 'client', label: { en: 'McpClient', ru: 'McpClient' }, sublabel: 'DNS pin' },
      { id: 'ext', label: { en: 'Ext MCP', ru: 'Внешний MCP' }, sublabel: 'JSON-RPC' },
    ],
    steps: [
      {
        id: 'm1', num: '01', from: 'agent', to: 'gw', protocol: 'HTTP',
        label: { en: 'POST /api/v1/projects/:id/mcp', ru: 'POST /api/v1/projects/:id/mcp' },
        detail: {
          en: 'Gateway verifies kbl_pat_* (localMcpAuth defaults to required), checks allowedProjectIds, computes scoped permissions via PDP, strips client x-kb-auth-* headers, and stamps signed internal headers.',
          ru: 'Gateway проверяет kbl_pat_* (localMcpAuth по умолчанию required), allowedProjectIds, считает права через PDP, очищает клиентские x-kb-auth-* и ставит подписанные внутренние заголовки.',
        },
        paths: ['services/gateway/app/src/project-routing.ts'],
        symbols: ['authorizeAndStampProjectIdentity', 'forwardedIdentityHeaders'],
      },
      {
        id: 'm2', num: '02', from: 'gw', to: 'guard', protocol: 'FD-3',
        label: { en: 'Acquire runtime & forward /mcp/', ru: 'Получить рантайм и передать /mcp/' },
        detail: {
          en: 'ProjectRuntimeManager lazily spawns/acquires the per-project OS process and attaches x-kb-runtime-token (delivered via FD 3) plus x-kb-runtime-project.',
          ru: 'ProjectRuntimeManager лениво поднимает процесс проекта и передаёт x-kb-runtime-token (через FD 3) и x-kb-runtime-project.',
        },
        paths: ['services/host/app/src/project-runtime/manager.ts', 'services/project-runtime/app/src/guard.ts'],
        symbols: ['createRuntimeGuard', 'tokenMatches'],
      },
      {
        id: 'm3', num: '03', from: 'guard', to: 'mcp', protocol: 'HMAC',
        label: { en: 'Verify token & stamp execution proof', ru: 'Проверить токен и HMAC-доказательство' },
        detail: {
          en: 'Runtime Guard constant-time verifies x-kb-runtime-token, strips runtime tokens, attaches HMAC command execution proof, and forwards to co-located McpDaemonServer.',
          ru: 'Guard за константное время проверяет x-kb-runtime-token, добавляет HMAC-доказательство и проксирует запрос в McpDaemonServer.',
        },
        paths: ['services/project-runtime/app/src/guard.ts', 'services/mcp/app/src/server.ts'],
        symbols: ['createProjectCommandExecutionProof', 'McpDaemonServer'],
      },
      {
        id: 'm4', num: '04', from: 'mcp', to: 'plugin', protocol: 'v3 exec',
        label: { en: 'Filter tools (60s) & executeCommandV3', ru: 'Фильтр (60с) и executeCommandV3' },
        detail: {
          en: 'resolveVisibleTools() caches RBAC-filtered tools for 60s. On CallTool, re-checks live RBAC + JSON Schema, binds PluginCallerDescriptor, and invokes executeCommandV3.',
          ru: 'resolveVisibleTools() кэширует доступные инструменты на 60с. Перед вызовом повторно проверяются RBAC, JSON Schema и передаётся PluginCallerDescriptor.',
        },
        paths: ['services/mcp/app/src/mcp/request-handler.ts', 'services/mcp/app/src/mcp/tool-router.ts', 'cli/runtime/src/v3/execute-command.ts'],
        symbols: ['resolveVisibleTools', 'executeToolCall', 'callTool'],
      },
      {
        id: 'm5', num: '05', from: 'plugin', to: 'client', protocol: 'IPC',
        label: { en: 'useMcp().callTool (3-way intersection)', ru: 'useMcp().callTool (пересечение прав)' },
        detail: {
          en: 'In worker-pool, calls cross McpProxy IPC. Host wrapMcpClient enforces manifest grant ∩ caller RBAC ∩ policy (and gates personal user-scope servers to non-delegated humans).',
          ru: 'В worker-pool вызов идёт через McpProxy IPC. wrapMcpClient проверяет пересечение прав манифеста, RBAC и политики (личные серверы доступны только человеку).',
        },
        paths: ['shared/command-kit/src/helpers/use-mcp.ts', 'core/ipc/src/proxy/mcp-proxy.ts', 'core/plugin-runtime/src/platform/mcp-governance.ts'],
        symbols: ['wrapMcpClient', 'isToolCallPermitted', 'isEligibleForPersonalMcp'],
      },
      {
        id: 'm6', num: '06', from: 'client', to: 'ext', protocol: 'JSON-RPC',
        label: { en: 'SSRF check, DNS pin & tools/call', ru: 'SSRF-проверка, DNS pin и tools/call' },
        detail: {
          en: 'Reloads effective 3-scope registry, validates target via assertSafeMcpTarget (blocks stdio in secured + private/metadata IPs), resolves ${KB_MCP_*} refs, pins DNS, and rejects 3xx redirects.',
          ru: 'Перечитывает 3-уровневый реестр, проверяет цель (блокирует stdio в secured и приватные IP), подставляет ${KB_MCP_*}, пинит DNS и отклоняет 3xx.',
        },
        paths: ['core/runtime/src/adapters/mcp-client-adapter.ts', 'core/config/src/mcp-target-policy.ts'],
        symbols: ['assertSafeMcpTarget', 'requestPinned', 'resolveMcpSecretRefs'],
      },
      {
        id: 'm7', num: '07', from: 'ext', to: 'agent', protocol: 'Result', dashed: true, tone: 'success',
        label: { en: 'Redacted result & audit entry', ru: 'Очищенный результат и запись аудита' },
        detail: {
          en: 'Note: when an agent connects to >32 tools, MCPToolPack (plugins/agents) switches to bounded *_search / *_call tools to keep context compact. Result is logged to PlatformAuditStore.',
          ru: 'При >32 инструментах клиент MCPToolPack (plugins/agents) автоматически переходит на пару *_search / *_call. Вызов фиксируется в PlatformAuditStore.',
        },
        paths: ['plugins/agents/src/mcp/client/mcp-tool-pack.ts', 'services/mcp/app/src/bootstrap.ts'],
        symbols: ['MCPToolPack.createCatalogTools', 'projectMcpUiProvider'],
      },
    ],
  },

  /* ─── C4-B: Sequence — Staged Adapter Config & Two-Phase Restart ─── */
  'c4-restart-sequence': {
    id: 'c4-restart-sequence',
    level: 'C4',
    kind: 'sequence',
    title: {
      en: 'Sequence: Staged Adapter Config & Async Restart',
      ru: 'Последовательность: черновик адаптеров и двухфазный рестарт',
    },
    subtitle: {
      en: 'Zero-corruption config edits with active-work guard, 202 async handoff, bootId verification, and automatic rollback.',
      ru: 'Безопасная смена адаптеров с блокировкой активной работы, 202 Accepted, проверкой bootId и автооткатом.',
    },
    participants: [
      { id: 'studio', label: { en: 'Studio UI', ru: 'Studio UI' }, sublabel: 'adapters-editor' },
      { id: 'host', label: { en: 'Host API', ru: 'Host API' }, sublabel: 'platform-adapters' },
      { id: 'cfg', label: { en: 'Config Store', ru: 'Config Store' }, sublabel: 'staged / LKG' },
      { id: 'launch', label: { en: 'Launcher', ru: 'Лаунчер' }, sublabel: 'kb-create (Go)' },
      { id: 'newhost', label: { en: 'New kb-host', ru: 'Новый kb-host' }, sublabel: '/health?fresh=1' },
    ],
    steps: [
      {
        id: 'r1', num: '01', from: 'studio', to: 'host', protocol: 'PATCH',
        label: { en: 'PATCH /api/v1/admin/platform/adapters', ru: 'PATCH /api/v1/admin/platform/adapters' },
        detail: {
          en: 'Enforces browser-operator session, same-origin CSRF, platform-settings:write, and blocks authProvider / gateway.auth.* (409 KB_AUTH_OWNER_PROTECTED).',
          ru: 'Проверяет сессию browser-operator, CSRF, platform-settings:write и блокирует authProvider / gateway.auth.* (409 KB_AUTH_OWNER_PROTECTED).',
        },
        paths: ['services/host/app/src/platform-adapters-routes.ts'],
        symbols: ['authorizePlatformAdminMutation', 'isAuthProtectedTarget'],
      },
      {
        id: 'r2', num: '02', from: 'host', to: 'cfg', protocol: 'Lock',
        label: { en: 'Write kb.config.staged.jsonc (live untouched)', ru: 'Записать kb.config.staged.jsonc' },
        detail: {
          en: 'stagePlatformAdapterPatch acquires lock, validates optimistic expectedRevision, rejects plaintext secrets (only ${ENV_VAR}), clears prior slot options on provider change, and writes staged files atomically.',
          ru: 'stagePlatformAdapterPatch берёт lock, проверяет expectedRevision, отклоняет сырые секреты (только ${ENV_VAR}) и атомарно сохраняет черновую ревизию.',
        },
        paths: ['core/config/src/platform-adapter-config.ts'],
        symbols: ['stagePlatformAdapterPatch', 'validateSecretEnvReference'],
      },
      {
        id: 'r3', num: '03', from: 'studio', to: 'host', protocol: 'POST',
        label: { en: 'POST /api/v1/admin/platform/restart', ru: 'POST /api/v1/admin/platform/restart' },
        detail: {
          en: 'Host forwards priorBootId and targetConfigRevision to the launcher loopback control channel (control.json bearer token, empty Origin).',
          ru: 'Host передаёт priorBootId и targetConfigRevision в loopback-канал лаунчера (токен из control.json).',
        },
        paths: ['services/host/app/src/launcher-control-client.ts'],
        symbols: ['LauncherControlClient.prepareRestart'],
      },
      {
        id: 'r4', num: '04', from: 'host', to: 'launch', protocol: 'Prepare',
        label: { en: 'POST /v1/host/restart/prepare (check active work)', ru: 'POST /v1/host/restart/prepare (активная работа)' },
        detail: {
          en: 'Acquires restart lock and queries GET /v1/active-work. If work is running (and !interrupt), returns 409 KB_RESTART_WORK_IN_FLIGHT. Otherwise persists status="prepared" (rst_<hex>) with 15s expiry timer.',
          ru: 'Берёт lock и опрашивает GET /v1/active-work. При активных задачах (без interrupt) возвращает 409 KB_RESTART_WORK_IN_FLIGHT. Иначе пишет status="prepared" с таймером 15с.',
        },
        paths: ['tools/kb-create/v2/supervisor/async_restart.go', 'services/host/app/src/active-work-control.ts'],
        symbols: ['Supervisor.prepareRestart', 'RestartWorkInFlight'],
        tone: 'warning',
      },
      {
        id: 'r5', num: '05', from: 'host', to: 'studio', protocol: '202', dashed: true,
        label: { en: 'Flush 202 Accepted → finish → commit', ru: 'Отдать 202 Accepted → finish → commit' },
        detail: {
          en: 'Host flushes 202 Accepted to Studio BEFORE stopping itself, then fires commitRestart(operationId) inside reply.raw.once("finish").',
          ru: 'Host успевает вернуть 202 Accepted браузеру ДО остановки, и только в reply.raw.once("finish") вызывает commitRestart(operationId).',
        },
        paths: ['services/host/app/src/platform-adapters-routes.ts', 'tools/kb-create/v2/control/server.go'],
        symbols: ['Supervisor.commitRestart'],
        tone: 'accent',
      },
      {
        id: 'r6', num: '06', from: 'launch', to: 'cfg', protocol: 'Promote',
        label: { en: 'Backup last-known-good & promote staged', ru: 'Бэкап last-known-good и активация staged' },
        detail: {
          en: 'Re-checks active work, backs up live kb.config.jsonc → kb.config.last-known-good.jsonc, atomically promotes staged config, and removes staged files.',
          ru: 'Повторно проверяет активную работу, сохраняет kb.config.last-known-good.jsonc, атомарно применяет staged и чистит черновик.',
        },
        paths: ['tools/kb-create/v2/host/staged_config.go'],
        symbols: ['ActivateStagedConfig'],
      },
      {
        id: 'r7', num: '07', from: 'launch', to: 'newhost', protocol: 'Verify',
        label: { en: 'Start host · verify bootId, revision & /ready', ru: 'Старт · проверка bootId, revision и /ready' },
        detail: {
          en: 'Stops prior process, starts new kb-host, probes GET /health?fresh=1 (new bootId !== priorBootId and activeConfigRevision === target) and GET /ready.',
          ru: 'Останавливает старый процесс, запускает новый kb-host, проверяет GET /health?fresh=1 (новый bootId и целевой revision) и GET /ready.',
        },
        paths: ['tools/kb-create/v2/supervisor/async_restart.go', 'services/gateway/app/src/server.ts'],
        symbols: ['verifyRestartedHost', 'ProbeHealthMeta', 'ProbeReady'],
        tone: 'success',
      },
      {
        id: 'r8', num: '08', from: 'launch', to: 'cfg', protocol: 'Finalize', dashed: true, tone: 'danger',
        label: { en: 'OK: Confirm LKG · Fail: Restore LKG (rolled-back)', ru: 'OK: обновить LKG · Сбой: автооткат LKG' },
        detail: {
          en: 'On success, ConfirmActiveConfig updates last-known-good and sets status="succeeded". On start/verify failure, stops failed runner, calls RestoreLastKnownGoodConfig, restarts prior revision, and sets status="rolled-back".',
          ru: 'При успехе ConfirmActiveConfig фиксирует last-known-good (succeeded). При сбое запускает RestoreLastKnownGoodConfig и возвращает рабочую ревизию (rolled-back).',
        },
        paths: ['tools/kb-create/v2/host/staged_config.go'],
        symbols: ['ConfirmActiveConfig', 'RestoreLastKnownGoodConfig'],
      },
    ],
  },

  /* ─── C3-C: Distributed Node Fleet & Pull-Lease Split ────────────── */
  'c3-node-fleet': {
    id: 'c3-node-fleet',
    level: 'C3',
    kind: 'graph',
    title: {
      en: 'Node Fleet & Pull-Lease Split',
      ru: 'Флот нод и разделение Control / Execution Plane',
    },
    subtitle: {
      en: 'Control Plane (kb-gateway) dispatches workspace: "none" locally and coordinates outbound-only kb-host-agent workers via durable pull-leases.',
      ru: 'Control Plane (kb-gateway) выполняет workspace: "none" локально и координирует исходящие воркеры kb-host-agent через очередь pull-leases.',
    },
    width: 980,
    height: 450,
    groups: [
      {
        id: 'cp',
        label: { en: 'Control Plane · kb-gateway', ru: 'Control Plane · kb-gateway' },
        sublabel: { en: 'KB_DISTRIBUTED_EXECUTION=true', ru: 'KB_DISTRIBUTED_EXECUTION=true' },
        x: 16,
        y: 16,
        w: 438,
        h: 418,
        tone: 'accent',
      },
      {
        id: 'ep',
        label: { en: 'Execution Plane · kb-host-agent', ru: 'Execution Plane · kb-host-agent' },
        sublabel: { en: 'Outbound only · no inbound ports', ru: 'Outbound only · no inbound ports' },
        x: 526,
        y: 16,
        w: 438,
        h: 418,
        tone: 'remote',
      },
    ],
    nodes: [
      {
        id: 'exec-route',
        kind: 'component',
        title: { en: 'POST /api/v1/execute', ru: 'POST /api/v1/execute' },
        tech: 'workspace: none | read | write',
        desc: {
          en: 'Routes workspace: "none" handlers directly to the Control-Plane sandbox without waking nodes. Workspace handlers enqueue into ExecutionLeaseQueue (or dispatch over WSS).',
          ru: 'Направляет обработчики workspace: "none" прямо в локальную песочницу Control Plane, не будя ноды. Остальные задачи ставит в ExecutionLeaseQueue (или шлёт по WSS).',
        },
        paths: ['services/gateway/app/src/execute/routes.ts'],
        symbols: ['registerExecuteRoutes', 'getHandlerWorkspaceMode'],
        x: 34,
        y: 54,
        w: 192,
        h: 86,
      },
      {
        id: 'cp-subproc',
        kind: 'component',
        title: { en: 'Control-Plane Sandbox', ru: 'Control-Plane Sandbox' },
        tech: 'workspace: none · 0o500 tmp',
        desc: {
          en: 'Runs stateless metadata and control-plane plugin handlers inside an isolated subprocess over an empty 0o500 temp directory.',
          ru: 'Выполняет лёгкие обработчики без доступа к репозиторию в отдельном подпроцессе с пустым каталогом 0o500.',
        },
        paths: ['services/gateway/app/src/bootstrap.ts'],
        symbols: ['defaultControlPlaneExecutor'],
        x: 242,
        y: 54,
        w: 194,
        h: 86,
      },
      {
        id: 'lease-queue',
        kind: 'store',
        title: { en: 'ExecutionLeaseQueue', ru: 'ExecutionLeaseQueue' },
        tech: 'CAS claims · monotonic epoch',
        desc: {
          en: 'Durable pull-lease queue backed by 4 IDocumentDatabase collections with CAS claims, sticky interactive affinity, clean-ref workflow isolation, 15s stale sweeper, and ExecutionMeteringJournal.',
          ru: 'Персистентная очередь pull-leases в 4 коллекциях IDocumentDatabase: CAS-захват, sticky affinity для чата, изоляция clean-ref для воркфлоу, сборщик протухших лизов (15 с) и журнал метрик.',
        },
        paths: ['services/gateway/core/src/lease-queue.ts', 'services/gateway/core/src/metering-journal.ts'],
        symbols: ['ExecutionLeaseQueue', 'claimNextForHost', 'drainHost', 'expireStaleLeases'],
        x: 34,
        y: 162,
        w: 192,
        h: 112,
      },
      {
        id: 'host-reg',
        kind: 'component',
        title: { en: 'HostRegistry & WS Hub', ru: 'HostRegistry & WS Hub' },
        tech: 'kbl_enroll_* -> kbl_host_*',
        desc: {
          en: 'Issues single-use kbl_enroll_* tokens, exchanges them for kbl_host_* machine tokens, tracks hardware passports, manages project assignments, and bridges reverse adapter:call RPCs.',
          ru: 'Выпускает одноразовые kbl_enroll_*, обменивает их на токены kbl_host_*, хранит аппаратный паспорт ноды, привязки к проектам и проксирует обратные вызовы adapter:call.',
        },
        paths: [
          'services/gateway/app/src/hosts/registry.ts',
          'services/gateway/app/src/hosts/ws-handler.ts',
          'services/gateway/core/src/dispatcher.ts',
        ],
        symbols: ['HostRegistry', 'createWsHandler', 'HostCallDispatcher'],
        x: 242,
        y: 162,
        w: 194,
        h: 112,
      },
      {
        id: 'snap-store',
        kind: 'store',
        title: { en: 'Snapshots & Log Ingest', ru: 'Snapshots & Log Ingest' },
        tech: '50 MiB manifests · RBAC logs',
        desc: {
          en: 'Stores workspace snapshot manifests (execution_workspace_snapshots, 50 MiB cap; not a direct S3 bucket yet) and ingests structured host logs gated by revocable logExportPermitUntil.',
          ru: 'Хранит манифесты снапшотов (коллекция execution_workspace_snapshots, лимит 50 МиБ; прямой S3-бэкенд — в дорожной карте) и принимает логи ноды с проверкой logExportPermitUntil и RBAC.',
        },
        paths: ['services/gateway/app/src/server.ts', 'services/gateway/app/src/hosts/log-ingest-routes.ts'],
        symbols: ['registerHostLogRoutes', 'mintLogExportPermit'],
        x: 34,
        y: 296,
        w: 402,
        h: 116,
      },
      {
        id: 'gw-client',
        kind: 'component',
        title: { en: 'GatewayClient (WSS)', ru: 'GatewayClient (WSS)' },
        tech: '30s heartbeat · adapter:call',
        desc: {
          en: 'Maintains the outbound WSS control channel to /hosts/connect with hello/connected handshake, 30s heartbeat, exponential backoff, and reverse adapter:call transport.',
          ru: 'Держит исходящий WSS-канал к /hosts/connect с рукопожатием hello/connected, heartbeat каждые 30 с, экспоненциальным backoff и обратным транспортом adapter:call.',
        },
        paths: [
          'services/gateway-host-agent/core/src/ws/gateway-client.ts',
          'services/gateway-host-agent/core/src/transport/gateway-transport.ts',
        ],
        symbols: ['GatewayClient', 'GatewayTransport'],
        x: 544,
        y: 54,
        w: 194,
        h: 108,
      },
      {
        id: 'lease-worker',
        kind: 'component',
        title: { en: 'PullLeaseWorker', ru: 'PullLeaseWorker' },
        tech: 'claim · renew · fence abort',
        desc: {
          en: 'Runs on hostType: "cloud" nodes. Polls leases/claim, renews leases before expiry, aborts execution immediately on 409/403 stale epoch fencing, and commits results.',
          ru: 'Работает на нодах с hostType: "cloud": забирает задачи из leases/claim, продлевает лиз, мгновенно отменяет работу при 409/403 (устаревший epoch) и фиксирует результат.',
        },
        paths: ['services/host-agent/app/src/lease-worker.ts', 'services/host-agent/app/src/daemon.ts'],
        symbols: ['PullLeaseWorker', 'executeClaimedCloudLeaseTask'],
        x: 544,
        y: 184,
        w: 194,
        h: 108,
      },
      {
        id: 'snap-logs',
        kind: 'component',
        title: { en: 'Snapshotter & LogShipper', ru: 'Snapshotter & LogShipper' },
        tech: 'rev_<sha256> · export permit',
        desc: {
          en: 'Computes deterministic rev_<sha256> workspace snapshots (excluding .git, .kb, node_modules, symlinks), syncs via Gateway, and ships redacted logs only while permitted.',
          ru: 'Считает детерминированные снапшоты rev_<sha256> (без .git, .kb, node_modules и симлинков), синхронизирует их через Gateway и отправляет очищенные логи только при активном разрешении.',
        },
        paths: ['services/host-agent/app/src/workspace-snapshot.ts', 'services/host-agent/app/src/log-shipper.ts'],
        symbols: ['materializeWorkspaceSnapshot', 'persistWorkspaceSnapshot', 'HostLogShipper'],
        x: 544,
        y: 314,
        w: 194,
        h: 98,
      },
      {
        id: 'exec-handler',
        kind: 'component',
        title: { en: 'ExecutionHandler', ru: 'ExecutionHandler' },
        tech: 'Ed25519 provenance · lock',
        desc: {
          en: 'Verifies @sha256 digest-pinned container image, Ed25519 runner provenance (kb.runner-provenance/1), marketplace.lock (kb.marketplace/3), and stages read-only /kb-runtime and /kb-plugin trees.',
          ru: 'Проверяет дайджест образа @sha256, подпись Ed25519 (kb.runner-provenance/1) и marketplace.lock (kb.marketplace/3), затем раскладывает неизменяемые /kb-runtime и /kb-plugin.',
        },
        paths: [
          'services/host-agent/app/src/handlers/execution-handler.ts',
          'services/host-agent/app/src/provenance.ts',
          'services/host-agent/app/src/handlers/local-plugin-resolver.ts',
        ],
        symbols: ['ExecutionHandler', 'verifyEd25519Signature', 'stageImmutablePluginRuntimeTree'],
        x: 754,
        y: 54,
        w: 192,
        h: 164,
      },
      {
        id: 'docker-cell',
        kind: 'remote',
        title: { en: 'Docker Capsule Cell', ru: 'Docker Capsule Cell' },
        tech: '--read-only · --network=none',
        desc: {
          en: 'Hardened ephemeral --rm container per invocation: UID 10001, --cap-drop=ALL, --read-only, --network=none, 512m RAM, readonly .git/.kb overlays. Sysbox/Firecracker/Kata are schema placeholders only.',
          ru: 'Усиленный одноразовый контейнер --rm на каждый вызов: UID 10001, --cap-drop=ALL, --read-only, --network=none, 512m RAM и read-only оверлеи .git/.kb. Sysbox/Firecracker/Kata пока только в схеме.',
        },
        paths: [
          'core/plugin-execution-factory/src/container-spec.ts',
          'adapters/environment-docker/src/index.ts',
        ],
        symbols: ['createContainerExecutionSpec', 'DockerEnvironmentAdapter'],
        x: 754,
        y: 240,
        w: 192,
        h: 172,
      },
    ],
    edges: [
      { id: 'nf-e1', from: 'exec-route', to: 'cp-subproc', path: 'M 226 97 L 242 97' },
      { id: 'nf-e2', from: 'exec-route', to: 'lease-queue', path: 'M 130 140 L 130 162' },
      { id: 'nf-e3', from: 'gw-client', to: 'host-reg', protocol: 'WSS', path: 'M 544 108 L 490 108 L 490 218 L 436 218', lx: 490, ly: 108 },
      { id: 'nf-e4', from: 'lease-worker', to: 'lease-queue', protocol: 'HTTPS', path: 'M 544 248 L 478 248 L 478 285 L 130 285 L 130 274', lx: 490, ly: 248 },
      { id: 'nf-e5', from: 'snap-logs', to: 'snap-store', protocol: 'PUT/POST', path: 'M 544 363 L 436 363', lx: 490, ly: 350 },
      { id: 'nf-e6', from: 'lease-worker', to: 'exec-handler', path: 'M 738 202 L 754 202' },
      { id: 'nf-e7', from: 'exec-handler', to: 'docker-cell', path: 'M 850 218 L 850 240' },
      { id: 'nf-e8', from: 'exec-handler', to: 'gw-client', dashed: true, path: 'M 754 108 L 738 108' },
      { id: 'nf-e9', from: 'lease-worker', to: 'snap-logs', path: 'M 641 292 L 641 314' },
    ],
  },

  /* ─── C4-C: Sequence — Node Enrollment, Pull-Lease & Epoch Fencing ─ */
  'c4-node-lease-sequence': {
    id: 'c4-node-lease-sequence',
    level: 'C4',
    kind: 'sequence',
    title: {
      en: 'Sequence: Node Enrollment, Lease Execution & Failover',
      ru: 'Последовательность: регистрация ноды, pull-lease и epoch fencing',
    },
    subtitle: {
      en: 'Zero-inbound-port onboarding with $KB_ENROLL_TOKEN, CAS lease claiming, Docker capsule execution, and drain/epoch failover.',
      ru: 'Подключение ноды без входящих портов через $KB_ENROLL_TOKEN, захват лиза по CAS, запуск в Docker-капсуле и безопасный фейловер.',
    },
    participants: [
      { id: 'admin', label: { en: 'Operator', ru: 'Оператор' }, sublabel: 'Studio / CLI' },
      { id: 'gw', label: { en: 'kb-gateway', ru: 'kb-gateway' }, sublabel: 'Control Plane' },
      { id: 'nodeA', label: { en: 'Node A', ru: 'Node A' }, sublabel: 'kb-host-agent' },
      { id: 'cell', label: { en: 'Docker Cell', ru: 'Docker Cell' }, sublabel: 'RO · no net' },
      { id: 'nodeB', label: { en: 'Node B', ru: 'Node B' }, sublabel: 'kb-host-agent' },
    ],
    steps: [
      {
        id: 'n1', num: '01', from: 'admin', to: 'gw', protocol: 'POST',
        label: { en: 'POST /hosts/enrollments (issue kbl_enroll_*)', ru: 'POST /hosts/enrollments (issue kbl_enroll_*)' },
        detail: {
          en: 'Admin mints a single-use kbl_enroll_* bootstrap token (15m default TTL, SHA-256 hashed in cache), optionally scoped to specific projectIds.',
          ru: 'Администратор выпускает одноразовый bootstrap-токен kbl_enroll_* (TTL по умолчанию 15 мин, в кэше хранится SHA-256 хеш), опционально ограниченный списком projectIds.',
        },
        paths: ['services/gateway/app/src/hosts/registry.ts'],
        symbols: ['HostRegistry.createEnrollmentToken'],
      },
      {
        id: 'n2', num: '02', from: 'nodeA', to: 'gw', protocol: 'Enroll',
        label: { en: 'kb-host-agent enroll ($KB_ENROLL_TOKEN) -> WSS hello', ru: 'kb-host-agent enroll ($KB_ENROLL_TOKEN) -> WSS hello' },
        detail: {
          en: 'Node A reads $KB_ENROLL_TOKEN from env (--token flags are rejected), posts hardware passport to POST /hosts/register, saves kbl_host_* atomically (0o600), and opens outbound WSS /hosts/connect.',
          ru: 'Node A читает $KB_ENROLL_TOKEN из окружения (флаг --token запрещён), отправляет аппаратный паспорт в POST /hosts/register, атомарно сохраняет kbl_host_* (0o600) и открывает исходящий WSS /hosts/connect.',
        },
        paths: ['services/host-agent/app/src/enroll-cli.ts', 'services/host-agent/app/src/enroll.ts', 'services/gateway-host-agent/core/src/ws/gateway-client.ts'],
        symbols: ['runEnrollCommand', 'enrollNodeFromEnv', 'GatewayClient'],
      },
      {
        id: 'n3', num: '03', from: 'admin', to: 'gw', protocol: 'POST',
        label: { en: 'POST /api/v1/execute (enqueue durable task)', ru: 'POST /api/v1/execute (enqueue durable task)' },
        detail: {
          en: 'Gateway checks RBAC and residency (blocks local-only). workspace: "none" runs in the Control-Plane subprocess; workspace tasks persist to ExecutionLeaseQueue at epoch=0.',
          ru: 'Gateway проверяет RBAC и резидентность (блокирует local-only). Задачи workspace: "none" исполняются локально; задачи с репозиторием ставятся в ExecutionLeaseQueue с epoch=0.',
        },
        paths: ['services/gateway/app/src/execute/routes.ts', 'services/gateway/core/src/lease-queue.ts'],
        symbols: ['registerExecuteRoutes', 'ExecutionLeaseQueue.enqueue'],
      },
      {
        id: 'n4', num: '04', from: 'nodeA', to: 'gw', protocol: 'Claim',
        label: { en: 'POST /hosts/:id/leases/claim (CAS epoch 0->1)', ru: 'POST /hosts/:id/leases/claim (CAS epoch 0->1)' },
        detail: {
          en: 'PullLeaseWorker claims the next eligible task via transactional CAS: verifies host not draining, project assigned, sticky affinity, bumps epoch 0->1, and returns logExportPermitUntil.',
          ru: 'PullLeaseWorker захватывает задачу через транзакционный CAS: проверяет отсутствие drain, привязку к проекту и sticky affinity, повышает epoch 0->1 и выдаёт logExportPermitUntil.',
        },
        paths: ['services/host-agent/app/src/lease-worker.ts', 'services/gateway/core/src/lease-queue.ts'],
        symbols: ['PullLeaseWorker', 'claimNextForHost'],
        tone: 'accent',
      },
      {
        id: 'n5', num: '05', from: 'nodeA', to: 'cell', protocol: 'Docker',
        label: { en: 'Verify Ed25519 provenance & run RO capsule', ru: 'Verify Ed25519 provenance & run RO capsule' },
        detail: {
          en: 'Materializes snapshot (or clean-ref dir), verifies @sha256 image, Ed25519 provenance, and marketplace.lock, then runs plugin in --rm --read-only --cap-drop=ALL --network=none UID 10001 with readonly .git/.kb overlays.',
          ru: 'Восстанавливает снапшот (или каталог clean-ref), проверяет @sha256 образ, подпись Ed25519 и marketplace.lock, затем запускает плагин в одноразовом Docker-контейнере без сети и с read-only оверлеями .git/.kb.',
        },
        paths: ['services/host-agent/app/src/provenance.ts', 'core/plugin-execution-factory/src/container-spec.ts', 'adapters/environment-docker/src/index.ts'],
        symbols: ['stageImmutablePluginRuntimeTree', 'createContainerExecutionSpec', 'DockerEnvironmentAdapter'],
      },
      {
        id: 'n6', num: '06', from: 'nodeA', to: 'gw', protocol: 'Commit', dashed: true,
        label: { en: 'PUT snapshot rev_<sha256> & leases/complete', ru: 'PUT snapshot rev_<sha256> & leases/complete' },
        detail: {
          en: 'Computes deterministic rev_<sha256> snapshot manifest (up to 50 MiB), uploads via PUT /hosts/:id/snapshots/:projectId/:revision, flushes logs, and commits epoch=1 result.',
          ru: 'Вычисляет детерминированный снапшот rev_<sha256> (до 50 МиБ), отправляет его в PUT /hosts/:id/snapshots/:projectId/:revision, сбрасывает логи и подтверждает результат с epoch=1.',
        },
        paths: ['services/host-agent/app/src/workspace-snapshot.ts', 'services/gateway/core/src/lease-queue.ts'],
        symbols: ['persistWorkspaceSnapshot', 'complete'],
        tone: 'success',
      },
      {
        id: 'n7', num: '07', from: 'admin', to: 'gw', protocol: 'Drain',
        label: { en: 'POST /hosts/nodeA/drain (bump epoch 1->2)', ru: 'POST /hosts/nodeA/drain (bump epoch 1->2)' },
        detail: {
          en: 'Drain marks Node A unavailable for new dispatches/claims, clears stickyHostId, bumps epoch 1->2, and requeues active tasks from the last confirmed snapshot revision.',
          ru: 'Drain выводит Node A из приёма новых задач, сбрасывает stickyHostId, повышает epoch 1->2 и возвращает активные задачи в очередь от последнего подтверждённого снапшота.',
        },
        paths: ['services/gateway/app/src/hosts/registry.ts', 'services/gateway/core/src/lease-queue.ts'],
        symbols: ['HostRegistry.setDraining', 'ExecutionLeaseQueue.drainHost'],
        tone: 'warning',
      },
      {
        id: 'n8', num: '08', from: 'nodeB', to: 'gw', protocol: 'Fence', dashed: true, tone: 'danger',
        label: { en: 'Node B claims epoch=2; stale Node A gets 409', ru: 'Node B claims epoch=2; stale Node A gets 409' },
        detail: {
          en: 'Node B claims the requeued task at epoch=2 and fetches the last snapshot. Any late renew/complete/log call from Node A with epoch=1 fails with 409 KB_CONFIG_CONFLICT and aborts locally.',
          ru: 'Node B забирает задачу с epoch=2 и тянет последний снапшот. Любой запоздалый renew/complete/log от Node A со старым epoch=1 получает 409 KB_CONFIG_CONFLICT и мгновенно прерывается.',
        },
        paths: ['services/gateway/core/src/lease-queue.ts', 'services/host-agent/app/src/lease-worker.ts'],
        symbols: ['StaleLeaseEpochError'],
      },
    ],
  },
};

export function renderC4Mermaid(id: C4DiagramId, _locale: C4Locale = 'en'): string {
  const spec = C4_DIAGRAMS[id];
  if (!spec) return '';

  if (spec.kind === 'sequence') {
    const lines: string[] = ['sequenceDiagram', '  autonumber'];
    for (const p of spec.participants) {
      lines.push(`  participant ${p.id} as ${p.label.en}${p.sublabel ? ` (${p.sublabel})` : ''}`);
    }
    for (const step of spec.steps) {
      const arrow = step.dashed ? '-->>' : '->>';
      lines.push(`  ${step.from}${arrow}${step.to}: [${step.protocol}] ${step.label.en}`);
    }
    return lines.join('\n');
  }

  const lines: string[] = ['flowchart LR'];
  for (const node of spec.nodes) {
    const label = `${node.title.en}\\n(${node.tech})`.replaceAll('"', '\\"');
    if (node.kind === 'store') {
      lines.push(`  ${node.id}[("${label}")]`);
    } else if (node.kind === 'person') {
      lines.push(`  ${node.id}(["${label}"])`);
    } else {
      lines.push(`  ${node.id}["${label}"]`);
    }
  }
  for (const edge of spec.edges) {
    const edgeLabel = edge.protocol ?? edge.label?.en;
    if (edgeLabel) {
      lines.push(`  ${edge.from} ${edge.dashed ? '-.->' : '-->'}|"${edgeLabel.replaceAll('"', '\\"')}"| ${edge.to}`);
    } else {
      lines.push(`  ${edge.from} ${edge.dashed ? '-.->' : '-->'} ${edge.to}`);
    }
  }
  return lines.join('\n');
}
