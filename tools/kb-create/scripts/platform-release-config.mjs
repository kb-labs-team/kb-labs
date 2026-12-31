import { readFileSync } from 'node:fs';

export const DEFAULT_PLATFORM_PACKAGE = '@kb-labs/core-runtime';
export const DEFAULT_SDK_PACKAGE = '@kb-labs/sdk';
export const DEFAULT_HOST_PACKAGE = '@kb-labs/host-app';

export function readPlatformReleaseConfig(path) {
  return readReleaseFlowConfig(path, 'platform');
}

/** Release flows declared by the default profile of a kb config file. */
export function declaredReleaseFlows(path) {
  return Object.keys(readReleaseFlows(readConfigFile(path)));
}

export function readReleaseFlowConfig(path, flowName) {
  const config = readConfigFile(path);
  const flows = readReleaseFlows(config);
  const flow = flows[flowName];
  if (!flow) {
    throw new Error(`release flow "${flowName}" is not declared in ${path}; declared flows: ${Object.keys(flows).join(', ') || '(none)'}`);
  }
  const adapters = config.platform?.adapters;
  const marketplaceSources = config.marketplace?.sources;
  const marketplacePackages = config.marketplace?.packages;
  const marketplacePlugins = config.marketplace?.plugins;
  const marketplaceExcludedPlugins = config.marketplace?.excludedPlugins;
  if (!Array.isArray(flow.platformMembers) || flow.platformMembers.length === 0) {
    throw new Error(`release.flows.${flowName}.platformMembers must be a non-empty array`);
  }
  if (!adapters || typeof adapters !== 'object' || Array.isArray(adapters)) {
    throw new Error('platform.adapters is required for a platform release index');
  }
  if (marketplaceSources !== undefined && (!Array.isArray(marketplaceSources) || marketplaceSources.length === 0)) {
    throw new Error('marketplace.sources must be a non-empty array when declared');
  }
  if (marketplacePackages !== undefined && (!Array.isArray(marketplacePackages) || marketplacePackages.length === 0 ||
    marketplacePackages.some(name => typeof name !== 'string' || name.length === 0) ||
    new Set(marketplacePackages).size !== marketplacePackages.length)) {
    throw new Error('marketplace.packages must be a non-empty array of unique Marketplace adapter package names');
  }
  if (marketplacePlugins !== undefined && (!Array.isArray(marketplacePlugins) || marketplacePlugins.length === 0 ||
    marketplacePlugins.some(name => typeof name !== 'string' || name.length === 0) ||
    new Set(marketplacePlugins).size !== marketplacePlugins.length ||
    marketplacePlugins.some(name => marketplacePackages?.includes(name)))) {
    throw new Error('marketplace.plugins must be a non-empty array of unique Marketplace plugin package names distinct from adapter roots');
  }
  if (marketplaceExcludedPlugins !== undefined && (!Array.isArray(marketplaceExcludedPlugins) ||
    marketplaceExcludedPlugins.some(name => typeof name !== 'string' || name.trim().length === 0) ||
    new Set(marketplaceExcludedPlugins).size !== marketplaceExcludedPlugins.length ||
    marketplaceExcludedPlugins.some(name => marketplacePlugins?.includes(name) || marketplacePackages?.includes(name)))) {
    throw new Error('marketplace.excludedPlugins must be an array of unique non-empty plugin package names disjoint from marketplace.plugins and marketplace.packages');
  }
  const additionalRequirements = flow.platformRequires ?? [];
  if (!Array.isArray(additionalRequirements) || additionalRequirements.some(slot => typeof slot !== 'string' || slot.length === 0)) {
    throw new Error(`release.flows.${flowName}.platformRequires must be an array of adapter capability names`);
  }
  const serviceSelection = flow.serviceSelection;
  if (serviceSelection !== undefined) {
    if (!serviceSelection || typeof serviceSelection !== 'object' || Array.isArray(serviceSelection)) {
      throw new Error(`release.flows.${flowName}.serviceSelection must be an object`);
    }
    if (!Array.isArray(serviceSelection.baselineServices) || serviceSelection.baselineServices.length === 0 || serviceSelection.baselineServices.some(id => typeof id !== 'string' || id.length === 0)) {
      throw new Error(`release.flows.${flowName}.serviceSelection.baselineServices must be a non-empty array of service IDs`);
    }
    const optionalComponents = serviceSelection.optionalComponents;
    const expectedComponents = ['mcp', 'studio', 'workflow'];
    if (!optionalComponents || typeof optionalComponents !== 'object' || Array.isArray(optionalComponents) ||
      Object.keys(optionalComponents).sort().join(',') !== expectedComponents.join(',')) {
      throw new Error(`release.flows.${flowName}.serviceSelection.optionalComponents must declare workflow, mcp, and studio`);
    }
    for (const componentID of expectedComponents) {
      const roots = optionalComponents[componentID];
      if (!Array.isArray(roots) || roots.length === 0 || roots.some(id => typeof id !== 'string' || id.length === 0)) {
        throw new Error(`release.flows.${flowName}.serviceSelection.optionalComponents.${componentID} must be a non-empty array of service IDs`);
      }
    }
    const declaredRoots = [
      ...serviceSelection.baselineServices,
      ...expectedComponents.flatMap(componentID => optionalComponents[componentID]),
    ];
    if (new Set(declaredRoots).size !== declaredRoots.length) {
      throw new Error(`release.flows.${flowName}.serviceSelection service roots must be unique and disjoint`);
    }
  }
  const platformServices = flow.platformServices ?? {};
  if (serviceSelection !== undefined) {
    if (!platformServices || typeof platformServices !== 'object' || Array.isArray(platformServices)) {
      throw new Error(`release.flows.${flowName}.platformServices must map service IDs to package names`);
    }
    const selectedServiceIDs = new Set([
      ...serviceSelection.baselineServices,
      ...Object.values(serviceSelection.optionalComponents).flat(),
    ]);
    if (Object.keys(platformServices).length !== selectedServiceIDs.size ||
      [...selectedServiceIDs].some(id => typeof platformServices[id] !== 'string' || platformServices[id].length === 0) ||
      Object.keys(platformServices).some(id => !selectedServiceIDs.has(id))) {
      throw new Error(`release.flows.${flowName}.platformServices must map every selected service ID exactly once`);
    }
    if (new Set(Object.values(platformServices)).size !== Object.values(platformServices).length) {
      throw new Error(`release.flows.${flowName}.platformServices package names must be unique`);
    }
  }
  return {
    platformMembers: flow.platformMembers,
    platformServices,
    platformRequires: [...new Set([
      ...Object.keys(adapters).filter(slot => Boolean(adapters[slot])),
      ...additionalRequirements,
    ])],
    adapters,
    marketplacePackages: marketplacePackages ?? [],
    marketplacePlugins: marketplacePlugins ?? [],
    marketplaceExcludedPlugins: marketplaceExcludedPlugins ?? [],
    releasePackages: flow.packages ?? {},
    adapterOptions: config.platform.adapterOptions ?? {},
    marketplaceSources,
    ...(serviceSelection !== undefined ? { serviceSelection } : {}),
  };
}

