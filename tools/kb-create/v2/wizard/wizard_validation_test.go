package wizard

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/scenario"
	"github.com/kb-labs/create/v2/secrets"
)

func occupyLoopbackPort(t *testing.T) (string, string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen occupied loopback port: %v", err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	addr := listener.Addr().String()
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		t.Fatal(err)
	}
	return "http://" + addr, port
}

func freeLoopbackURL(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen free loopback port: %v", err)
	}
	addr := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	return "http://" + addr
}

func validationCatalog(t *testing.T) catalog.Catalog {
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
			AdapterRefs:      []catalog.AdapterRef{{ID: "pino", Version: "1", Package: "@kb/pino", SHA256: "pino"}},
		}},
		Plugins:  []catalog.Component{{ID: "review", Version: "1", Package: "@kb/review", Tarball: "https://example.test/review.tgz", SHA256: "review"}},
		Adapters: []catalog.Adapter{{Component: catalog.Component{ID: "pino", Version: "1", Package: "@kb/pino", Tarball: "https://example.test/pino.tgz", SHA256: "pino"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return source
}

// case: S-394.3
func TestRequestScenarioInlineValidationAndRetryAcrossAllPrompts(t *testing.T) {
	source := validationCatalog(t)
	base := t.TempDir()
	platformRoot := filepath.Join(base, "platform")
	missingProject := filepath.Join(base, "does-not-exist")
	validProject := filepath.Join(base, "project")
	if err := os.MkdirAll(validProject, 0o755); err != nil {
		t.Fatal(err)
	}
	validProject, err := filepath.EvalSymlinks(validProject)
	if err != nil {
		t.Fatal(err)
	}
	busyURL, busyPort := occupyLoopbackPort(t)
	freeURL := freeLoopbackURL(t)

	const leakedURLSecret = "url-secret-do-not-echo"
	const badPass1 = "Mismatch-Alpha-1"
	const badPass2 = "Mismatch-Beta-2"
	const goodPass = "Valid-Strong-Pass-9"

	lines := []string{
		missingProject, // invalid project dir -> retry
		validProject,   // valid project dir
		"unknown-scen", // invalid scenario -> retry
		"explore",      // valid scenario
		"nightly",      // invalid channel -> retry
		"stable",       // valid channel
		"not-a-url",    // malformed URL -> retry
		"http://user:" + leakedURLSecret + "@127.0.0.1:4100", // creds in URL -> retry without leaking
		"http://example.com:4100",                            // non-loopback -> retry
		busyURL,                                              // occupied TCP port -> retry
		freeURL,                                              // free loopback URL
		"bogus",                                              // unknown optional component -> retry
		"workflow, ",                                         // empty CSV item -> retry
		"studio, workflow",                                   // valid optional components
		"nonexistent-plugin",                                 // unknown official plugin -> retry
		"commit, mind",                                       // valid official plugins
		"invalid-mode",                                       // invalid select option -> retry
		"secured",                                            // valid select option
		"",                                                   // empty required email -> retry
		"not-an-email",                                       // malformed email -> retry
		"admin@example.com",                                  // valid email
		"BAD TENANT",                                         // invalid tenant -> retry
		"acme",                                               // valid tenant
		badPass1,                                             // mismatched password #1
		badPass2,                                             // mismatched password #2
		goodPass,                                             // valid password
		goodPass,                                             // confirm valid password
		"",                                                   // generate JWT secret
	}

	var output bytes.Buffer
	pending := map[string]secrets.PendingSecret{}
	var savedSnapshots []scenario.State
	req, err := RequestScenario(source, platformRoot, "", "", IO{
		In:                       bytes.NewBufferString(strings.Join(lines, "\n") + "\n"),
		Out:                      &output,
		PendingSecrets:           pending,
		PromptGatewayURL:         true,
		PromptMarketplacePlugins: true,
		SaveState: func(_ scenario.Scenario, state scenario.State) error {
			cloned := scenario.State{ScenarioID: state.ScenarioID, Answers: map[string]json.RawMessage{}}
			for k, v := range state.Answers {
				cloned.Answers[k] = append(json.RawMessage(nil), v...)
			}
			savedSnapshots = append(savedSnapshots, cloned)
			return nil
		},
	})
	if err != nil {
		t.Fatalf("RequestScenario() unexpected error: %v\noutput:\n%s", err, output.String())
	}

	if req.ProjectRoot != validProject {
		t.Errorf("ProjectRoot = %q, want %q", req.ProjectRoot, validProject)
	}
	if req.ScenarioID != "explore" {
		t.Errorf("ScenarioID = %q, want explore", req.ScenarioID)
	}
	if req.Platform.Channel != contracts.ChannelStable {
		t.Errorf("Channel = %q, want stable", req.Platform.Channel)
	}
	if req.GatewayURL != freeURL {
		t.Errorf("GatewayURL = %q, want %q", req.GatewayURL, freeURL)
	}
	if req.Components == nil || !reflect.DeepEqual(*req.Components, []string{"studio", "workflow"}) {
		t.Errorf("Components = %#v, want [studio workflow]", req.Components)
	}
	if !reflect.DeepEqual(req.MarketplaceInstallSpecs, []string{"@kb-labs/commit", "@kb-labs/mind", "@kb-labs/workflow-studio"}) {
		t.Errorf("MarketplaceInstallSpecs = %#v", req.MarketplaceInstallSpecs)
	}
	if req.Values["gateway.access.mode"] != `"secured"` ||
		req.Values["gateway.bootstrap.adminEmail"] != `"admin@example.com"` ||
		req.Values["gateway.bootstrap.tenantId"] != `"acme"` {
		t.Errorf("Values = %#v", req.Values)
	}
	if pending[secrets.BootstrapPassword].Value != goodPass {
		t.Errorf("pending bootstrap password was not recorded")
	}

	text := output.String()
	for _, want := range []string{
		"Error [" + contracts.CodeWizardInputInvalid + "]:",
		"Error [" + contracts.CodeScenarioInvalid + "]:",
		"Error [" + contracts.CodePortInUse + "]:",
		"Port " + busyPort + " is already in use",
		"Error [" + contracts.CodeSecretInputInvalid + "]:",
		"Try again.",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("output missing %q:\n%s", want, text)
		}
	}
	for _, secret := range []string{leakedURLSecret, badPass1, badPass2, goodPass} {
		if strings.Contains(text, secret) {
			t.Errorf("output leaked sensitive value %q", secret)
		}
	}
	for _, snap := range savedSnapshots {
		if raw, ok := snap.Answers["admin.email"]; ok && strings.Contains(string(raw), "not-an-email") {
			t.Errorf("invalid email was persisted in state snapshot: %s", raw)
		}
		if raw, ok := snap.Answers["admin.tenant"]; ok && strings.Contains(string(raw), "BAD TENANT") {
			t.Errorf("invalid tenant was persisted in state snapshot: %s", raw)
		}
	}
}

// case: S-394.3
func TestRequestScenarioExplicitInvalidFlagsRetryInteractively(t *testing.T) {
	source := validationCatalog(t)
	busyURL, _ := occupyLoopbackPort(t)
	freeURL := freeLoopbackURL(t)
	invalidComponents := []string{"bogus"}

	t.Run("explicit invalid scenario, gatewayUrl, and components recover cleanly", func(t *testing.T) {
		var output bytes.Buffer
		req, err := RequestScenario(source, filepath.Join(t.TempDir(), "platform"), "nonexistent", t.TempDir(), IO{
			In:         bytes.NewBufferString("explore\n\n" + busyURL + "\n" + freeURL + "\nmcp\nlocal\n"),
			Out:        &output,
			GatewayURL: "ftp://bad-scheme",
			Components: &invalidComponents,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v\noutput:\n%s", err, output.String())
		}
		if req.ScenarioID != "explore" || req.GatewayURL != freeURL || req.Components == nil || !reflect.DeepEqual(*req.Components, []string{"mcp"}) {
			t.Fatalf("unexpected request: %#v", req)
		}
		text := output.String()
		for _, code := range []string{contracts.CodeScenarioInvalid, contracts.CodeWizardInputInvalid, contracts.CodePortInUse} {
			if !strings.Contains(text, code) {
				t.Errorf("missing inline code %s:\n%s", code, text)
			}
		}
	})

	t.Run("explicit invalid scenario at EOF fails with KB_INSTALL_SCENARIO_INVALID", func(t *testing.T) {
		var output bytes.Buffer
		_, err := RequestScenario(source, filepath.Join(t.TempDir(), "platform"), "nonexistent", t.TempDir(), IO{
			In:  bytes.NewBufferString(""),
			Out: &output,
		})
		var diagnostic *diag.Diag
		if !errors.As(err, &diagnostic) || diagnostic.Code != contracts.CodeScenarioInvalid {
			t.Fatalf("err = %T %v, want *diag.Diag(%s)", err, err, contracts.CodeScenarioInvalid)
		}
	})

	t.Run("repeated invalid field values exhaust retries cleanly", func(t *testing.T) {
		var output bytes.Buffer
		_, err := RequestScenario(source, filepath.Join(t.TempDir(), "platform"), "custom", t.TempDir(), IO{
			In:  bytes.NewBufferString("\n\nsecured\nbad1\nbad2\nbad3\nbad4\nbad5\n"),
			Out: &output,
		})
		var diagnostic *diag.Diag
		if !errors.As(err, &diagnostic) || diagnostic.Code != contracts.CodeWizardInputInvalid {
			t.Fatalf("err = %T %v, want *diag.Diag(%s)", err, err, contracts.CodeWizardInputInvalid)
		}
		if !strings.Contains(output.String(), "must be a valid email address") {
			t.Fatalf("missing inline email rule:\n%s", output.String())
		}
	})
}

// case: S-394.3
func TestRequestScenarioNonInteractiveRemainsFailFast(t *testing.T) {
	source := validationCatalog(t)
	busyURL, _ := occupyLoopbackPort(t)

	cases := []struct {
		name       string
		scenarioID string
		gatewayURL string
		wantCode   string
	}{
		{name: "invalid scenario", scenarioID: "nonexistent", wantCode: contracts.CodeScenarioInvalid},
		{name: "malformed gateway URL", scenarioID: "explore", gatewayURL: "http://example.com:4100", wantCode: contracts.CodeWizardInputInvalid},
		{name: "occupied gateway port", scenarioID: "explore", gatewayURL: busyURL, wantCode: contracts.CodePortInUse},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			devNull, err := os.Open(os.DevNull)
			if err != nil {
				t.Fatal(err)
			}
			defer devNull.Close()
			var output bytes.Buffer
			_, err = RequestScenario(source, filepath.Join(t.TempDir(), "platform"), tc.scenarioID, t.TempDir(), IO{
				In:              devNull,
				Out:             &output,
				PlatformChannel: "stable",
				GatewayURL:      tc.gatewayURL,
			})
			var diagnostic *diag.Diag
			if !errors.As(err, &diagnostic) || diagnostic.Code != tc.wantCode {
				t.Fatalf("err = %T %v, want *diag.Diag(%s)", err, err, tc.wantCode)
			}
			if output.Len() != 0 {
				t.Fatalf("non-interactive run wrote prompts/errors: %q", output.String())
			}
		})
	}
}

