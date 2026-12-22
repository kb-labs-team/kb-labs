package wizard

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/scenario"
	"github.com/kb-labs/create/v2/secrets"
)

// case: S-284.19
func TestChoiceAtEOFUsesDeclaredDefault(t *testing.T) {
	var output bytes.Buffer
	got, err := choose(bufio.NewReader(bytes.NewBufferString("canary")), &output, "channel", []string{"stable", "canary"}, "stable")
	if err != nil || got != "stable" {
		t.Fatalf("choice=%q error=%v", got, err)
	}
}

// case: S-284.19
func TestNonTerminalSuppliedAnswersNameMissingRequiredField(t *testing.T) {
	source, err := catalog.Seal(catalog.Catalog{
		Channels:  map[contracts.Channel]string{contracts.ChannelCanary: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: selectionProfiles(), ServiceSelection: selectionMetadata()}},
	})
	if err != nil {
		t.Fatal(err)
	}
	input, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	var output bytes.Buffer
	_, err = RequestScenario(source, filepath.Join(t.TempDir(), "platform"), "custom", "", IO{In: input, Out: &output, PlatformChannel: "canary", Answers: map[string]json.RawMessage{"access.mode": json.RawMessage(`"secured"`)}})
	if err == nil || !strings.Contains(err.Error(), "admin.email") || output.Len() != 0 {
		t.Fatalf("error=%v output=%q", err, output.String())
	}
}

// case: S-284.19
func TestNonTerminalUsesAvailableChannelWithoutPrompts(t *testing.T) {
	source, err := catalog.Seal(catalog.Catalog{
		Channels:  map[contracts.Channel]string{contracts.ChannelCanary: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	input, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	var output bytes.Buffer
	request, err := RequestScenario(source, filepath.Join(t.TempDir(), "platform"), "explore", "", IO{In: input, Out: &output})
	if err != nil {
		t.Fatal(err)
	}
	if request.Platform.Channel != contracts.ChannelCanary || output.Len() != 0 {
		t.Fatalf("request=%#v output=%q", request, output.String())
	}
}

// case: S-187.7
func TestRequestScenarioUsesSharedProjectSelectionValidation(t *testing.T) {
	source, err := catalog.Seal(catalog.Catalog{
		Channels:  map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	platformRoot := filepath.Join(base, "platform")
	_, err = RequestScenario(source, platformRoot, "explore", filepath.Join(base, "missing-project"), IO{
		In: bytes.NewBufferString("\n\n\n"), Out: &bytes.Buffer{},
	})
	var validation *contracts.RequestValidationError
	if !errors.As(err, &validation) || validation.Field != "projectRoot" || validation.Diagnostic().Code != contracts.CodeInputRequired {
		t.Fatalf("RequestScenario() error = %T %v, want shared projectRoot request validation", err, err)
	}
	if _, statErr := os.Stat(platformRoot); !os.IsNotExist(statErr) {
		t.Fatalf("wizard validation created platform root: stat error = %v", statErr)
	}
}

func TestRequestBuildsSharedCompatibleRequest(t *testing.T) {
	source, err := catalog.Seal(catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: selectionProfiles(), ServiceSelection: selectionMetadata(), AdapterRefs: []catalog.AdapterRef{{ID: "pino", Version: "1", Package: "@kb/pino", SHA256: "pino"}}}}, Plugins: []catalog.Component{{ID: "review", Version: "1", Package: "@kb/review", Tarball: "https://example.test/review.tgz", SHA256: "review"}}, Adapters: []catalog.Adapter{{Component: catalog.Component{ID: "pino", Version: "1", Package: "@kb/pino", Tarball: "https://example.test/pino.tgz", SHA256: "pino"}}}})
	if err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	request, err := Request(source, "/platform", IO{In: bytes.NewBufferString("\n\nreview\npino\n"), Out: &output})
	if err != nil {
		t.Fatal(err)
	}
	if request.Policy != contracts.PolicyCompatible || request.Platform.Channel != contracts.ChannelStable || request.Components == nil || len(*request.Components) != 0 || len(request.Plugins) != 1 || request.Plugins[0].ID != "review" || len(request.Adapters) != 1 {
		t.Fatalf("request = %#v", request)
	}
}

func TestRequestRejectsUnknownInteractiveChoice(t *testing.T) {
	source, _ := catalog.Seal(catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}}}})
	if _, err := Request(source, "/platform", IO{In: bytes.NewBufferString("broken\n"), Out: &bytes.Buffer{}}); err == nil {
		t.Fatal("expected invalid choice")
	}
}

