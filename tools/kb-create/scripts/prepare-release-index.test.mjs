import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPlatformReleaseConfig, releaseFlowRootPackages, shippedPlatformPackageSet } from './platform-release-config.mjs';
import { invokePackageProvenanceOwner } from './package-provenance.mjs';
import { createMarketplaceReleaseManifest } from './marketplace-release-artifact.mjs';
import { writeMarketplaceReleaseFixture, packageArtifact, testMarketplaceCandidate, addMissingMarketplaceFixturePackages } from './release-index-test-fixtures.mjs';

const script = new URL('./prepare-release-index.mjs', import.meta.url);
const platformReleaseConfigPath = fileURLToPath(new URL('../config/platform-release.jsonc', import.meta.url));
const platformReleaseConfig = readPlatformReleaseConfig(platformReleaseConfigPath);
const temporaryRoots = new Set();
const temporaryRoot = prefix => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  temporaryRoots.add(root);
  return root;
};
after(() => {
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});
const digestToolDirectory = temporaryRoot('kb-release-index-digest-tool-');
const digestTool = join(digestToolDirectory, 'kb-create-release-index');
execFileSync('go', ['build', '-trimpath', '-o', digestTool, './v2/cmd/kb-create-release-index'], {
  cwd: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
});
const genericSealerSource = join(digestToolDirectory, 'generic-sealer.go');
const genericSealer = join(digestToolDirectory, 'generic-sealer');
writeFileSync(genericSealerSource, `package main
import (
  "encoding/json"
  "errors"
  "flag"
  "fmt"
  "os"
  "sort"
  "github.com/kb-labs/create/v2/catalog"
  "github.com/kb-labs/create/v2/contracts"
  "github.com/kb-labs/create/v2/release"
)
func main() {
  input := flag.String("input", "", "")
  output := flag.String("output", "", "")
  v3Output := flag.String("v3-output", "", "")
  manifestRoot := flag.String("manifest-root", "", "")
  flag.Parse()
  data, err := os.ReadFile(*input); must(err)
  var source catalog.Catalog
  must(json.Unmarshal(data, &source))
  adapters := source.Adapters
  source.Adapters = nil
  source, err = release.EnrichWithManifests(source, *manifestRoot)
  if err != nil {
    hint := "Fix the manifest named in the cause, then rerun release-index preparation."
    var rule *release.ManifestRuleError
    if errors.As(err, &rule) { hint = rule.Hint }
    fail("manifest validation", err, hint)
  }
  source.Adapters = adapters
  withSyntheticSelection(&source)
  for _, platform := range source.Platforms {
    checkVersion := platform.MinLauncherVersion
    if checkVersion == "" { checkVersion = "dev" }
    if err := catalog.CheckLauncher(platform, checkVersion); err != nil { fail("release-index validation", err, "Fix the release inputs named in the cause, then rerun release-index preparation.") }
  }
  sealed, err := catalog.Seal(source); must(err)
  encoded, err := json.MarshalIndent(sealed, "", "  "); must(err)
  must(os.WriteFile(*output, append(encoded, '\\n'), 0o600))
  if *v3Output != "" {
    v3Source := source
    v3Source.Schema = catalog.SchemaV3
    v3Source.Digest = ""
    sealedV3, err := catalog.SealV3(v3Source); must(err)
    encodedV3, err := json.MarshalIndent(sealedV3, "", "  "); must(err)
    must(os.WriteFile(*v3Output, append(encodedV3, '\\n'), 0o600))
  }
}
func must(err error) { if err != nil { panic(err) } }
func fail(gate string, err error, hint string) {
  message := map[string]any{"error": map[string]any{
    "code":"KB_RELEASE_INDEX_SEAL_FAILED", "area":"release", "stage":"resolve", "severity":"error", "retryable":false,
    "message":"could not seal V2 release index", "cause":err.Error(), "hint":hint,
    "details":map[string]any{"gate":gate,"rule":err.Error()},
  }, "ok":false}
  encoded, _ := json.Marshal(message)
  fmt.Fprintln(os.Stderr, string(encoded))
  os.Exit(1)
}
func withSyntheticSelection(source *catalog.Catalog) {
  for index := range source.Platforms {
    platform := &source.Platforms[index]
    graph, ok := platform.Profiles["default"]
    if !ok { continue }
    services := map[string]contracts.Service{}
    baseline := []string{}
    for _, service := range graph.Services {
      services[service.ID] = service
      if service.ID != "workflow" && service.ID != "mcp-daemon" && service.ID != "studio" { baseline = append(baseline, service.ID) }
    }
    if len(baseline) == 0 { baseline = append(baseline, "test-baseline"); services["test-baseline"] = contracts.Service{ID: "test-baseline", Required: true} }
    optional := map[string][]string{}
    for capability, id := range map[string]string{"workflow":"workflow", "mcp":"mcp-daemon", "studio":"studio"} {
      if _, ok := services[id]; !ok { services[id] = contracts.Service{ID:id, Required:true} }
      optional[capability] = []string{id}
    }
    sort.Strings(baseline)
    graph.Services = graph.Services[:0]
    for _, service := range services { graph.Services = append(graph.Services, service) }
    sort.Slice(graph.Services, func(i, j int) bool { return graph.Services[i].ID < graph.Services[j].ID })
    platform.Profiles["default"] = graph
    platform.ServiceSelection = &catalog.ServiceSelectionMetadata{BaselineServices: baseline, OptionalComponents: optional}
  }
}
`);
execFileSync('go', ['build', '-trimpath', '-o', genericSealer, genericSealerSource], {
  cwd: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
});
const unitBuilderScript = join(digestToolDirectory, 'prepare-release-index-unit.mjs');
writeFileSync(unitBuilderScript, `import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const args = process.argv.slice(2);
const stageIndex = args.indexOf('--artifacts-dir');
const stage = stageIndex >= 0 ? args[stageIndex + 1] : undefined;
if (stage && !args.includes('--marketplace-release-manifest')) {
  const marketplaceDir = join(dirname(stage), 'marketplace-artifacts');
  const manifestPath = join(marketplaceDir, 'marketplace-release-manifest.json');
  if (existsSync(manifestPath)) {
    args.push('--marketplace-artifacts-dir', marketplaceDir);
    args.push('--marketplace-release-manifest', manifestPath);
    args.push('--marketplace-candidate-id', 'test-candidate');
    args.push('--marketplace-commit-sha', 'a'.repeat(40));
    args.push('--marketplace-run-id', '123456789');
    const staged = JSON.parse(readFileSync(join(stage, 'manifest.json'), 'utf8'));
    const platform = staged.find(item => item.name === '@kb-labs/core-runtime');
    if (platform) args.push('--marketplace-platform-version', platform.version);
  }
}
const result = spawnSync(process.execPath, [${JSON.stringify(script.pathname)}, ...args, '--sealer-bin', ${JSON.stringify(genericSealer)}], { stdio: 'inherit' });
process.exit(result.status ?? 1);
`);

