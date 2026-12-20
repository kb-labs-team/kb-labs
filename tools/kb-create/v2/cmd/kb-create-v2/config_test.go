package v2cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/runtime"
	"github.com/spf13/cobra"
)

// case: PC-001.20
func TestInstallConfigMergesOnlyDeclaredRequestFields(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	data := []byte(`{"marketplaceSources":{"registryUrl":"http://127.0.0.1:45100/api/v1/marketplace-registry","signingPublicKeyEnv":"KB_REGISTRY_KEY","npmUrl":"http://verdaccio:4873"},"serviceTransportURLs":{"marketplace-registry":"http://registry:3000"},"values":{"gateway.marketplaceRegistryRoute":{"serviceId":"marketplace-registry","prefix":"/api/v1/marketplace-registry"}},"secretInputs":["gateway.internalSecret"]}`)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	config, err := readInstallConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	request, err := mergeInstallConfig(contracts.InstallRequest{
		Schema: contracts.RequestSchema, PlatformRoot: filepath.Join(t.TempDir(), "platform"),
		GatewayURL: "http://127.0.0.1:45100", Values: map[string]string{"gateway.access.mode": `"secured"`},
	}, config)
	if err != nil {
		t.Fatal(err)
	}
	if request.MarketplaceSources == nil || request.MarketplaceSources.RegistryURL != "http://127.0.0.1:45100/api/v1/marketplace-registry" ||
		request.MarketplaceSources.SigningPublicKeyEnv != "KB_REGISTRY_KEY" || request.MarketplaceSources.NpmURL != "http://verdaccio:4873" {
		t.Fatalf("Marketplace sources = %#v", request.MarketplaceSources)
	}
	var route map[string]any
	if err := json.Unmarshal([]byte(request.Values["gateway.marketplaceRegistryRoute"]), &route); err != nil || route["serviceId"] != "marketplace-registry" {
		t.Fatalf("route value = %q (%v)", request.Values["gateway.marketplaceRegistryRoute"], err)
	}
	if request.ServiceTransportURLs["marketplace-registry"] != "http://registry:3000" || request.Values["platform.adapterOptions"] != "" {
		t.Fatalf("service transport override = %#v; adapter options should not be replaced: %#v", request.ServiceTransportURLs, request.Values["platform.adapterOptions"])
	}
	if request.Values["gateway.access.mode"] != `"secured"` || len(request.SecretInputs) != 1 || request.SecretInputs[0] != "gateway.internalSecret" {
		t.Fatalf("existing request fields were not retained: %#v", request)
	}
	if request.ServiceTransportURLs["marketplace-registry"] != "http://registry:3000" {
		t.Fatalf("typed service transport config = %#v", request.ServiceTransportURLs)
	}
}

// case: PC-001.20
func TestInstallConfigRejectsPathsAndUnknownFields(t *testing.T) {
	for _, contents := range []string{
		`{"operations":[{"op":"replace","path":"/platform/adapterOptions","value":{}}]}`,
		`{"values":{"platform.adapterOptions":{}},"configPath":"/arbitrary/path"}`,
	} {
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := readInstallConfig(path); err == nil {
			t.Fatalf("accepted unsupported config fields: %s", contents)
		}
	}
	config := installConfig{ServiceTransportURLs: map[string]string{
		"marketplace-registry": "https://registry.example.test/?token=secret",
	}}
	if _, err := mergeInstallConfig(contracts.InstallRequest{PlatformRoot: filepath.Join(t.TempDir(), "platform")}, config); err == nil {
		t.Fatal("accepted query parameters in service transport URL")
	}
	if _, err := mergeInstallConfig(contracts.InstallRequest{Values: map[string]string{}}, installConfig{
		Values: map[string]json.RawMessage{"marketplace.sources": json.RawMessage(`[{"kind":"npm","url":"https://npm.example.test","authToken":"literal"}]`)},
	}); err == nil {
		t.Fatal("accepted Marketplace sources through untyped config values")
	}
}

