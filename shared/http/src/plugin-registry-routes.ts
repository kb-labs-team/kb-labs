import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  permissionSetAllows,
  pluginAccessPermissionId,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import {
  getSurfaceRequiredPermissions,
  isValidBcp47LocaleTag,
  mergePluginI18nDictionaries,
  normalizeStudioNavigationSection,
  sanitizePluginI18nDictionary,
  type ManifestV3,
  type PluginI18nDictionaryV1,
  type RegistrySnapshot,
  type StudioManifestI18nBundleV1,
  type StudioMenuEntry,
  type StudioPageEntry,
  type StudioPanelEntry,
  type StudioPluginEntryV2,
  type StudioPluginI18nV2,
  type StudioRegistryV2,
} from '@kb-labs/plugin-contracts';

export interface PluginRegistryManifestEntry {
  pluginId: string;
  manifest: ManifestV3;
  pluginRoot: string;
  source: RegistrySnapshot['manifests'][number]['source'];
  discoveredAt: string;
  buildTimestamp?: string;
  validation: { valid: boolean; errors: string[] };
}

export interface PluginRegistryResponse {
  manifests: PluginRegistryManifestEntry[];
  apiBasePath: string;
  diagnostics: {
    total: number;
    items: Array<{
      severity: string;
      code: string;
      reasonCode: string;
      message: string;
      pluginId?: string;
      filePath?: string;
      remediation?: string;
      ts: string;
    }>;
  };
}

export interface PluginRegistryCallerContext {
  readonly authenticated: boolean;
  readonly mode?: 'local' | 'secured';
  readonly securedMode?: boolean;
  readonly permissions: readonly string[];
  readonly localSimulatePermissions?: readonly string[];
}

export interface PluginRegistryRoutesOptions {
  /** Resolves the catalog snapshot on every request so refreshed discovery is visible. */
  getSnapshot: () => RegistrySnapshot | Promise<RegistrySnapshot>;
  /** API prefix owned by this service, e.g. `/api/v1`. */
  apiBasePath: string;
  /** Route prefix served by this process. Defaults to `/plugins`. */
  widgetsBasePath?: string;
  /** Authenticated Gateway prefix advertised when widgets are served through a project runtime. */
  widgetsPublicBasePath?: string;
  /** Register raw README and changelog routes for each discovered plugin. Defaults to true. */
  includePluginDocs?: boolean;
  /** Wrap JSON success responses, for example with the host `{ok,data}` envelope. */
  sendSuccess?: (reply: FastifyReply, value: unknown) => unknown;
  /** Map internal failures to the owning service's public error contract. */
  sendFailure?: (reply: FastifyReply, error: unknown) => unknown;
  /** Preserve the owning catalog's manifest validation report. */
  validateManifest?: (manifest: ManifestV3) => { valid: boolean; errors: string[] };
  /** Resolve caller identity and permissions per request for RBAC filtering and widget protection (ADR-0063 §5). */
  resolveCaller?: (
    request: FastifyRequest,
  ) => PluginRegistryCallerContext | undefined | Promise<PluginRegistryCallerContext | undefined>;
  /** Enforce fail-closed authentication and plugin RBAC when true. */
  securedMode?: boolean;
  /** Deny project-less widget bundle fetches when secured mode is active (`S-402.9`). */
  denyWidgetsInSecuredMode?: boolean;
  /** Optional directory containing project-scoped plugin locale overlays (`<pluginId>/<locale>.json`). Defaults to `<snapshot.source.cwd>/.kb/i18n/plugins`. */
  overridesRoot?: string;
  /**
   * Fail-closed trust check (`S-433.3`): when returning `false` for a pluginId,
   * the server omits that plugin from `/studio/registry` executable remotes,
   * context panels, and attention contributions, and returns `403` for
   * `/widgets/*` (`remoteEntry.js` and chunks). Static metadata stays readable.
   */
  isPluginExecutionApproved?: (pluginId: string) => boolean | Promise<boolean>;
}

function routePath(basePath: string, suffix: string): string {
  return `${basePath.replace(/\/$/, '')}/${suffix.replace(/^\//, '')}`;
}

function isContainedChild(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot.length > 0 && !pathFromRoot.startsWith('..') && !isAbsolute(pathFromRoot);
}

function diagnosticReasonCode(code: string): string {
  switch (code) {
    case 'MANIFEST_NOT_FOUND': return 'manifest_missing';
    case 'MANIFEST_VALIDATION_ERROR':
    case 'MANIFEST_PARSE_ERROR': return 'manifest_invalid';
    case 'MANIFEST_LOAD_TIMEOUT': return 'manifest_load_timeout';
    case 'INTEGRITY_MISMATCH': return 'integrity_mismatch';
    default: return 'plugin_discovery_failed';
  }
}

function remoteEntryVersion(widgetBundleDir: string): string {
  try {
    return String(Math.floor(statSync(join(widgetBundleDir, 'remoteEntry.js')).mtimeMs));
  } catch {
    return '0';
  }
}