test('dropping the provenance manifest refuses release-index production', () => {
  const root = temporaryRoot('kb-release-index-required-provenance-');
  const artifacts = join(root, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  const result = spawnSync(process.execPath, [script.pathname, '--flow', 'platform', '--artifacts-dir', artifacts,
    '--binary-manifest', join(root, 'binary-manifest.json'), '--output', join(root, 'release-index.json')], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--provenance-manifest is required/);
  assert.equal(existsSync(join(root, 'release-index.json')), false);
});

test('prepares a sealed platform index from service artifacts and separate Marketplace metadata', () => {
  const root = temporaryRoot('kb-release-index-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-contracts', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/scaffold', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '>=2.0.0 <3.0.0', '@kb-labs/core-platform': '2.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-platform', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js', 'kb-recover': './dist/recover.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/workflow-daemon', '2.0.0', '{"schema":"kb.service/1","id":"workflow","runtime":{"port":7778,"healthCheck":"/health"}}', { bin: { 'kb-workflow': './dist/index.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/gateway-app', '2.0.0', '{"schema":"kb.service/1","id":"gateway","dependsOn":["rest"],"runtime":{"port":4000,"healthCheck":"/health"}}', { bin: { 'gateway-app': './dist/index.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/rest-api-app', '2.0.0', '{"schema":"kb.service/1","id":"rest","runtime":{"port":5050,"healthCheck":"/health"}}', { bin: { 'rest-api-app': './dist/index.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/marketplace-app', '2.0.0', '{"schema":"kb.service/1","id":"marketplace","runtime":{"port":5070,"healthCheck":"/health"}}', { bin: { 'marketplace-app': './dist/index.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-state-daemon', '2.0.0', '{"schema":"kb.service/1","id":"state-daemon","runtime":{"healthCheck":"/health"}}', { bin: { 'kb-state-daemon': './dist/index.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/mcp-app', '2.0.0', '{"schema":"kb.service/1","id":"mcp-daemon","runtime":{"port":7779,"healthCheck":"/health"}}', { bin: { 'mcp-app': './dist/index.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/studio-app', '2.0.0', '{"schema":"kb.service/1","id":"studio","dependsOn":["rest","gateway"],"runtime":{"port":3000,"healthCheck":"/"}}', { bin: { 'studio-app': './dist/index.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-pino', '2.0.0', '{"schema":"kb.adapter/1","id":"pino-logger","implements":["ILogger"],"defaultFor":{"logger":[] }}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-service-transport-http', '2.0.0', '{"schema":"kb.adapter/1","id":"service-transport-http","implements":["IServiceTransport"]}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-sqlite', '2.0.0', '{"schema":"kb.adapter/1","id":"sqlite-stores","implements":["IDocumentDatabase","IKVStore"],"defaultFor":{"documentDatabase":[],"kvStore":["kv"]}}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-openai', '2.0.0', '{"schema":"kb.adapter/1","id":"openai","implements":["ILLM"],"defaultFor":{"llm":["llm"]}}'),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const output = join(root, 'release-index.json');
  const serviceSelection = platformReleaseConfig.serviceSelection;
  execFileSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--channel', 'canary', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--platform-requires', 'serviceTransport', '--platform-adapter-config', '{"serviceTransport":"@kb-labs/adapters-service-transport-http","kvStore":"@kb-labs/adapters-sqlite/kv","llm":"@kb-labs/adapters-openai"}', '--platform-adapter-options', '{"serviceTransport":{"services":{"workflow":{"url":"http://127.0.0.1:7778"},"marketplace-registry":{"url":"http://registry:5071/api"}}},"llm":{"apiKey":"${OPENAI_API_KEY}"}}', '--platform-member-packages', '@kb-labs/core-contracts,@kb-labs/scaffold', '--release-notes', 'Candidate release notes from the journey fixture.', '--output', output], { stdio: 'pipe' });
  assert.equal(existsSync(join(stage, 'v2-manifest-root')), false, 'release-index inspection files must stay out of the staged npm artifact directory');
  assert.equal(existsSync(join(stage, 'manifest-export.json')), false, 'release-index input files must stay out of the staged npm artifact directory');
  const index = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(index.schema, 'kb.create.release-index/v2');
  assert.equal(index.compatibility.schema, 'kb.release-compatibility/2');
  assert.deepEqual(index.compatibility.labels.map(({ id, kind, artifactId, version }) => ({ id, kind, artifactId, version })), [
    { id: 'platform@2.0.0', kind: 'platform', artifactId: 'platform', version: '2.0.0' },
    { id: 'sdk@2.0.0', kind: 'sdk', artifactId: 'sdk', version: '2.0.0' },
    { id: 'binary:kb-create@2.0.0:linux/amd64', kind: 'binary', artifactId: 'kb-create', version: '2.0.0' },
  ]);
  assert.deepEqual(index.compatibility.labels[0].requires, [{ label: 'sdk@2.0.0', constraint: '>=2.0.0 <3.0.0' }]);
  assert.deepEqual(index.compatibility.labels[2].requires, [{ label: 'platform@2.0.0' }, { label: 'sdk@2.0.0' }]);
  assert.equal(index.channels.canary, '2.0.0');
  assert.equal(index.platforms[0].releaseNotes, 'Candidate release notes from the journey fixture.');
  assert.ok(index.platforms[0].sizeBytes > 0, 'platform bundle must carry its sealed tarball size');
  assert.deepEqual(index.platforms[0].serviceSelection, serviceSelection, 'the sealed release index must include release-owned service selection metadata');
  assert.equal(index.platforms[0].serviceSelection.baselineServices.includes('marketplace-registry'), false,
    'external Registry transport must not be a baseline service root');
  assert.equal(index.platforms[0].profiles.default.services.some(({ id }) => id === 'marketplace-registry'), false,
    'the release default graph must not invent an external Registry host service');
  assert.deepEqual(index.plugins, [], 'Marketplace plugins are not packaged with the platform');
  // The launcher runs the platform as one host process; the index must say how.
  assert.deepEqual(index.platforms[0].host, {
    command: 'node_modules/.bin/kb-host',
    healthUrl: 'http://127.0.0.1:4000/health',
    recover: { command: 'node_modules/.bin/kb-recover' },
  });
  assert.ok(index.platforms[0].members.some(member => member.package === '@kb-labs/host-app'), 'the host package must be installed with the platform');
  const workflow = index.platforms[0].profiles.default.services.find(({ id }) => id === 'workflow');
  assert.ok(workflow, 'workflow service remains in the selected release graph');
  assert.equal(workflow.command, 'kb-workflow');
  assert.equal(workflow.port, 7778);
  assert.equal(workflow.healthCheck, '/health');
  assert.deepEqual(index.platforms[0].profiles.client, {
    profile: 'client',
    platformVersion: index.platforms[0].version,
    services: [],
  });
  assert.deepEqual(index.platforms[0].requires, [{ capability: 'serviceTransport', requiredBy: 'platform' }]);
  assert.deepEqual(index.platforms[0].config, [
    { id: 'platform.adapters', path: '/platform/adapters', default: '{"serviceTransport":"@kb-labs/adapters-service-transport-http"}' },
    { id: 'platform.adapterOptions', path: '/platform/adapterOptions', default: '{"serviceTransport":{"services":{"workflow":{"url":"http://127.0.0.1:7778"},"marketplace-registry":{"url":"http://registry:5071/api"}}}}' },
    { id: 'marketplace.sources', path: '/marketplace/sources', default: JSON.stringify(platformReleaseConfig.marketplaceSources) },
  ]);
  assert.deepEqual(index.platforms[0].members.map(({ package: packageName }) => packageName).sort(), [
    '@kb-labs/workflow-daemon', '@kb-labs/gateway-app', '@kb-labs/rest-api-app', '@kb-labs/marketplace-app',
    '@kb-labs/core-state-daemon', '@kb-labs/mcp-app', '@kb-labs/studio-app', '@kb-labs/host-app',
    '@kb-labs/core-contracts', '@kb-labs/scaffold',
  ].sort());
  assert.ok(index.platforms[0].members.every(member => !member.package.startsWith('@kb-labs/adapters-')),
    'Marketplace adapters are not platform members');
  const runtimeArtifacts = new Map(index.platforms[0].runtimeArtifacts.map(item => [item.package, item]));
  assert.ok(runtimeArtifacts.has('@kb-labs/core-runtime'));
  assert.ok(runtimeArtifacts.has('@kb-labs/sdk'));
  assert.ok(runtimeArtifacts.has('@kb-labs/core-platform'), 'SDK-only transitive dependency must be sealed for Marketplace bootstrap');
  assert.ok(!index.platforms[0].members.some(member => member.package === '@kb-labs/core-platform'),
    'transitive runtime inventory must not expand the explicit platform member roots');
  assert.match(runtimeArtifacts.get('@kb-labs/core-platform').integrity, /^sha512-/);
  assert.equal(runtimeArtifacts.get('@kb-labs/core-platform').sha256,
    execFileSync('shasum', ['-a', '256', join(stage, 'core-platform-2.0.0.tgz')], { encoding: 'utf8' }).split(' ')[0]);
  const exported = JSON.parse(readFileSync(join(dirname(output), 'manifest-export.json'), 'utf8'));
  const adapterRefs = new Map(index.platforms[0].adapterRefs.map(item => [`${item.id}\0${item.package}\0${item.version}\0${item.sha256}`, item]));
  assert.equal(adapterRefs.size, exported.adapters.length, 'platform membership must contain the full staged adapter set');
  for (const adapter of exported.adapters) {
    assert.ok(adapterRefs.has(`${adapter.id}\0${adapter.package}\0${adapter.version}\0${adapter.sha256}`),
      `platform membership must preserve exact staged adapter identity ${adapter.id}@${adapter.version}`);
  }
  assert.ok(exported.marketplaceDefaults.some(pin => pin.package === '@kb-labs/adapters-service-transport-http'));
  assert.ok(exported.marketplaceDefaults.every(pin => adapterRefs.has(`${pin.id}\0${pin.package}\0${pin.version}\0${pin.sha256}`)),
    'every Marketplace default pin must reference the selected platform membership');
  assert.ok(exported.adapters.some(adapter => adapter.package === '@kb-labs/adapters-service-transport-http'));
  assert.ok(!JSON.parse(readFileSync(join(stage, 'manifest.json'), 'utf8')).some(item => item.name.startsWith('@kb-labs/adapters-')),
    'adapter tarballs are absent from platform candidate artifact inventory');
  assert.ok(index.platforms[0].members.every(member => member.sizeBytes > 0), 'members must carry their sealed tarball sizes');
  assert.deepEqual(index.adapters.find(adapter => adapter.id === 'pino-logger')?.provides, ['logger']);
  assert.deepEqual(index.adapters.find(adapter => adapter.id === 'pino-logger')?.defaultFor, ['logger']);
  assert.deepEqual(index.adapters.find(adapter => adapter.id === 'state-broker')?.defaultFor, ['cache']);
  // Regression coverage for the capability-derivation bug: lowercasing every
  // capital letter in the interface name (instead of just the leading run)
  // turned "IServiceTransport" into "servicetransport" and "IKVStore" into
  // "kvstore", neither of which matched the "serviceTransport"/"kvStore"
  // capabilities the platform actually requires — so no adapter was ever
  // found for them and bootstrap failed with KB_INSTALL_PROVIDER_UNRESOLVED.
  assert.deepEqual(index.adapters.find(adapter => adapter.id === 'service-transport-http')?.provides, ['serviceTransport']);
  assert.deepEqual(index.adapters.find(adapter => adapter.id === 'sqlite-stores')?.provides, ['documentDatabase', 'kvStore']);
});

// case: S-214.12
test('seals the SDK runtime range from the packed contract and uses only production package roots', () => {
  const workspaceRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const root = temporaryRoot('kb-release-index-workspace-artifacts-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const workspacePackages = JSON.parse(execFileSync('corepack', ['pnpm', '-r', 'list', '--depth', '-1', '--json'], { cwd: workspaceRoot, encoding: 'utf8' }));
  const workspaceByName = new Map(workspacePackages.map(pkg => [
    JSON.parse(readFileSync(join(pkg.path, 'package.json'), 'utf8')).name,
    pkg,
  ]));
  const releaseConfig = readPlatformReleaseConfig(join(workspaceRoot, 'tools/kb-create/config/platform-release.jsonc'));
  const packageJSONByName = new Map(workspacePackages.map(pkg => {
    const packageJSON = JSON.parse(readFileSync(join(pkg.path, 'package.json'), 'utf8'));
    return [packageJSON.name, packageJSON];
  }));
  const productionRoots = releaseFlowRootPackages(releaseConfig);
  const productionClosure = shippedPlatformPackageSet(productionRoots, packageJSONByName);
  const extensionPackages = [...productionClosure].filter(packageName => {
    const packagePath = relative(workspaceRoot, workspaceByName.get(packageName)?.path ?? '');
    return packagePath.startsWith('adapters/') || packagePath.startsWith('plugins/');
  });
  assert.deepEqual(extensionPackages, [], 'platform roots and shared dependencies must not pull Marketplace adapters or plugins into the candidate');
  const sdkWorkspace = workspaceByName.get('@kb-labs/sdk');
  assert.ok(sdkWorkspace, 'the workspace must include the published SDK package');
  const sdkArtifact = packedWorkspacePackageArtifact(root, stage, sdkWorkspace.path);
  const sdkPackageJSON = sdkArtifact.packageJSON;
  const sdkPackage = sdkPackageJSON.name;
  writeMarketplaceReleaseFixture(root, platformReleaseConfig, packageJSONByName.get('@kb-labs/core-runtime').version);
  const artifacts = [];
  for (const packageName of productionClosure) {
    if (packageName === sdkPackage) {
      artifacts.push(sdkArtifact.artifact);
      continue;
    }
    const workspacePackage = workspaceByName.get(packageName);
    assert.ok(workspacePackage, `production package ${packageName} must come from the workspace`);
    const packageJSON = packageJSONByName.get(packageName);
    const packageDist = join(workspacePackage.path, 'dist');
    const manifestPath = join(packageDist, 'manifest.json');
    const manifestText = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : '';
    const schema = manifestText ? JSON.parse(manifestText).schema : undefined;
    assert.ok(!['kb.adapter/1', 'kb.plugin/3'].includes(schema), `${packageName} cannot be an extension artifact in platform closure`);
    const configuredServiceID = Object.entries(releaseConfig.platformServices)
      .find(([, servicePackage]) => servicePackage === packageName)?.[0];
    const releaseManifest = schema === 'kb.service/1'
      ? manifestText
      : configuredServiceID
        ? JSON.stringify({ schema: 'kb.service/1', id: configuredServiceID })
        : '';
    const packageFields = { ...packageJSON };
    delete packageFields.name;
    delete packageFields.version;
    delete packageFields.kb;
    artifacts.push(packageArtifact(root, packageRoot, stage, packageName, packageJSON.version, releaseManifest,
      packageFields));
  }
  writeFileSync(join(stage, 'manifest.json'), JSON.stringify(artifacts));
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [] }));
  const output = join(root, 'release-index.json');
  execFileSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage),
    '--binary-manifest', binaryManifest,
    '--platform-member-packages', releaseConfig.platformMembers.join(','),
    '--platform-requires', releaseConfig.platformRequires.join(','),
    '--platform-adapter-config', JSON.stringify(releaseConfig.adapters),
    '--output', output], { stdio: 'pipe' });
  const index = JSON.parse(readFileSync(output, 'utf8'));
  const expectedServices = Object.keys(releaseConfig.platformServices).sort();
  assert.deepEqual(index.platforms[0].profiles.default.services.map(item => item.id).sort(), expectedServices);
  const defaultServiceIDs = new Set(index.platforms[0].profiles.default.services.map(({ id }) => id));
  for (const serviceID of releaseConfig.serviceSelection.baselineServices) {
    assert.ok(defaultServiceIDs.has(serviceID), `baseline service ${serviceID} must exist in the actual candidate default graph`);
  }
  assert.equal(defaultServiceIDs.has('marketplace-registry'), false,
    'external Registry transport must not become a bundled candidate service');
  assert.equal(releaseConfig.serviceSelection.baselineServices.includes('marketplace-registry'), false,
    'external Registry transport must not be a baseline component root');
  assert.ok(index.plugins.length === 0, 'plugin Journey fixtures cannot define production bundle contents');
  assert.ok(index.adapters.every(item => !productionClosure.has(item.package)), 'Marketplace metadata must not become platform members');

  const platformLabel = index.compatibility.labels.find(label => label.kind === 'platform');
  assert.deepEqual(platformLabel?.requires, [{
    label: `sdk@${sdkPackageJSON.version}`,
    constraint: sdkPackageJSON.dependencies['@kb-labs/core-runtime'] ?? sdkPackageJSON.dependencies['@kb-labs/core-platform'],
  }]);
});

test('seals the SDK compatibility range from @kb-labs/core-platform when @kb-labs/core-runtime is decoupled', () => {
  const root = temporaryRoot('kb-release-index-sdk-core-platform-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-platform', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-platform': '>=2.0.0 <3.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js', 'kb-recover': './dist/recover.js' } }),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [] }));
  const output = join(root, 'release-index.json');
  execFileSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage),
    '--binary-manifest', binaryManifest,
    '--platform-member-packages', '@kb-labs/host-app,@kb-labs/sdk',
    '--output', output], { stdio: 'pipe' });
  const index = JSON.parse(readFileSync(output, 'utf8'));
  const platformLabel = index.compatibility.labels.find(label => label.kind === 'platform');
  assert.deepEqual(platformLabel?.requires, [{
    label: 'sdk@2.0.0',
    constraint: '>=2.0.0 <3.0.0',
  }]);
});

test('filesystem adapter contributes the project storage directory default to the release index', () => {
  const root = temporaryRoot('kb-release-index-fs-storage-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const requirement = {
    id: 'storage.default',
    path: '/platform/adapterOptions/storage',
    default: { baseDir: 'storage' },
    hint: 'Store project data under the platform data root',
  };
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '>=2.0.0 <3.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js', 'kb-recover': './dist/recover.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-fs', '2.0.0', '{"schema":"kb.adapter/1","id":"fs-storage","implements":"IStorage","defaultFor":{"storage":[] }}', {}, {
      'kb-create.requirements.json': JSON.stringify({ schema: 'kb.create.requirements/v1', requirements: [requirement] }),
    }),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const output = join(root, 'release-index.json');
  execFileSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--platform-requires', 'storage', '--platform-adapter-config', '{"storage":"@kb-labs/adapters-fs"}', '--output', output], { stdio: 'pipe' });

  const index = JSON.parse(readFileSync(output, 'utf8'));
  const storage = index.adapters.find(adapter => adapter.package === '@kb-labs/adapters-fs');
  assert.deepEqual(storage.defaultFor, ['storage']);
  assert.deepEqual(storage.config, [{ ...requirement, default: JSON.stringify(requirement.default) }]);
  assert.ok(!index.platforms[0].members.some(member => member.package === '@kb-labs/adapters-fs'),
    'Marketplace package tarballs are not platform members');
});

test('fails closed when configured Marketplace metadata or pin is absent', () => {
  const root = temporaryRoot('kb-release-index-adapter-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '^2.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js', 'kb-recover': './dist/recover.js' } }),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const result = spawnSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--platform-adapter-config', '{"cache":"@kb-labs/adapters-redis"}', '--output', join(root, 'release-index.json')], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /verified Marketplace release manifest is missing metadata or pin for configured Marketplace default @kb-labs\/adapters-redis/);
});

test('fails closed when Marketplace adapter or plugin tarballs are staged for a platform candidate', () => {
  for (const extension of [
    { kind: 'adapter', name: '@kb-labs/adapters-unexpected', manifest: { schema: 'kb.adapter/1', id: 'unexpected', implements: ['IStorage'] } },
    { kind: 'plugin', name: '@kb-labs/unexpected-plugin', manifest: { schema: 'kb.plugin/3', id: '@kb-labs/unexpected-plugin' } },
  ]) {
    const root = temporaryRoot(`kb-release-index-${extension.kind}-scope-`);
    const stage = join(root, 'stage');
    const packageRoot = join(root, 'packages');
    mkdirSync(stage, { recursive: true });
    const artifacts = [
      packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
      packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '^2.0.0' } }),
      packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js' } }),
      packageArtifact(root, packageRoot, stage, extension.name, '2.0.0', JSON.stringify(extension.manifest)),
    ];
    writeMarketplaceReleaseFixture(root, platformReleaseConfig);
    writeFileSync(join(stage, 'manifest.json'), JSON.stringify(artifacts));
    const binaryManifest = join(root, 'binary-manifest.json');
    writeFileSync(binaryManifest, JSON.stringify({ binaries: [] }));
    const result = spawnSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage,
      ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--output', join(root, 'release-index.json')], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, `${extension.kind} artifact must fail platform candidate preparation`);
    assert.match(`${result.stdout}\n${result.stderr}`, new RegExp(`${extension.kind} package .* belongs to Marketplace`));
  }
});

// case: S-214.12
test('derives the platform compatibility range from the SDK runtime dependency', () => {
  const root = temporaryRoot('kb-release-index-sdk-runtime-dependency-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '^2.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js' } }),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [] }));
  const output = join(root, 'release-index.json');
  const result = spawnSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--output', output], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const index = JSON.parse(readFileSync(output, 'utf8'));
  assert.deepEqual(index.compatibility.labels[0].requires, [{ label: 'sdk@2.0.0', constraint: '^2.0.0' }]);
});

test('records the SDK and platform versions without a second range compatibility gate', () => {
  const root = temporaryRoot('kb-release-index-incompatible-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.155.2', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.155.2', '', { dependencies: { '@kb-labs/core-runtime': '<2.150.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.155.2', '', { bin: { 'kb-host': './dist/bin.js', 'kb-recover': './dist/recover.js' } }),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const output = join(root, 'release-index.json');
  const result = spawnSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--channel', 'canary', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--output', output], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const index = JSON.parse(readFileSync(output, 'utf8'));
  assert.deepEqual(index.compatibility.labels[0], {
    id: 'platform@2.155.2',
    kind: 'platform',
    artifactId: 'platform',
    version: '2.155.2',
    requires: [{ label: 'sdk@2.155.2', constraint: '<2.150.0' }],
    status: 'prepared',
    validatedBy: ['stage', 'package-manifest', 'artifact-hash', 'sdk-runtime-dependency'],
  });
});

// case: S-179.14
test('required platform peers must be provided by the platform package graph', () => {
  const root = temporaryRoot('kb-release-index-platform-peer-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '^2.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/cli-bin', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/workflow-entry', '2.0.0', '', {
      peerDependencies: { '@kb-labs/cli-runtime': '^2.0.0' },
    }),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [] }));
  const args = [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage),
    '--binary-manifest', binaryManifest,
    '--platform-member-packages', '@kb-labs/cli-bin,@kb-labs/workflow-entry',
    '--output', join(root, 'release-index.json')];
  const missingPeer = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.notEqual(missingPeer.status, 0);
  assert.match(`${missingPeer.stdout}\n${missingPeer.stderr}`, /required internal package @kb-labs\/cli-runtime is absent from the platform runtime graph/);

  artifacts.push(packageArtifact(root, packageRoot, stage, '@kb-labs/cli-runtime', '2.0.0', ''));
  writeStageManifest(root, packageRoot, stage, artifacts);
  const providedArgs = [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage),
    '--binary-manifest', binaryManifest,
    '--platform-member-packages', '@kb-labs/cli-bin,@kb-labs/workflow-entry,@kb-labs/cli-runtime',
    '--output', join(root, 'release-index.json')];
  const providedPeer = spawnSync(process.execPath, providedArgs, { encoding: 'utf8' });
  assert.equal(providedPeer.status, 0, `${providedPeer.stdout}\n${providedPeer.stderr}`);
});