function readConfigFile(path) {
  const source = readFileSync(path, 'utf8');
  return JSON.parse(path.endsWith('.jsonc') ? stripJsonComments(source) : source);
}

function readReleaseFlows(config) {
  return config.profiles?.find(profile => profile.id === 'default')?.products?.release?.flows ?? {};
}

/**
 * Production roots are declared once in the release configuration: the
 * platform package, selected services, platform members, host and SDK.
 * Marketplace adapters and plugins are installed separately and never enter
 * the platform build closure through test registry metadata.
 */
export function releaseFlowRootPackages(config, platformPackage = DEFAULT_PLATFORM_PACKAGE) {
  return [...new Set([
    platformPackage,
    ...platformPackageRoots({
      servicePackages: Object.values(config.platformServices ?? {}),
      platformMembers: config.platformMembers,
    }),
  ])];
}

export function platformReleasePackageNames(config, packageManifests) {
  return [...shippedPlatformPackageSet(releaseFlowRootPackages(config), packageManifests)].sort();
}

export function platformPackageRoots({
  servicePackages,
  hostPackage = DEFAULT_HOST_PACKAGE,
  platformMembers,
  platformPackage = DEFAULT_PLATFORM_PACKAGE,
  sdkPackage = DEFAULT_SDK_PACKAGE,
}) {
  return new Set([
    ...servicePackages,
    hostPackage,
    ...platformMembers,
    sdkPackage,
  ]);
}

export function platformSharedPackages(roots, pluginPackages, platformPackage) {
  return new Set([platformPackage, ...roots].filter(name => !pluginPackages.has(name)));
}

export function shippedPlatformPackageSet(roots, releaseArtifactManifests, platformPackage = DEFAULT_PLATFORM_PACKAGE) {
  const closure = new Set();
  const visit = packageName => {
    if (closure.has(packageName)) return;
    closure.add(packageName);
    const manifest = releaseArtifactManifests.get(packageName);
    if (!manifest) return;
    const requiredDependencies = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}).filter(name => manifest.peerDependenciesMeta?.[name]?.optional !== true),
    ];
    for (const dependency of requiredDependencies) {
      if (dependency.startsWith('@kb-labs/') && !releaseArtifactManifests.has(dependency)) {
        throw new Error(`required internal package ${dependency} is absent from the platform runtime graph (required by ${packageName})`);
      }
      if (releaseArtifactManifests.has(dependency)) visit(dependency);
    }
    for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) {
      if (releaseArtifactManifests.has(dependency)) visit(dependency);
    }
  };
  for (const packageName of [platformPackage, ...roots]) visit(packageName);
  return closure;
}

export function validatePlatformArtifactScope({ stagedPackageNames, expectedPackageNames, artifactKinds }) {
  const expected = expectedPackageNames instanceof Set ? expectedPackageNames : new Set(expectedPackageNames);
  for (const packageName of stagedPackageNames) {
    const kind = artifactKinds.get(packageName);
    if (kind === 'adapter' || kind === 'plugin') {
      throw new Error(`${kind} package ${packageName} belongs to Marketplace and cannot be included in the platform candidate`);
    }
    if (!expected.has(packageName)) {
      throw new Error(`package ${packageName} is outside the platform dependency closure`);
    }
  }
}