function surfaceAllowedForCaller(
  pluginId: string,
  surface: { requiredPermissions?: readonly string[]; permissions?: unknown },
  callerPermissions: readonly string[],
): boolean {
  for (const required of getSurfaceRequiredPermissions(surface)) {
    try {
      if (!permissionSetAllows(callerPermissions, required, pluginId)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function filterStudioMenusForCaller(
  pluginId: string,
  menus: readonly StudioMenuEntry[],
  allPages: readonly StudioPageEntry[],
  allowedPages: readonly StudioPageEntry[],
  callerPermissions: readonly string[],
): StudioMenuEntry[] {
  const allDeclaredPageIds = new Set(allPages.map((page) => page.id));
  const allowedPageIds = new Set(allowedPages.map((page) => page.id));
  const menusById = new Map(menus.map((menu) => [menu.id, menu]));

  const isMenuAllowed = (menu: StudioMenuEntry): boolean => {
    const visited = new Set<string>();
    let current: StudioMenuEntry | undefined = menu;
    while (current) {
      if (visited.has(current.id)) {
        return false;
      }
      visited.add(current.id);
      if (!surfaceAllowedForCaller(pluginId, current, callerPermissions)) {
        return false;
      }
      if (allDeclaredPageIds.has(current.target) && !allowedPageIds.has(current.target)) {
        return false;
      }
      if (!current.parentId) {
        break;
      }
      if (!menusById.has(current.parentId)) {
        break;
      }
      current = menusById.get(current.parentId);
    }
    return true;
  };

  return menus.filter(isMenuAllowed);
}

async function resolvePluginLocaleFile(pluginRoot: string, locale: string): Promise<string | null> {
  if (!isValidBcp47LocaleTag(locale)) {
    return null;
  }
  const localesRoot = resolve(pluginRoot, 'dist', 'locales');
  const target = resolve(localesRoot, `${locale}.json`);
  const relPath = relative(localesRoot, target);
  if (!relPath || relPath.startsWith('..') || isAbsolute(relPath)) {
    return null;
  }
  try {
    const [realPackageRoot, realLocalesRoot, realTarget] = await Promise.all([
      realpath(pluginRoot),
      realpath(localesRoot),
      realpath(target),
    ]);
    if (!isContainedChild(realPackageRoot, realLocalesRoot) || !isContainedChild(realLocalesRoot, realTarget)) {
      return null;
    }
    const fileStat = await stat(realTarget);
    if (!fileStat.isFile()) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

function resolveOverridesRoot(snapshot: RegistrySnapshot, explicit?: string): string | undefined {
  if (explicit) {
    return explicit;
  }
  return snapshot.source?.cwd ? resolve(snapshot.source.cwd, '.kb', 'i18n', 'plugins') : undefined;
}

function resolvePluginOverrideDir(overridesRoot: string | undefined, pluginId: string): string | null {
  if (!overridesRoot || !pluginId) {
    return null;
  }
  const dir = resolve(overridesRoot, pluginId);
  if (!isContainedChild(overridesRoot, dir)) {
    return null;
  }
  return dir;
}

function listOverrideLocalesSync(overridesRoot: string | undefined, pluginId: string): string[] {
  const dir = resolvePluginOverrideDir(overridesRoot, pluginId);
  if (!overridesRoot || !dir) {
    return [];
  }
  try {
    const realRoot = realpathSync(overridesRoot);
    const realDir = realpathSync(dir);
    if (!isContainedChild(realRoot, realDir)) {
      return [];
    }
    const locales: string[] = [];
    for (const entry of readdirSync(realDir)) {
      if (!entry.endsWith('.json')) { continue; }
      const locale = entry.slice(0, -'.json'.length);
      if (!isValidBcp47LocaleTag(locale)) { continue; }
      const candidate = resolve(realDir, entry);
      if (!isContainedChild(realDir, candidate)) { continue; }
      try {
        const realFile = realpathSync(candidate);
        if (!isContainedChild(realRoot, realFile) || !statSync(realFile).isFile()) {
          continue;
        }
        locales.push(locale);
      } catch {
        // Ignore broken symlinks or unreadable entries.
      }
    }
    return locales;
  } catch {
    return [];
  }
}

async function resolvePluginOverrideLocaleFile(
  overridesRoot: string | undefined,
  pluginId: string,
  locale: string,
): Promise<string | null> {
  if (!overridesRoot || !isValidBcp47LocaleTag(locale)) {
    return null;
  }
  const dir = resolvePluginOverrideDir(overridesRoot, pluginId);
  if (!dir) {
    return null;
  }
  const target = resolve(dir, `${locale}.json`);
  if (!isContainedChild(overridesRoot, target) || !isContainedChild(dir, target)) {
    return null;
  }
  try {
    const [realRoot, realDir, realTarget] = await Promise.all([
      realpath(overridesRoot),
      realpath(dir),
      realpath(target),
    ]);
    if (!isContainedChild(realRoot, realDir) || !isContainedChild(realRoot, realTarget) || !isContainedChild(realDir, realTarget)) {
      return null;
    }
    const fileStat = await stat(realTarget);
    if (!fileStat.isFile()) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

function readOverrideLocaleBytesSync(
  overridesRoot: string | undefined,
  pluginId: string,
  locale: string,
): Buffer | null {
  if (!overridesRoot || !isValidBcp47LocaleTag(locale)) {
    return null;
  }
  const dir = resolvePluginOverrideDir(overridesRoot, pluginId);
  if (!dir) {
    return null;
  }
  const target = resolve(dir, `${locale}.json`);
  if (!isContainedChild(overridesRoot, target) || !isContainedChild(dir, target)) {
    return null;
  }
  try {
    const realRoot = realpathSync(overridesRoot);
    const realDir = realpathSync(dir);
    const realTarget = realpathSync(target);
    if (!isContainedChild(realRoot, realDir) || !isContainedChild(realRoot, realTarget) || !isContainedChild(realDir, realTarget)) {
      return null;
    }
    if (!statSync(realTarget).isFile()) {
      return null;
    }
    return readFileSync(realTarget);
  } catch {
    return null;
  }
}

async function loadSanitizedLocaleFile(filePath: string | null): Promise<PluginI18nDictionaryV1 | null> {
  if (!filePath) {
    return null;
  }
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
    return sanitizePluginI18nDictionary(raw);
  } catch {
    return null;
  }
}

function computePluginI18nMeta(
  manifest: ManifestV3,
  pluginRoot: string,
  widgetsBasePath: string,
  overridesRoot?: string,
): StudioPluginI18nV2 | undefined {
  const declared = manifest.i18n?.locales ?? [];
  const overrideLocales = listOverrideLocalesSync(overridesRoot, manifest.id);
  const uniqueLocales = [...new Set([...declared, ...overrideLocales].filter((tag) => isValidBcp47LocaleTag(tag)))].sort();
  if (uniqueLocales.length === 0) {
    return undefined;
  }

  const localesRoot = resolve(pluginRoot, 'dist', 'locales');
  const hash = createHash('sha256');
  const availableLocales: string[] = [];
  for (const locale of uniqueLocales) {
    let foundAny = false;
    if (declared.includes(locale)) {
      const candidate = resolve(localesRoot, `${locale}.json`);
      if (isContainedChild(localesRoot, candidate)) {
        try {
          const content = readFileSync(candidate);
          foundAny = true;
          hash.update('base');
          hash.update('\0');
          hash.update(locale);
          hash.update('\0');
          hash.update(content);
          hash.update('\0');
        } catch {
          // Missing optional locale file; skip safely.
        }
      }
    }
    const overrideContent = readOverrideLocaleBytesSync(overridesRoot, manifest.id, locale);
    if (overrideContent !== null) {
      foundAny = true;
      hash.update('override');
      hash.update('\0');
      hash.update(locale);
      hash.update('\0');
      hash.update(overrideContent);
      hash.update('\0');
    }
    if (foundAny) {
      availableLocales.push(locale);
    }
  }
  if (availableLocales.length === 0) {
    return undefined;
  }
  return {
    locales: availableLocales,
    revision: hash.digest('hex').slice(0, 12),
    resourcesBaseUrl: `${widgetsBasePath.replace(/\/$/, '')}/${manifest.id}/locales`,
  };
}

export function manifestToStudioRegistryEntry(
  manifest: ManifestV3,
  pluginRoot: string,
  widgetsBasePath = '/plugins',
  callerPermissions?: readonly string[],
  overridesRoot?: string,
): StudioPluginEntryV2 | null {
  const studio = manifest.studio;
  if (!studio || studio.version !== 2) { return null; }

  if (callerPermissions !== undefined) {
    try {
      if (!permissionSetAllows(callerPermissions, pluginAccessPermissionId(manifest.id))) {
        return null;
      }
    } catch {
      return null;
    }
  }

  const rawPages = studio.pages ?? [];
  const rawMenus = studio.menus ?? [];
  const rawSurfaces = studio.surfaces ?? [];
  const pages = callerPermissions !== undefined
    ? rawPages.filter((page) => surfaceAllowedForCaller(manifest.id, page, callerPermissions))
    : rawPages;
  const menus = callerPermissions !== undefined
    ? filterStudioMenusForCaller(manifest.id, rawMenus, rawPages, pages, callerPermissions)
    : rawMenus;
  const surfaces = callerPermissions !== undefined
    ? rawSurfaces.filter((surface) => surfaceAllowedForCaller(manifest.id, surface, callerPermissions))
    : rawSurfaces;
  const panel: StudioPanelEntry | undefined =
    studio.panel &&
    (callerPermissions === undefined || surfaceAllowedForCaller(manifest.id, studio.panel, callerPermissions))
      ? studio.panel
      : undefined;
  const settingsRef =
    studio.settings && pages.some((page) => page.id === studio.settings!.pageId)
      ? studio.settings
      : undefined;
  const hasSettingsSchema = Boolean(manifest.configSection && manifest.settings?.schema);
  const hasUserOverridableSettings = Boolean(manifest.settings?.userOverridable?.length);

  const widgetBundleDir = join(pluginRoot, 'dist', 'widgets');
  const widgetVersion = `${encodeURIComponent(manifest.version)}-${remoteEntryVersion(widgetBundleDir)}`;
  const i18n = computePluginI18nMeta(manifest, pluginRoot, widgetsBasePath, overridesRoot);
  return {
    pluginId: manifest.id,
    ...(manifest.display?.name ? { displayName: manifest.display.name } : {}),
    pluginVersion: manifest.version,
    remoteName: studio.remoteName,
    remoteEntryUrl: `${widgetsBasePath.replace(/\/$/, '')}/${manifest.id}/widgets/remoteEntry.js?v=${widgetVersion}`,
    pages,
    menus,
    ...(surfaces.length > 0 ? { surfaces } : {}),
    ...(studio.navigation?.section
      ? { navigation: { section: normalizeStudioNavigationSection(studio.navigation.section) } }
      : {}),
    ...(panel ? { panel } : {}),
    ...(settingsRef ? { settings: settingsRef } : {}),
    ...(hasSettingsSchema ? { hasSettingsSchema: true } : {}),
    ...(hasUserOverridableSettings ? { hasUserOverridableSettings: true } : {}),
    ...(i18n ? { i18n } : {}),
  };
}

export function buildStudioRegistry(
  snapshot: RegistrySnapshot,
  widgetsBasePath = '/plugins',
  callerPermissions?: readonly string[],
  overridesRoot?: string,
  approvedPluginIds?: ReadonlySet<string>,
): StudioRegistryV2 {
  const effectiveOverridesRoot = resolveOverridesRoot(snapshot, overridesRoot);
  return {
    schema: 'kb.studio/2',
    schemaVersion: 2,
    generatedAt: snapshot.generatedAt,
    plugins: snapshot.manifests.flatMap(({ manifest, pluginRoot }) => {
      if (approvedPluginIds && !approvedPluginIds.has(manifest.id)) {
        return [];
      }
      const entry = manifestToStudioRegistryEntry(
        manifest,
        pluginRoot,
        widgetsBasePath,
        callerPermissions,
        effectiveOverridesRoot,
      );
      return entry ? [entry] : [];
    }),
  };
}

export async function buildPluginRegistryResponse(
  snapshot: RegistrySnapshot,
  apiBasePath: string,
  validateManifest: PluginRegistryRoutesOptions['validateManifest'] = () => ({ valid: true, errors: [] }),
  callerPermissions?: readonly string[],
): Promise<PluginRegistryResponse> {
  const canSeePlugin = (pluginId: string): boolean => {
    if (callerPermissions === undefined) {
      return true;
    }
    try {
      return permissionSetAllows(callerPermissions, pluginAccessPermissionId(pluginId));
    } catch {
      return false;
    }
  };

  const visibleManifests = snapshot.manifests.filter((entry) => canSeePlugin(entry.pluginId));
  const visibleDiagnostics = (snapshot.diagnostics ?? []).filter(
    (diagnostic) => !diagnostic.context?.pluginId || canSeePlugin(diagnostic.context.pluginId),
  );

  const manifests = await Promise.all(visibleManifests.map(async (entry) => {
    let buildTimestamp: string | undefined;
    try {
      buildTimestamp = (await stat(join(entry.pluginRoot, 'dist'))).mtime.toISOString();
    } catch {
      // A source-only plugin can still appear in the catalog.
    }
    return {
      pluginId: entry.pluginId,
      manifest: entry.manifest,
      pluginRoot: entry.pluginRoot,
      source: entry.source,
      discoveredAt: snapshot.generatedAt,
      ...(buildTimestamp ? { buildTimestamp } : {}),
      validation: validateManifest(entry.manifest),
    };
  }));

  return {
    manifests,
    apiBasePath,
    diagnostics: {
      total: visibleDiagnostics.length,
      items: visibleDiagnostics.map((diagnostic) => ({
        severity: diagnostic.severity,
        code: diagnostic.code,
        reasonCode: diagnosticReasonCode(diagnostic.code),
        message: diagnostic.message,
        ...(diagnostic.context?.pluginId ? { pluginId: diagnostic.context.pluginId } : {}),
        ...(diagnostic.context?.filePath ? { filePath: diagnostic.context.filePath } : {}),
        ...(diagnostic.remediation ? { remediation: diagnostic.remediation } : {}),
        ts: new Date(diagnostic.ts).toISOString(),
      })),
    },
  };
}

const MIME: Record<string, string> = {
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.map': 'application/json',
};

const pluginRegistrySchema = {
  type: 'object',
  properties: {
    manifests: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          pluginId: { type: 'string' },
          manifest: { type: 'object', additionalProperties: true },
          pluginRoot: { type: 'string' },
          source: { type: 'object', additionalProperties: true },
          discoveredAt: { type: 'string', format: 'date-time' },
          buildTimestamp: { type: 'string', format: 'date-time' },
          validation: {
            type: 'object',
            properties: { valid: { type: 'boolean' }, errors: { type: 'array', items: { type: 'string' } } },
            required: ['valid', 'errors'],
            additionalProperties: false,
          },
        },
        required: ['pluginId', 'manifest', 'pluginRoot', 'source', 'discoveredAt', 'validation'],
        additionalProperties: false,
      },
    },
    apiBasePath: { type: 'string' },
    diagnostics: {
      type: 'object',
      properties: {
        total: { type: 'integer' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              severity: { type: 'string' },
              code: { type: 'string' },
              reasonCode: { type: 'string' },
              message: { type: 'string' },
              pluginId: { type: 'string' },
              filePath: { type: 'string' },
              remediation: { type: 'string' },
              ts: { type: 'string', format: 'date-time' },
            },
            required: ['severity', 'code', 'reasonCode', 'message', 'ts'],
            additionalProperties: false,
          },
        },
      },
      required: ['total', 'items'],
      additionalProperties: false,
    },
  },
  required: ['manifests', 'apiBasePath', 'diagnostics'],
  additionalProperties: false,
} as const;

const studioRegistrySchema = {
  type: 'object',
  properties: {
    schema: { const: 'kb.studio/2' },
    schemaVersion: { const: 2 },
    generatedAt: { type: 'string', format: 'date-time' },
    plugins: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          pluginId: { type: 'string' },
          displayName: { type: 'string' },
          pluginVersion: { type: 'string' },
          remoteName: { type: 'string' },
          remoteEntryUrl: { type: 'string' },
          pages: { type: 'array', items: { type: 'object', additionalProperties: true } },
          menus: { type: 'array', items: { type: 'object', additionalProperties: true } },
          surfaces: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                entry: { type: 'string' },
                placement: { type: 'string' },
                propsVersion: { type: 'number' },
                requiredPermissions: { type: 'array', items: { type: 'string' } },
              },
              required: ['id', 'entry', 'placement', 'propsVersion'],
              additionalProperties: false,
            },
          },
          navigation: {
            type: 'object',
            properties: { section: { type: 'string' } },
            required: ['section'],
            additionalProperties: false,
          },
          panel: {
            type: 'object',
            properties: {
              entry: { type: 'string' },
              attentionEntry: { type: 'string' },
              requiredPermissions: { type: 'array', items: { type: 'string' } },
            },
            required: ['entry'],
            additionalProperties: false,
          },
          settings: {
            type: 'object',
            properties: {
              pageId: { type: 'string' },
              query: { type: 'object', additionalProperties: { type: 'string' } },
            },
            required: ['pageId'],
            additionalProperties: false,
          },
          hasSettingsSchema: { type: 'boolean' },
          hasUserOverridableSettings: { type: 'boolean' },
          i18n: {
            type: 'object',
            properties: {
              locales: { type: 'array', items: { type: 'string' } },
              revision: { type: 'string' },
              resourcesBaseUrl: { type: 'string' },
            },
            required: ['locales', 'revision', 'resourcesBaseUrl'],
            additionalProperties: false,
          },
        },
        required: ['pluginId', 'pluginVersion', 'remoteName', 'remoteEntryUrl', 'pages', 'menus'],
        additionalProperties: false,
      },
    },
  },
  required: ['schema', 'schemaVersion', 'generatedAt', 'plugins'],
  additionalProperties: false,
} as const;

