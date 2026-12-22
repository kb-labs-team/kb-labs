package v2cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/result"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/runtime"
	"github.com/kb-labs/create/v2/scenario"
	"github.com/kb-labs/create/v2/secrets"
	"github.com/spf13/cobra"
)

func installResultFromJSONStream(t *testing.T, output string, processExitCode int) applyCommandResult {
	t.Helper()
	lines := strings.Split(strings.TrimSpace(output), "\n")
	if len(lines) < 2 {
		t.Fatalf("install JSON stream omitted progress or terminal records: %s", output)
	}
	type streamRecord struct {
		OK   bool            `json:"ok"`
		Data json.RawMessage `json:"data"`
		Meta struct {
			Stream struct {
				Result   bool `json:"result"`
				Terminal bool `json:"terminal"`
				ExitCode int  `json:"exitCode"`
			} `json:"stream"`
		} `json:"meta"`
	}
	var result *applyCommandResult
	for index, line := range lines {
		var record streamRecord
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatalf("decode install JSON stream record %d: %v: %s", index+1, err, line)
		}
		if !record.OK {
			t.Fatalf("install success stream record %d is not successful: %s", index+1, line)
		}
		if record.Meta.Stream.Terminal {
			if index != len(lines)-1 || record.Meta.Stream.ExitCode != processExitCode || record.Data == nil || string(record.Data) != "null" {
				t.Fatalf("install terminal record does not match process exit %d: %s", processExitCode, line)
			}
			continue
		}
		if index == len(lines)-1 {
			t.Fatalf("install stream omitted its terminal record: %s", line)
		}
		if record.Meta.Stream.Result {
			if result != nil {
				t.Fatalf("install stream contains multiple result records: %s", output)
			}
			var decoded applyCommandResult
			if err := json.Unmarshal(record.Data, &decoded); err != nil {
				t.Fatalf("decode install result record: %v: %s", err, line)
			}
			result = &decoded
		}
	}
	if result == nil {
		t.Fatalf("install stream omitted its result record: %s", output)
	}
	return *result
}

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) {
	return 0, errors.New("wizard stdin must not be read when --config or --input is set")
}

