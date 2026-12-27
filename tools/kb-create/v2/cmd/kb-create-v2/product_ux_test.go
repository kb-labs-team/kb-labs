//go:build darwin || linux

package v2cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/clitest"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/result"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/gateway"
	"github.com/kb-labs/create/v2/scenario"
	"github.com/kb-labs/create/v2/wizard"
	"github.com/spf13/cobra"
)

// case: S-409.2
func TestBareCommandPrintsHelpInNonTTY(t *testing.T) {
	var out, stderr bytes.Buffer
	code := clikitcommand.Execute(newRootCommand(), nil, &out, &stderr)
	if code.Code() != 0 {
		t.Fatalf("exit = %d, out=%s stderr=%s", code.Code(), out.String(), stderr.String())
	}
	if !strings.Contains(out.String(), "Available Commands:") || !strings.Contains(out.String(), "install") {
		t.Fatalf("expected CLI help in non-TTY mode, got:\n%s", out.String())
	}
}

// case: S-409.4
func TestInstallFlagsIncludePresetAndNoOpen(t *testing.T) {
	root := newRootCommand()
	cmd, _, err := root.Find([]string{"install"})
	if err != nil {
		t.Fatal(err)
	}
	if cmd.Flags().Lookup("preset") == nil {
		t.Fatal("install command missing --preset flag")
	}
	if cmd.Flags().Lookup("no-open") == nil {
		t.Fatal("install command missing --no-open flag")
	}
}

// case: S-409.5
func TestDocsErrorURLAndBrowserSuppression(t *testing.T) {
	t.Setenv("KB_DOCS_BASE_URL", "https://docs.example.test/")
	diagErr := withErrorDocLink(contracts.NewDiag(contracts.CodePortInUse, "port busy", "pick another port", nil))
	want := "https://docs.example.test/errors/" + contracts.CodePortInUse
	if !strings.Contains(diagErr.Hint, want) {
		t.Fatalf("hint = %q, want link %q", diagErr.Hint, want)
	}

	t.Setenv("KB_NO_OPEN", "1")
	t.Setenv("CI", "")
	if !browserOpenSuppressed(false) {
		t.Fatal("expected KB_NO_OPEN=1 to suppress browser open")
	}
	t.Setenv("KB_NO_OPEN", "")
	if !browserOpenSuppressed(true) {
		t.Fatal("expected --no-open to suppress browser open")
	}
}

// case: S-409.1
func TestProductSuccessCardContent(t *testing.T) {
	var out bytes.Buffer
	if err := renderProductSuccessCard(&out, "http://127.0.0.1:4100", true, "http://127.0.0.1:4100/api/v1/projects/proj-1/mcp", true); err != nil {
		t.Fatal(err)
	}
	text := out.String()
	for _, want := range []string{"KB Labs is ready", "http://127.0.0.1:4100", "opening in browser", "proj-1/mcp", "Connect a Git repo", "Copy MCP config"} {
		if !strings.Contains(text, want) {
			t.Fatalf("success card missing %q:\n%s", want, text)
		}
	}
}