test('fails closed when a required platform member was not staged', () => {
  const root = temporaryRoot('kb-release-index-members-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '^2.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js', 'kb-recover': './dist/recover.js' } }),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const result = spawnSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--platform-member-packages', '@kb-labs/cli-bin', '--output', join(root, 'release-index.json')], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /required platform member @kb-labs\/cli-bin is absent/);
});

test('reads the structured service port from the emitted manifest artifact', () => {
  const root = temporaryRoot('kb-release-index-port-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '>=2.0.0 <3.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js', 'kb-recover': './dist/recover.js' } }),
    // The JSON artifact preserves the declared numeric port independently of
    // how the corresponding JavaScript bundle is minified.
    packageArtifact(root, packageRoot, stage, '@kb-labs/gateway-app', '2.0.0', '{"schema":"kb.service/1","id":"gateway","runtime":{"port":4000}}', { bin: { 'gateway-app': './dist/index.js' } }),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const output = join(root, 'release-index.json');
  execFileSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--channel', 'canary', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--output', output], { stdio: 'pipe' });
  const index = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(index.platforms[0].profiles.default.services[0].id, 'gateway');
  assert.equal(index.platforms[0].profiles.default.services[0].port, 4000);
});


function provenanceArgs(stage) {
  const packages = JSON.parse(readFileSync(join(stage, 'manifest.json'), 'utf8'));
  const records = invokePackageProvenanceOwner(digestTool,
    ['provenance', stage, 'test-source-revision'], JSON.stringify(packages));
  const output = join(stage, 'provenance.json');
  writeFileSync(output, JSON.stringify(records));
  return ['--provenance-manifest', output];
}