// case: PC-001.20, S-268.6
func TestInstallConfigRejectsInlineSecretsFromReleaseCatalog(t *testing.T) {
	source, err := catalog.LoadFile("testdata/x251-release-index.json")
	if err != nil {
		t.Fatal(err)
	}
	requirements := append([]contracts.ConfigRequirement(nil), source.Platforms[0].Config...)
	var openAISecrets []contracts.ConfigRequirement
	for _, adapter := range source.Adapters {
		if adapter.ID == "openai-llm" {
			openAISecrets = adapter.Config
		}
	}
	if len(openAISecrets) == 0 {
		t.Fatal("real x251 release catalog omitted openai-llm secret requirements")
	}
	artifacts := []contracts.Artifact{{Config: append(requirements, openAISecrets...)}}
	cases := []struct {
		name   string
		values map[string]string
	}{
		{name: "marketplace auth token", values: map[string]string{
			"marketplace.sources": `[{"kind":"registry","url":"https://registry.example.test","authToken":"literal-token"}]`,
		}},
		{name: "nested adapter secret", values: map[string]string{
			"platform.adapterOptions": `{"llm":{"apiKey":"literal-key"}}`,
		}},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			if err := validateConfigValues(contracts.InstallRequest{Values: test.values}, artifacts); err == nil {
				t.Fatalf("accepted inline secret from real release metadata: %#v", test.values)
			}
		})
	}
	if err := validateConfigValues(contracts.InstallRequest{Values: map[string]string{
		"platform.adapterOptions": `{"llm":{"apiKey":"${OPENAI_API_KEY}"}}`,
	}}, artifacts); err != nil {
		t.Fatalf("rejected manifest-declared secret reference: %v", err)
	}
}

// case: PC-001.20
func TestLegacyRequestMarketplaceSourcesRemainSupportedWithoutInlineCredentials(t *testing.T) {
	source, err := catalog.LoadFile("testdata/x251-release-index.json")
	if err != nil {
		t.Fatal(err)
	}
	artifacts := []contracts.Artifact{{Config: source.Platforms[0].Config}}
	for _, raw := range []string{
		`[{"kind":"npm","url":"https://npm.example.test"}]`,
		`[{"kind":"registry","url":"https://registry.example.test","authToken":"${REGISTRY_TOKEN}"}]`,
	} {
		if err := validateConfigValues(contracts.InstallRequest{Values: map[string]string{"marketplace.sources": raw}}, artifacts); err != nil {
			t.Fatalf("legacy request marketplace.sources %s rejected: %v", raw, err)
		}
	}
	if err := validateConfigValues(contracts.InstallRequest{Values: map[string]string{
		"marketplace.sources": `[{"kind":"registry","url":"https://registry.example.test","authToken":"plaintext"}]`,
	}}, artifacts); err == nil {
		t.Fatal("legacy request accepted an inline Marketplace credential")
	}
	if err := validateConfigValues(contracts.InstallRequest{Values: map[string]string{
		"marketplace.sources": `[{"kind":"npm","url":"https://npm.example.test/?token=query-secret"}]`,
	}}, artifacts); err == nil {
		t.Fatal("legacy request accepted a secret-bearing Marketplace URL query")
	}
}

// case: PC-001.20
func TestInstallConfigRejectsLiteralAndSecretReferenceForSameID(t *testing.T) {
	config := installConfig{Values: map[string]json.RawMessage{"gateway.token": json.RawMessage(`"literal"`)}, SecretInputs: []string{"gateway.token"}}
	if _, err := mergeInstallConfig(contracts.InstallRequest{Values: map[string]string{}}, config); err == nil {
		t.Fatal("accepted a config ID as both a literal and a secret reference")
	}
}