// case: S-409.1, S-409.2
func TestProductSetupBareCommandCtrlCRestoresTTY(t *testing.T) {
	launcher, _ := binaries(t)
	sb, err := clitest.NewSandbox("")
	if err != nil {
		t.Fatalf("NewSandbox: %v", err)
	}
	t.Cleanup(func() { _ = sb.Close() })

	// Stage a sealed release index where bare `kb-create` reads it automatically.
	indexPath := writeWizardUXTestIndex(t, sb.Root())
	dataHome := filepath.Join(sb.Root(), "xdg")
	savedIndex := filepath.Join(dataHome, "kb-create", "release-index.json")
	if err := os.MkdirAll(filepath.Dir(savedIndex), 0o700); err != nil {
		t.Fatal(err)
	}
	indexBytes, err := os.ReadFile(indexPath)
	if err != nil {
		t.Fatal(err)
	}
	writeSignedTestIndex(t, savedIndex, indexBytes)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	cmd := sb.Command(launcher)
	cmd.Env["XDG_DATA_HOME"] = dataHome
	cmd.Env["KB_CREATE_RELEASE_INDEX_PUBLIC_KEY"] = os.Getenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY")
	cmd.Env["KB_NO_OPEN"] = "1"
	cmd.Dir = sb.Root()

	sess, err := clitest.Start(ctx, cmd, clitest.Options{Rows: 40, Cols: 120})
	if err != nil {
		t.Fatalf("clitest.Start: %v", err)
	}
	t.Cleanup(func() { _ = sess.Close() })

	if err := sess.WaitFor(ctx, "How do you want to start?"); err != nil {
		t.Fatalf("expected bare kb-create to show product menu: %v\nscreen:\n%s", err, sess.Screen())
	}
	if err := sess.WaitFor(ctx, "Full AI Control Plane"); err != nil {
		t.Fatalf("expected Full AI Control Plane preset: %v\nscreen:\n%s", err, sess.Screen())
	}
	// Move selection down with arrow key, then cancel with Ctrl-C.
	if err := sess.Press(clitest.KeyDown); err != nil {
		t.Fatalf("Press Down: %v", err)
	}
	time.Sleep(100 * time.Millisecond)
	if err := sess.Press(clitest.KeyCtrlC); err != nil {
		t.Fatalf("Press Ctrl-C: %v", err)
	}
	if _, err := sess.Wait(ctx); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if err := sess.TTYRestored(); err != nil {
		t.Fatalf("TTY state not restored after Ctrl-C in raw-mode product menu: %v", err)
	}
}

// case: S-409.7
func TestInstallerAlwaysLogsCatalogFailureAndRedactsSecrets(t *testing.T) {
	home := t.TempDir()
	xdg := filepath.Join(home, "xdg-data")
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", xdg)
	t.Setenv("KB_DOCS_BASE_URL", "https://docs.example.test")

	for _, mode := range []string{"human", "json"} {
		t.Run(mode, func(t *testing.T) {
			root := newRootCommand()
			// Swap the install handler via a fresh descriptor call through root command.
			var target *cobra.Command
			for _, sub := range root.Commands() {
				if sub.Name() == "status" {
					target = sub
					break
				}
			}
			if target == nil {
				t.Fatal("status subcommand not found")
			}
			desc := operationDescriptor{
				Name: "status",
				Handler: func(context.Context, *cobra.Command, *commandFlagReader, commandDependencies) (any, *diag.Diag) {
					d := contracts.NewDiag(
						contracts.CodeApplyFailed,
						"setup failed",
						"Check configuration and retry.",
						errors.New("connect failed: token=super-secret-value-123"),
					)
					d.CorrelationID = "0123456789abcdef0123456789abcdef"
					d.Meta = map[string]any{"diagnosticPath": filepath.Join(home, "dossier.json")}
					return nil, d
				},
			}
			target.RunE = func(cmd *cobra.Command, _ []string) error {
				return callDescriptor(cmd, desc, nil, commandDependencies{})
			}

			var out, stderr bytes.Buffer
			args := []string{"status"}
			if mode == "json" {
				args = append(args, "--json")
			}
			code := clikitcommand.Execute(root, args, &out, &stderr)
			if code.Code() != 1 {
				t.Fatalf("exit = %d, want 1 (out=%s err=%s)", code.Code(), out.String(), stderr.String())
			}

			logPath := filepath.Join(gateway.DataDir(home), "logs", "kb-create.jsonl")
			info, err := os.Stat(logPath)
			if err != nil {
				t.Fatalf("expected installer log at %s: %v", logPath, err)
			}
			if info.Mode().Perm() != 0o600 {
				t.Fatalf("kb-create.jsonl mode = %o, want 0600", info.Mode().Perm())
			}
			logBytes, err := os.ReadFile(logPath)
			if err != nil {
				t.Fatal(err)
			}
			logText := string(logBytes)
			for _, want := range []string{`"operation":"status"`, `"outcome":"error"`, `"code":"` + contracts.CodeApplyFailed + `"`, `"docsUrl":"https://docs.example.test/errors/` + contracts.CodeApplyFailed + `"`, `"diagnosticPath"`} {
				if !strings.Contains(logText, want) {
					t.Fatalf("installer log missing %s:\n%s", want, logText)
				}
			}
			if strings.Contains(logText, "super-secret-value-123") {
				t.Fatalf("secret leaked into installer log:\n%s", logText)
			}
			if _, statErr := os.Stat(filepath.Join(home, ".kb")); !os.IsNotExist(statErr) {
				t.Fatalf("unexpected legacy HOME/.kb created: %v", statErr)
			}

			visible := out.String() + stderr.String()
			if mode == "human" {
				for _, want := range []string{"Check configuration and retry.", "Docs: https://docs.example.test/errors/" + contracts.CodeApplyFailed, "Log: " + logPath, "Diagnostic: " + filepath.Join(home, "dossier.json")} {
					if !strings.Contains(visible, want) {
						t.Fatalf("human output missing %q:\n%s", want, visible)
					}
				}
			} else {
				if err := result.ValidateMachineResult(out.Bytes()); err != nil {
					t.Fatalf("invalid JSON error envelope: %v\n%s", err, out.String())
				}
			}
		})
	}
}