function writeStageManifest(root, packageRoot, stage, artifacts) {
  const staged = [...artifacts];
  if (!staged.some(item => item.name === '@kb-labs/workflow-daemon' || item.name === '@kb-labs/gateway-app')) {
    staged.push(packageArtifact(root, packageRoot, stage, '@kb-labs/gateway-app', '2.0.0', '{"schema":"kb.service/1","id":"gateway","runtime":{"port":4000,"healthCheck":"/health"}}', { bin: { 'gateway-app': './dist/index.js' } }));
  }
  const marketplaceDir = join(root, 'marketplace-artifacts');
  mkdirSync(marketplaceDir, { recursive: true });
  const marketplaceArtifacts = [];
  const platformArtifacts = [];
  for (const artifact of staged) {
    const tarballPath = join(stage, artifact.tarball);
    const result = spawnSync('tar', ['-xOzf', tarballPath, 'package/dist/manifest.json'], { encoding: 'utf8' });
    let packageManifest;
    if (result.status === 0) {
      try { packageManifest = JSON.parse(result.stdout); } catch {}
    }
    const marketplaceRoot = platformReleaseConfig.marketplacePackages.includes(artifact.name) ||
      (platformReleaseConfig.marketplacePlugins ?? []).includes(artifact.name);
    if (marketplaceRoot && (packageManifest?.schema === 'kb.adapter/1' || packageManifest?.schema === 'kb.plugin/3')) {
      copyFileSync(tarballPath, join(marketplaceDir, artifact.tarball));
      marketplaceArtifacts.push(artifact);
      rmSync(tarballPath, { force: true });
      continue;
    }
    platformArtifacts.push(artifact);
  }
  addMissingMarketplaceFixturePackages(platformReleaseConfig, root, packageRoot, marketplaceDir, marketplaceArtifacts);
  writeFileSync(join(marketplaceDir, 'manifest.json'), JSON.stringify(marketplaceArtifacts));
  rmSync(join(marketplaceDir, 'marketplace-release-manifest.json'), { force: true });
  const platformVersion = staged.find(item => item.name === '@kb-labs/core-runtime')?.version ?? '2.0.0';
  createMarketplaceReleaseManifest({
    artifactsDir: marketplaceDir,
    config: platformReleaseConfig,
    candidate: { ...testMarketplaceCandidate, platformVersion },
    outputPath: join(marketplaceDir, 'marketplace-release-manifest.json'),
  });
  writeFileSync(join(stage, 'manifest.json'), JSON.stringify(platformArtifacts));
}