const MARKETPLACE_SOURCE_MODES = new Set(['preserve', 'override-npm', 'npm-only']);
const KNOWN_SECRET_TOKEN_RE = /\b(?:kbrt|npm|ghp|gho|ghu|ghs|ghr|glpat)-[A-Za-z0-9._-]+|\b(?:kbrt|npm)_[A-Za-z0-9._-]+/gi;
const PATH_SECRET_SEGMENT_RE = /(?:token|auth|secret|key|password|access_token|share_token|sig|signature)=[^/]+/gi;

function redactMarketplaceSourceURLForDiagnostic(value) {
  if (typeof value !== 'string') return '<invalid-url>';
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return '';
  try {
    const url = new URL(cleaned);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '<redacted-url>';
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    const normPath = url.pathname.replace(/\/+$/, '').replace(KNOWN_SECRET_TOKEN_RE, '[REDACTED]').replace(PATH_SECRET_SEGMENT_RE, '[REDACTED]');
    url.pathname = normPath === '' ? '/' : normPath;
    return url.href.replace(/\/$/, '');
  } catch {
    return '<invalid-url>';
  }
}

function normalizeMarketplaceSourceURL(value, label = 'marketplace source override') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be an absolute HTTP(S) URL`);
  }
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (lower.includes('%2f') || lower.includes('%5c') || lower.includes('%2e') || trimmed.includes('\\')) {
    throw new Error(`${label} must not contain backslashes or percent-encoded path separators or dots`);
  }
  let url;
  try { url = new URL(trimmed); } catch { throw new Error(`${label} must be an absolute HTTP(S) URL`); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} must be an absolute HTTP(S) URL without credentials, query, or fragment`);
  }
  url.pathname = url.pathname.replace(/\/$/, '');
  return url.href.replace(/\/$/, '');
}

export function configuredMarketplaceSources(configuredSources, overrideURL, mode) {
  const effectiveMode = mode ?? (overrideURL === undefined ? 'preserve' : 'override-npm');
  if (!MARKETPLACE_SOURCE_MODES.has(effectiveMode)) {
    throw new Error(`unsupported marketplace source mode "${String(effectiveMode)}"; expected preserve, override-npm, or npm-only`);
  }
  if (effectiveMode === 'preserve') {
    if (overrideURL !== undefined) {
      throw new Error('marketplace source mode "preserve" cannot be combined with a marketplace source override URL');
    }
    return configuredSources;
  }
  if (overrideURL === undefined) {
    throw new Error(`marketplace source mode "${effectiveMode}" requires a marketplace source override URL`);
  }
  const normalizedOverride = normalizeMarketplaceSourceURL(overrideURL, 'marketplace source override');
  if (effectiveMode === 'npm-only') {
    return [{ kind: 'npm', url: normalizedOverride }];
  }
  if (!Array.isArray(configuredSources) || configuredSources.length === 0) {
    throw new Error('marketplace source mode "override-npm" requires non-empty configured marketplace.sources');
  }
  const seenIdentities = new Set();
  const npmIndices = [];
  const cloned = configuredSources.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !['npm', 'registry'].includes(entry.kind)) {
      throw new Error(`marketplace.sources[${index}] must declare kind npm or registry`);
    }
    const normalizedEntryURL = normalizeMarketplaceSourceURL(entry.url, `marketplace.sources[${index}].url`);
    const keyIdentity = entry.kind === 'registry' && typeof entry.signingPublicKey === 'string'
      ? entry.signingPublicKey.replace(/\r\n/g, '\n').trim()
      : '';
    const identity = `${entry.kind}\0${normalizedEntryURL}\0${keyIdentity}`;
    if (seenIdentities.has(identity)) {
      throw new Error(`marketplace.sources contains duplicate source identity (${entry.kind} ${redactMarketplaceSourceURLForDiagnostic(normalizedEntryURL)})`);
    }
    seenIdentities.add(identity);
    if (entry.kind === 'npm') npmIndices.push(index);
    return { ...entry };
  });
  if (npmIndices.length === 0) {
    throw new Error('marketplace source mode "override-npm" requires an existing npm entry in marketplace.sources');
  }
  if (npmIndices.length > 1) {
    throw new Error(`marketplace source mode "override-npm" is ambiguous: found ${npmIndices.length} npm entries in marketplace.sources`);
  }
  cloned[npmIndices[0]].url = normalizedOverride;
  return cloned;
}

function stripJsonComments(source) {
  let output = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const current = source[index];
    const next = source[index + 1];
    if (inString) {
      output += current;
      if (escaped) escaped = false;
      else if (current === '\\') escaped = true;
      else if (current === '"') inString = false;
    } else if (current === '"') {
      inString = true;
      output += current;
    } else if (current === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1;
      output += '\n';
    } else if (current === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      index += 1;
    } else {
      output += current;
    }
  }
  return output.replace(/,(\s*[}\]])/g, '$1');
}