// case: S-409.7
func TestInstallerLogsSuccessfulOperation(t *testing.T) {
	home := t.TempDir()
	xdg := filepath.Join(home, "xdg-data")
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", xdg)

	root := newRootCommand()
	var target *cobra.Command
	for _, sub := range root.Commands() {
		if sub.Name() == "status" {
			target = sub
			break
		}
	}
	if target == nil {
		t.Fatal("status subcommand not found")
	}
	desc := operationDescriptor{
		Name: "status",
		Handler: func(context.Context, *cobra.Command, *commandFlagReader, commandDependencies) (any, *diag.Diag) {
			return map[string]any{"ok": true}, nil
		},
	}
	target.RunE = func(cmd *cobra.Command, _ []string) error {
		return callDescriptor(cmd, desc, nil, commandDependencies{})
	}
	var out, stderr bytes.Buffer
	code := clikitcommand.Execute(root, []string{"status"}, &out, &stderr)
	if code.Code() != 0 {
		t.Fatalf("exit = %d, want 0 (out=%s err=%s)", code.Code(), out.String(), stderr.String())
	}
	logPath := filepath.Join(gateway.DataDir(home), "logs", "kb-create.jsonl")
	logBytes, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("expected installer log at %s: %v", logPath, err)
	}
	if !strings.Contains(string(logBytes), `"operation":"status"`) || !strings.Contains(string(logBytes), `"outcome":"ok"`) {
		t.Fatalf("unexpected success log:\n%s", string(logBytes))
	}
}