function testCapability(name) {
  const stripped = name.replace(/^I/, '');
  return stripped.replace(/^[A-Z]+/, leading => leading.length <= 1 || leading.length === stripped.length
    ? leading.toLowerCase()
    : `${leading.slice(0, -1).toLowerCase()}${leading.slice(-1)}`);
}

function packedWorkspacePackageArtifact(root, stage, packageDirectory) {
  const packedDirectory = join(root, 'packed');
  mkdirSync(packedDirectory, { recursive: true });
  execFileSync('pnpm', ['pack', '--pack-destination', packedDirectory, '--silent'], { cwd: packageDirectory, stdio: 'pipe' });
  const [packedPath] = readdirSync(packedDirectory).filter(name => name.endsWith('.tgz'));
  assert.ok(packedPath, `pnpm pack produced no package for ${packageDirectory}`);
  const source = join(packedDirectory, packedPath);
  const tarball = join(stage, packedPath);
  copyFileSync(source, tarball);
  const packageJSON = JSON.parse(execFileSync('tar', ['-xOzf', source, 'package/package.json'], { encoding: 'utf8' }));
  const sha256 = execFileSync('shasum', ['-a', '256', tarball], { encoding: 'utf8' }).split(' ')[0];
  return {
    artifact: { name: packageJSON.name, version: packageJSON.version, tarball: packedPath, sha256 },
    packageJSON,
  };
}