func writeInstallConfigTestIndex(t *testing.T, version string) (string, catalog.Catalog) {
	t.Helper()
	source := testReleaseCatalog(t, version)
	source.Platforms[0].Config = []catalog.ConfigRequirement{
		{ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{}}}`},
		{ID: "gateway.access.mode", Path: "/gateway/access/mode", Default: `"local"`},
		{ID: "fixture.secret", Path: "/fixture/secret", Secret: true, Env: "FIXTURE_SECRET_VAL", Services: []string{"gateway"}},
	}
	source.Platforms[0].Host = testHostOnFreePort(t)
	source.Platforms[0].Profiles = map[string]contracts.ServiceGraph{"default": {PlatformVersion: version}}
	release, err := sealTestCatalog(t, source)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(release)
	if err != nil {
		t.Fatal(err)
	}
	indexPath := filepath.Join(t.TempDir(), "release-index.json")
	if err := os.WriteFile(indexPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return indexPath, release
}

// case: PC-001.20, S-348.7
func TestInstallWithStandaloneYAMLConfigBypassesWizardAndInstalls(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("FIXTURE_SECRET_VAL", "super-secret-fixture-value")
	indexPath, _ := writeInstallConfigTestIndex(t, "2.0.0")
	platformRoot := filepath.Join(t.TempDir(), "platform")
	gatewayURL := freeTestGatewayURL(t)
	configPath := filepath.Join(t.TempDir(), "install.yaml")
	yamlDoc := strings.Join([]string{
		"platformRoot: " + platformRoot,
		"gatewayUrl: " + gatewayURL,
		"components:",
		"  - workflow",
		"  - studio",
		"access:",
		"  mode: local",
		"marketplacePlugins:",
		"  - commit",
		"secretEnv:",
		"  fixture.secret: FIXTURE_SECRET_VAL",
	}, "\n") + "\n"
	if err := os.WriteFile(configPath, []byte(yamlDoc), 0o600); err != nil {
		t.Fatal(err)
	}

	descriptor, _ := lookupOperationDescriptor("install")
	cmd := &cobra.Command{Use: "kb-create install"}
	cmd.Flags().Bool("json", false, "emit machine-readable output")
	var progress bytes.Buffer
	cmd.SetOut(&progress)
	values := make(map[string]any, len(descriptor.Flags))
	registerLocalFlags(cmd, descriptor.Flags, values)
	if err := cmd.Flags().Parse([]string{"--index", indexPath, "--config", configPath}); err != nil {
		t.Fatal(err)
	}
	deps := commandDependencies{
		Runtime: &runtime.Dependencies{
			Artifacts: &recordingInstaller{},
			Host:      installHost{},
		},
		NodeCheck:     func() error { return nil },
		Marketplace:   recordingMarketplaceInstaller{},
		InstallInput:  failingReader{},
		InstallOutput: &progress,
		Command:       cmd,
	}
	out, failure := descriptor.Handler(context.Background(), cmd, newCommandFlagReader(cmd, values), deps)
	if failure != nil {
		t.Fatalf("install --config failed: code=%s reason=%s cause=%s", failure.Code, failure.Reason, failure.Cause)
	}
	res := out.(applyCommandResult)
	if res.Receipt.Plan.Request.Components == nil || !reflect.DeepEqual(*res.Receipt.Plan.Request.Components, []string{"studio", "workflow"}) {
		t.Fatalf("receipt components = %#v, want [studio workflow]", res.Receipt.Plan.Request.Components)
	}
	if !reflect.DeepEqual(res.Receipt.Plan.Request.MarketplaceInstallSpecs, []string{"@kb-labs/commit"}) {
		t.Fatalf("receipt marketplaceInstallSpecs = %#v, want [@kb-labs/commit]", res.Receipt.Plan.Request.MarketplaceInstallSpecs)
	}
	if len(res.Receipt.Plan.Request.Plugins) != 0 {
		t.Fatalf("marketplacePlugins leaked into request.Plugins: %#v", res.Receipt.Plan.Request.Plugins)
	}
	if res.Receipt.Plan.Request.GatewayURL != gatewayURL {
		t.Fatalf("receipt gatewayUrl = %q, want %q", res.Receipt.Plan.Request.GatewayURL, gatewayURL)
	}
	if strings.Contains(progress.String(), "Set up KB Labs") {
		t.Fatalf("wizard preamble printed when --config was supplied: %s", progress.String())
	}
	stored, exists, err := (secrets.Store{PlatformRoot: platformRootForTest(t, platformRoot)}).Get("fixture.secret")
	if err != nil || !exists || stored != "super-secret-fixture-value" {
		t.Fatalf("secretEnv was not populated into store: exists=%v err=%v", exists, err)
	}
}

// case: PC-001.20, S-348.7
func TestInstallJSONWithStandaloneYAMLConfigSucceeds(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	indexPath, _ := writeInstallConfigTestIndex(t, "2.0.0")
	platformRoot := filepath.Join(t.TempDir(), "platform")
	gatewayURL := freeTestGatewayURL(t)
	configPath := filepath.Join(t.TempDir(), "install.yml")
	yamlDoc := strings.Join([]string{
		"platformRoot: " + platformRoot,
		"gatewayUrl: " + gatewayURL,
		"components:",
		"  - mcp",
		"access:",
		"  mode: local",
		"marketplacePlugins:",
		"  - agents",
	}, "\n") + "\n"
	if err := os.WriteFile(configPath, []byte(yamlDoc), 0o600); err != nil {
		t.Fatal(err)
	}

	descriptor, _ := lookupOperationDescriptor("install")
	cmd := &cobra.Command{Use: "kb-create install"}
	cmd.Flags().Bool("json", true, "emit machine-readable output")
	var stdout bytes.Buffer
	cmd.SetOut(&stdout)
	values := make(map[string]any, len(descriptor.Flags))
	registerLocalFlags(cmd, descriptor.Flags, values)
	if err := cmd.Flags().Parse([]string{"--index", indexPath, "--config", configPath, "--json"}); err != nil {
		t.Fatal(err)
	}
	deps := commandDependencies{
		Runtime: &runtime.Dependencies{
			Artifacts: &recordingInstaller{},
			Host:      installHost{},
		},
		NodeCheck:     func() error { return nil },
		Marketplace:   recordingMarketplaceInstaller{},
		InstallInput:  failingReader{},
		InstallOutput: &stdout,
		Command:       cmd,
	}
	err := callDescriptor(cmd, descriptor, values, deps)
	if code, ok := result.StreamExitCode(err); !ok || code != diag.SuccessStatus() {
		t.Fatalf("install --config --json stream = %v, %v; out=%s", code, ok, stdout.String())
	}
	res := installResultFromJSONStream(t, stdout.String(), 0)
	if res.Receipt.Plan.Request.Components == nil || !reflect.DeepEqual(*res.Receipt.Plan.Request.Components, []string{"mcp"}) {
		t.Fatalf("receipt components = %#v, want [mcp]", res.Receipt.Plan.Request.Components)
	}
	if !reflect.DeepEqual(res.Receipt.Plan.Request.MarketplaceInstallSpecs, []string{"@kb-labs/agents"}) {
		t.Fatalf("receipt marketplaceInstallSpecs = %#v, want [@kb-labs/agents]", res.Receipt.Plan.Request.MarketplaceInstallSpecs)
	}
	if _, err := receipt.Read(platformRootForTest(t, platformRoot)); err != nil {
		t.Fatalf("active receipt missing after standalone --config install --json: %v", err)
	}
}

// case: PC-001.20
func TestInstallWithInputJSONBypassesWizard(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	indexPath, _ := writeInstallConfigTestIndex(t, "2.0.0")
	platformRoot := filepath.Join(t.TempDir(), "platform")
	gatewayURL := freeTestGatewayURL(t)
	requestPath := filepath.Join(t.TempDir(), "request.json")
	encoded, err := json.Marshal(contracts.InstallRequest{
		Schema:       contracts.RequestSchema,
		PlatformRoot: platformRoot,
		GatewayURL:   gatewayURL,
		Components:   &[]string{"workflow"},
		Values:       map[string]string{"gateway.access.mode": `"local"`},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(requestPath, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	descriptor, _ := lookupOperationDescriptor("install")
	cmd := &cobra.Command{Use: "kb-create install"}
	cmd.Flags().Bool("json", false, "emit machine-readable output")
	var progress bytes.Buffer
	cmd.SetOut(&progress)
	values := make(map[string]any, len(descriptor.Flags))
	registerLocalFlags(cmd, descriptor.Flags, values)
	if err := cmd.Flags().Parse([]string{"--index", indexPath, "--input", requestPath}); err != nil {
		t.Fatal(err)
	}
	deps := commandDependencies{
		Runtime: &runtime.Dependencies{
			Artifacts: &recordingInstaller{},
			Host:      installHost{},
		},
		NodeCheck:     func() error { return nil },
		Marketplace:   recordingMarketplaceInstaller{},
		InstallInput:  failingReader{},
		InstallOutput: &progress,
		Command:       cmd,
	}
	out, failure := descriptor.Handler(context.Background(), cmd, newCommandFlagReader(cmd, values), deps)
	if failure != nil {
		t.Fatalf("install --input failed: code=%s reason=%s cause=%s", failure.Code, failure.Reason, failure.Cause)
	}
	res := out.(applyCommandResult)
	if res.Receipt.Plan.Request.Components == nil || !reflect.DeepEqual(*res.Receipt.Plan.Request.Components, []string{"workflow"}) {
		t.Fatalf("receipt components = %#v, want [workflow]", res.Receipt.Plan.Request.Components)
	}
	if strings.Contains(progress.String(), "Set up KB Labs") {
		t.Fatalf("wizard preamble printed when --input was supplied: %s", progress.String())
	}
}

func TestInstallCleansUpSavedScenarioStateOnSuccess(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	indexPath, _ := writeInstallConfigTestIndex(t, "2.0.0")
	platformRoot := filepath.Join(t.TempDir(), "platform")
	def, err := scenario.Load("explore")
	if err != nil {
		t.Fatal(err)
	}
	state, err := scenario.New(def)
	if err != nil {
		t.Fatal(err)
	}
	state, err = scenario.Answer(def, state, "access.mode", []byte(`"local"`))
	if err != nil {
		t.Fatal(err)
	}
	if err := scenario.SaveState(platformRoot, def, state); err != nil {
		t.Fatal(err)
	}
	stateFile := filepath.Join(platformRoot, "state", "scenarios", "explore.json")
	if _, err := os.Stat(stateFile); err != nil {
		t.Fatalf("expected saved scenario state before install: %v", err)
	}
	descriptor, _ := lookupOperationDescriptor("install")
	cmd := &cobra.Command{Use: "kb-create install"}
	cmd.Flags().Bool("json", false, "emit machine-readable output")
	var progress bytes.Buffer
	cmd.SetOut(&progress)
	values := make(map[string]any, len(descriptor.Flags))
	registerLocalFlags(cmd, descriptor.Flags, values)
	if err := cmd.Flags().Parse([]string{"--index", indexPath, "--platform-root", platformRoot, "--scenario", "explore", "--resume", "--platform-channel", "stable", "--components", "workflow", "--gateway-url", freeTestGatewayURL(t)}); err != nil {
		t.Fatal(err)
	}
	deps := commandDependencies{
		Runtime: &runtime.Dependencies{
			Artifacts: &recordingInstaller{},
			Host:      installHost{},
		},
		NodeCheck:     func() error { return nil },
		Marketplace:   recordingMarketplaceInstaller{},
		InstallInput:  strings.NewReader(""),
		InstallOutput: &progress,
		Command:       cmd,
	}
	_, failure := descriptor.Handler(context.Background(), cmd, newCommandFlagReader(cmd, values), deps)
	if failure != nil {
		t.Fatalf("install --resume failed: code=%s reason=%s cause=%s", failure.Code, failure.Reason, failure.Cause)
	}
	if _, err := os.Stat(stateFile); !os.IsNotExist(err) {
		t.Fatalf("expected saved scenario state to be removed after successful install, err=%v", err)
	}
}