function responseSchema(payload: object) {
  return {
    oneOf: [
      payload,
      {
        type: 'object',
        properties: { ok: { const: true }, data: payload },
        required: ['ok', 'data'],
        additionalProperties: false,
      },
    ],
  };
}

const PRIVATE_NO_STORE_CACHE = 'private, no-store';

export async function registerPluginRegistryRoutes(
  server: FastifyInstance,
  options: PluginRegistryRoutesOptions,
): Promise<void> {
  const widgetsBasePath = options.widgetsBasePath ?? '/plugins';
  const widgetsPublicBasePath = options.widgetsPublicBasePath ?? widgetsBasePath;
  const entryCache = options.widgetsPublicBasePath
    ? 'private, max-age=10, must-revalidate'
    : 'public, max-age=10, must-revalidate';
  // Projects can change plugin versions while chunks retain their filenames.
  const chunkCache = options.widgetsPublicBasePath
    ? 'private, no-cache'
    : process.env.NODE_ENV === 'production' ? 'public, max-age=31536000, immutable' : 'no-cache';
  const sendSuccess = options.sendSuccess ?? ((_reply, value) => value);
  const sendFailure = options.sendFailure ?? ((reply, error) => reply.code(500).send({
    error: 'Failed to load plugin registry',
    message: error instanceof Error ? error.message : String(error),
  }));

  const resolveRequestCaller = async (request: FastifyRequest) => {
    const caller = await options.resolveCaller?.(request);
    const isSecured =
      caller?.securedMode ??
      (caller?.mode === 'secured' ? true : caller?.mode === 'local' ? false : undefined) ??
      options.securedMode ??
      false;
    const simulated = caller?.localSimulatePermissions;
    const isRbacActive = isSecured || simulated !== undefined;
    const effectivePermissions =
      simulated !== undefined
        ? simulated
        : isSecured
          ? (caller?.permissions ?? [])
          : undefined;
    return { caller, isSecured, isRbacActive, effectivePermissions };
  };

  const sendUnauthenticated = (request: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(401)
      .header('Cache-Control', PRIVATE_NO_STORE_CACHE)
      .send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_REQUIRED', {
          correlationId: String(request.id),
          details: {
            gatewayUrl: process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL ?? '<url>',
          },
        }),
      });

  const sendForbidden = (request: FastifyRequest, reply: FastifyReply, permission: string) =>
    reply
      .code(403)
      .header('Cache-Control', PRIVATE_NO_STORE_CACHE)
      .send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          correlationId: String(request.id),
          details: { permission },
        }),
      });

  server.get(routePath(options.apiBasePath, 'plugins/registry'), {
    schema: {
      querystring: { type: 'object', additionalProperties: false },
      response: {
        200: responseSchema(pluginRegistrySchema),
        401: { type: 'object', additionalProperties: true },
        403: { type: 'object', additionalProperties: true },
        500: { type: 'object', additionalProperties: true },
      },
    },
  }, async (request, reply) => {
    const { caller, isSecured, isRbacActive, effectivePermissions } = await resolveRequestCaller(request);
    if (isRbacActive) {
      reply.header('Cache-Control', PRIVATE_NO_STORE_CACHE);
    }
    if (isSecured && (!caller || !caller.authenticated)) {
      return sendUnauthenticated(request, reply);
    }
    try {
      const snapshot = await options.getSnapshot();
      const registry = await buildPluginRegistryResponse(
        snapshot,
        options.apiBasePath,
        options.validateManifest,
        effectivePermissions,
      );
      return sendSuccess(reply, registry);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  server.get(routePath(options.apiBasePath, 'studio/registry'), {
    schema: {
      tags: ['Studio'],
      summary: 'Get Studio Registry V2 (plugin pages for Module Federation)',
      querystring: { type: 'object', additionalProperties: false },
      response: {
        200: responseSchema(studioRegistrySchema),
        401: { type: 'object', additionalProperties: true },
        403: { type: 'object', additionalProperties: true },
        500: { type: 'object', additionalProperties: true },
      },
    },
  }, async (request, reply) => {
    const { caller, isSecured, isRbacActive, effectivePermissions } = await resolveRequestCaller(request);
    if (isRbacActive) {
      reply.header('Cache-Control', PRIVATE_NO_STORE_CACHE);
    }
    if (isSecured && (!caller || !caller.authenticated)) {
      return sendUnauthenticated(request, reply);
    }
    try {
      const snapshot = await options.getSnapshot();
      let approvedPluginIds: Set<string> | undefined;
      if (options.isPluginExecutionApproved) {
        approvedPluginIds = new Set<string>();
        for (const item of snapshot.manifests) {
          if (await options.isPluginExecutionApproved(item.pluginId)) {
            approvedPluginIds.add(item.pluginId);
          }
        }
      }
      return sendSuccess(
        reply,
        buildStudioRegistry(snapshot, widgetsPublicBasePath, effectivePermissions, options.overridesRoot, approvedPluginIds),
      );
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  // Compact aggregated manifest localization bundle for all registered plugins (including headless).
  server.get<{ Params: { locale: string } }>(
    routePath(options.apiBasePath, 'studio/i18n/:locale.json'),
    {
      schema: {
        tags: ['Studio'],
        summary: 'Get aggregated plugin manifest localization overlays for a locale',
        params: {
          type: 'object',
          properties: { locale: { type: 'string', minLength: 1, maxLength: 35 } },
          required: ['locale'],
          additionalProperties: false,
        },
        querystring: { type: 'object', additionalProperties: false },
        response: {
          200: responseSchema({
            type: 'object',
            properties: {
              schema: { const: 'kb.studio-i18n/1' },
              locale: { type: 'string' },
              plugins: { type: 'object', additionalProperties: true },
            },
            required: ['schema', 'locale', 'plugins'],
            additionalProperties: false,
          }),
          400: { type: 'object', additionalProperties: true },
          500: { type: 'object', additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const { caller, isSecured, isRbacActive, effectivePermissions } = await resolveRequestCaller(request);
      if (isRbacActive) {
        reply.header('Cache-Control', PRIVATE_NO_STORE_CACHE);
      }
      if (isSecured && (!caller || !caller.authenticated)) {
        return sendUnauthenticated(request, reply);
      }
      const { locale } = request.params;
      if (!isValidBcp47LocaleTag(locale)) {
        return reply.code(400).send({ error: `Invalid locale tag: ${locale}` });
      }
      try {
        const snapshot = await options.getSnapshot();
        const effectiveOverridesRoot = resolveOverridesRoot(snapshot, options.overridesRoot);
        const plugins: StudioManifestI18nBundleV1['plugins'] = {};
        for (const entry of snapshot.manifests) {
          if (effectivePermissions !== undefined) {
            try {
              if (!permissionSetAllows(effectivePermissions, pluginAccessPermissionId(entry.pluginId))) {
                continue;
              }
            } catch {
              continue;
            }
          }
          const hasDeclared = Boolean(entry.manifest.i18n?.locales?.includes(locale));
          const [baseFile, overrideFile] = await Promise.all([
            hasDeclared ? resolvePluginLocaleFile(entry.pluginRoot, locale) : Promise.resolve(null),
            resolvePluginOverrideLocaleFile(effectiveOverridesRoot, entry.pluginId, locale),
          ]);
          if (!baseFile && !overrideFile) {
            continue;
          }
          const [baseDict, overrideDict] = await Promise.all([
            loadSanitizedLocaleFile(baseFile),
            loadSanitizedLocaleFile(overrideFile),
          ]);
          const merged = mergePluginI18nDictionaries(baseDict, overrideDict);
          if (!merged?.manifest) {
            continue;
          }
          const meta = computePluginI18nMeta(entry.manifest, entry.pluginRoot, widgetsPublicBasePath, effectiveOverridesRoot);
          plugins[entry.pluginId] = {
            revision: meta?.revision ?? '0',
            manifest: merged.manifest,
          };
        }
        if (!isRbacActive) {
          reply.header('Cache-Control', 'private, no-cache');
        }
        const bundle: StudioManifestI18nBundleV1 = {
          schema: 'kb.studio-i18n/1',
          locale,
          plugins,
        };
        return sendSuccess(reply, bundle);
      } catch (error) {
        return sendFailure(reply, error);
      }
    },
  );

  // Authenticated, project-scoped lazy plugin dictionary route (includes headless plugins).
  server.get<{ Params: { scope: string; name: string; locale: string } }>(
    `${widgetsBasePath.replace(/\/$/, '')}/@:scope/:name/locales/:locale.json`,
    {
      config: { uxFixture: { validResult: 'error-envelope' } },
      schema: {
        tags: ['Studio'],
        summary: 'Get sanitized kb.plugin-i18n/1 dictionary for a registered plugin',
        params: {
          type: 'object',
          properties: {
            scope: { type: 'string', minLength: 1 },
            name: { type: 'string', minLength: 1 },
            locale: { type: 'string', minLength: 1, maxLength: 35 },
          },
          required: ['scope', 'name', 'locale'],
          additionalProperties: false,
        },
        querystring: {
          type: 'object',
          properties: { v: { type: 'string' } },
          additionalProperties: false,
        },
        response: {
          200: responseSchema({
            type: 'object',
            properties: {
              schema: { const: 'kb.plugin-i18n/1' },
              locale: { type: 'string' },
              manifest: { type: 'object', additionalProperties: true },
              ui: { type: 'object', additionalProperties: { type: 'string' } },
              errors: { type: 'object', additionalProperties: true },
            },
            required: ['schema', 'locale'],
            additionalProperties: false,
          }),
          400: { type: 'object', additionalProperties: true },
          404: { type: 'object', additionalProperties: true },
          500: { type: 'object', additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const { scope, name, locale } = request.params;
      const pluginId = `@${scope}/${name}`;
      const { caller, isSecured, isRbacActive, effectivePermissions } = await resolveRequestCaller(request);
      if (isRbacActive) {
        reply.header('Cache-Control', PRIVATE_NO_STORE_CACHE);
      }
      if (isSecured && (!caller || !caller.authenticated)) {
        return sendUnauthenticated(request, reply);
      }
      if (isRbacActive) {
        const accessPerm = pluginAccessPermissionId(pluginId);
        if (!permissionSetAllows(effectivePermissions ?? [], accessPerm)) {
          return sendForbidden(request, reply, accessPerm);
        }
      }

      if (options.isPluginExecutionApproved && !(await options.isPluginExecutionApproved(pluginId))) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: 'marketplace:trust' },
            message: `Plugin ${pluginId} is untrusted. Approve it in Marketplace or run "kb marketplace trust grant ${pluginId}" before loading Studio UI.`,
          }),
        });
      }
      if (!isValidBcp47LocaleTag(locale)) {
        return reply.code(400).send({ error: `Invalid locale tag: ${locale}` });
      }
      const snapshot = await options.getSnapshot();
      const entry = snapshot.manifests.find((item) => item.pluginId === pluginId);
      if (!entry) {
        return reply.code(404).send({ error: `Plugin not found: ${pluginId}` });
      }
      const effectiveOverridesRoot = resolveOverridesRoot(snapshot, options.overridesRoot);
      const [localeFile, overrideFile] = await Promise.all([
        resolvePluginLocaleFile(entry.pluginRoot, locale),
        resolvePluginOverrideLocaleFile(effectiveOverridesRoot, pluginId, locale),
      ]);
      if (!localeFile && !overrideFile) {
        return reply.code(404).send({ error: `Locale dictionary not found: ${pluginId}/${locale}.json` });
      }
      try {
        const [baseDict, overrideDict] = await Promise.all([
          loadSanitizedLocaleFile(localeFile),
          loadSanitizedLocaleFile(overrideFile),
        ]);
        const merged = mergePluginI18nDictionaries(baseDict, overrideDict);
        if (!merged) {
          return reply.code(404).send({ error: `Invalid locale dictionary: ${pluginId}/${locale}.json` });
        }
        const etag = `"${createHash('sha256').update(JSON.stringify(merged)).digest('hex').slice(0, 16)}"`;
        if (!isRbacActive) {
          reply.header('Cache-Control', 'private, no-cache');
        }
        reply.header('ETag', etag);
        return sendSuccess(reply, merged);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return reply.code(404).send({ error: `Locale dictionary not found: ${pluginId}/${locale}.json` });
        }
        return sendFailure(reply, error);
      }
    },
  );

  for (const name of options.includePluginDocs === false ? [] : ['readme', 'changelog'] as const) {
    server.get<{ Params: { scope: string; name: string } }>(
      routePath(options.apiBasePath, `plugins/@:scope/:name/${name}`),
      { config: { ux: 'raw' }, schema: { hide: true } },
      async (request, reply) => {
        const pluginId = `@${request.params.scope}/${request.params.name}`;
        const { caller, isSecured, isRbacActive, effectivePermissions } = await resolveRequestCaller(request);
        if (isRbacActive) {
          reply.header('Cache-Control', PRIVATE_NO_STORE_CACHE);
        }
        if (isSecured && (!caller || !caller.authenticated)) {
          return sendUnauthenticated(request, reply);
        }
        if (isRbacActive) {
          const accessPerm = pluginAccessPermissionId(pluginId);
          if (!permissionSetAllows(effectivePermissions ?? [], accessPerm)) {
            return sendForbidden(request, reply, accessPerm);
          }
        }

        const entry = (await options.getSnapshot()).manifests.find((item) => item.pluginId === pluginId);
        if (!entry) { return reply.code(404).send({ error: `Plugin not found: ${pluginId}` }); }
        const filePath = join(entry.pluginRoot, name === 'readme' ? 'README.md' : 'CHANGELOG.md');
        try {
          const [realPackageRoot, realFilePath] = await Promise.all([
            realpath(entry.pluginRoot),
            realpath(filePath),
          ]);
          if (!isContainedChild(realPackageRoot, realFilePath)) {
            return reply.code(400).send({ error: 'Invalid path' });
          }
          const content = await readFile(realFilePath, 'utf8');
          return reply.type('text/plain; charset=utf-8').send(content);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return reply.code(404).send({ error: `${name === 'readme' ? 'README.md' : 'CHANGELOG.md'} not found` });
          }
          return sendFailure(reply, error);
        }
      },
    );
  }

  server.get<{ Params: { scope: string; name: string; '*': string } }>(
    `${widgetsBasePath.replace(/\/$/, '')}/@:scope/:name/widgets/*`,
    { config: { ux: 'raw' }, schema: { hide: true } },
    async (request, reply) => {
      const { caller, isSecured, isRbacActive, effectivePermissions } = await resolveRequestCaller(request);
      if (isRbacActive) {
        reply.header('Cache-Control', PRIVATE_NO_STORE_CACHE);
      }
      if (isSecured && (!caller || !caller.authenticated)) {
        return sendUnauthenticated(request, reply);
      }
      if (isSecured && options.denyWidgetsInSecuredMode) {
        return sendForbidden(request, reply, 'projects:read');
      }

      const filePath = request.params['*'];
      if (!filePath) { return reply.code(400).send({ error: 'Invalid path' }); }
      const pluginId = `@${request.params.scope}/${request.params.name}`;

      if (isRbacActive) {
        const accessPerm = pluginAccessPermissionId(pluginId);
        if (!permissionSetAllows(effectivePermissions ?? [], accessPerm)) {
          return sendForbidden(request, reply, accessPerm);
        }
      }

      if (options.isPluginExecutionApproved && !(await options.isPluginExecutionApproved(pluginId))) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: 'marketplace:trust' },
            message: `Plugin ${pluginId} is untrusted. Approve it in Marketplace or run "kb marketplace trust grant ${pluginId}" before loading Studio UI.`,
          }),
        });
      }

      const entry = (await options.getSnapshot()).manifests.find((item) =>
        item.pluginId === pluginId && item.manifest.studio?.version === 2,
      );
      if (!entry) { return reply.code(404).send({ error: `No widget bundle for ${pluginId}` }); }

      const bundleRoot = resolve(entry.pluginRoot, 'dist', 'widgets');
      const target = resolve(bundleRoot, filePath);
      const relativePath = relative(bundleRoot, target);
      if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
        return reply.code(400).send({ error: 'Invalid path' });
      }
      try {
        const [realPackageRoot, realBundleRoot, realTarget] = await Promise.all([
          realpath(entry.pluginRoot),
          realpath(bundleRoot),
          realpath(target),
        ]);
        if (!isContainedChild(realPackageRoot, realBundleRoot) || !isContainedChild(realBundleRoot, realTarget)) {
          return reply.code(400).send({ error: 'Invalid path' });
        }
        const fileStat = await stat(realTarget);
        if (!fileStat.isFile()) { return reply.code(404).send({ error: 'Widget file not found' }); }
        const isEntry = filePath === 'remoteEntry.js';
        const cacheHeader = isRbacActive
          ? PRIVATE_NO_STORE_CACHE
          : (isEntry ? entryCache : chunkCache);
        if (request.method === 'HEAD') {
          return reply
            .type(MIME[extname(realTarget)] ?? 'application/octet-stream')
            .header('Content-Length', fileStat.size)
            .header('Cache-Control', cacheHeader)
            .send();
        }
        return reply
          .type(MIME[extname(realTarget)] ?? 'application/octet-stream')
          .header('Content-Length', fileStat.size)
          .header('Cache-Control', cacheHeader)
          .send(createReadStream(realTarget));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return reply.code(404).send({ error: `Widget file not found: ${pluginId}/widgets/${filePath}` });
        }
        return sendFailure(reply, error);
      }
    },
  );
}