test('the default platform.adapters baseline keeps the credential-free logger and ring buffer, but not other configured adapters', () => {
  // A default install must show logs (platform.logs needs a bound log adapter)
  // yet stay portable: kvStore/llm-style adapters need paths, credentials or
  // external services, so they stay packaged-but-unbound.
  const root = temporaryRoot('kb-release-index-logs-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '>=2.0.0 <3.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js', 'kb-recover': './dist/recover.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/workflow-daemon', '2.0.0', '{"schema":"kb.service/1","id":"workflow","runtime":{"port":7778,"healthCheck":"/health"}}', { bin: { 'kb-workflow': './dist/index.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-pino', '2.0.0', '{"schema":"kb.adapter/1","id":"pino-logger","implements":["ILogger"]}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-log-ringbuffer', '2.0.0', '{"schema":"kb.adapter/1","id":"log-ringbuffer","implements":["ILogRingBuffer"]}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-service-transport-http', '2.0.0', '{"schema":"kb.adapter/1","id":"service-transport-http","implements":["IServiceTransport"]}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-openai', '2.0.0', '{"schema":"kb.adapter/1","id":"openai","implements":["ILLM"],"defaultFor":{"llm":["llm"]}}'),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const output = join(root, 'release-index.json');
  execFileSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--channel', 'canary', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--platform-requires', 'serviceTransport,logger,logRingBuffer', '--platform-adapter-config', '{"serviceTransport":"@kb-labs/adapters-service-transport-http","logger":"@kb-labs/adapters-pino","logRingBuffer":"@kb-labs/adapters-log-ringbuffer","llm":"@kb-labs/adapters-openai"}', '--platform-adapter-options', '{"serviceTransport":{"services":{"workflow":{"url":"http://127.0.0.1:7778"}}}}', '--platform-member-packages', '@kb-labs/workflow-daemon', '--output', output], { stdio: 'pipe' });
  const index = JSON.parse(readFileSync(output, 'utf8'));
  const adaptersDefault = JSON.parse(index.platforms[0].config.find(entry => entry.id === 'platform.adapters').default);
  assert.deepEqual(adaptersDefault, {
    serviceTransport: '@kb-labs/adapters-service-transport-http',
    logger: '@kb-labs/adapters-pino',
    logRingBuffer: '@kb-labs/adapters-log-ringbuffer',
  });
  assert.ok(!index.platforms[0].members.some(member => member.package === '@kb-labs/adapters-openai'),
    'opt-in Marketplace adapters are installed from Marketplace, not platform members');
});

test('the release index requires and binds the persistent fresh-install defaults', () => {
  const root = temporaryRoot('kb-release-index-persistent-defaults-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '^2.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js', 'kb-recover': './dist/recover.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-fs', '2.0.0', '{"schema":"kb.adapter/1","id":"fs","implements":"IStorage","defaultFor":{"storage":[] }}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-state-broker', '2.0.0', '{"schema":"kb.adapter/1","id":"state-broker","implements":"ICache","defaultFor":{"cache":[] }}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-eventbus-cache', '2.0.0', '{"schema":"kb.adapter/1","id":"eventbus-cache","implements":"IEventBus"}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-sqlite', '2.0.0', '{"schema":"kb.adapter/1","id":"sqlite-stores","implements":["IDocumentDatabase","IKVStore"],"defaultFor":{"documentDatabase":[],"kvStore":["kv"]}}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-analytics-sqlite', '2.0.0', '{"schema":"kb.adapter/1","id":"analytics","implements":"IAnalytics","defaultFor":{"analytics":[] }}'),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-openai', '2.0.0', '{"schema":"kb.adapter/1","id":"openai-llm","implements":"ILLM","defaultFor":{"llm":["llm"] }}'),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [] }));
  const bindings = {
    storage: '@kb-labs/adapters-fs', cache: '@kb-labs/adapters-state-broker',
    eventBus: '@kb-labs/adapters-eventbus-cache',
    documentDatabase: '@kb-labs/adapters-sqlite', kvStore: '@kb-labs/adapters-sqlite/kv',
    analytics: '@kb-labs/adapters-analytics-sqlite',
  };
  const options = {
    storage: { baseDir: 'storage' },
    documentDatabase: { filename: 'database/kb.sqlite' },
    kvStore: { filename: 'database/kb.sqlite' },
    analytics: { dbPath: 'analytics/analytics.sqlite' },
  };
  const output = join(root, 'release-index.json');
  execFileSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage),
    '--binary-manifest', binaryManifest,
    '--platform-requires', [...Object.keys(bindings), 'llm'].join(','),
    '--platform-adapter-config', JSON.stringify(bindings),
    '--platform-adapter-options', JSON.stringify(options), '--output', output], { stdio: 'pipe' });
  const index = JSON.parse(readFileSync(output, 'utf8'));
  assert.deepEqual(index.platforms[0].requires.map(({ capability }) => capability).sort(), [...Object.keys(bindings), 'llm'].sort());
  assert.deepEqual(JSON.parse(index.platforms[0].config.find(item => item.id === 'platform.adapters').default), bindings);
  assert.deepEqual(JSON.parse(index.platforms[0].config.find(item => item.id === 'platform.adapterOptions').default), options);
  assert.deepEqual(index.adapters.find(adapter => adapter.id === 'openai-llm')?.defaultFor, ['llm']);
});

// --- package-declared configuration requirements (kb-create.requirements.json) ---

const GATEWAY_MANIFEST = '{"schema":"kb.service/1","id":"gateway","runtime":{"port":4000,"healthCheck":"/health"}}';

// Runs the release-index preparation for a platform whose only service is a
// gateway-like package shipping the given extra files.
function prepareWithGateway(files) {
  const root = temporaryRoot('kb-release-index-requirements-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '>=2.0.0 <3.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js', 'kb-recover': './dist/recover.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/gateway-app', '2.0.0', GATEWAY_MANIFEST, { bin: { 'gateway-app': './dist/index.js' } }, files),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const output = join(root, 'release-index.json');
  const result = spawnSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--channel', 'canary', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--output', output], { encoding: 'utf8' });
  return { result, output, text: `${result.stdout}\n${result.stderr}` };
}

const requirementsFile = requirements => JSON.stringify({ schema: 'kb.create.requirements/v1', requirements });

const GATEWAY_REQUIREMENTS = [
  // `default` is a plain JSON value here; the sealed index carries it as a JSON literal string.
  { id: 'gateway.access.mode', path: '/gateway/access/mode', default: 'secured' },
  { id: 'gateway.bootstrap.adminEmail', path: '/gateway/auth/bootstrap/adminEmail' },
  { id: 'gateway.bootstrap.password', secret: true, env: 'GATEWAY_BOOTSTRAP_ADMIN_PASSWORD', services: ['gateway'], hint: 'admin password' },
];