func writeProductPresetTestIndex(t *testing.T, dir string) (string, catalog.Catalog) {
	t.Helper()
	source := testReleaseCatalog(t, "2.0.0")
	source.Platforms[0].Config = []catalog.ConfigRequirement{
		{ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{}}}`},
		{ID: "gateway.access.mode", Path: "/gateway/access/mode", Default: `"local"`},
		{ID: "gateway.bootstrap.adminEmail", Path: "/gateway/bootstrap/adminEmail"},
		{ID: "gateway.bootstrap.tenantId", Path: "/gateway/bootstrap/tenantId"},
		{ID: "gateway.bootstrap.password", Path: "/gateway/bootstrap/password", Secret: true, Generate: true, Env: "KB_BOOTSTRAP_ADMIN_PASSWORD", Services: []string{"gateway"}},
		{ID: "gateway.jwtSecret", Path: "/gateway/jwtSecret", Secret: true, Generate: true, Env: "GATEWAY_JWT_SECRET", Services: []string{"gateway"}},
	}
	source.Platforms[0].Host = testHostOnFreePort(t)
	source.Platforms[0].Profiles = map[string]contracts.ServiceGraph{"default": {
		PlatformVersion: "2.0.0",
		Services: []contracts.Service{
			{ID: "gateway", Command: "gateway", Port: freeLoopbackPort(t), Required: true},
			{ID: "workflow"},
			{ID: "mcp-daemon"},
			{ID: "studio"},
		},
	}}
	source.Platforms[0].ServiceSelection = &catalog.ServiceSelectionMetadata{
		BaselineServices: []string{"gateway"},
		OptionalComponents: map[string][]string{
			"workflow": {"workflow"},
			"mcp":      {"mcp-daemon"},
			"studio":   {"studio"},
		},
	}
	source.Adapters = []catalog.Adapter{{
		Component: catalog.Component{
			ID: "sqlite-stores", Version: "1.0.0",
			Package: "@kb/sqlite-stores", Tarball: "https://example.test/sqlite-stores.tgz", SHA256: "sqlite-stores",
		},
		Provides: []string{"documentDatabase"},
	}}
	release, err := sealTestCatalog(t, source)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(release)
	if err != nil {
		t.Fatal(err)
	}
	indexPath := filepath.Join(dir, "release-index.json")
	if err := os.WriteFile(indexPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return indexPath, release
}

// case: S-409.4
func TestPresetPlanMatchesWizardCompilePresetRequest(t *testing.T) {
	dir := t.TempDir()
	platformRoot := filepath.Join(dir, "platform")
	indexPath, release := writeProductPresetTestIndex(t, dir)

	cases := []struct {
		id             string
		wantComponents []string
		wantPlugins    []string
	}{
		{
			id:             "ai-control-plane",
			wantComponents: []string{"mcp", "studio", "workflow"},
			wantPlugins:    []string{"@kb-labs/agents", "@kb-labs/mind", "@kb-labs/commit", "@kb-labs/release", "@kb-labs/workflow-studio"},
		},
		{
			id:             "custom-plugins",
			wantComponents: []string{"mcp", "studio", "workflow"},
			wantPlugins:    []string{"@kb-labs/agents", "@kb-labs/mind", "@kb-labs/workflow-studio"},
		},
		{
			id:             "git-release",
			wantComponents: []string{"mcp", "studio", "workflow"},
			wantPlugins:    []string{"@kb-labs/commit", "@kb-labs/release", "@kb-labs/mind", "@kb-labs/workflow-studio"},
		},
		{
			id:             "minimal",
			wantComponents: []string{},
			wantPlugins:    nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.id, func(t *testing.T) {
			preset, ok := scenario.LookupPreset(tc.id)
			if !ok {
				t.Fatalf("missing %s preset", tc.id)
			}
			wizardReq, err := wizard.CompilePresetRequest(release, platformRoot, preset, wizard.ProductIO{})
			if err != nil {
				t.Fatalf("wizard.CompilePresetRequest(%s): %v", tc.id, err)
			}

			var out, stderr bytes.Buffer
			code := clikitcommand.Execute(newRootCommand(), []string{"plan", "--preset", tc.id, "--index", indexPath, "--platform-root", platformRoot, "--json"}, &out, &stderr)
			if code.Code() != 0 {
				t.Fatalf("plan --preset %s exit = %d, out=%s stderr=%s", tc.id, code.Code(), out.String(), stderr.String())
			}
			var envelope struct {
				OK   bool       `json:"ok"`
				Data planResult `json:"data"`
			}
			if err := json.Unmarshal(out.Bytes(), &envelope); err != nil {
				t.Fatalf("decode plan JSON: %v\n%s", err, out.String())
			}
			if !envelope.OK {
				t.Fatalf("expected ok=true, got: %s", out.String())
			}
			gotReq := envelope.Data.Plan.Request
			if gotReq.Components == nil || wizardReq.Components == nil || !reflect.DeepEqual(*gotReq.Components, *wizardReq.Components) {
				t.Fatalf("components mismatch: plan=%v wizard=%v", gotReq.Components, wizardReq.Components)
			}
			if !reflect.DeepEqual(*gotReq.Components, tc.wantComponents) {
				t.Fatalf("components = %v, want %v", *gotReq.Components, tc.wantComponents)
			}
			if len(gotReq.MarketplaceInstallSpecs) != len(tc.wantPlugins) || !reflect.DeepEqual(gotReq.MarketplaceInstallSpecs, tc.wantPlugins) {
				t.Fatalf("marketplace plugins = %v, want %v", gotReq.MarketplaceInstallSpecs, tc.wantPlugins)
			}
			if !reflect.DeepEqual(gotReq.MarketplaceInstallSpecs, wizardReq.MarketplaceInstallSpecs) {
				t.Fatalf("marketplace plugins mismatch: plan=%v wizard=%v", gotReq.MarketplaceInstallSpecs, wizardReq.MarketplaceInstallSpecs)
			}
			if tc.id == "minimal" && (len(*gotReq.Components) != 0 || len(gotReq.MarketplaceInstallSpecs) != 0) {
				t.Fatalf("minimal plan must have 0 components and 0 plugins, got components=%v plugins=%v", *gotReq.Components, gotReq.MarketplaceInstallSpecs)
			}
			if tc.id == "custom-plugins" && slices.Contains(gotReq.MarketplaceInstallSpecs, "@kb-labs/commit") {
				t.Fatalf("custom-plugins plan must not include @kb-labs/commit: %v", gotReq.MarketplaceInstallSpecs)
			}
			if gotReq.ScenarioID != wizardReq.ScenarioID {
				t.Fatalf("scenarioId mismatch: plan=%q wizard=%q", gotReq.ScenarioID, wizardReq.ScenarioID)
			}
		})
	}
}

// case: S-409.4
func TestPresetPlanMutuallyExclusiveWithScenario(t *testing.T) {
	dir := t.TempDir()
	platformRoot := filepath.Join(dir, "platform")
	indexPath, _ := writeProductPresetTestIndex(t, dir)

	var out, stderr bytes.Buffer
	code := clikitcommand.Execute(newRootCommand(), []string{"plan", "--preset", "ai-control-plane", "--scenario", "explore", "--index", indexPath, "--platform-root", platformRoot, "--json"}, &out, &stderr)
	if code.Code() == 0 {
		t.Fatalf("expected failure for --preset + --scenario, got out=%s", out.String())
	}
	body := out.String() + stderr.String()
	if !strings.Contains(body, "KB_INSTALL_SCENARIO_INVALID") || !strings.Contains(body, "--preset") || !strings.Contains(body, "--scenario") {
		t.Fatalf("expected mutual-exclusivity diagnostic, got:\n%s", body)
	}
}

// case: S-409.4
func TestPresetPlanUnknownPresetReturnsWizardInputInvalid(t *testing.T) {
	dir := t.TempDir()
	platformRoot := filepath.Join(dir, "platform")
	indexPath, _ := writeProductPresetTestIndex(t, dir)

	var out, stderr bytes.Buffer
	code := clikitcommand.Execute(newRootCommand(), []string{"plan", "--preset", "bogus", "--index", indexPath, "--platform-root", platformRoot, "--json"}, &out, &stderr)
	if code.Code() == 0 {
		t.Fatalf("expected failure for unknown preset, got out=%s", out.String())
	}
	body := out.String() + stderr.String()
	if !strings.Contains(body, contracts.CodeWizardInputInvalid) {
		t.Fatalf("expected %s, got:\n%s", contracts.CodeWizardInputInvalid, body)
	}
	for _, id := range scenario.PresetIDs() {
		if !strings.Contains(body, id) {
			t.Fatalf("expected valid preset ID %q in diagnostic:\n%s", id, body)
		}
	}
}