// case: PC-001.20
func TestInvalidScenarioOverlayDoesNotPersistScenarioState(t *testing.T) {
	root := filepath.Join(t.TempDir(), "platform")
	configPath := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(configPath, []byte(`{"values":{"unknown.setting":"\"value\""}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	source := testReleaseCatalog(t, "2.0.0")
	source.Platforms[0].Config = []catalog.ConfigRequirement{{ID: "gateway.access.mode", Path: "/gateway/access/mode", Default: `"local"`}}
	release, err := sealTestCatalog(t, source)
	if err != nil {
		t.Fatal(err)
	}
	indexPath := filepath.Join(t.TempDir(), "release-index.json")
	indexData, err := json.Marshal(release)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(indexPath, indexData, 0o600); err != nil {
		t.Fatal(err)
	}
	_, failure := resolvePlan(planInput{
		Operation: "plan", Index: indexPath, ConfigFile: configPath, ScenarioID: "custom",
		Answers: `{"access.mode":"local"}`, Direct: directRequest{PlatformRoot: root},
	})
	if failure == nil {
		t.Fatal("plan accepted a config value outside the selected release catalog")
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatalf("invalid scenario config wrote platform state before rejection: %v", err)
	}
}

// case: PC-001.20, S-348.7
func TestInstallConfigYAMLDecodesAllDeclarativeFieldsAndResolvesOfficialPlugins(t *testing.T) {
	platformRoot := filepath.Join(t.TempDir(), "platform")
	projectRoot := filepath.Join(t.TempDir(), "project")
	gatewayURL := freeTestGatewayURL(t)
	for _, ext := range []string{".yaml", ".yml"} {
		t.Run(ext, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config"+ext)
			yamlDoc := strings.Join([]string{
				"platformRoot: " + platformRoot,
				"projectRoot: " + projectRoot,
				"platform:",
				"  version: 2.3.0",
				"sdk:",
				"  channel: canary",
				"serviceProfile: default",
				"gatewayUrl: " + gatewayURL,
				"policy: compatible",
				"source: offline",
				"components:",
				"  - workflow",
				"  - studio",
				"access:",
				"  mode: secured",
				"  adminEmail: admin@example.test",
				"  adminTenant: acme",
				"marketplacePlugins:",
				"  - agents",
				"  - \"@kb-labs/mind\"",
				"  - agents",
				"marketplaceSources:",
				"  registryUrl: http://127.0.0.1:45100/api/v1/marketplace-registry",
				"  signingPublicKeyEnv: KB_REGISTRY_KEY",
				"  registryTokenEnv: KB_REGISTRY_TOKEN",
				"  npmUrl: http://verdaccio:4873",
				"serviceTransportURLs:",
				"  marketplace-registry: http://registry:3000",
				"adapters:",
				"  - id: sqlite-stores",
				"    version:",
				"      version: 1.2.3",
				"providerPreferences:",
				"  documentDatabase: sqlite-stores",
				"values:",
				"  gateway.marketplaceRegistryRoute:",
				"    serviceId: marketplace-registry",
				"    prefix: /api/v1/marketplace-registry",
				"secretInputs:",
				"  - gateway.internalSecret",
				"secretEnv:",
				"  openai.apiKey: OPENAI_API_KEY",
			}, "\n") + "\n"
			if err := os.WriteFile(path, []byte(yamlDoc), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg, err := readInstallConfig(path)
			if err != nil {
				t.Fatalf("readInstallConfig(%s): %v", ext, err)
			}
			req, err := mergeInstallConfig(contracts.InstallRequest{Schema: contracts.RequestSchema}, cfg)
			if err != nil {
				t.Fatalf("mergeInstallConfig(%s): %v", ext, err)
			}
			wantRoot, _ := contracts.CanonicalPath(platformRoot)
			wantProject, _ := contracts.AbsolutePath(projectRoot)
			if req.PlatformRoot != wantRoot || req.ProjectRoot != wantProject {
				t.Fatalf("roots = (%q, %q), want (%q, %q)", req.PlatformRoot, req.ProjectRoot, wantRoot, wantProject)
			}
			if req.Platform.Version != "2.3.0" || req.Platform.Channel != "" || req.SDK.Channel != contracts.ChannelCanary || req.SDK.Version != "" {
				t.Fatalf("selectors = platform=%#v sdk=%#v", req.Platform, req.SDK)
			}
			if req.ServiceProfile != "default" || req.GatewayURL != gatewayURL || req.Policy != contracts.PolicyCompatible || req.Source != contracts.SourceOffline {
				t.Fatalf("request fields = %#v", req)
			}
			if req.Components == nil || !reflect.DeepEqual(*req.Components, []string{"studio", "workflow"}) {
				t.Fatalf("components = %#v, want [studio workflow]", req.Components)
			}
			if req.Values["gateway.access.mode"] != `"secured"` ||
				req.Values["gateway.bootstrap.adminEmail"] != `"admin@example.test"` ||
				req.Values["gateway.bootstrap.tenantId"] != `"acme"` {
				t.Fatalf("access values = %#v", req.Values)
			}
			if !reflect.DeepEqual(req.MarketplaceInstallSpecs, []string{"@kb-labs/agents", "@kb-labs/mind"}) {
				t.Fatalf("MarketplaceInstallSpecs = %#v, want [@kb-labs/agents @kb-labs/mind]", req.MarketplaceInstallSpecs)
			}
			if len(req.Plugins) != 0 {
				t.Fatalf("marketplacePlugins leaked into request.Plugins: %#v", req.Plugins)
			}
			if req.MarketplaceSources == nil || req.MarketplaceSources.RegistryURL != "http://127.0.0.1:45100/api/v1/marketplace-registry" ||
				req.MarketplaceSources.SigningPublicKeyEnv != "KB_REGISTRY_KEY" ||
				req.MarketplaceSources.RegistryTokenEnv != "KB_REGISTRY_TOKEN" ||
				req.MarketplaceSources.NpmURL != "http://verdaccio:4873" {
				t.Fatalf("MarketplaceSources = %#v", req.MarketplaceSources)
			}
			if req.ServiceTransportURLs["marketplace-registry"] != "http://registry:3000" {
				t.Fatalf("ServiceTransportURLs = %#v", req.ServiceTransportURLs)
			}
			if len(req.Adapters) != 1 || req.Adapters[0].ID != "sqlite-stores" || req.Adapters[0].Version.Version != "1.2.3" {
				t.Fatalf("Adapters = %#v", req.Adapters)
			}
			if req.ProviderPreferences["documentDatabase"] != "sqlite-stores" {
				t.Fatalf("ProviderPreferences = %#v", req.ProviderPreferences)
			}
			var route map[string]any
			if err := json.Unmarshal([]byte(req.Values["gateway.marketplaceRegistryRoute"]), &route); err != nil || route["serviceId"] != "marketplace-registry" {
				t.Fatalf("route value = %q (%v)", req.Values["gateway.marketplaceRegistryRoute"], err)
			}
			if !reflect.DeepEqual(req.SecretInputs, []string{"gateway.internalSecret", "openai.apiKey"}) {
				t.Fatalf("SecretInputs = %#v", req.SecretInputs)
			}
		})
	}
}

// case: PC-001.20, S-348.7
func TestInstallConfigJSONAndYAMLParity(t *testing.T) {
	platformRoot := filepath.Join(t.TempDir(), "platform")
	gatewayURL := freeTestGatewayURL(t)
	jsonPath := filepath.Join(t.TempDir(), "config.json")
	yamlPath := filepath.Join(t.TempDir(), "config.yaml")
	jsonDoc := `{
		"platformRoot": ` + mustJSONString(t, platformRoot) + `,
		"gatewayUrl": ` + mustJSONString(t, gatewayURL) + `,
		"components": ["mcp", "workflow"],
		"access": {"mode": "local"},
		"marketplacePlugins": ["commit"],
		"policy": "compatible"
	}`
	yamlDoc := strings.Join([]string{
		"platformRoot: " + platformRoot,
		"gatewayUrl: " + gatewayURL,
		"components:",
		"  - mcp",
		"  - workflow",
		"access:",
		"  mode: local",
		"marketplacePlugins:",
		"  - commit",
		"policy: compatible",
	}, "\n") + "\n"
	if err := os.WriteFile(jsonPath, []byte(jsonDoc), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(yamlPath, []byte(yamlDoc), 0o600); err != nil {
		t.Fatal(err)
	}
	jsonCfg, err := readInstallConfig(jsonPath)
	if err != nil {
		t.Fatal(err)
	}
	yamlCfg, err := readInstallConfig(yamlPath)
	if err != nil {
		t.Fatal(err)
	}
	fromJSON, err := mergeInstallConfig(contracts.InstallRequest{Schema: contracts.RequestSchema}, jsonCfg)
	if err != nil {
		t.Fatal(err)
	}
	fromYAML, err := mergeInstallConfig(contracts.InstallRequest{Schema: contracts.RequestSchema}, yamlCfg)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(fromJSON, fromYAML) {
		t.Fatalf("JSON/YAML parity mismatch:\njson=%#v\nyaml=%#v", fromJSON, fromYAML)
	}
}

// case: PC-001.20, S-348.7
func TestInstallConfigRejectsYAMLUnknownFieldsAndTrailingDocuments(t *testing.T) {
	cases := []struct {
		name string
		ext  string
		body string
	}{
		{name: "yaml unknown top-level", ext: ".yaml", body: "unknownKey: true\n"},
		{name: "yaml unknown access field", ext: ".yaml", body: "access:\n  mode: secured\n  adminPassword: secret\n"},
		{name: "yaml unknown marketplace field", ext: ".yml", body: "marketplaceSources:\n  registryUrl: http://127.0.0.1:4000\n  signingPublicKeyEnv: KB_KEY\n  extra: nope\n"},
		{name: "yaml trailing document", ext: ".yaml", body: "policy: strict\n---\npolicy: compatible\n"},
		{name: "yaml empty trailing separator", ext: ".yaml", body: "policy: strict\n---\n"},
		{name: "yaml empty file", ext: ".yaml", body: "# only comments\n"},
		{name: "json trailing value", ext: ".json", body: `{"policy":"strict"}{"policy":"compatible"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config"+tc.ext)
			if err := os.WriteFile(path, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := readInstallConfig(path); err == nil {
				t.Fatalf("readInstallConfig accepted invalid %s config:\n%s", tc.name, tc.body)
			}
		})
	}
}

// case: PC-001.20, S-348.7
func TestInstallConfigRejectsInvalidComponentsAccessPluginsAndSecretEnv(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{name: "unknown component", body: `{"components":["workflow","bogus"]}`},
		{name: "empty component", body: `{"components":[""]}`},
		{name: "invalid access mode", body: `{"access":{"mode":"public"}}`},
		{name: "local access with adminEmail", body: `{"access":{"mode":"local","adminEmail":"a@b.test"}}`},
		{name: "local access with adminTenant", body: `{"access":{"mode":"local","adminTenant":"acme"}}`},
		{name: "access mode conflicts with values", body: `{"access":{"mode":"secured"},"values":{"gateway.access.mode":"local"}}`},
		{name: "access adminEmail conflicts with values", body: `{"access":{"mode":"secured","adminEmail":"a@b.test"},"values":{"gateway.bootstrap.adminEmail":"c@d.test"}}`},
		{name: "access adminTenant conflicts with values", body: `{"access":{"mode":"secured","adminTenant":"acme"},"values":{"gateway.bootstrap.tenantId":"other"}}`},
		{name: "local access conflicts with values adminEmail", body: `{"access":{"mode":"local"},"values":{"gateway.bootstrap.adminEmail":"a@b.test"}}`},
		{name: "unknown marketplace plugin", body: `{"marketplacePlugins":["does-not-exist"]}`},
		{name: "empty marketplace plugin", body: `{"marketplacePlugins":[""]}`},
		{name: "raw secret in secretEnv", body: `{"secretEnv":{"openai.apiKey":"sk-1234567890"}}`},
		{name: "assignment in secretEnv", body: `{"secretEnv":{"openai.apiKey":"OPENAI_API_KEY=literal"}}`},
		{name: "empty env name in secretEnv", body: `{"secretEnv":{"openai.apiKey":""}}`},
		{name: "secretEnv conflicts with values", body: `{"secretEnv":{"openai.apiKey":"OPENAI_API_KEY"},"values":{"openai.apiKey":"literal"}}`},
		{name: "empty providerPreferences value", body: `{"providerPreferences":{"llm":""}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config.json")
			if err := os.WriteFile(path, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := readInstallConfig(path); err == nil {
				t.Fatalf("readInstallConfig accepted invalid config (%s): %s", tc.name, tc.body)
			}
		})
	}
}

// case: S-348.7
func TestInstallConfigPreservesExplicitlyEmptyComponents(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte("platformRoot: "+filepath.Join(t.TempDir(), "p")+"\ncomponents: []\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := readInstallConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Components == nil || len(*cfg.Components) != 0 {
		t.Fatalf("cfg.Components = %#v, want non-nil empty slice", cfg.Components)
	}
	baseComponents := []string{"workflow", "studio"}
	req, err := mergeInstallConfig(contracts.InstallRequest{
		Schema:       contracts.RequestSchema,
		PlatformRoot: filepath.Join(t.TempDir(), "p"),
		Components:   &baseComponents,
	}, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if req.Components == nil || len(*req.Components) != 0 {
		t.Fatalf("explicitly empty config components did not override base: %#v", req.Components)
	}
}

// case: PC-001.20, S-348.7
func TestInstallConfigPrecedenceOverInputAndUnderCLIFlags(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	indexPath := writeSealedTestIndex(t, "2.0.0", "2.1.0")
	baseRoot := filepath.Join(t.TempDir(), "base-platform")
	cfgRoot := filepath.Join(t.TempDir(), "cfg-platform")
	cliRoot := filepath.Join(t.TempDir(), "cli-platform")
	cfgGateway := freeTestGatewayURL(t)
	cliGateway := freeTestGatewayURL(t)

	inputPath := filepath.Join(t.TempDir(), "input.json")
	inputReq := contracts.InstallRequest{
		Schema:       contracts.RequestSchema,
		PlatformRoot: baseRoot,
		Platform:     contracts.VersionSelector{Version: "2.0.0"},
		Policy:       contracts.PolicyStrict,
		GatewayURL:   freeTestGatewayURL(t),
		Components:   &[]string{"mcp"},
		Values:       map[string]string{"gateway.access.mode": `"local"`},
	}
	inputData, err := json.Marshal(inputReq)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(inputPath, inputData, 0o600); err != nil {
		t.Fatal(err)
	}

	cfgPath := filepath.Join(t.TempDir(), "config.yaml")
	cfgYAML := strings.Join([]string{
		"platformRoot: " + cfgRoot,
		"platform:",
		"  version: 2.1.0",
		"sdk:",
		"  version: 2.1.0",
		"policy: compatible",
		"gatewayUrl: " + cfgGateway,
		"components:",
		"  - workflow",
		"  - studio",
	}, "\n") + "\n"
	if err := os.WriteFile(cfgPath, []byte(cfgYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. --input < --config (untouched --policy default must NOT clobber config policy: compatible).
	plan1 := runPlanCommandWithConfig(t, []string{"plan", "--index", indexPath, "--input", inputPath, "--config", cfgPath, "--json"})
	wantCfgRoot, _ := contracts.CanonicalPath(cfgRoot)
	if plan1.Plan.Request.PlatformRoot != wantCfgRoot {
		t.Fatalf("PlatformRoot = %q, want config override %q", plan1.Plan.Request.PlatformRoot, wantCfgRoot)
	}
	if plan1.Plan.Request.Platform.Version != "2.1.0" {
		t.Fatalf("Platform.Version = %q, want 2.1.0", plan1.Plan.Request.Platform.Version)
	}
	if plan1.Plan.Request.Policy != contracts.PolicyCompatible {
		t.Fatalf("Policy = %q, want compatible from config (default --policy must not clobber)", plan1.Plan.Request.Policy)
	}
	if plan1.Plan.Request.GatewayURL != cfgGateway {
		t.Fatalf("GatewayURL = %q, want %q", plan1.Plan.Request.GatewayURL, cfgGateway)
	}
	if plan1.Plan.Request.Components == nil || !reflect.DeepEqual(*plan1.Plan.Request.Components, []string{"studio", "workflow"}) {
		t.Fatalf("Components = %#v, want [studio workflow]", plan1.Plan.Request.Components)
	}

	// 2. --config < explicit CLI flags (including explicit --policy strict and --components="").
	plan2 := runPlanCommandWithConfig(t, []string{
		"plan", "--index", indexPath, "--input", inputPath, "--config", cfgPath,
		"--platform-root", cliRoot, "--platform-version", "2.0.0", "--sdk-version", "2.0.0", "--policy", "strict",
		"--gateway-url", cliGateway, "--components", "", "--json",
	})
	wantCLIRoot, _ := contracts.CanonicalPath(cliRoot)
	if plan2.Plan.Request.PlatformRoot != wantCLIRoot {
		t.Fatalf("PlatformRoot = %q, want CLI override %q", plan2.Plan.Request.PlatformRoot, wantCLIRoot)
	}
	if plan2.Plan.Request.Platform.Version != "2.0.0" {
		t.Fatalf("Platform.Version = %q, want 2.0.0", plan2.Plan.Request.Platform.Version)
	}
	if plan2.Plan.Request.Policy != contracts.PolicyStrict {
		t.Fatalf("Policy = %q, want strict from explicit CLI flag", plan2.Plan.Request.Policy)
	}
	if plan2.Plan.Request.GatewayURL != cliGateway {
		t.Fatalf("GatewayURL = %q, want %q", plan2.Plan.Request.GatewayURL, cliGateway)
	}
	if plan2.Plan.Request.Components == nil || len(*plan2.Plan.Request.Components) != 0 {
		t.Fatalf("Components = %#v, want explicitly empty from CLI --components \"\"", plan2.Plan.Request.Components)
	}

	// 3. Standalone --config without --input or --platform-root.
	plan3 := runPlanCommandWithConfig(t, []string{"plan", "--index", indexPath, "--config", cfgPath, "--json"})
	if plan3.Plan.Request.PlatformRoot != wantCfgRoot || plan3.Plan.Request.Policy != contracts.PolicyCompatible {
		t.Fatalf("standalone --config plan = %#v", plan3.Plan.Request)
	}
}

// case: PC-001.20
func TestInstallConfigMergeSecretEnvPrecedence(t *testing.T) {
	got := mergeSecretEnv(map[string]string{"b.secret": "CFG_B", "a.secret": "CFG_A"}, "b.secret=CLI_B,c.secret=CLI_C")
	want := "a.secret=CFG_A,b.secret=CLI_B,c.secret=CLI_C"
	if got != want {
		t.Fatalf("mergeSecretEnv() = %q, want %q", got, want)
	}
	gotInvalid := mergeSecretEnv(map[string]string{"a.secret": "CFG_A"}, "broken")
	if gotInvalid != "a.secret=CFG_A,broken" {
		t.Fatalf("mergeSecretEnv() dropped malformed CLI mapping: %q", gotInvalid)
	}
}

func mustJSONString(t *testing.T, value string) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func writeSealedTestIndex(t *testing.T, versions ...string) string {
	t.Helper()
	base := testReleaseCatalog(t, versions[0])
	base.Platforms[0].Config = []catalog.ConfigRequirement{
		{ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{}}}`},
		{ID: "gateway.access.mode", Path: "/gateway/access/mode", Default: `"local"`},
		{ID: "gateway.bootstrap.adminEmail", Path: "/gateway/bootstrap/adminEmail"},
		{ID: "gateway.bootstrap.tenantId", Path: "/gateway/bootstrap/tenantId"},
	}
	base.Platforms[0].Host = testHostOnFreePort(t)
	base.Platforms[0].Profiles = map[string]contracts.ServiceGraph{"default": {PlatformVersion: versions[0]}}
	for _, version := range versions[1:] {
		extra := testReleaseCatalog(t, version)
		extra.Platforms[0].Config = base.Platforms[0].Config
		extra.Platforms[0].Host = base.Platforms[0].Host
		extra.Platforms[0].Profiles = map[string]contracts.ServiceGraph{"default": {PlatformVersion: version}}
		base.Platforms = append(base.Platforms, extra.Platforms[0])
		base.SDKs = append(base.SDKs, extra.SDKs[0])
		if base.Compatibility != nil && extra.Compatibility != nil {
			base.Compatibility.Labels = append(base.Compatibility.Labels, extra.Compatibility.Labels...)
		}
	}
	sealed, err := sealTestCatalog(t, base)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(sealed)
	if err != nil {
		t.Fatal(err)
	}
	indexPath := filepath.Join(t.TempDir(), "release-index.json")
	if err := os.WriteFile(indexPath, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	return indexPath
}

func runPlanCommandWithConfig(t *testing.T, args []string) planResult {
	t.Helper()
	return executePlanFromArgs(t, args)
}

func executePlanFromArgs(t *testing.T, args []string) planResult {
	t.Helper()
	descriptor, _ := lookupOperationDescriptor("plan")
	cmd := &cobra.Command{Use: "kb-create plan"}
	cmd.Flags().Bool("json", false, "emit machine-readable output")
	values := make(map[string]any, len(descriptor.Flags))
	registerLocalFlags(cmd, descriptor.Flags, values)
	cmdArgs := args
	if len(cmdArgs) > 0 && cmdArgs[0] == "plan" {
		cmdArgs = cmdArgs[1:]
	}
	if err := cmd.Flags().Parse(cmdArgs); err != nil {
		t.Fatalf("parse plan flags %v: %v", cmdArgs, err)
	}
	deps := commandDependencies{
		Runtime:   &runtime.Dependencies{Host: installHost{}},
		NodeCheck: func() error { return nil },
		Command:   cmd,
	}
	out, failure := descriptor.Handler(context.Background(), cmd, newCommandFlagReader(cmd, values), deps)
	if failure != nil {
		t.Fatalf("plan %v failed: code=%s reason=%s cause=%s", args, failure.Code, failure.Reason, failure.Cause)
	}
	return out.(planResult)
}