test('a service package can declare configuration requirements without losing its service graph', () => {
  const { result, output } = prepareWithGateway({ 'kb-create.requirements.json': requirementsFile(GATEWAY_REQUIREMENTS) });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const index = JSON.parse(readFileSync(output, 'utf8'));
  // The regression this guards: naming the file kb-create.manifest.json would
  // make it the primary manifest and drop the service below.
  const service = index.platforms[0].profiles.default.services[0];
  assert.equal(service.id, 'gateway');
  assert.equal(service.port, 4000);
  const member = index.platforms[0].members.find(item => item.package === '@kb-labs/gateway-app');
  assert.deepEqual(member.config.map(item => item.id), ['gateway.access.mode', 'gateway.bootstrap.adminEmail', 'gateway.bootstrap.password']);
  const mode = member.config.find(item => item.id === 'gateway.access.mode');
  assert.equal(mode.path, '/gateway/access/mode');
  assert.equal(mode.default, '"secured"');
  const password = member.config.find(item => item.id === 'gateway.bootstrap.password');
  assert.equal(password.secret, true);
  assert.equal(password.env, 'GATEWAY_BOOTSTRAP_ADMIN_PASSWORD');
  assert.deepEqual(password.services, ['gateway']);
  assert.equal(password.default, undefined, 'a secret never carries a default');
});

test('the requirements file is also honoured when shipped under dist/', () => {
  const { result, output } = prepareWithGateway({ 'dist/kb-create.requirements.json': requirementsFile(GATEWAY_REQUIREMENTS.slice(0, 1)) });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const member = JSON.parse(readFileSync(output, 'utf8')).platforms[0].members.find(item => item.package === '@kb-labs/gateway-app');
  assert.deepEqual(member.config.map(item => item.id), ['gateway.access.mode']);
});

test('seals optional secret severity and action metadata for doctor warnings', () => {
  const requirement = {
    id: 'openai.apiKey', path: '/platform/adapterOptions/llm/apiKey', secret: true,
    required: true, optional: true, severity: 'warning', env: 'OPENAI_API_KEY',
    services: ['gateway'], action: 'set OPENAI_API_KEY to enable LLM features',
  };
  const { result, output } = prepareWithGateway({ 'kb-create.requirements.json': requirementsFile([...GATEWAY_REQUIREMENTS, requirement]) });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const index = JSON.parse(readFileSync(output, 'utf8'));
  const member = index.platforms[0].members.find(item => item.package === '@kb-labs/gateway-app');
  assert.deepEqual(member.config.find(item => item.id === requirement.id), requirement);
});

test('the candidate release declares the config required by the built-in install scenario', () => {
  const { result, output } = prepareWithGateway({});
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const member = JSON.parse(readFileSync(output, 'utf8')).platforms[0].members.find(item => item.package === '@kb-labs/gateway-app');
  assert.deepEqual(member.config.map(item => item.id), ['gateway.access.mode']);
});

test('fails closed on a malformed requirements file rather than shipping the package without them', () => {
  for (const [label, content, message] of [
    ['not JSON', '{oops', /unreadable kb-create\.requirements\.json/],
    ['wrong schema', JSON.stringify({ schema: 'something/else', requirements: [] }), /invalid kb-create\.requirements\.json/],
    ['requirements not an array', JSON.stringify({ schema: 'kb.create.requirements/v1', requirements: {} }), /invalid kb-create\.requirements\.json/],
    ['missing id', requirementsFile([{ path: '/x' }]), /requirement without an id/],
    ['duplicate id', requirementsFile([{ id: 'a', path: '/a' }, { id: 'a', path: '/b' }]), /more than once/],
  ]) {
    const { result, text } = prepareWithGateway({ 'kb-create.requirements.json': content });
    assert.notEqual(result.status, 0, `${label} must fail`);
    assert.match(text, message, label);
  }
});

// case: S-214.6
test('the sealer rejects a secret requirement that cannot reach a service', () => {
  const { result, text } = prepareWithGateway({ 'kb-create.requirements.json': requirementsFile([{ id: 'gateway.jwt', secret: true }]) });
  assert.notEqual(result.status, 0);
  assert.match(text, /secret manifest requirement gateway\.jwt must declare env and services/);
  const output = text.slice(text.indexOf('{')).split(/\r?\n/, 1)[0];
  const failure = JSON.parse(output).error;
  assert.equal(failure.code, 'KB_RELEASE_INDEX_SEAL_FAILED');
  assert.match(failure.cause, /secret manifest requirement gateway\.jwt must declare env and services/);
  assert.equal(failure.details.gate, 'manifest validation');
  assert.match(failure.details.rule, /secret manifest requirement gateway\.jwt must declare env and services/);
  assert.equal(failure.retryable, false);
  assert.match(failure.hint, /gateway\.jwt/i);
  assert.match(failure.hint, /env.*services.*release-index preparation/i);
});

// case: S-214.7
test('the sealer gives a secret default rule its own remediation hint', () => {
  const { result, text } = prepareWithGateway({ 'kb-create.requirements.json': requirementsFile([{
    id: 'gateway.jwt', secret: true, env: 'GATEWAY_JWT', services: ['gateway'], default: '"unsafe"',
  }]) });
  assert.notEqual(result.status, 0);
  assert.match(text, /secret manifest requirement gateway\.jwt must not declare a default/);
  const output = text.slice(text.indexOf('{')).split(/\r?\n/, 1)[0];
  const failure = JSON.parse(output).error;
  assert.equal(failure.code, 'KB_RELEASE_INDEX_SEAL_FAILED');
  assert.equal(failure.details.gate, 'manifest validation');
  assert.match(failure.details.rule, /must not declare a default/);
  assert.equal(failure.retryable, false);
  assert.match(failure.hint, /remove the default/i);
  assert.doesNotMatch(failure.hint, /add.*env.*services/i);
});