// case: S-394.3
func TestRequestChooseManyInlineValidationAndRetry(t *testing.T) {
	source := validationCatalog(t)
	var output bytes.Buffer
	req, err := Request(source, filepath.Join(t.TempDir(), "platform"), IO{
		In:  bytes.NewBufferString("bad-channel\nstable\nbad-comp\nstudio\nnope-plugin\nreview\nnope-adapter\npino\n"),
		Out: &output,
	})
	if err != nil {
		t.Fatalf("Request() error = %v\noutput:\n%s", err, output.String())
	}
	if req.Platform.Channel != contracts.ChannelStable ||
		req.Components == nil || !reflect.DeepEqual(*req.Components, []string{"studio"}) ||
		len(req.Plugins) != 1 || req.Plugins[0].ID != "review" ||
		len(req.Adapters) != 1 || req.Adapters[0].ID != "pino" {
		t.Fatalf("unexpected request: %#v", req)
	}
	if count := strings.Count(output.String(), "Error ["+contracts.CodeWizardInputInvalid+"]:"); count != 4 {
		t.Fatalf("expected 4 inline wizard errors, got %d:\n%s", count, output.String())
	}
}

// case: S-394.3
func TestPromptRequiredSecretInlineValidationAndRetry(t *testing.T) {
	const first = "First-Mismatch-11"
	const second = "Second-Mismatch-22"
	const good = "Valid-Required-Secret-33"

	var output bytes.Buffer
	reader := bufio.NewReader(bytes.NewBufferString("\n" + first + "\n" + second + "\n" + good + "\n" + good + "\n"))
	got, err := PromptRequiredSecret(reader, IO{Out: &output}, "gateway.bootstrap.password")
	if err != nil {
		t.Fatalf("PromptRequiredSecret() unexpected error: %v", err)
	}
	if got != good {
		t.Fatalf("PromptRequiredSecret() returned unexpected value")
	}
	text := output.String()
	for _, want := range []string{contracts.CodeSecretInputInvalid, "a value is required", "the two entries do not match"} {
		if !strings.Contains(text, want) {
			t.Errorf("output missing %q:\n%s", want, text)
		}
	}
	for _, leaked := range []string{first, second, good} {
		if strings.Contains(text, leaked) {
			t.Errorf("output leaked secret value %q", leaked)
		}
	}

	t.Run("exhausting retries returns KB_INSTALL_SECRET_INPUT_INVALID", func(t *testing.T) {
		var out bytes.Buffer
		r := bufio.NewReader(bytes.NewBufferString("\n\n\n"))
		_, err := PromptRequiredSecret(r, IO{Out: &out}, "gateway.jwtSecret")
		var diagnostic *diag.Diag
		if !errors.As(err, &diagnostic) || diagnostic.Code != contracts.CodeSecretInputInvalid {
			t.Fatalf("err = %T %v, want *diag.Diag(%s)", err, err, contracts.CodeSecretInputInvalid)
		}
	})

	t.Run("EOF on first read returns KB_INSTALL_SECRET_INPUT_INVALID", func(t *testing.T) {
		var out bytes.Buffer
		r := bufio.NewReader(bytes.NewBufferString(""))
		_, err := PromptRequiredSecret(r, IO{Out: &out}, "gateway.jwtSecret")
		var diagnostic *diag.Diag
		if !errors.As(err, &diagnostic) || diagnostic.Code != contracts.CodeSecretInputInvalid {
			t.Fatalf("err = %T %v, want *diag.Diag(%s)", err, err, contracts.CodeSecretInputInvalid)
		}
	})
}