func TestRequestScenarioCompilesSameDeclarativeAnswersAsMachineRequest(t *testing.T) {
	source, err := catalog.Seal(catalog.Catalog{
		Channels:  map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: selectionProfiles(), ServiceSelection: selectionMetadata(), AdapterRefs: []catalog.AdapterRef{{ID: "state-broker", Version: "1", Package: "@kb/state", SHA256: "state"}}}},
		Plugins:   []catalog.Component{{ID: "@kb-labs/commit", Version: "1", Package: "@kb-labs/commit", Tarball: "https://example.test/commit.tgz", SHA256: "commit"}},
		Adapters:  []catalog.Adapter{{Component: catalog.Component{ID: "state-broker", Version: "1", Package: "@kb/state", Tarball: "https://example.test/state.tgz", SHA256: "state"}, Provides: []string{"cache"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Provider metadata supplies the scenario default, so only channel/component
	// are prompted and this journey works with a finite non-terminal reader.
	var output bytes.Buffer
	projectRoot := t.TempDir()
	projectRoot, err = filepath.EvalSymlinks(projectRoot)
	if err != nil {
		t.Fatal(err)
	}
	request, err := RequestScenario(source, "/platform", "commit", projectRoot, IO{In: bytes.NewBufferString("\n\n"), Out: &output})
	if err != nil {
		t.Fatal(err)
	}
	if request.ScenarioID != "commit" || request.Platform.Channel != contracts.ChannelStable || request.ProviderPreferences["cache"] != "state-broker" || request.ProjectRoot != projectRoot {
		t.Fatalf("request = %#v", request)
	}
	if request.Components == nil || len(*request.Components) != 0 || !bytes.Contains(output.Bytes(), []byte("Optional components")) || bytes.Contains(output.Bytes(), []byte("Service profile")) {
		t.Fatalf("wizard should compile the empty component selection without a service profile: request=%#v output=%s", request.Components, output.String())
	}
	if bytes.Contains(output.Bytes(), []byte("Cache provider")) {
		t.Fatalf("infrastructure provider should use its declared default: %s", output.String())
	}
	interactiveProject := t.TempDir()
	interactiveProject, err = filepath.EvalSymlinks(interactiveProject)
	if err != nil {
		t.Fatal(err)
	}
	var interactiveOutput bytes.Buffer
	interactive, err := RequestScenario(source, "/platform", "commit", "", IO{
		In:  bytes.NewBufferString(interactiveProject + "\n\n\n"),
		Out: &interactiveOutput,
	})
	if err != nil {
		t.Fatal(err)
	}
	if interactive.ProjectRoot != interactiveProject || !bytes.Contains(interactiveOutput.Bytes(), []byte("Project directory")) {
		t.Fatalf("interactive project selection = %#v, output=%s", interactive, interactiveOutput.String())
	}
	machine := request
	machine.ScenarioID = "commit"
	if machine.ProviderPreferences["cache"] != request.ProviderPreferences["cache"] || len(machine.MarketplaceInstallSpecs) != 1 || machine.MarketplaceInstallSpecs[0] != "@kb-labs/commit" {
		t.Fatalf("human/machine request mismatch: %#v / %#v", request, machine)
	}
}

// case: S-348.6
func TestRequestScenarioOffersOptionalComponentsAndAcceptsEmptySelection(t *testing.T) {
	source, err := catalog.Seal(catalog.Catalog{
		Channels:  map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: selectionProfiles(), ServiceSelection: selectionMetadata()}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	request, err := RequestScenario(source, "/platform", "explore", t.TempDir(), IO{
		In: bytes.NewBufferString("\n"), Out: &output, PlatformChannel: "stable",
	})
	if err != nil {
		t.Fatal(err)
	}
	if request.Components == nil || len(*request.Components) != 0 {
		t.Fatalf("empty interactive selection must be explicit in request: %#v", request.Components)
	}
	for _, want := range []string{"Workflow", "project MCP", "Studio", "blank for none", "workflow, mcp, studio"} {
		if !strings.Contains(output.String(), want) {
			t.Errorf("chooser prompt missing %q: %s", want, output.String())
		}
	}
}

// case: S-348.6
func TestInteractiveAndMachineComponentSelectionCompileToSameRequest(t *testing.T) {
	source, err := catalog.Seal(catalog.Catalog{
		Channels:  map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: selectionProfiles(), ServiceSelection: selectionMetadata()}},
	})
	if err != nil {
		t.Fatal(err)
	}
	project := t.TempDir()
	project, err = filepath.EvalSymlinks(project)
	if err != nil {
		t.Fatal(err)
	}
	selected := []string{"workflow", "mcp"}
	var output bytes.Buffer
	interactive, err := RequestScenario(source, "/platform", "explore", project, IO{
		In: bytes.NewBufferString("workflow,mcp\n"), Out: &output, PlatformChannel: "stable",
	})
	if err != nil {
		t.Fatal(err)
	}
	machine, err := RequestScenario(source, "/platform", "explore", project, IO{
		In: strings.NewReader(""), Out: &bytes.Buffer{}, PlatformChannel: "stable", Components: &selected,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(interactive, machine) {
		t.Fatalf("interactive and machine requests differ:\ninteractive=%#v\nmachine=%#v", interactive, machine)
	}
}

// case: S-284.19
func TestMultiChoiceAtEOFDoesNotAcceptPartialInput(t *testing.T) {
	got, err := chooseMany(bufio.NewReader(strings.NewReader("review")), &bytes.Buffer{}, "plugins", []string{"review"})
	if err != nil || len(got) != 0 {
		t.Fatalf("EOF must not supply an answer: got %v, error %v", got, err)
	}
}

func selectionProfiles() map[string]contracts.ServiceGraph {
	return map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{
		{ID: "baseline"}, {ID: "workflow"}, {ID: "mcp-daemon"}, {ID: "studio"},
	}}}
}

func selectionMetadata() *catalog.ServiceSelectionMetadata {
	return &catalog.ServiceSelectionMetadata{
		BaselineServices: []string{"baseline"},
		OptionalComponents: map[string][]string{
			"workflow": {"workflow"},
			"mcp":      {"mcp-daemon"},
			"studio":   {"studio"},
		},
	}
}

func TestRequestScenarioResumesSavedNonSecretAnswersAndNeverTrustsSecrets(t *testing.T) {
	source, err := catalog.Seal(catalog.Catalog{
		Channels:  map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: selectionProfiles(), ServiceSelection: selectionMetadata()}},
	})
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(t.TempDir(), "platform")
	def, err := scenario.Load("explore")
	if err != nil {
		t.Fatal(err)
	}
	state, err := scenario.New(def)
	if err != nil {
		t.Fatal(err)
	}
	state, err = scenario.Answer(def, state, "access.mode", []byte(`"secured"`))
	if err != nil {
		t.Fatal(err)
	}
	state, err = scenario.Answer(def, state, "admin.email", []byte(`"resume@example.com"`))
	if err != nil {
		t.Fatal(err)
	}
	state, err = scenario.Answer(def, state, "admin.tenant", []byte(`"acme"`))
	if err != nil {
		t.Fatal(err)
	}
	if err := scenario.SaveState(root, def, state); err != nil {
		t.Fatal(err)
	}
	// Inject a bogus secret directly into the state file on disk to ensure resume ignores it.
	rawPath := filepath.Join(root, "state", "scenarios", "explore.json")
	if err := os.WriteFile(rawPath, []byte(`{"scenarioId":"explore","answers":{"access.mode":"secured","admin.email":"resume@example.com","admin.tenant":"acme","admin.password":"injected-secret"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	var output bytes.Buffer
	pending := map[string]secrets.PendingSecret{}
	// Project directory (blank), channel (default), optional components (none),
	// admin password (x2), and jwt secret (blank=generate).
	// access.mode, admin.email, and admin.tenant must NOT be re-prompted.
	req, err := RequestScenario(source, root, "", "", IO{
		In:             bytes.NewBufferString("\n\n\nnew-strong-password\nnew-strong-password\n\n"),
		Out:            &output,
		PendingSecrets: pending,
		Resume:         true,
		SaveState: func(d scenario.Scenario, s scenario.State) error {
			return scenario.SaveState(root, d, s)
		},
	})
	if err != nil {
		t.Fatalf("RequestScenario resume failed: %v\noutput:\n%s", err, output.String())
	}
	if req.ScenarioID != "explore" {
		t.Fatalf("scenario = %q, want explore", req.ScenarioID)
	}
	if req.Values["gateway.access.mode"] != `"secured"` || req.Values["gateway.bootstrap.adminEmail"] != `"resume@example.com"` || req.Values["gateway.bootstrap.tenantId"] != `"acme"` {
		t.Fatalf("unexpected resumed values: %#v", req.Values)
	}
	if pending[secrets.BootstrapPassword].Value != "new-strong-password" {
		t.Fatalf("resume trusted secret from disk instead of prompting")
	}
	text := output.String()
	for _, skipped := range []string{"Scenario [", "Studio access [", "Admin email:", "Admin tenant:"} {
		if strings.Contains(text, skipped) {
			t.Fatalf("resume re-prompted %q:\n%s", skipped, text)
		}
	}
	if !strings.Contains(text, "Admin password:") || !strings.Contains(text, "Resuming saved answers") {
		t.Fatalf("expected resume notice and password prompt:\n%s", text)
	}
}