function versionFixture(prefix, sdkVersion) {
  const root = temporaryRoot(prefix);
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  writeStageManifest(root, packageRoot, stage, [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', sdkVersion, '', { dependencies: { '@kb-labs/core-runtime': '>=2.0.0 <3.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js' } }),
  ]);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const output = join(root, 'release-index.json');
  const base = [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--output', output];
  return { base, output };
}

// case: S-214.8
test('fails preparation when a staged package declares a manifest but lacks the emitted artifact', () => {
  const root = temporaryRoot('kb-release-index-missing-manifest-artifact-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '^2.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/adapters-missing-artifact', '2.0.0', '', { kb: { adapter: { manifest: './dist/manifest.js' } } }),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [] }));
  const result = spawnSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', binaryManifest, '--output', join(root, 'release-index.json')], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /@kb-labs\/adapters-missing-artifact declares kb\.adapter\.manifest but its build did not emit dist\/manifest\.json/);
});

test('writes the actual SDK and binary versions as explicit compatibility relations', () => {
  const { base, output } = versionFixture('kb-release-index-independent-', '2.1.0');
  const binaryManifest = base[base.indexOf('--binary-manifest') + 1];
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '3.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const result = spawnSync(process.execPath, base, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const index = JSON.parse(readFileSync(output, 'utf8'));
  const labels = index.compatibility.labels;
  assert.ok(labels.some(label => label.id === 'platform@2.0.0' && label.requires.some(relation => relation.label === 'sdk@2.1.0')));
  assert.ok(labels.some(label => label.id === 'binary:kb-create@3.0.0:linux/amd64' && label.version === '3.0.0'));
});

// case: S-214.13
test('writes minLauncherVersion on the platform entry only when requested', () => {
  const { base, output } = versionFixture('kb-release-index-minlauncher-', '2.0.0');
  execFileSync(process.execPath, base, { stdio: 'pipe' });
  assert.equal('minLauncherVersion' in JSON.parse(readFileSync(output, 'utf8')).platforms[0], false);
  const withMinimum = spawnSync(process.execPath, [...base, '--min-launcher-version', '2.0.0'], { encoding: 'utf8' });
  assert.equal(withMinimum.status, 0, `${withMinimum.stdout}\n${withMinimum.stderr}`);
  const sealed = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(sealed.platforms[0].minLauncherVersion, '2.0.0');
});

test('declares no recovery tool when the host package does not ship one', () => {
  const { root, stage } = hostFixture({ bin: { 'kb-host': './dist/bin.js' } });
  const output = join(root, 'release-index.json');
  execFileSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', join(root, 'binary-manifest.json'), '--output', output], { stdio: 'pipe' });
  const { host } = JSON.parse(readFileSync(output, 'utf8')).platforms[0];
  assert.deepEqual(host, { command: 'node_modules/.bin/kb-host', healthUrl: 'http://127.0.0.1:4000/health' });
});

test('takes the host health endpoint from the release, not from the launcher', () => {
  const { root, stage } = hostFixture({ bin: { 'kb-host': './dist/bin.js' } });
  const output = join(root, 'release-index.json');
  execFileSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', join(root, 'binary-manifest.json'), '--host-health-url', 'http://127.0.0.1:4100/health', '--output', output], { stdio: 'pipe' });
  assert.equal(JSON.parse(readFileSync(output, 'utf8')).platforms[0].host.healthUrl, 'http://127.0.0.1:4100/health');
});

test('fails closed when the host package is not staged or has no kb-host executable', () => {
  for (const [hostExtra, expected] of [[undefined, /host package @kb-labs\/host-app is absent/], [{ bin: { other: './x.js' } }, /must declare a kb-host executable/]]) {
    const { root, stage } = hostFixture(hostExtra);
    const result = spawnSync(process.execPath, [unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage, ...provenanceArgs(stage), '--binary-manifest', join(root, 'binary-manifest.json'), '--output', join(root, 'release-index.json')], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}
${result.stderr}`, expected);
  }
});

test('seals canary release index when Marketplace manifest uses the canary source override', () => {
  const root = temporaryRoot('kb-release-index-canary-source-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '>=2.0.0 <3.0.0' } }),
    packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', { bin: { 'kb-host': './dist/bin.js' } }),
  ];
  writeFileSync(join(stage, 'manifest.json'), JSON.stringify(artifacts));
  const canaryURL = 'https://npm.kblabs.ru';
  writeMarketplaceReleaseFixture(root, {
    ...platformReleaseConfig,
    marketplaceSources: [{ kind: 'npm', url: canaryURL }],
  }, '2.0.0');
  const binaryManifest = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifest, JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  const output = join(root, 'release-index.json');
  execFileSync(process.execPath, [
    unitBuilderScript,
    '--flow', 'platform',
    '--channel', 'canary',
    '--artifacts-dir', stage,
    ...provenanceArgs(stage),
    '--binary-manifest', binaryManifest,
    '--registry', canaryURL,
    '--marketplace-source-url', canaryURL,
    '--marketplace-source-mode', 'override-npm',
    '--output', output,
  ], { stdio: 'pipe' });
  const index = JSON.parse(readFileSync(output, 'utf8'));
  const sourcesConfig = index.platforms[0].config.find(item => item.id === 'marketplace.sources');
  assert.ok(sourcesConfig, 'sealed release index must include marketplace.sources config');
  assert.deepEqual(JSON.parse(sourcesConfig.default), [
    platformReleaseConfig.marketplaceSources[0],
    { kind: 'npm', url: canaryURL },
  ]);
  assert.ok(index.adapters.length > 0 && index.adapters.every(adapter => adapter.tarball.startsWith(`${canaryURL}/`)));
  assert.ok(index.marketplaceDefaults.length > 0 && index.marketplaceDefaults.every(pin => pin.source.kind === 'npm' && pin.source.url === canaryURL));
});

// case: S-468.12
test('optional --v3-output emits release-index.v3.json without changing frozen v2 bytes', () => {
  const { root, stage } = hostFixture({ bin: { 'kb-host': './dist/bin.js' } });
  const v2OnlyOutput = join(root, 'v2-only-release-index.json');
  const v2Output = join(root, 'release-index.json');
  const v3Output = join(root, 'release-index.v3.json');
  const commonArgs = [
    unitBuilderScript, '--flow', 'platform', '--artifacts-dir', stage,
    ...provenanceArgs(stage), '--binary-manifest', join(root, 'binary-manifest.json'),
  ];
  execFileSync(process.execPath, [...commonArgs, '--output', v2OnlyOutput], { stdio: 'pipe' });
  const result = spawnSync(process.execPath, [...commonArgs, '--output', v2Output, '--v3-output', v3Output], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(readFileSync(v2Output, 'utf8'), readFileSync(v2OnlyOutput, 'utf8'), 'frozen v2 output must remain byte-for-byte identical');
  const v2Parsed = JSON.parse(readFileSync(v2Output, 'utf8'));
  const v3Parsed = JSON.parse(readFileSync(v3Output, 'utf8'));
  assert.equal(v2Parsed.schema, 'kb.create.release-index/v2');
  assert.equal(v3Parsed.schema, 'kb.create.release-index/v3');
  assert.notEqual(v3Parsed.digest, v2Parsed.digest, 'v3 digest must bind the v3 schema');
  assert.deepEqual(v3Parsed.platforms, v2Parsed.platforms);
  assert.match(result.stdout, /Release index v3 prepared:/);
});

// A minimal platform stage; the host package is added only when hostExtra is given.
function hostFixture(hostExtra) {
  const root = temporaryRoot('kb-release-index-host-');
  const stage = join(root, 'stage');
  const packageRoot = join(root, 'packages');
  mkdirSync(stage, { recursive: true });
  const artifacts = [
    packageArtifact(root, packageRoot, stage, '@kb-labs/core-runtime', '2.0.0', ''),
    packageArtifact(root, packageRoot, stage, '@kb-labs/sdk', '2.0.0', '', { dependencies: { '@kb-labs/core-runtime': '>=2.0.0 <3.0.0' } }),
    ...(hostExtra ? [packageArtifact(root, packageRoot, stage, '@kb-labs/host-app', '2.0.0', '', hostExtra)] : []),
  ];
  writeStageManifest(root, packageRoot, stage, artifacts);
  writeFileSync(join(root, 'binary-manifest.json'), JSON.stringify({ binaries: [{ id: 'kb-create', version: '2.0.0', os: 'linux', arch: 'amd64', url: 'https://example.test/kb-create', filename: 'kb-create-linux-amd64', sha256: 'binary-sha' }] }));
  return { root, stage };
}