// case: S-394.3
func TestPreSuppliedPendingSecretInvalidFallsBackToPrompt(t *testing.T) {
	source := gatewaySource(t)
	root := t.TempDir()
	const badPending = "short1"
	const goodPass = "Recovered-Strong-1"

	var output bytes.Buffer
	pending := map[string]secrets.PendingSecret{
		secrets.BootstrapPassword: {Value: badPending, Origin: secrets.BootstrapOriginSupplied},
	}
	req, err := RequestScenario(source, root, "custom", "", IO{
		In:             bytes.NewBufferString("\n\n\nsecured\nadmin@example.com\n\n" + goodPass + "\n" + goodPass + "\n\n"),
		Out:            &output,
		PendingSecrets: pending,
	})
	if err != nil {
		t.Fatalf("RequestScenario() error = %v\noutput:\n%s", err, output.String())
	}
	if pending[secrets.BootstrapPassword].Value != goodPass {
		t.Fatalf("pending secret was not replaced with valid retry")
	}
	if !contains(req.SecretInputs, secrets.BootstrapPassword) {
		t.Fatalf("SecretInputs missing %s: %v", secrets.BootstrapPassword, req.SecretInputs)
	}
	text := output.String()
	if !strings.Contains(text, contracts.CodeSecretInputInvalid) || !strings.Contains(text, "at least 8 characters") {
		t.Fatalf("expected inline secret validation message:\n%s", text)
	}
	if strings.Contains(text, badPending) || strings.Contains(text, goodPass) {
		t.Fatalf("output leaked secret value")
	}
}

// case: S-394.3
func TestCheckTCPPortAvailableDetectsOccupiedAndFreePorts(t *testing.T) {
	busyURL, busyPort := occupyLoopbackPort(t)
	freeURL := freeLoopbackURL(t)

	err := CheckTCPPortAvailable(busyURL)
	var diagnostic *diag.Diag
	if !errors.As(err, &diagnostic) || diagnostic.Code != contracts.CodePortInUse {
		t.Fatalf("CheckTCPPortAvailable(busy) = %T %v, want %s", err, err, contracts.CodePortInUse)
	}
	if fmt.Sprint(diagnostic.Meta["port"]) != busyPort {
		t.Fatalf("diagnostic port = %v, want %s", diagnostic.Meta["port"], busyPort)
	}
	if err := CheckTCPPortAvailable(freeURL); err != nil {
		t.Fatalf("CheckTCPPortAvailable(free) = %v, want nil", err)
	}
}
