package wizard

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

func officialPluginTestCatalog(t *testing.T) catalog.Catalog {
	t.Helper()
	source, err := catalog.Seal(catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID:               "platform",
			Version:          "2.0.0",
			Package:          "@kb/platform",
			Tarball:          "https://example.test/platform.tgz",
			SHA256:           "platform",
			Host:             &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles:         selectionProfiles(),
			ServiceSelection: selectionMetadata(),
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return source
}

func TestRequestScenarioDefaultDoesNotPromptForOfficialPlugins(t *testing.T) {
	source := officialPluginTestCatalog(t)
	var output bytes.Buffer
	request, err := RequestScenario(source, "/platform", "explore", t.TempDir(), IO{
		In:              bytes.NewBufferString("\n"),
		Out:             &output,
		PlatformChannel: "stable",
	})
	if err != nil {
		t.Fatalf("RequestScenario() error = %v", err)
	}
	if strings.Contains(output.String(), "Official Marketplace plugins") {
		t.Fatalf("default RequestScenario unexpectedly prompted for official plugins:\n%s", output.String())
	}
	if len(request.Plugins) != 0 {
		t.Fatalf("request.Plugins must stay empty, got %#v", request.Plugins)
	}
	if !reflect.DeepEqual(request.MarketplaceInstallSpecs, []string{"@kb-labs/commit", "@kb-labs/workflow-studio"}) {
		t.Fatalf("MarketplaceInstallSpecs = %#v, want [@kb-labs/commit @kb-labs/workflow-studio]", request.MarketplaceInstallSpecs)
	}
}

func TestRequestScenarioOfficialPluginSelectionMatchesAcrossPaths(t *testing.T) {
	source := officialPluginTestCatalog(t)
	project := t.TempDir()
	project, err := filepath.EvalSymlinks(project)
	if err != nil {
		t.Fatal(err)
	}
	components := []string{}
	selected := []string{"agents", "mind", "commit"}

	machine, err := RequestScenario(source, "/platform", "explore", project, IO{
		In:                 strings.NewReader(""),
		Out:                &bytes.Buffer{},
		PlatformChannel:    "stable",
		Components:         &components,
		MarketplacePlugins: &selected,
	})
	if err != nil {
		t.Fatalf("machine RequestScenario() error = %v", err)
	}

	answers := map[string]json.RawMessage{
		"marketplacePlugins": json.RawMessage(`["agents","mind","commit"]`),
	}
	fromArray, err := RequestScenario(source, "/platform", "explore", project, IO{
		In:              strings.NewReader(""),
		Out:             &bytes.Buffer{},
		PlatformChannel: "stable",
		Components:      &components,
		Answers:         answers,
	})
	if err != nil {
		t.Fatalf("array answer RequestScenario() error = %v", err)
	}
	if _, stillPresent := answers["marketplacePlugins"]; !stillPresent {
		t.Fatal("RequestScenario mutated caller's Answers map")
	}

	fromCSV, err := RequestScenario(source, "/platform", "explore", project, IO{
		In:              strings.NewReader(""),
		Out:             &bytes.Buffer{},
		PlatformChannel: "stable",
		Components:      &components,
		Answers: map[string]json.RawMessage{
			"marketplacePlugins": json.RawMessage(`"agents, mind, commit"`),
		},
	})
	if err != nil {
		t.Fatalf("csv answer RequestScenario() error = %v", err)
	}

	var promptOutput bytes.Buffer
	interactive, err := RequestScenario(source, "/platform", "explore", project, IO{
		In:                       bytes.NewBufferString("agents,mind,commit\n"),
		Out:                      &promptOutput,
		PlatformChannel:          "stable",
		Components:               &components,
		PromptMarketplacePlugins: true,
	})
	if err != nil {
		t.Fatalf("interactive RequestScenario() error = %v", err)
	}

	wantSpecs := []string{"@kb-labs/agents", "@kb-labs/mind", "@kb-labs/commit", "@kb-labs/workflow-studio"}
	for name, req := range map[string]contracts.InstallRequest{
		"machine":     machine,
		"arrayAnswer": fromArray,
		"csvAnswer":   fromCSV,
		"interactive": interactive,
	} {
		if len(req.Plugins) != 0 {
			t.Errorf("%s: request.Plugins must remain empty, got %#v", name, req.Plugins)
		}
		if !reflect.DeepEqual(req.MarketplaceInstallSpecs, wantSpecs) {
			t.Errorf("%s: MarketplaceInstallSpecs = %#v, want %#v", name, req.MarketplaceInstallSpecs, wantSpecs)
		}
	}
	if !reflect.DeepEqual(machine, fromArray) || !reflect.DeepEqual(machine, fromCSV) || !reflect.DeepEqual(machine, interactive) {
		t.Fatalf("paths compiled to different requests:\nmachine=%#v\narray=%#v\ncsv=%#v\ninteractive=%#v", machine, fromArray, fromCSV, interactive)
	}
	for _, want := range []string{
		"Official Marketplace plugins",
		"agents", "@kb-labs/agents",
		"mind", "@kb-labs/mind",
		"commit", "@kb-labs/commit, default",
		"release", "@kb-labs/release",
		"workflow-studio", "@kb-labs/workflow-studio, default",
		"blank for scenario default: @kb-labs/commit, @kb-labs/workflow-studio",
	} {
		if !strings.Contains(promptOutput.String(), want) {
			t.Errorf("prompt missing %q:\n%s", want, promptOutput.String())
		}
	}
}

func TestRequestScenarioMarketplacePluginsPrecedenceBlankAndErrors(t *testing.T) {
	source := officialPluginTestCatalog(t)
	components := []string{}
	explicit := []string{"release"}

	// Explicit IO.MarketplacePlugins takes precedence over Answers["marketplacePlugins"].
	req, err := RequestScenario(source, "/platform", "custom", t.TempDir(), IO{
		In:                 strings.NewReader(""),
		Out:                &bytes.Buffer{},
		PlatformChannel:    "stable",
		Components:         &components,
		MarketplacePlugins: &explicit,
		Answers: map[string]json.RawMessage{
			"marketplacePlugins": json.RawMessage(`["agents"]`),
		},
	})
	if err != nil {
		t.Fatalf("RequestScenario() error = %v", err)
	}
	if !reflect.DeepEqual(req.MarketplaceInstallSpecs, []string{"@kb-labs/release"}) || len(req.Plugins) != 0 {
		t.Fatalf("got specs=%#v plugins=%#v, want [@kb-labs/release] and empty plugins", req.MarketplaceInstallSpecs, req.Plugins)
	}

	// Blank interactive input on custom scenario keeps no plugins and shows "blank for none".
	var customOut bytes.Buffer
	customReq, err := RequestScenario(source, "/platform", "custom", t.TempDir(), IO{
		In:                       bytes.NewBufferString("\n"),
		Out:                      &customOut,
		PlatformChannel:          "stable",
		Components:               &components,
		PromptMarketplacePlugins: true,
	})
	if err != nil {
		t.Fatalf("custom blank RequestScenario() error = %v", err)
	}
	if len(customReq.MarketplaceInstallSpecs) != 0 || len(customReq.Plugins) != 0 {
		t.Fatalf("custom blank got specs=%#v plugins=%#v", customReq.MarketplaceInstallSpecs, customReq.Plugins)
	}
	if !strings.Contains(customOut.String(), "blank for none") {
		t.Fatalf("custom prompt missing blank-for-none hint:\n%s", customOut.String())
	}

	// Non-terminal reader must not prompt even when PromptMarketplacePlugins is true.
	devNull, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer devNull.Close()
	var nonTTYOut bytes.Buffer
	nonTTYReq, err := RequestScenario(source, "/platform", "explore", t.TempDir(), IO{
		In:                       devNull,
		Out:                      &nonTTYOut,
		PlatformChannel:          "stable",
		Components:               &components,
		PromptMarketplacePlugins: true,
	})
	if err != nil || nonTTYOut.Len() != 0 || !reflect.DeepEqual(nonTTYReq.MarketplaceInstallSpecs, []string{"@kb-labs/commit", "@kb-labs/workflow-studio"}) {
		t.Fatalf("non-TTY request=%#v out=%q err=%v", nonTTYReq, nonTTYOut.String(), err)
	}

	// Invalid answer type and unknown plugin ID fail clearly.
	if _, err := RequestScenario(source, "/platform", "explore", t.TempDir(), IO{
		In:              strings.NewReader(""),
		Out:             &bytes.Buffer{},
		PlatformChannel: "stable",
		Components:      &components,
		Answers:         map[string]json.RawMessage{"marketplacePlugins": json.RawMessage(`123`)},
	}); err == nil || !strings.Contains(err.Error(), "marketplacePlugins") {
		t.Fatalf("expected invalid marketplacePlugins type error, got %v", err)
	}
	if _, err := RequestScenario(source, "/platform", "explore", t.TempDir(), IO{
		In:                       bytes.NewBufferString("nonexistent\n"),
		Out:                      &bytes.Buffer{},
		PlatformChannel:          "stable",
		Components:               &components,
		PromptMarketplacePlugins: true,
	}); err == nil || !strings.Contains(err.Error(), "unknown official Marketplace plugin") {
		t.Fatalf("expected unknown official plugin error, got %v", err)
	}
}

// case: S-409.8
func TestWizardCanaryUsesOfficialPluginChannel(t *testing.T) {
	source := officialPluginTestCatalog(t)
	source.Channels[contracts.ChannelCanary] = "2.0.0"
	source, err := catalog.Seal(source)
	if err != nil {
		t.Fatal(err)
	}
	for _, selection := range []*[]string{nil, {"agents", "mind"}} {
		req, err := RequestScenario(source, "/platform", "explore", t.TempDir(), IO{
			In: bytes.NewBufferString(""), Out: &bytes.Buffer{}, PlatformChannel: "canary", MarketplacePlugins: selection,
		})
		if err != nil {
			t.Fatal(err)
		}
		want := []string{"@kb-labs/agents@canary", "@kb-labs/mind@canary"}
		if selection == nil {
			want = []string{"@kb-labs/commit@canary", "@kb-labs/workflow-studio@canary"}
		} else {
			want = append(want, "@kb-labs/commit@canary", "@kb-labs/workflow-studio@canary")
		}
		if !reflect.DeepEqual(req.MarketplaceInstallSpecs, want) {
			t.Fatalf("specs = %v, want %v", req.MarketplaceInstallSpecs, want)
		}
	}
}
