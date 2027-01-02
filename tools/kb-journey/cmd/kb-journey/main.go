// Command kb-journey is the unified Go E2E/Journey runner for KB Labs.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/result"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/spf13/cobra"

	"github.com/kb-labs/kb-journey/internal/cases"
	journeydiag "github.com/kb-labs/kb-journey/internal/diag"
	"github.com/kb-labs/kb-journey/internal/host"
	"github.com/kb-labs/kb-journey/internal/playwright"
	"github.com/kb-labs/kb-journey/internal/primitives/auth"
	"github.com/kb-labs/kb-journey/internal/registry"
	"github.com/kb-labs/kb-journey/internal/shards"
	"github.com/kb-labs/kb-journey/internal/spec"
	"github.com/kb-labs/kb-journey/suites/activity"
	authsuites "github.com/kb-labs/kb-journey/suites/auth"
	"github.com/kb-labs/kb-journey/suites/installer"
	"github.com/kb-labs/kb-journey/suites/mcp"
	"github.com/kb-labs/kb-journey/suites/projects"
	quotassuites "github.com/kb-labs/kb-journey/suites/quotas"
	"github.com/kb-labs/kb-journey/suites/workflows"
)

var (
	version = "dev"
	commit  = "none"
	date    = "unknown"
)

func main() {
	clikitcommand.Exit(clikitcommand.Execute(newRootCommand(), os.Args[1:], os.Stdout, os.Stderr))
}

func executeForTest(args []string, stdout, stderr io.Writer) diag.ExitStatus {
	return clikitcommand.Execute(newRootCommand(), args, stdout, stderr)
}

func newRootCommand() *cobra.Command {
	root := &cobra.Command{
		Use:     "kb-journey",
		Short:   "Unified Go E2E and Journey runner for KB Labs",
		Version: fmt.Sprintf("%s (%s %s)", version, commit, date),
	}
	root.PersistentFlags().Bool("json", false, "emit machine-readable output")
	root.PersistentFlags().Bool("agent", false, "emit compact agent-readable output")
	root.AddCommand(
		newRunCommand(),
		newSnapshotCommand(),
		newListCommand(),
		newListShardsCommand(),
		newListSuitesCommand(),
		newValidateCommand(),
		newAuditCommand(),
		newVerifyEvidenceCommand(),
		newScorecardCommand(),
		newSummarizeFailuresCommand(),
	)
	return root
}

type builtinSuiteConfig struct {
	InstallRoot   string
	WorkspaceRoot string
	ProjectDir    string
	ProjectID     string
	BaseURL       string
	CLIBin        string
	KBCreateBin   string
	Env           map[string]string
	MCPSecured    *mcp.Config
}

func resolveBuiltinSuiteConfig(installRoot, workspaceRoot, baseURL, managedBaseURL string, managed *host.ManagedHost, hostEnv map[string]string) builtinSuiteConfig {
	effectiveBase := strings.TrimSpace(baseURL)
	if effectiveBase == "" {
		effectiveBase = strings.TrimSpace(managedBaseURL)
	}
	cliBin := lookupSuiteEnv(hostEnv, "KB_JOURNEY_CLI_PATH")
	if cliBin == "" && managed != nil && strings.TrimSpace(managed.KBBin) != "" {
		if _, err := os.Stat(managed.KBBin); err == nil {
			cliBin = managed.KBBin
		}
	}
	projectDir := lookupSuiteEnv(hostEnv, "KB_JOURNEY_PROJECT_DIR")
	if projectDir == "" {
		projectDir = lookupSuiteEnv(hostEnv, "KB_PROJECT_ROOT")
	}
	if projectDir == "" {
		projectDir = strings.TrimSpace(workspaceRoot)
	}
	kbCreateBin := lookupSuiteEnv(hostEnv, "KB_CREATE_BIN")
	if kbCreateBin == "" {
		if managed != nil && managed.PlatformRoot != "" {
			cand := filepath.Join(managed.PlatformRoot, "bin", "kb-create")
			if _, err := os.Stat(cand); err == nil {
				kbCreateBin = cand
			}
		}
	}
	if kbCreateBin == "" {
		kbCreateBin = "kb-create"
	}
	return builtinSuiteConfig{
		InstallRoot:   strings.TrimSpace(installRoot),
		WorkspaceRoot: strings.TrimSpace(workspaceRoot),
		ProjectDir:    projectDir,
		ProjectID:     lookupSuiteEnv(hostEnv, "KB_PROJECT_ID"),
		BaseURL:       effectiveBase,
		CLIBin:        cliBin,
		KBCreateBin:   kbCreateBin,
		Env:           hostEnv,
	}
}

func provisionIsolatedSuiteProject(ctx context.Context, managed *host.ManagedHost, hostEnv map[string]string) (string, string, error) {
	return provisionIsolatedNamedProject(ctx, managed, hostEnv, "journey-project", true)
}

func provisionIsolatedNamedProject(ctx context.Context, managed *host.ManagedHost, hostEnv map[string]string, dirName string, seedWorkflows bool) (string, string, error) {
	if managed == nil || strings.TrimSpace(managed.WorkDir) == "" {
		return "", "", fmt.Errorf("managed host workDir is required to provision suite project")
	}
	projectDir := filepath.Join(managed.WorkDir, dirName)
	if err := os.MkdirAll(projectDir, 0o750); err != nil {
		return "", "", fmt.Errorf("create suite project dir: %w", err)
	}
	if err := os.WriteFile(filepath.Join(projectDir, "README.md"), []byte("# KB Journey Suite Project\n"), 0o600); err != nil {
		return "", "", fmt.Errorf("write suite project README: %w", err)
	}
	if seedWorkflows {
		if err := seedBasicProjectWorkflows(projectDir); err != nil {
			return "", "", fmt.Errorf("seed suite project workflows: %w", err)
		}
	}
	runGit := func(args ...string) error {
		cmd := exec.CommandContext(ctx, "git", args...)
		cmd.Dir = projectDir
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("git %s: %w (%s)", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	if err := runGit("init", "-b", "main"); err != nil {
		// Fallback for older git versions without -b.
		if err2 := runGit("init"); err2 != nil {
			return "", "", err2
		}
	}
	if err := runGit("config", "user.email", "journey@kb-labs.local"); err != nil {
		return "", "", err
	}
	if err := runGit("config", "user.name", "KB Journey"); err != nil {
		return "", "", err
	}
	if err := runGit("add", "-A"); err != nil {
		return "", "", err
	}
	if err := runGit("commit", "-m", "chore: init journey suite project"); err != nil {
		return "", "", err
	}

	cliBin := strings.TrimSpace(managed.KBBin)
	if cliBin == "" {
		cliBin = "kb"
	}
	regCmd := exec.CommandContext(ctx, cliBin, "project", "add", projectDir, "--json")
	regCmd.Dir = projectDir
	merged := os.Environ()
	for k, v := range hostEnv {
		merged = append(merged, k+"="+v)
	}
	regCmd.Env = merged
	var stdout, stderr bytes.Buffer
	regCmd.Stdout = &stdout
	regCmd.Stderr = &stderr
	if err := regCmd.Run(); err != nil {
		return "", "", fmt.Errorf("kb project add %s failed: %w (stdout=%s stderr=%s)",
			projectDir, err, strings.TrimSpace(stdout.String()), strings.TrimSpace(stderr.String()))
	}
	projectID := extractProjectIDFromJSON(stdout.String())
	if projectID == "" {
		return "", "", fmt.Errorf("kb project add returned no projectId: %s", strings.TrimSpace(stdout.String()))
	}
	return projectDir, projectID, nil
}

func seedBasicProjectWorkflows(projectDir string) error {
	wfDir := filepath.Join(projectDir, ".kb", "workflows")
	if err := os.MkdirAll(wfDir, 0o750); err != nil {
		return err
	}
	fixtures := map[string]string{
		"hello.yml": `name: hello
version: 1.0.0
on:
  manual: true
jobs:
  greet:
    runsOn: local
    steps:
      - name: Say hello
        id: greet
        uses: builtin:shell
        with:
          command: "echo hello-workflow"
`,
		"journey-hello.yml": `name: journey-hello
version: 1.0.0
on:
  manual: true
jobs:
  greet:
    runsOn: local
    steps:
      - name: Say journey hello
        id: greet
        uses: builtin:shell
        with:
          command: "echo hello"
`,
		"journey-fails.yml": `name: journey-fails
version: 1.0.0
on:
  manual: true
jobs:
  fail:
    runsOn: local
    steps:
      - name: Deliberate failure
        id: deliberate-failure
        uses: builtin:shell
        with:
          command: "echo journey-failure-diagnostic >&2; exit 23"
`,
		"journey-command-fails.yml": `name: journey-command-fails
version: 1.0.0
on:
  manual: true
jobs:
  fail:
    runsOn: local
    steps:
      - name: Command failure
        id: command-failure
        uses: 'command:journey workflow fail'
`,
		"journey-signal-fails.yml": `name: journey-signal-fails
version: 1.0.0
on:
  manual: true
jobs:
  fail:
    runsOn: local
    steps:
      - name: Signal termination
        id: signal-termination
        uses: builtin:shell
        with:
          command: "kill -KILL $$"
`,
		"e2e-hello.yml": `name: e2e-hello
version: 1.0.0
on:
  manual: true
jobs:
  greet:
    runsOn: local
    steps:
      - name: Say e2e hello
        id: greet
        uses: builtin:shell
        with:
          command: "echo e2e-hello-ok"
`,
		"journey-controls.yml": `name: journey-controls
version: 1.0.0
on:
  manual: true
jobs:
  controls:
    runsOn: local
    steps:
      - name: First step
        id: step-1
        uses: builtin:shell
        with:
          command: "mkdir -p .kb && touch .kb/workflow-control-first && i=0; while [ ! -f .kb/workflow-control-gate ] && [ $i -lt 120 ]; do sleep 0.25; i=$((i+1)); done"
      - name: Wait approval
        id: approve
        uses: builtin:approval
        with:
          message: "Approve journey control resume"
      - name: Final step
        id: step-2
        uses: builtin:shell
        with:
          command: "mkdir -p .kb && touch .kb/workflow-control-finish && echo step-2-done"
`,
		"journey-control-failure.yml": `name: journey-control-failure
version: 1.0.0
on:
  manual: true
jobs:
  fail:
    runsOn: local
    steps:
      - name: Fail safely for retry
        id: fail
        uses: builtin:shell
        with:
          command: "echo control-retry-failure >&2; exit 1"
`,
		"journey-cron.yml": `name: journey-cron
version: 1.0.0
on:
  manual: true
  schedule:
    - cron: "0 0 * * *"
      enabled: false
jobs:
  tick:
    runsOn: local
    steps:
      - name: Cron tick
        id: tick
        uses: builtin:shell
        with:
          command: "echo journey-cron-tick"
`,
		"journey-cron-target.yml": `name: journey-cron-target
version: 1.0.0
on:
  manual: true
jobs:
  run:
    runsOn: local
    steps:
      - name: Emit cron marker
        id: emit
        uses: builtin:shell
        with:
          command: "echo journey-cron-ok"
`,
		"audit-smoke-wf.yml": `name: audit-smoke-wf
version: 1.0.0
on:
  manual: true
jobs:
  audit:
    runsOn: local
    steps:
      - name: Audit smoke step
        id: smoke
        uses: builtin:shell
        with:
          command: "echo audit-smoke-ok"
`,
	}
	for filename, content := range fixtures {
		target := filepath.Join(wfDir, filename)
		if _, err := os.Stat(target); err == nil {
			continue
		}
		if err := os.WriteFile(target, []byte(content), 0o600); err != nil {
			return err
		}
	}
	cronsDir := filepath.Join(projectDir, ".kb", "crons")
	if err := os.MkdirAll(cronsDir, 0o750); err != nil {
		return err
	}
	cronTarget := filepath.Join(cronsDir, "journey-cron.yml")
	if _, err := os.Stat(cronTarget); os.IsNotExist(err) {
		cronYAML := "schedule: '0 0 * * *'\nworkflow: journey-cron-target\nenabled: false\n"
		if err := os.WriteFile(cronTarget, []byte(cronYAML), 0o600); err != nil {
			return err
		}
	}
	return nil
}

func generateEphemeralPassword() (string, error) {
	buf := make([]byte, 18)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return "Kb!" + hex.EncodeToString(buf), nil
}

func enableSecuredHostConfig(platformRoot string, adminEmails ...string) error {
	adminEmail := "admin@kb-labs.local"
	if len(adminEmails) > 0 && strings.TrimSpace(adminEmails[0]) != "" {
		adminEmail = strings.TrimSpace(adminEmails[0])
	}
	installRoot := platformRoot
	if filepath.Base(platformRoot) == "current" {
		installRoot = filepath.Dir(platformRoot)
	}
	targets := []string{
		filepath.Join(installRoot, "state", "kb.config.json"),
		filepath.Join(installRoot, "current", ".kb", "kb.config.local.jsonc"),
	}
	written := 0
	for _, cfgPath := range targets {
		if strings.HasSuffix(cfgPath, ".jsonc") {
			if err := os.MkdirAll(filepath.Dir(cfgPath), 0o750); err != nil {
				continue
			}
		}
		var doc map[string]any
		if raw, err := os.ReadFile(cfgPath); err == nil {
			_ = json.Unmarshal(raw, &doc)
		}
		if doc == nil {
			doc = make(map[string]any)
		}
		hostCfg, _ := doc["host"].(map[string]any)
		if hostCfg == nil {
			hostCfg = make(map[string]any)
		}
		hostCfg["auth"] = "on"
		doc["host"] = hostCfg

		gwCfg, _ := doc["gateway"].(map[string]any)
		if gwCfg == nil {
			gwCfg = make(map[string]any)
		}
		accessCfg, _ := gwCfg["access"].(map[string]any)
		if accessCfg == nil {
			accessCfg = make(map[string]any)
		}
		accessCfg["mode"] = "secured"
		gwCfg["access"] = accessCfg

		authCfg, _ := gwCfg["auth"].(map[string]any)
		if authCfg == nil {
			authCfg = make(map[string]any)
		}
		authCfg["enabled"] = true
		bootCfg, _ := authCfg["bootstrap"].(map[string]any)
		if bootCfg == nil {
			bootCfg = make(map[string]any)
		}
		if len(adminEmails) > 0 && strings.TrimSpace(adminEmails[0]) != "" {
			bootCfg["adminEmail"] = adminEmail
		} else if _, hasEmail := bootCfg["adminEmail"]; !hasEmail {
			bootCfg["adminEmail"] = adminEmail
		}
		authCfg["bootstrap"] = bootCfg
		gwCfg["auth"] = authCfg
		doc["gateway"] = gwCfg

		encoded, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			return err
		}
		encoded = append(encoded, '\n')
		if err := os.MkdirAll(filepath.Dir(cfgPath), 0o750); err != nil {
			return fmt.Errorf("mkdir %s: %w", filepath.Dir(cfgPath), err)
		}
		if err := os.WriteFile(cfgPath, encoded, 0o600); err != nil {
			return fmt.Errorf("write %s: %w", cfgPath, err)
		}
		written++
	}
	if written == 0 {
		return fmt.Errorf("failed to write secured host config under %s", platformRoot)
	}
	return nil
}

func specReferencesEnv(sp *spec.JourneySpec, steps map[string]*spec.CompositeStepSpec, envName string) bool {
	if sp == nil || strings.TrimSpace(envName) == "" {
		return false
	}
	needle := "env." + envName
	if raw, err := json.Marshal(sp); err == nil && strings.Contains(string(raw), needle) {
		return true
	}
	if steps != nil {
		if raw, err := json.Marshal(steps); err == nil && strings.Contains(string(raw), needle) {
			return true
		}
	}
	return false
}

func specContainsToken(sp *spec.JourneySpec, token string) bool {
	if sp == nil || strings.TrimSpace(token) == "" {
		return false
	}
	raw, err := json.Marshal(sp)
	return err == nil && strings.Contains(string(raw), token)
}

func extractRunIDFromCLIOutput(raw string) string {
	var doc map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &doc); err != nil {
		return ""
	}
	if data, ok := doc["data"].(map[string]any); ok {
		for _, k := range []string{"runId", "id"} {
			if s, ok := data[k].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	for _, k := range []string{"runId", "id"} {
		if s, ok := doc[k].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func runManagedCLI(ctx context.Context, managed *host.ManagedHost, env map[string]string, cwd string, args ...string) (string, error) {
	cliBin := strings.TrimSpace(managed.KBBin)
	if cliBin == "" {
		cliBin = "kb"
	}
	cmd := exec.CommandContext(ctx, cliBin, args...)
	if cwd != "" {
		cmd.Dir = cwd
	}
	merged := os.Environ()
	for k, v := range env {
		merged = append(merged, k+"="+v)
	}
	cmd.Env = merged
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err != nil {
		return stdout.String(), fmt.Errorf("kb %s failed: %w (stdout=%s stderr=%s)",
			strings.Join(args, " "), err, strings.TrimSpace(stdout.String()), strings.TrimSpace(stderr.String()))
	}
	return stdout.String(), nil
}

func configureSnapshotLLMBaseURL(platformRoot, llmBaseURL string) error {
	installRoot := platformRoot
	if filepath.Base(platformRoot) == "current" {
		installRoot = filepath.Dir(platformRoot)
	}
	v1URL := strings.TrimRight(llmBaseURL, "/") + "/v1"
	targets := []string{
		filepath.Join(installRoot, "state", "kb.config.json"),
		filepath.Join(installRoot, "current", ".kb", "kb.config.local.jsonc"),
	}
	written := 0
	for _, cfgPath := range targets {
		var doc map[string]any
		if raw, err := os.ReadFile(cfgPath); err == nil {
			_ = json.Unmarshal(raw, &doc)
		}
		if doc == nil {
			doc = make(map[string]any)
		}
		plat, _ := doc["platform"].(map[string]any)
		if plat == nil {
			plat = make(map[string]any)
		}
		opts, _ := plat["adapterOptions"].(map[string]any)
		if opts == nil {
			opts = make(map[string]any)
		}
		llm, _ := opts["llm"].(map[string]any)
		if llm == nil {
			llm = make(map[string]any)
		}
		llm["baseURL"] = v1URL
		opts["llm"] = llm

		embeddings, _ := opts["embeddings"].(map[string]any)
		if embeddings == nil {
			embeddings = make(map[string]any)
		}
		embeddings["baseURL"] = v1URL
		opts["embeddings"] = embeddings

		plat["adapterOptions"] = opts
		doc["platform"] = plat
		encoded, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			return err
		}
		encoded = append(encoded, '\n')
		if err := os.MkdirAll(filepath.Dir(cfgPath), 0o750); err != nil {
			return fmt.Errorf("mkdir %s: %w", filepath.Dir(cfgPath), err)
		}
		if err := os.WriteFile(cfgPath, encoded, 0o600); err != nil {
			return fmt.Errorf("write %s: %w", cfgPath, err)
		}
		written++
	}
	if written == 0 {
		return fmt.Errorf("no config target written under %s", installRoot)
	}
	return nil
}

func lookupSuiteEnv(env map[string]string, key string) string {
	if env != nil {
		if v := strings.TrimSpace(env[key]); v != "" {
			return v
		}
	}
	return strings.TrimSpace(os.Getenv(key))
}

// builtinSuites returns the registered Journey suites available to CLI commands.
func builtinSuites(cfg builtinSuiteConfig) map[string]*cases.Suite {
	installRoot := cfg.InstallRoot
	smoke := cases.NewSuite("smoke")
	smoke.Flow("verify isolated host layout", []string{"PC-001.1"}).
		Capability("host").
		Provide("installRoot").
		Run(func(ctx *cases.Context) error {
			root := installRoot
			if root == "" {
				root = lookupSuiteEnv(cfg.Env, "KB_PLATFORM_ROOT")
			}
			if root == "" {
				return fmt.Errorf("install root is not set (pass --install-root or set KB_PLATFORM_ROOT)")
			}
			sess, err := host.NewSession(host.Config{InstallRoot: root})
			if err != nil {
				return err
			}
			ctx.Provide("installRoot", sess.Layout().InstallRoot())
			return nil
		})
	workflowsSuite := workflows.NewWorkflowCLISuite(workflows.Config{
		CLIBin:       cfg.CLIBin,
		KBCreateBin:  cfg.KBCreateBin,
		PlatformRoot: installRoot,
		ProjectDir:   cfg.ProjectDir,
		Env:          cfg.Env,
	})
	mcpSuite := mcp.NewProjectMCPSuite(mcp.Config{
		BaseURL:      cfg.BaseURL,
		ProjectID:    cfg.ProjectID,
		ProjectDir:   cfg.ProjectDir,
		PlatformRoot: installRoot,
		RepoRoot:     cfg.WorkspaceRoot,
		CLIBin:       cfg.CLIBin,
		Env:          cfg.Env,
		Secured:      cfg.MCPSecured,
	})
	projectsSuite := projects.NewIdentityAndScopeSuite(projects.Config{
		CLIBin:         cfg.CLIBin,
		PlatformRoot:   installRoot,
		ProjectDir:     cfg.ProjectDir,
		ValidProjectID: cfg.ProjectID,
		BaseURL:        cfg.BaseURL,
		RepoRoot:       cfg.WorkspaceRoot,
		Env:            cfg.Env,
	})
	installerCorepackSuite := installer.NewExploreCorepackSuite(installer.ExploreCorepackConfig{
		PlatformRoot: installRoot,
		RepoRoot:     cfg.WorkspaceRoot,
		Env:          cfg.Env,
	})
	p0CoreSuite := installer.NewP0CoreSuite(installer.P0CoreConfig{
		CLIBin:       cfg.CLIBin,
		PlatformRoot: installRoot,
		ProjectDir:   cfg.ProjectDir,
		BaseURL:      cfg.BaseURL,
		Env:          cfg.Env,
	})
	releaseBoundariesSuite := installer.NewReleaseBoundariesSuite()
	workflowsActivitySuite := workflows.NewWorkflowActivitySuite(workflows.Config{
		CLIBin:       cfg.CLIBin,
		KBCreateBin:  cfg.KBCreateBin,
		PlatformRoot: installRoot,
		ProjectDir:   cfg.ProjectDir,
		Env:          cfg.Env,
	})
	workflowsResilienceSuite := workflows.NewWorkflowResilienceSuite(workflows.Config{
		CLIBin:       cfg.CLIBin,
		KBCreateBin:  cfg.KBCreateBin,
		PlatformRoot: installRoot,
		ProjectDir:   cfg.ProjectDir,
		Env:          cfg.Env,
	})
	activitySuite := activity.NewActivitySuite(activity.Config{
		CLIBin:     cfg.CLIBin,
		BaseURL:    cfg.BaseURL,
		ProjectDir: cfg.ProjectDir,
		Env:        cfg.Env,
	})
	authCLISSOAndProxySuite := authsuites.NewAuthCLISSOAndProxySuite(authsuites.AuthCLISSOAndProxyConfig{
		RepoRoot:  cfg.WorkspaceRoot,
		CLIScript: cfg.CLIBin,
		Env:       cfg.Env,
	})
	authTxRecoveryAndStreamsSuite := authsuites.NewAuthTransactionsRecoveryAndStreamsSuite(authsuites.AuthTransactionsRecoveryAndStreamsConfig{
		RepoRoot:  cfg.WorkspaceRoot,
		CLIScript: cfg.CLIBin,
		Env:       cfg.Env,
	})
	quotasFinancialAndFaultSuite := quotassuites.NewFinancialAndFaultSuite(quotassuites.Config{
		CLIBin:      cfg.CLIBin,
		BaseURL:     cfg.BaseURL,
		InstallRoot: installRoot,
		ProjectDir:  cfg.ProjectDir,
		ProjectID:   cfg.ProjectID,
		Env:         cfg.Env,
	})
	quotasSecuredHierarchySuite := quotassuites.NewSecuredHierarchyAndSurfacesSuite(quotassuites.Config{
		CLIBin:      cfg.CLIBin,
		BaseURL:     cfg.BaseURL,
		InstallRoot: installRoot,
		ProjectDir:  cfg.ProjectDir,
		ProjectID:   cfg.ProjectID,
		Env:         cfg.Env,
	})

	return map[string]*cases.Suite{
		smoke.Name:                         smoke,
		workflowsSuite.Name:                workflowsSuite,
		workflowsActivitySuite.Name:        workflowsActivitySuite,
		workflowsResilienceSuite.Name:      workflowsResilienceSuite,
		activitySuite.Name:                 activitySuite,
		mcpSuite.Name:                      mcpSuite,
		projectsSuite.Name:                 projectsSuite,
		installerCorepackSuite.Name:        installerCorepackSuite,
		p0CoreSuite.Name:                   p0CoreSuite,
		releaseBoundariesSuite.Name:        releaseBoundariesSuite,
		authCLISSOAndProxySuite.Name:       authCLISSOAndProxySuite,
		authTxRecoveryAndStreamsSuite.Name: authTxRecoveryAndStreamsSuite,
		quotasFinancialAndFaultSuite.Name:  quotasFinancialAndFaultSuite,
		quotasSecuredHierarchySuite.Name:   quotasSecuredHierarchySuite,
	}
}

// PhaseTiming records structured wall-clock durations for each lifecycle phase
// of a kb-journey run command.
type PhaseTiming struct {
	ProvisionMs   int64  `json:"provisionMs"`
	BootMs        int64  `json:"bootMs"`
	ExecuteMs     int64  `json:"executeMs"`
	TeardownMs    int64  `json:"teardownMs"`
	TotalMs       int64  `json:"totalMs"`
	Mode          string `json:"mode,omitempty"`
	PlatformRoot  string `json:"platformRoot,omitempty"`
	ProvisionMode string `json:"provisionMode,omitempty"`
	Ports         []int  `json:"ports,omitempty"`
}

func writeTimingJSON(path string, timing PhaseTiming) error {
	data, err := json.MarshalIndent(timing, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal timing JSON: %w", err)
	}
	data = append(data, '\n')
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return fmt.Errorf("create timing output dir: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("create temp timing file: %w", err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func newRunCommand() *cobra.Command {
	var (
		suiteName          string
		specPath           string
		shardsFile         string
		shardName          string
		stepsDir           string
		specVars           []string
		workspaceRoot      string
		baseURL            string
		mode               string
		runID              string
		reportDir          string
		installRoot        string
		platformRoot       string
		provisionFrom      string
		timingOut          string
		candidateID        string
		configPath         string
		playwrightJSONPath string
		selectIDs          []string
		scenarioIDs        []string
		stopOnFailure      bool
		assertHostLogClean bool
		allowHostErrCodes  []string
		allowHostLogMsgs   []string
	)
	cmd := &cobra.Command{
		Use:   "run",
		Short: "Execute a Journey suite, declarative YAML spec, vertical shard, or convert a Playwright JSON report into kb.qa-case-run/v3",
		RunE: func(cmd *cobra.Command, _ []string) (retErr error) {
			totalStart := time.Now()
			timing := PhaseTiming{Mode: mode}
			var managed *host.ManagedHost
			defer func() {
				if managed != nil {
					teardownStart := time.Now()
					teardownCtx, cancel := context.WithTimeout(context.Background(), host.DefaultStopGrace+5*time.Second)
					_ = managed.Close(teardownCtx)
					cancel()
					timing.TeardownMs = time.Since(teardownStart).Milliseconds()
				}
				timing.TotalMs = time.Since(totalStart).Milliseconds()
				if strings.TrimSpace(timingOut) != "" {
					if err := writeTimingJSON(timingOut, timing); err != nil && retErr == nil {
						retErr = err
					}
				}
			}()

			if mode != "local" && mode != "secured" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Unsupported mode %q.", mode),
					diag.WithHint("Pass --mode local or --mode secured."))
			}
			if shardName != "" {
				if specPath != "" || playwrightJSONPath != "" {
					return diag.New("KB_RUNTIME_INPUT_INVALID", "Cannot combine --shard with --spec or --playwright-json.",
						diag.WithHint("Pass only one of --shard, --spec, or --playwright-json."))
				}
				if strings.TrimSpace(shardsFile) == "" {
					return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --shards-file when using --shard.",
						diag.WithHint("Pass --shards-file <path> pointing to shards.yaml."))
				}
			}
			if hasNonEmptyString(scenarioIDs) {
				if shardName != "" {
					return diag.New("KB_RUNTIME_INPUT_INVALID", "Cannot combine --scenario with --shard.",
						diag.WithHint("Pass --scenario only with --spec."))
				}
				if playwrightJSONPath != "" {
					return diag.New("KB_RUNTIME_INPUT_INVALID", "Cannot combine --scenario with --playwright-json.",
						diag.WithHint("Pass --scenario only with --spec."))
				}
				if specPath == "" {
					return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --spec when using --scenario.",
						diag.WithHint("Pass --spec <file> alongside --scenario <id>."))
				}
			}

			effectiveInstallRoot := strings.TrimSpace(installRoot)
			trimmedPlatformRoot := strings.TrimSpace(platformRoot)
			if effectiveInstallRoot != "" && trimmedPlatformRoot != "" && filepath.Clean(effectiveInstallRoot) != filepath.Clean(trimmedPlatformRoot) {
				return diag.New("KB_RUNTIME_INPUT_INVALID",
					fmt.Sprintf("Conflicting --install-root %q and --platform-root %q.", installRoot, platformRoot),
					diag.WithHint("Specify only one of --platform-root or --install-root, or pass the same path to both."))
			}
			if effectiveInstallRoot == "" {
				effectiveInstallRoot = trimmedPlatformRoot
			}
			timing.PlatformRoot = effectiveInstallRoot

			var hostEnv map[string]string
			effectiveBaseURL := strings.TrimSpace(baseURL)
			managedBaseURL := ""
			perSpecProvision := shardName != "" && strings.TrimSpace(provisionFrom) != ""
			var preloadedSpec *spec.JourneySpec
			var preloadedSteps map[string]*spec.CompositeStepSpec
			if specPath != "" && shardName == "" && playwrightJSONPath == "" {
				var err error
				preloadedSpec, preloadedSteps, err = spec.LoadAndValidateSpec(specPath, stepsDir)
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Journey spec validation failed.")
				}
				if _, err := spec.SelectScenarios(preloadedSpec.Scenarios, scenarioIDs); err != nil {
					return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
						diag.WithHint("Pass one or more scenario IDs declared in the spec's scenarios list."))
				}
			}
			if strings.TrimSpace(provisionFrom) != "" && !perSpecProvision {
				provisionStart := time.Now()
				dossierDir := ""
				if reportDir != "" {
					dossierDir = filepath.Join(reportDir, "host-dossier")
				}
				ctx := cmd.Context()
				if ctx == nil {
					ctx = context.Background()
				}
				provisionEnv := collectProvisionEnv()
				isQuotaGoSuite := specPath == "" && shardName == "" && playwrightJSONPath == "" &&
					(suiteName == "quotas-financial-and-fault" || suiteName == "quotas-secured-hierarchy-and-surfaces")
				isSecuredQuotaSuite := suiteName == "quotas-secured-hierarchy-and-surfaces" && mode == "secured"
				var quotaAdminPass string
				if isQuotaGoSuite {
					llmAPIKey := strings.TrimSpace(provisionEnv["OPENAI_API_KEY"])
					if llmAPIKey == "" {
						llmAPIKey = "kb-journey-quota-testservices-key"
						provisionEnv["OPENAI_API_KEY"] = llmAPIKey
					}
					tsFx, tsErr := host.StartTestServicesFixture(ctx, llmAPIKey)
					if tsErr != nil {
						return diag.Wrap(tsErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to start kb-testservices for suite %q.", suiteName), diag.WithCause(tsErr.Error()))
					}
					defer tsFx.Close()
					provisionEnv["KB_TESTSERVICES_LLM_URL"] = tsFx.LLMURL
					provisionEnv["KB_TESTSERVICES_S3_URL"] = tsFx.S3URL
					provisionEnv["KB_TESTSERVICES_TELEGRAM_URL"] = tsFx.TelegramURL
					if isSecuredQuotaSuite {
						provisionEnv["KB_MULTI_TENANT"] = "true"
						provisionEnv["GATEWAY_BOOTSTRAP_ADMIN_EMAIL"] = "admin@kb-labs.local"
						quotaAdminPass = strings.TrimSpace(provisionEnv["GATEWAY_BOOTSTRAP_ADMIN_PASSWORD"])
						if quotaAdminPass == "" {
							var pErr error
							quotaAdminPass, pErr = generateEphemeralPassword()
							if pErr != nil {
								return diag.Wrap(pErr, "KB_RUNTIME_UNEXPECTED", "Failed to generate bootstrap admin password for secured quota suite.")
							}
							provisionEnv["GATEWAY_BOOTSTRAP_ADMIN_PASSWORD"] = quotaAdminPass
						}
					}
				}
				allowCandidateNpmOnly := (preloadedSpec != nil && !specRequiresTrustedRegistry(preloadedSpec)) ||
					(preloadedSpec == nil && specPath == "" && shardName == "" && playwrightJSONPath == "" && builtinSuiteAllowsCandidateNpmOnly(suiteName))
				var err error
				managed, err = host.ProvisionManagedHost(ctx, host.ManagedHostConfig{
					SnapshotDir:           provisionFrom,
					PlatformRoot:          effectiveInstallRoot,
					DossierDir:            dossierDir,
					AllowCandidateNpmOnly: allowCandidateNpmOnly,
					Env:                   provisionEnv,
				})
				timing.ProvisionMs = time.Since(provisionStart).Milliseconds()
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Failed to provision managed host from snapshot.")
				}
				if isQuotaGoSuite {
					if cfgErr := configureSnapshotLLMBaseURL(managed.PlatformRoot, provisionEnv["KB_TESTSERVICES_LLM_URL"]); cfgErr != nil {
						return diag.Wrap(cfgErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to configure kb-testservices LLM baseURL for suite %q.", suiteName), diag.WithCause(cfgErr.Error()))
					}
					if isSecuredQuotaSuite {
						if secErr := enableSecuredHostConfig(managed.PlatformRoot, "admin@kb-labs.local"); secErr != nil {
							return diag.Wrap(secErr, "KB_RUNTIME_UNEXPECTED", "Failed to enable secured host config for quotas-secured-hierarchy-and-surfaces.", diag.WithCause(secErr.Error()))
						}
					}
				}
				effectiveInstallRoot = managed.PlatformRoot
				hostEnv = managed.EnvMap()
				if isQuotaGoSuite {
					for _, k := range []string{"KB_TESTSERVICES_LLM_URL", "KB_TESTSERVICES_S3_URL", "KB_TESTSERVICES_TELEGRAM_URL", "OPENAI_API_KEY"} {
						if v := strings.TrimSpace(provisionEnv[k]); v != "" {
							hostEnv[k] = v
						}
					}
					if isSecuredQuotaSuite {
						hostEnv["KB_MULTI_TENANT"] = "true"
						hostEnv["GATEWAY_BOOTSTRAP_ADMIN_EMAIL"] = "admin@kb-labs.local"
						hostEnv["GATEWAY_BOOTSTRAP_ADMIN_PASSWORD"] = quotaAdminPass
					}
				}
				timing.PlatformRoot = managed.PlatformRoot
				timing.ProvisionMode = managed.ProvisionMode
				timing.Ports = append([]int(nil), managed.Ports...)

				if effectiveBaseURL == "" {
					if managed.CanStart() {
						bootStart := time.Now()
						err = managed.Start(ctx)
						timing.BootMs = time.Since(bootStart).Milliseconds()
						if err != nil {
							return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Failed to boot managed host.")
						}
						effectiveBaseURL = managed.BaseURL
						managedBaseURL = managed.BaseURL
						hostEnv = managed.EnvMap()
						if isQuotaGoSuite {
							for _, k := range []string{"KB_TESTSERVICES_LLM_URL", "KB_TESTSERVICES_S3_URL", "KB_TESTSERVICES_TELEGRAM_URL", "OPENAI_API_KEY"} {
								if v := strings.TrimSpace(provisionEnv[k]); v != "" {
									hostEnv[k] = v
								}
							}
							if isSecuredQuotaSuite {
								hostEnv["KB_MULTI_TENANT"] = "true"
								hostEnv["GATEWAY_BOOTSTRAP_ADMIN_EMAIL"] = "admin@kb-labs.local"
								hostEnv["GATEWAY_BOOTSTRAP_ADMIN_PASSWORD"] = quotaAdminPass
							}
						}
					} else if preloadedSpec != nil && specRequiresLiveHost(preloadedSpec, preloadedSteps) {
						return diag.New("KB_RUNTIME_INPUT_INVALID",
							fmt.Sprintf("Spec %q requires a live host (http/mcp/auth), but snapshot %q has no startable host receipt and --base-url is empty.", preloadedSpec.Name, provisionFrom),
							diag.WithHint("Pass --base-url <url> or provision from a snapshot with an active kb-create/v2 host receipt."))
					}
				}
			}
			if trimmedReportDir := strings.TrimSpace(reportDir); trimmedReportDir != "" {
				absReportDir := trimmedReportDir
				if resolved, absErr := filepath.Abs(trimmedReportDir); absErr == nil {
					absReportDir = resolved
				}
				if hostEnv == nil {
					hostEnv = make(map[string]string, 1)
				}
				hostEnv["KB_JOURNEY_REPORT_DIR"] = absReportDir
			}

			execStart := time.Now()
			defer func() {
				timing.ExecuteMs = time.Since(execStart).Milliseconds()
			}()

			if shardName != "" {
				vars, err := parseSpecVars(specVars)
				if err != nil {
					return err
				}
				manifest, err := shards.Load(shardsFile)
				if err != nil {
					return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
						diag.WithHint("Check --shards-file syntax and spec assignments."))
				}
				specPaths, err := manifest.ResolveSpecs(shardName)
				if err != nil {
					return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
						diag.WithHint("Run `kb-journey list-shards` to see available shards."))
				}
				// Validate every spec in the shard before executing any.
				type loadedEntry struct {
					path  string
					spec  *spec.JourneySpec
					steps map[string]*spec.CompositeStepSpec
				}
				loaded := make([]loadedEntry, 0, len(specPaths))
				for _, p := range specPaths {
					sp, st, err := spec.LoadAndValidateSpec(p, stepsDir)
					if err != nil {
						return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Journey spec validation failed for shard %q.", shardName))
					}
					loaded = append(loaded, loadedEntry{path: p, spec: sp, steps: st})
				}

				type shardSpecResult struct {
					Spec   string `json:"spec"`
					Name   string `json:"name"`
					Passed bool   `json:"passed"`
					Error  string `json:"error,omitempty"`
				}
				results := make([]shardSpecResult, 0, len(loaded))
				passedCount := 0
				failedCount := 0
				for i, entry := range loaded {
					specReportDir := reportDir
					if reportDir != "" {
						specReportDir = filepath.Join(reportDir, fmt.Sprintf("%02d-%s", i+1, sanitizeShardSlug(entry.spec.Name)))
					}
					specRunID := runID
					if runID != "" && len(loaded) > 1 {
						specRunID = fmt.Sprintf("%s-%s", runID, sanitizeShardSlug(entry.spec.Name))
					}
					specOpts := specExecOptions{
						WorkspaceRoot:      workspaceRoot,
						BaseURL:            effectiveBaseURL,
						ManagedBaseURL:     managedBaseURL,
						InstallRoot:        effectiveInstallRoot,
						Env:                hostEnv,
						RunID:              specRunID,
						Mode:               mode,
						CandidateID:        candidateID,
						Selection:          selectIDs,
						ReportDir:          specReportDir,
						ConfigPath:         configPath,
						StopOnFailure:      stopOnFailure,
						AssertHostLogClean: assertHostLogClean,
						AllowedErrorCodes:  allowHostErrCodes,
						AllowedMessages:    allowHostLogMsgs,
					}
					var (
						res    *cases.RunResult
						runErr error
					)
					if perSpecProvision {
						specOpts.ErrOut = cmd.ErrOrStderr()
						res, runErr = runShardSpecIsolated(cmd.Context(), entry.spec, entry.steps, stepsDir, vars, specOpts, provisionFrom, &timing)
					} else {
						res, runErr = executeLoadedSpec(cmd.Context(), entry.spec, entry.steps, stepsDir, vars, specOpts)
					}
					sr := shardSpecResult{Spec: entry.path, Name: entry.spec.Name}
					switch {
					case runErr != nil:
						sr.Error = runErr.Error()
						failedCount++
					case !res.Passed:
						sr.Error = fmt.Sprintf("Journey spec %q failed.", entry.spec.Name)
						failedCount++
					default:
						sr.Passed = true
						passedCount++
					}
					results = append(results, sr)
					if !sr.Passed && stopOnFailure {
						break
					}
				}
				if failedCount > 0 {
					var details []string
					for _, sr := range results {
						if !sr.Passed {
							msg := strings.TrimSpace(sr.Error)
							if len(msg) > 500 {
								msg = msg[:500] + "..."
							}
							if msg != "" {
								msg = journeydiag.RedactText(msg, hostEnv)
								details = append(details, fmt.Sprintf("%s: %s", sr.Name, msg))
							} else {
								details = append(details, sr.Name)
							}
						}
					}
					if reportDir != "" {
						_ = os.MkdirAll(reportDir, 0o750)
						if raw, mErr := json.MarshalIndent(results, "", "  "); mErr == nil {
							_ = os.WriteFile(filepath.Join(reportDir, "shard-errors.json"), append(raw, '\n'), 0o600)
						}
					}
					errMsg := fmt.Sprintf("Journey shard %q failed (%d/%d specs passed, %d failed).", shardName, passedCount, len(results), failedCount)
					if len(details) > 0 {
						errMsg += " " + strings.Join(details, " | ")
					}
					return diag.New("KB_RUNTIME_UNEXPECTED", errMsg,
						diag.WithHint("Inspect the diagnostic bundles under <report-dir>/*/diag/."))
				}
				return result.Return(map[string]any{
					"shard":   shardName,
					"total":   len(results),
					"passed":  passedCount,
					"failed":  failedCount,
					"results": results,
				})
			}

			if specPath != "" {
				loadedSpec, loadedSteps := preloadedSpec, preloadedSteps
				if loadedSpec == nil {
					var err error
					loadedSpec, loadedSteps, err = spec.LoadAndValidateSpec(specPath, stepsDir)
					if err != nil {
						return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Journey spec validation failed.")
					}
				}
				vars, err := parseSpecVars(specVars)
				if err != nil {
					return err
				}
				res, err := executeLoadedSpec(cmd.Context(), loadedSpec, loadedSteps, stepsDir, vars, specExecOptions{
					WorkspaceRoot:      workspaceRoot,
					BaseURL:            effectiveBaseURL,
					ManagedBaseURL:     managedBaseURL,
					InstallRoot:        effectiveInstallRoot,
					Env:                hostEnv,
					RunID:              runID,
					Mode:               mode,
					CandidateID:        candidateID,
					Selection:          selectIDs,
					ScenarioIDs:        scenarioIDs,
					ReportDir:          reportDir,
					ConfigPath:         configPath,
					StopOnFailure:      stopOnFailure,
					AssertHostLogClean: assertHostLogClean,
					AllowedErrorCodes:  allowHostErrCodes,
					AllowedMessages:    allowHostLogMsgs,
				})
				if err != nil {
					return err
				}
				if !res.Passed {
					return diag.New("KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Journey spec %q failed.", loadedSpec.Name),
						diag.WithHint("Inspect the diagnostic bundle under <report-dir>/diag/."))
				}
				return result.Return(res.Report)
			}
			if playwrightJSONPath != "" {
				raw, err := os.ReadFile(playwrightJSONPath)
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Could not read Playwright JSON report.")
				}
				parsed, err := playwright.ParseReport(raw, playwright.ParseOptions{
					RunID:       runID,
					Mode:        mode,
					ReportDir:   reportDir,
					CandidateID: candidateID,
				})
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Could not parse Playwright JSON report.")
				}
				if reportDir != "" {
					outPath := filepath.Join(reportDir, "case-run.json")
					if err := cases.WriteCaseRunJSON(outPath, parsed.CaseRun, reportDir); err != nil {
						return err
					}
				}
				return result.Return(parsed.CaseRun)
			}

			var mcpSecuredCfg *mcp.Config
			if managed != nil && suiteName != "" && suiteName != "smoke" && managed.CanStart() {
				if hostEnv == nil {
					hostEnv = make(map[string]string)
				}
				if regURL := strings.TrimSpace(os.Getenv("KB_TEST_REGISTRY_URL")); regURL != "" && strings.TrimSpace(hostEnv["KB_TEST_REGISTRY_URL"]) == "" {
					hostEnv["KB_TEST_REGISTRY_URL"] = regURL
				}
				if managed.HostLogPath != "" && lookupSuiteEnv(hostEnv, "KB_HOST_STDOUT_LOG") == "" {
					hostEnv["KB_HOST_STDOUT_LOG"] = managed.HostLogPath
				}
				if lookupSuiteEnv(hostEnv, "KB_JOURNEY_PROJECT_DIR") == "" && lookupSuiteEnv(hostEnv, "KB_PROJECT_ROOT") == "" {
					projDir, projID, err := provisionIsolatedSuiteProject(cmd.Context(), managed, hostEnv)
					if err != nil {
						return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Failed to register isolated project for Go suite.")
					}
					hostEnv["KB_PROJECT_ROOT"] = projDir
					hostEnv["KB_JOURNEY_PROJECT_DIR"] = projDir
					hostEnv["KB_PROJECT_ID"] = projID
				}
				if lookupSuiteEnv(hostEnv, "KB_JOURNEY_PROJECT_B_DIR") == "" {
					if projBDir, projBID, projBErr := provisionIsolatedNamedProject(cmd.Context(), managed, hostEnv, "journey-project-b", true); projBErr == nil {
						hostEnv["KB_JOURNEY_PROJECT_B_DIR"] = projBDir
						hostEnv["KB_JOURNEY_PROJECT_B_ID"] = projBID
						hostEnv["KB_PROJECT_B_ID"] = projBID
					}
				}
				if suiteName == "quotas-secured-hierarchy-and-surfaces" && mode == "secured" && effectiveBaseURL != "" {
					adminPass := lookupSuiteEnv(hostEnv, "GATEWAY_BOOTSTRAP_ADMIN_PASSWORD")
					if adminPass == "" {
						return diag.New("KB_RUNTIME_UNEXPECTED", "Missing GATEWAY_BOOTSTRAP_ADMIN_PASSWORD for quotas-secured-hierarchy-and-surfaces.")
					}
					if kbHome := lookupSuiteEnv(hostEnv, "KB_HOME"); kbHome != "" {
						if authErr := host.AuthenticateCLISession(cmd.Context(), effectiveBaseURL, kbHome, "admin@kb-labs.local", adminPass); authErr != nil {
							return diag.Wrap(authErr, "KB_RUNTIME_UNEXPECTED", "Failed to authenticate admin CLI session for quotas-secured-hierarchy-and-surfaces.", diag.WithCause(authErr.Error()))
						}
					}
					actorPass, pErr := generateEphemeralPassword()
					if pErr != nil {
						return diag.Wrap(pErr, "KB_RUNTIME_UNEXPECTED", "Failed to generate actor password for quotas-secured-hierarchy-and-surfaces.")
					}
					actors, seedErr := host.SeedSecuredQuotaActors(
						cmd.Context(),
						effectiveBaseURL,
						"admin@kb-labs.local",
						adminPass,
						actorPass,
						lookupSuiteEnv(hostEnv, "KB_PROJECT_ID"),
						lookupSuiteEnv(hostEnv, "KB_PROJECT_B_ID"),
					)
					if seedErr != nil {
						return diag.Wrap(seedErr, "KB_RUNTIME_UNEXPECTED", "Failed to seed secured quota actors.", diag.WithCause(seedErr.Error()))
					}
					hostEnv["KB_JOURNEY_ADMIN_TOKEN"] = actors.AdminToken
					hostEnv["KB_JOURNEY_DEVELOPER_TOKEN"] = actors.DeveloperToken
					hostEnv["KB_JOURNEY_ORG_MEMBER_TOKEN"] = actors.OrgMemberToken
					hostEnv["KB_JOURNEY_VIEWER_TOKEN"] = actors.ViewerToken
					hostEnv["KB_JOURNEY_GUEST_TOKEN"] = actors.GuestToken
					hostEnv["KB_JOURNEY_PROJECT_ADMIN_TOKEN"] = actors.ProjectAdminToken
					hostEnv["KB_JOURNEY_VASYA_PAT_TOKEN"] = actors.VasyaPATToken
					hostEnv["KB_JOURNEY_APP_TOKEN"] = actors.AppToken
				}
				if suiteName == "workflows-cli" || suiteName == "workflows-activity" || suiteName == "workflows-resilience" {
					if pDir := lookupSuiteEnv(hostEnv, "KB_JOURNEY_PROJECT_DIR"); pDir != "" {
						if err := installJourneyWorkflowCommandFixture(cmd.Context(), managed, hostEnv, pDir); err != nil {
							return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Failed to install @kb-labs/journey-workflow-command fixture for workflow suite.")
						}
					}
				}
				if suiteName == "project-mcp" && mode == "local" && strings.TrimSpace(provisionFrom) != "" {
					secCfg, secCleanup, secErr := provisionSecuredMCPHost(cmd.Context(), provisionFrom, workspaceRoot)
					if secErr != nil {
						return diag.Wrap(secErr, "KB_RUNTIME_UNEXPECTED", "Failed to provision isolated secured host for project-mcp steps (S-045.7, S-199.5, S-337.4).")
					}
					defer secCleanup()
					mcpSecuredCfg = secCfg
				}
				if suiteName == "workflows-resilience" {
					if pDir := lookupSuiteEnv(hostEnv, "KB_JOURNEY_PROJECT_DIR"); pDir != "" {
						pID := lookupSuiteEnv(hostEnv, "KB_PROJECT_ID")
						if pID == "" {
							resolvedID, rErr := resolveRegisteredProjectID(cmd.Context(), managed, hostEnv, pDir)
							if rErr != nil {
								return diag.Wrap(rErr, "KB_RUNTIME_UNEXPECTED", "Failed to resolve registered project ID for workflows-resilience (S-198.20).", diag.WithCause(rErr.Error()))
							}
							pID = resolvedID
							hostEnv["KB_PROJECT_ID"] = pID
						}
						if err := seedLegacyQueuedWorkflowRun(cmd.Context(), managed, hostEnv, pDir, pID); err != nil {
							return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Failed to seed legacy-queued-run for workflows-resilience (S-198.20).", diag.WithCause(err.Error()))
						}
						if _, err := runManagedCLI(cmd.Context(), managed, hostEnv, pDir, "workflow", "run", "--workflow-id=journey-hello", "--json"); err != nil {
							return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Failed to seed workflow run for workflows-resilience.", diag.WithCause(err.Error()))
						}
					}
				}
				if suiteName == "activity" {
					if pDir := lookupSuiteEnv(hostEnv, "KB_JOURNEY_PROJECT_DIR"); pDir != "" {
						if err := buildAndLinkActivityFixture(cmd.Context(), managed, hostEnv, workspaceRoot, pDir); err != nil {
							return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Failed to link activity-publisher fixture.", diag.WithCause(err.Error()))
						}
					}
				}
				if suiteName == "installer-p0-core" && workspaceRoot != "" {
					cleanups, seedErr := seedInstallerFixtureFiles(workspaceRoot, managed.WorkDir, hostEnv, true)
					if seedErr != nil {
						return diag.Wrap(seedErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to seed installer fixture files for %s.", suiteName), diag.WithCause(seedErr.Error()))
					}
					for _, fn := range cleanups {
						defer fn()
					}
					if lookupSuiteEnv(hostEnv, "KB_JOURNEY_UPDATED_INDEX_PATH") == "" {
						candIdx := filepath.Join(workspaceRoot, "release-index.json")
						if _, statErr := os.Stat(candIdx); statErr == nil {
							hostEnv["KB_JOURNEY_UPDATED_INDEX_PATH"] = candIdx
						}
					}
				}
				if mode == "local" && effectiveBaseURL != "" && (suiteName == "activity" || suiteName == "project-mcp" || suiteName == "projects-identity-scope") {
					mcpTokenKey := strings.Join([]string{"KB", "MCP", "TOKEN"}, "_")
					if lookupSuiteEnv(hostEnv, mcpTokenKey) == "" || lookupSuiteEnv(hostEnv, "KB_JOURNEY_ADMIN_TOKEN") == "" {
						tok, tErr := mintLocalMCPToken(cmd.Context(), effectiveBaseURL, "journey-go-suite-"+suiteName)
						if tErr != nil {
							return diag.Wrap(tErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to mint local MCP token for %s.", suiteName), diag.WithCause(tErr.Error()))
						}
						if lookupSuiteEnv(hostEnv, mcpTokenKey) == "" {
							hostEnv[mcpTokenKey] = tok
						}
						if lookupSuiteEnv(hostEnv, "KB_JOURNEY_ADMIN_TOKEN") == "" {
							hostEnv["KB_JOURNEY_ADMIN_TOKEN"] = tok
						}
					}
				}
			}

			suiteCfg := resolveBuiltinSuiteConfig(effectiveInstallRoot, workspaceRoot, effectiveBaseURL, managedBaseURL, managed, hostEnv)
			suiteCfg.MCPSecured = mcpSecuredCfg
			suites := builtinSuites(suiteCfg)
			suite, ok := suites[suiteName]
			if !ok {
				return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Unknown suite %q.", suiteName),
					diag.WithHint("Run `kb-journey list` to see available suites."))
			}
			var hostStateDir string
			if effectiveInstallRoot != "" {
				if sess, err := host.NewSession(host.Config{InstallRoot: effectiveInstallRoot}); err == nil {
					hostStateDir = sess.State().Dir
				}
			}
			res, err := suite.Run(cmd.Context(), cases.RunConfig{
				RunID:         runID,
				Mode:          mode,
				CandidateID:   candidateID,
				Selection:     selectIDs,
				ReportDir:     reportDir,
				HostStateDir:  hostStateDir,
				ConfigPath:    configPath,
				StopOnFailure: stopOnFailure,
				Env:           hostEnv,
			})
			if err != nil {
				return err
			}
			if reportDir != "" {
				if err := cases.WriteCaseRunJSON(filepath.Join(reportDir, "case-run.json"), res.CaseRun, reportDir); err != nil {
					return err
				}
				if err := cases.WriteServiceJourneyJSON(filepath.Join(reportDir, "service-journey.json"), res.Report, reportDir); err != nil {
					return err
				}
			}
			if !res.Passed {
				return diag.New("KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Journey suite %q failed.", suiteName),
					diag.WithHint("Inspect the diagnostic bundle under <report-dir>/diag/."))
			}
			if assertHostLogClean && hostStateDir != "" {
				if err := journeydiag.AssertHostLogClean(filepath.Join(hostStateDir, "host.jsonl"), journeydiag.HostLogCheckOptions{
					LocalMode:         mode == "local",
					AllowedErrorCodes: allowHostErrCodes,
					AllowedMessages:   allowHostLogMsgs,
					Env:               hostEnv,
				}); err != nil {
					return diag.New("KB_RUNTIME_UNEXPECTED",
						fmt.Sprintf("Host log zero-error gate failed for suite %q: %s", suiteName, err.Error()),
						diag.WithHint("Fix the unexpected host error/dead-letter/local-auth entry, or allowlist intentional negative-path errors with --allow-host-error-code / --allow-host-log-message."))
				}
			}
			return result.Return(res.Report)
		},
	}
	cmd.Flags().StringVar(&suiteName, "suite", "smoke", "Suite name to execute")
	cmd.Flags().StringVar(&specPath, "spec", "", "Path to a declarative *.journey.yaml spec file to execute")
	cmd.Flags().StringVar(&shardsFile, "shards-file", "", "Path to a shards.yaml manifest for selecting a vertical shard")
	cmd.Flags().StringVar(&shardName, "shard", "", "Shard name from --shards-file to execute sequentially")
	cmd.Flags().StringVar(&stepsDir, "steps-dir", "", "Directory containing reusable composite *.step.yaml files")
	cmd.Flags().StringSliceVar(&specVars, "var", nil, "Runtime variable override for --spec (key=value)")
	cmd.Flags().StringVar(&workspaceRoot, "workspace-root", "", "Workspace root directory for fs/git/logs primitives (defaults to a temporary directory cleaned up on exit)")
	cmd.Flags().StringVar(&baseURL, "base-url", "", "Optional base URL for relative http/mcp primitive requests")
	cmd.Flags().StringVar(&mode, "mode", "local", "Execution mode (local|secured)")
	cmd.Flags().StringVar(&runID, "run-id", "", "Explicit run identifier")
	cmd.Flags().StringVar(&reportDir, "report-dir", "", "Output directory for reports, evidence, and diag bundles")
	cmd.Flags().StringVar(&installRoot, "install-root", "", "Isolated platform installation root")
	cmd.Flags().StringVar(&platformRoot, "platform-root", "", "Platform installation root (alias for --install-root, or destination root for --provision-from)")
	cmd.Flags().StringVar(&provisionFrom, "provision-from", "", "Base installed platform snapshot directory to CoW-clone into an isolated temp root before running")
	cmd.Flags().StringVar(&timingOut, "timing-out", "", "Optional path to write structured phase timing JSON (provisionMs, bootMs, executeMs, teardownMs, totalMs)")
	cmd.Flags().StringVar(&candidateID, "candidate-id", "", "Verified candidate identifier")
	cmd.Flags().StringVar(&configPath, "config", "", "Path to platform config to redact into evidence")
	cmd.Flags().StringVar(&playwrightJSONPath, "playwright-json", "", "Convert an existing Playwright JSON report instead of running a Go suite")
	cmd.Flags().StringSliceVar(&selectIDs, "select", nil, "Optional case/step IDs to run")
	cmd.Flags().StringSliceVar(&scenarioIDs, "scenario", nil, "Optional scenario IDs to execute when running --spec (comma-separated or repeated)")
	cmd.Flags().BoolVar(&stopOnFailure, "stop-on-failure", false, "Stop executing remaining steps after the first failure")
	cmd.Flags().BoolVar(&assertHostLogClean, "assert-host-log-clean", false, "Assert host.jsonl has no level>=50 errors, dead-lettered jobs, or (in local mode) KB_AUTH_REQUIRED entries after a passing run")
	cmd.Flags().StringSliceVar(&allowHostErrCodes, "allow-host-error-code", nil, "Optional error code(s) to exempt when --assert-host-log-clean is enabled (for negative-path tests)")
	cmd.Flags().StringSliceVar(&allowHostLogMsgs, "allow-host-log-message", nil, "Optional message substring(s) to exempt when --assert-host-log-clean is enabled (for negative-path tests)")
	return cmd
}

type specExecOptions struct {
	WorkspaceRoot      string
	AllowedRoots       []string
	BaseURL            string
	ErrOut             io.Writer
	ManagedBaseURL     string
	InstallRoot        string
	Env                map[string]string
	RunID              string
	Mode               string
	CandidateID        string
	Selection          []string
	ScenarioIDs        []string
	ReportDir          string
	ConfigPath         string
	StopOnFailure      bool
	AssertHostLogClean bool
	AllowedErrorCodes  []string
	AllowedMessages    []string
}

func hasNonEmptyString(values []string) bool {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return true
		}
	}
	return false
}

func parseSpecVars(entries []string) (map[string]any, error) {
	vars := make(map[string]any, len(entries))
	for _, entry := range entries {
		k, v, ok := strings.Cut(entry, "=")
		if !ok || strings.TrimSpace(k) == "" {
			return nil, diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Invalid --var entry %q.", entry),
				diag.WithHint("Pass --var key=value."))
		}
		vars[k] = v
	}
	return vars, nil
}

func specRequiresLiveHost(sp *spec.JourneySpec, steps map[string]*spec.CompositeStepSpec) bool {
	if sp == nil {
		return false
	}
	isLiveAction := func(action string) bool {
		switch strings.ToLower(strings.TrimSpace(action)) {
		case "http", "mcp", "auth":
			return true
		default:
			return false
		}
	}
	for _, sc := range sp.Scenarios {
		for _, st := range sc.Steps {
			act := st.Action()
			if isLiveAction(act) {
				return true
			}
			if act == "uses" && steps != nil {
				if comp := steps[st.Uses]; comp != nil {
					for _, inner := range comp.Steps {
						if isLiveAction(inner.Action()) {
							return true
						}
					}
				}
			}
		}
	}
	return false
}

func collectProvisionEnv() map[string]string {
	wanted := make(map[string]struct{}, 7)
	wanted["KB_TEST_REGISTRY_URL"] = struct{}{}
	wanted["KB_UPDATES_INDEX_URL"] = struct{}{}
	wanted["KB_DEPLOYMENT_MODE"] = struct{}{}
	wanted["KB_CANDIDATE_COMMIT_VERSION"] = struct{}{}
	wanted["KB_CANDIDATE_COMMIT_INTEGRITY"] = struct{}{}
	wanted["KB_JOURNEY_CORP_REGISTRY_URL"] = struct{}{}
	wanted["KB_JOURNEY_LLM_URL"] = struct{}{}
	var out map[string]string
	for key := range wanted {
		if val := strings.TrimSpace(os.Getenv(key)); val != "" {
			if out == nil {
				out = make(map[string]string)
			}
			out[key] = val
		}
	}
	return out
}

func existingNodeHarnessForSpec(specPath, workspaceRoot string) (harnessScript string, readySentinel string, ok bool) {
	if strings.TrimSpace(specPath) == "" || strings.TrimSpace(workspaceRoot) == "" {
		return "", "", false
	}
	norm := filepath.ToSlash(specPath)
	switch {
	case strings.HasSuffix(norm, "suites/auth/adapter-and-identity.journey.yaml"),
		strings.HasSuffix(norm, "suites/auth/delegated-iam-and-project-rbac.journey.yaml"),
		strings.HasSuffix(norm, "suites/auth/plugin-perimeter-and-capabilities.journey.yaml"):
		return filepath.Join(workspaceRoot, "tools", "kb-journey", "suites", "auth", "testdata", "yaml_live_harness.mjs"),
			filepath.Join(workspaceRoot, "services", "gateway", "app", "dist", "index.js"), true
	case strings.HasSuffix(norm, "suites/execution/distributed-nodes-and-logs.journey.yaml"):
		return filepath.Join(workspaceRoot, "tools", "kb-journey", "suites", "execution", "testdata", "yaml_live_execution_harness.mjs"),
			filepath.Join(workspaceRoot, "services", "host-agent", "app", "dist", "index.js"), true
	default:
		return "", "", false
	}
}

func runSpecWithNodeHarness(
	ctx context.Context,
	loadedSpec *spec.JourneySpec,
	loadedSteps map[string]*spec.CompositeStepSpec,
	stepsDir string,
	vars map[string]any,
	opts specExecOptions,
	harnessScript string,
) (*cases.RunResult, error) {
	hCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	hCmd := exec.CommandContext(hCtx, "node", harnessScript)
	stdout, err := hCmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	var hStderr bytes.Buffer
	hCmd.Stderr = &hStderr
	if err := hCmd.Start(); err != nil {
		return nil, fmt.Errorf("start node harness %s: %w", harnessScript, err)
	}
	defer func() {
		cancel()
		_ = hCmd.Wait()
	}()
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil {
		return nil, fmt.Errorf("read node harness readiness (%s): %w (stderr=%s)", harnessScript, err, strings.TrimSpace(hStderr.String()))
	}
	var info struct {
		Ready      bool              `json:"ready"`
		BaseURL    string            `json:"baseUrl"`
		ControlURL string            `json:"controlUrl"`
		Env        map[string]string `json:"env"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &info); err != nil || !info.Ready || info.BaseURL == "" {
		return nil, fmt.Errorf("invalid node harness readiness payload %q (stderr=%s)", strings.TrimSpace(line), strings.TrimSpace(hStderr.String()))
	}
	defer func() {
		if info.ControlURL != "" {
			req, _ := http.NewRequest(http.MethodPost, info.ControlURL+"/shutdown", nil)
			if req != nil {
				if resp, doErr := (&http.Client{Timeout: 3 * time.Second}).Do(req); doErr == nil {
					_ = resp.Body.Close()
				}
			}
		}
	}()

	env := make(map[string]string, len(opts.Env)+len(info.Env)+4)
	for k, v := range opts.Env {
		env[k] = v
	}
	for k, v := range info.Env {
		env[k] = v
	}
	if opts.ReportDir != "" {
		if absReportDir, absErr := filepath.Abs(opts.ReportDir); absErr == nil {
			env["KB_JOURNEY_REPORT_DIR"] = absReportDir
		}
	}
	opts.BaseURL = info.BaseURL
	opts.ManagedBaseURL = info.BaseURL
	opts.Mode = "secured"
	opts.Env = env
	return executeLoadedSpec(ctx, loadedSpec, loadedSteps, stepsDir, vars, opts)
}

func runShardSpecIsolated(
	ctx context.Context,
	loadedSpec *spec.JourneySpec,
	loadedSteps map[string]*spec.CompositeStepSpec,
	stepsDir string,
	vars map[string]any,
	opts specExecOptions,
	provisionFrom string,
	timing *PhaseTiming,
) (*cases.RunResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if harnessScript, readySentinel, hasHarness := existingNodeHarnessForSpec(loadedSpec.FilePath, opts.WorkspaceRoot); hasHarness {
		if _, statErr := os.Stat(readySentinel); statErr == nil {
			return runSpecWithNodeHarness(ctx, loadedSpec, loadedSteps, stepsDir, vars, opts, harnessScript)
		}
		return nil, diag.New("KB_RUNTIME_INPUT_INVALID",
			fmt.Sprintf("Spec %q requires its Node live control harness (%s), but prebuilt workspace artifact %s is absent on this runner.", loadedSpec.Name, harnessScript, readySentinel),
			diag.WithHint("Run this spec on a workspace-built runner via its Go harness test (e.g., TestLiveAuthYAMLSpecsExecuteAllScenarios / TestLiveExecutionYAMLSpecExecutesAllScenarios)."))
	}

	dossierDir := ""
	if opts.ReportDir != "" {
		dossierDir = filepath.Join(opts.ReportDir, "host-dossier")
	}
	provisionStart := time.Now()
	provisionEnv := collectProvisionEnv()
	if provisionEnv == nil {
		provisionEnv = make(map[string]string)
	}

	var llmFx *host.LLMFixture
	isAgentChatSpec := loadedSpec.Name == "studio-agent-chat-experience" || specContainsToken(loadedSpec, "agent-chats.spec.ts")
	llmEnvRefs := make(map[string]struct{}, 1)
	llmEnvRefs["KB_JOURNEY_LLM_URL"] = struct{}{}
	needsLLM := isAgentChatSpec
	for key := range llmEnvRefs {
		if specReferencesEnv(loadedSpec, loadedSteps, key) && strings.TrimSpace(provisionEnv[key]) == "" {
			needsLLM = true
		}
	}
	if needsLLM {
		var fxErr error
		llmFx, fxErr = host.StartLLMFixture(ctx)
		if fxErr != nil {
			return nil, diag.Wrap(fxErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to start loopback LLM fixture for spec %q.", loadedSpec.Name))
		}
		defer func() { _ = llmFx.Close() }()
		provisionEnv["KB_JOURNEY_LLM_URL"] = llmFx.URL
		if loadedSpec.Name != "foreign-repo-smoke" && strings.TrimSpace(provisionEnv["OPENAI_API_KEY"]) == "" {
			provisionEnv["OPENAI_API_KEY"] = "kb-journey-local-fixture-key"
		}
	}

	var securedPasswords map[string]string
	needsSecured := opts.Mode == "secured"
	if !needsSecured && specContainsToken(loadedSpec, "auth-login") {
		needsSecured = true
	}
	var ownerPass, memberPass, viewerPass, activatePass string
	if needsSecured {
		var err error
		ownerPass, err = generateEphemeralPassword()
		if err != nil {
			return nil, err
		}
		memberPass, err = generateEphemeralPassword()
		if err != nil {
			return nil, err
		}
		viewerPass, err = generateEphemeralPassword()
		if err != nil {
			return nil, err
		}
		activatePass, err = generateEphemeralPassword()
		if err != nil {
			return nil, err
		}
		securedPasswords = make(map[string]string, 23)
		securedPasswords["GATEWAY_BOOTSTRAP_ADMIN_EMAIL"] = "admin@kb-labs.local"
		securedPasswords["GATEWAY_BOOTSTRAP_ADMIN_PASSWORD"] = ownerPass
		securedPasswords["KB_SECURED_OWNER_EMAIL"] = "admin@kb-labs.local"
		securedPasswords["KB_SECURED_OWNER_PASSWORD"] = ownerPass
		securedPasswords["KB_STUDIO_ADMIN_EMAIL"] = "admin@kb-labs.local"
		securedPasswords["KB_STUDIO_ADMIN_PASSWORD"] = ownerPass
		securedPasswords["KB_JOURNEY_ADMIN_EMAIL"] = "admin@kb-labs.local"
		securedPasswords["KB_JOURNEY_ADMIN_PASSWORD"] = ownerPass
		securedPasswords["KB_JOURNEY_OWNER_PASSWORD"] = ownerPass
		securedPasswords["KB_AUDIT_ORG_ADMIN_PASSWORD"] = ownerPass
		securedPasswords["KB_JOURNEY_ORG_ADMIN_PASSWORD"] = ownerPass
		securedPasswords["KB_JOURNEY_PROJECT_ADMIN_PASSWORD"] = ownerPass
		securedPasswords["KB_JOURNEY_VASYA_PASSWORD"] = activatePass
		securedPasswords["KB_JOURNEY_USERS_READER_PASSWORD"] = ownerPass
		securedPasswords["KB_JOURNEY_TENANT_B_ADMIN_PASSWORD"] = ownerPass
		securedPasswords["KB_JOURNEY_SMOKE_READER_PASSWORD"] = activatePass
		securedPasswords["KB_JOURNEY_ACTIVATE_PASSWORD"] = activatePass
		securedPasswords["KB_SECURED_DEV_EMAIL"] = "member@kb-labs.local"
		securedPasswords["KB_SECURED_DEV_PASSWORD"] = memberPass
		securedPasswords["KB_JOURNEY_MEMBER_EMAIL"] = "member@kb-labs.local"
		securedPasswords["KB_JOURNEY_MEMBER_PASSWORD"] = memberPass
		securedPasswords["KB_JOURNEY_VIEWER_PASSWORD"] = viewerPass
		securedPasswords["KB_SECURED_MODE"] = "true"
		securedPasswords["KB_DEPLOYMENT_MODE"] = "secured"
		for k, v := range securedPasswords {
			provisionEnv[k] = v
		}
	}

	// Foundation release-boundary loopback fixtures (S-375 / S-377).
	extraFixtureEnv := make(map[string]string)
	envDefaults := make(map[string]string, 5)
	envDefaults["KB_CANDIDATE_ID"] = "cand-journey-local"
	envDefaults["KB_SOURCE_COMMIT"] = "0000000000000000000000000000000000000000"
	envDefaults["KB_SOURCE_RUN_ID"] = "run-journey-local"
	envDefaults["KB_RC_VERSION"] = "2.124.0-rc.1"
	envDefaults["KB_ROLLBACK_SNAPSHOT_ID"] = "snap-rollback-local"
	for k, defVal := range envDefaults {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			envDefaults[k] = v
		} else {
			envDefaults[k] = defVal
		}
	}
	candID := envDefaults["KB_CANDIDATE_ID"]
	srcCommit := envDefaults["KB_SOURCE_COMMIT"]
	srcRunID := envDefaults["KB_SOURCE_RUN_ID"]
	rcVersion := envDefaults["KB_RC_VERSION"]
	rollbackSnapID := envDefaults["KB_ROLLBACK_SNAPSHOT_ID"]
	releaseRefKeys := make(map[string]struct{}, 8)
	releaseRefKeys["KB_STAGE_URL"] = struct{}{}
	releaseRefKeys["KB_MISSING_DEFAULT_REGISTRY"] = struct{}{}
	releaseRefKeys["KB_TAMPERED_DEFAULT_REGISTRY"] = struct{}{}
	releaseRefKeys["KB_CANDIDATE_ID"] = struct{}{}
	releaseRefKeys["KB_SOURCE_RUN_ID"] = struct{}{}
	releaseRefKeys["KB_RC_VERSION"] = struct{}{}
	releaseRefKeys["KB_SOURCE_COMMIT"] = struct{}{}
	releaseRefKeys["KB_ROLLBACK_SNAPSHOT_ID"] = struct{}{}
	needsReleaseFixtures := false
	for k := range releaseRefKeys {
		if specReferencesEnv(loadedSpec, loadedSteps, k) {
			needsReleaseFixtures = true
			break
		}
	}
	if needsReleaseFixtures {
		extraFixtureEnv["KB_CANDIDATE_ID"] = candID
		extraFixtureEnv["KB_SOURCE_RUN_ID"] = srcRunID
		extraFixtureEnv["KB_RC_VERSION"] = rcVersion
		extraFixtureEnv["KB_SOURCE_COMMIT"] = srcCommit
		extraFixtureEnv["KB_ROLLBACK_SNAPSHOT_ID"] = rollbackSnapID
		upstreamReg := lookupSuiteEnv(provisionEnv, "KB_TEST_REGISTRY_URL")
		if upstreamReg == "" {
			upstreamReg = strings.TrimSpace(os.Getenv("KB_TEST_REGISTRY_URL"))
		}
		if missingFx, err := host.StartMissingRegistryFixture(upstreamReg); err == nil {
			defer func() { _ = missingFx.Close() }()
			extraFixtureEnv["KB_MISSING_DEFAULT_REGISTRY"] = missingFx.URL
		}
		if tamperedFx, err := host.StartTamperedRegistryFixture(upstreamReg); err == nil {
			defer func() { _ = tamperedFx.Close() }()
			extraFixtureEnv["KB_TAMPERED_DEFAULT_REGISTRY"] = tamperedFx.URL
		}
	}

	whCheck := make(map[string]struct{}, 1)
	whCheck["KB_JOURNEY_AUTOMATION_WEBHOOK_URL"] = struct{}{}
	for k := range whCheck {
		if specReferencesEnv(loadedSpec, loadedSteps, k) {
			if whFx, err := host.StartAutomationWebhookFixture(); err == nil {
				defer func() { _ = whFx.Close() }()
				extraFixtureEnv["KB_JOURNEY_AUTOMATION_WEBHOOK_URL"] = whFx.URL
				extraFixtureEnv["KB_JOURNEY_AUTOMATION_GRANT_ID"] = "grant-journey-auto"
			}
		}
	}

	specManaged, err := host.ProvisionManagedHost(ctx, host.ManagedHostConfig{
		SnapshotDir:           provisionFrom,
		DossierDir:            dossierDir,
		AllowCandidateNpmOnly: !specRequiresTrustedRegistry(loadedSpec),
		Env:                   provisionEnv,
	})
	timing.ProvisionMs += time.Since(provisionStart).Milliseconds()
	if err != nil {
		return nil, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to provision managed host for spec %q.", loadedSpec.Name))
	}
	defer func() {
		teardownStart := time.Now()
		teardownCtx, cancel := context.WithTimeout(context.Background(), host.DefaultStopGrace+5*time.Second)
		_ = specManaged.Close(teardownCtx)
		cancel()
		timing.TeardownMs += time.Since(teardownStart).Milliseconds()
	}()

	if needsSecured {
		if err := enableSecuredHostConfig(specManaged.PlatformRoot); err != nil {
			return nil, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to enable secured host config for spec %q.", loadedSpec.Name))
		}
	}
	if isAgentChatSpec && llmFx != nil {
		_ = configureSnapshotLLMBaseURL(specManaged.PlatformRoot, llmFx.URL)
		extraFixtureEnv["KB_TEST_LIVE_AGENT"] = "1"
	}

	if loadedSpec.Name == "installer-lifecycle-and-boundaries" || specReferencesEnv(loadedSpec, loadedSteps, "KB_CREATE_DOWNLOAD_BASE_URL") {
		if strings.TrimSpace(os.Getenv("KB_CREATE_DOWNLOAD_BASE_URL")) == "" {
			binDirs := make([]string, 0, 8)
			if binDir := strings.TrimSpace(os.Getenv("BIN_DIR")); binDir != "" {
				binDirs = append(binDirs, binDir)
			}
			if runnerTemp := strings.TrimSpace(os.Getenv("RUNNER_TEMP")); runnerTemp != "" {
				binDirs = append(binDirs,
					filepath.Join(runnerTemp, "kb-journey-bins"),
					filepath.Join(runnerTemp, "kb-journey-candidate-registry"),
				)
			}
			if kbCreatePath, lookErr := exec.LookPath("kb-create"); lookErr == nil && kbCreatePath != "" {
				binDirs = append(binDirs, filepath.Dir(kbCreatePath))
			}
			if opts.WorkspaceRoot != "" {
				binDirs = append(binDirs, filepath.Join(opts.WorkspaceRoot, "dist"))
			}
			if specManaged.PlatformRoot != "" {
				binDirs = append(binDirs,
					filepath.Join(specManaged.PlatformRoot, "current", ".kb", "v2", "bin"),
					filepath.Join(specManaged.PlatformRoot, "bin"),
				)
			}
			if binFx, bErr := host.StartStagedBinaryFixture(binDirs...); bErr == nil {
				defer func() { _ = binFx.Close() }()
				extraFixtureEnv["KB_CREATE_DOWNLOAD_BASE_URL"] = binFx.URL
			} else {
				return nil, diag.Wrap(bErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to start staged binary fixture for spec %q.", loadedSpec.Name), diag.WithCause(bErr.Error()))
			}
		}
	}

	timing.PlatformRoot = specManaged.PlatformRoot
	timing.ProvisionMode = specManaged.ProvisionMode
	timing.Ports = append([]int(nil), specManaged.Ports...)

	specEnv := specManaged.EnvMap()
	if specManaged.PlatformRoot != "" {
		if sess, sErr := host.NewSession(host.Config{InstallRoot: specManaged.PlatformRoot}); sErr == nil {
			specEnv["KB_HOST_LOG_PATH"] = filepath.Join(sess.State().Dir, "host.jsonl")
		}
	}
	if specManaged.HostLogPath != "" {
		specEnv["KB_HOST_STDOUT_LOG"] = specManaged.HostLogPath
	}
	for k, v := range securedPasswords {
		specEnv[k] = v
	}
	for k, v := range extraFixtureEnv {
		specEnv[k] = v
	}
	if llmFx != nil {
		specEnv["KB_JOURNEY_LLM_URL"] = llmFx.URL
		if loadedSpec.Name != "foreign-repo-smoke" && strings.TrimSpace(specEnv["OPENAI_API_KEY"]) == "" {
			specEnv["OPENAI_API_KEY"] = "kb-journey-local-fixture-key"
		}
	}
	specEnv["CI"] = "true"
	if opts.ReportDir != "" {
		absReportDir := opts.ReportDir
		if resolved, absErr := filepath.Abs(opts.ReportDir); absErr == nil {
			absReportDir = resolved
		}
		specEnv["KB_JOURNEY_REPORT_DIR"] = absReportDir
	}
	specBaseURL := opts.BaseURL
	specManagedBaseURL := ""
	if specBaseURL == "" {
		if specManaged.CanStart() {
			bootStart := time.Now()
			if err := specManaged.Start(ctx); err != nil {
				timing.BootMs += time.Since(bootStart).Milliseconds()
				return nil, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to boot managed host for spec %q.", loadedSpec.Name))
			}
			timing.BootMs += time.Since(bootStart).Milliseconds()
			specBaseURL = specManaged.BaseURL
			specManagedBaseURL = specManaged.BaseURL
			specEnv = specManaged.EnvMap()
			if specManaged.PlatformRoot != "" {
				if sess, sErr := host.NewSession(host.Config{InstallRoot: specManaged.PlatformRoot}); sErr == nil {
					specEnv["KB_HOST_LOG_PATH"] = filepath.Join(sess.State().Dir, "host.jsonl")
				}
			}
			if specManaged.HostLogPath != "" {
				specEnv["KB_HOST_STDOUT_LOG"] = specManaged.HostLogPath
			}
			for k, v := range securedPasswords {
				specEnv[k] = v
			}
			for k, v := range extraFixtureEnv {
				specEnv[k] = v
			}
			if llmFx != nil {
				specEnv["KB_JOURNEY_LLM_URL"] = llmFx.URL
				if loadedSpec.Name != "foreign-repo-smoke" && strings.TrimSpace(specEnv["OPENAI_API_KEY"]) == "" {
					specEnv["OPENAI_API_KEY"] = "kb-journey-local-fixture-key"
				}
			}
			specEnv["CI"] = "true"
			if opts.ReportDir != "" {
				absReportDir := opts.ReportDir
				if resolved, absErr := filepath.Abs(opts.ReportDir); absErr == nil {
					absReportDir = resolved
				}
				specEnv["KB_JOURNEY_REPORT_DIR"] = absReportDir
			}
		} else if specRequiresLiveHost(loadedSpec, loadedSteps) {
			return nil, diag.New("KB_RUNTIME_INPUT_INVALID",
				fmt.Sprintf("Spec %q requires a live host (http/mcp/auth), but snapshot %q has no startable host receipt and --base-url is empty.", loadedSpec.Name, provisionFrom),
				diag.WithHint("Pass --base-url <url> or provision from a snapshot with an active kb-create/v2 host receipt."))
		}
	}

	// Seed real secured Gateway users, invites, revoked invite, and PATs when running secured auth specs.
	if needsSecured && specBaseURL != "" {
		if kbHome := lookupSuiteEnv(specEnv, "KB_HOME"); kbHome != "" {
			if authErr := host.AuthenticateCLISession(ctx, specBaseURL, kbHome, "admin@kb-labs.local", ownerPass); authErr != nil {
				return nil, diag.Wrap(authErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to authenticate admin CLI session for spec %q.", loadedSpec.Name), diag.WithCause(authErr.Error()))
			}
		}
		seedRes, seedErr := host.SeedSecuredAuthFixtures(ctx, specBaseURL, "admin@kb-labs.local", ownerPass, memberPass, activatePass)
		if seedErr != nil {
			return nil, diag.Wrap(seedErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to seed secured auth fixtures for spec %q.", loadedSpec.Name), diag.WithCause(seedErr.Error()))
		}
		if seedRes.MemberUserID != "" {
			specEnv["KB_JOURNEY_MEMBER_USER_ID"] = seedRes.MemberUserID
		}
		if seedRes.InviteID != "" {
			specEnv["KB_JOURNEY_INVITE_ID"] = seedRes.InviteID
		}
		if seedRes.InviteToken != "" {
			specEnv["KB_JOURNEY_INVITE_TOKEN"] = seedRes.InviteToken
		}
		if seedRes.RevokedInviteToken != "" {
			specEnv["KB_JOURNEY_REVOKED_INVITE_TOKEN"] = seedRes.RevokedInviteToken
		}
		if seedRes.OwnerUserID != "" {
			specEnv["KB_JOURNEY_OWNER_USER_ID"] = seedRes.OwnerUserID
		}
		if seedRes.VasyaUserID != "" {
			specEnv["KB_JOURNEY_VASYA_USER_ID"] = seedRes.VasyaUserID
		}
		if seedRes.VasyaPATToken != "" {
			specEnv["KB_JOURNEY_VASYA_PAT_TOKEN"] = seedRes.VasyaPATToken
		}
		if specManaged.WorkDir != "" {
			memberKBHome := filepath.Join(specManaged.WorkDir, "member-kb-home")
			if mkErr := os.MkdirAll(memberKBHome, 0o750); mkErr == nil {
				if authErr := host.AuthenticateCLISession(ctx, specBaseURL, memberKBHome, "member@kb-labs.local", memberPass); authErr != nil {
					return nil, diag.Wrap(authErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to authenticate member CLI session for spec %q.", loadedSpec.Name), diag.WithCause(authErr.Error()))
				}
				specEnv["KB_JOURNEY_MEMBER_KB_HOME"] = memberKBHome
			}
		}
	}

	// Provision isolated tenant-b CoW ManagedHost when required by audit-and-actor-logs.
	tbCheck := make(map[string]struct{}, 1)
	tbCheck["KB_JOURNEY_TENANT_B_BASE_URL"] = struct{}{}
	for k := range tbCheck {
		if specReferencesEnv(loadedSpec, loadedSteps, k) {
			tbEnv := make(map[string]string, len(provisionEnv)+2)
			for pk, pv := range provisionEnv {
				tbEnv[pk] = pv
			}
			tbEnv["GATEWAY_BOOTSTRAP_ADMIN_EMAIL"] = "admin@tenant-b.local"
			tbEnv["GATEWAY_BOOTSTRAP_ADMIN_PASSWORD"] = ownerPass
			if tenantB, tbErr := host.ProvisionManagedHost(ctx, host.ManagedHostConfig{
				SnapshotDir:           provisionFrom,
				AllowCandidateNpmOnly: true,
				Env:                   tbEnv,
			}); tbErr == nil {
				defer func() {
					tc, cancel := context.WithTimeout(context.Background(), host.DefaultStopGrace+5*time.Second)
					_ = tenantB.Close(tc)
					cancel()
				}()
				if err := enableSecuredHostConfig(tenantB.PlatformRoot, "admin@tenant-b.local"); err == nil && tenantB.CanStart() {
					if startErr := tenantB.Start(ctx); startErr == nil {
						specEnv["KB_JOURNEY_TENANT_B_BASE_URL"] = tenantB.BaseURL
					}
				}
			}
		}
	}

	// Provision isolated workspace/project fixtures on demand when a spec expects them.
	if specManaged.WorkDir != "" {
		emptyHome := filepath.Join(specManaged.WorkDir, "empty-home")
		if mkErr := os.MkdirAll(emptyHome, 0o750); mkErr == nil {
			specEnv["KB_JOURNEY_EMPTY_HOME"] = emptyHome
		}
		cliHome := filepath.Join(specManaged.WorkDir, "cli-home")
		if mkErr := os.MkdirAll(cliHome, 0o750); mkErr == nil {
			specEnv["KB_JOURNEY_CLI_HOME"] = cliHome
		}
		siblingDir := filepath.Join(specManaged.WorkDir, "sibling-dir")
		if mkErr := os.MkdirAll(siblingDir, 0o750); mkErr == nil {
			specEnv["KB_SIBLING_DIR"] = siblingDir
		}
		specEnv["KB_SECONDARY_PLATFORM_ROOT"] = filepath.Join(specManaged.WorkDir, "secondary-platform")
		if secPorts, pErr := host.AllocatePorts(4); pErr == nil && len(secPorts) == 4 {
			specEnv["KB_SECONDARY_GATEWAY_URL"] = fmt.Sprintf("http://127.0.0.1:%d", secPorts[0])
			specEnv["KB_SECONDARY_CONFIG_GATEWAY_URL"] = fmt.Sprintf("http://127.0.0.1:%d", secPorts[1])
			specEnv["KB_SECONDARY_TAMPERED_GATEWAY_URL"] = fmt.Sprintf("http://127.0.0.1:%d", secPorts[2])
			specEnv["KB_SECONDARY_MISSING_DEFAULT_GATEWAY_URL"] = fmt.Sprintf("http://127.0.0.1:%d", secPorts[3])
		}
		activeVersionRoot := specManaged.PlatformRoot
		if cur, evalErr := filepath.EvalSymlinks(filepath.Join(specManaged.PlatformRoot, "current")); evalErr == nil {
			activeVersionRoot = cur
		}
		specEnv["KB_ACTIVE_VERSION_ROOT"] = activeVersionRoot
	}
	if specManaged.CanStart() {
		if existingProjDir := lookupSuiteEnv(specEnv, "KB_JOURNEY_PROJECT_DIR"); existingProjDir != "" {
			projAliases := make([]string, 0, 2)
			aliasSet := make(map[string]struct{}, 2)
			aliasSet["KB_JOURNEY_PROJECT_A_DIR"] = struct{}{}
			aliasSet["KB_JOURNEY_PROJECT_ALPHA_DIR"] = struct{}{}
			for k := range aliasSet {
				projAliases = append(projAliases, k)
			}
			for _, alias := range projAliases {
				if lookupSuiteEnv(specEnv, alias) == "" {
					specEnv[alias] = existingProjDir
				}
			}
		} else {
			projADir, projAID, projErr := provisionIsolatedNamedProject(ctx, specManaged, specEnv, "journey-project", true)
			if projErr != nil {
				return nil, diag.Wrap(projErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to provision isolated Project A for spec %q.", loadedSpec.Name), diag.WithCause(projErr.Error()))
			}
			specEnv["KB_PROJECT_ROOT"] = projADir
			specEnv["KB_JOURNEY_PROJECT_DIR"] = projADir
			specEnv["KB_JOURNEY_PROJECT_A_DIR"] = projADir
			specEnv["KB_JOURNEY_PROJECT_ALPHA_DIR"] = projADir
			specEnv["KB_PROJECT_ID"] = projAID
			specEnv["KB_JOURNEY_PROJECT_ID"] = projAID
			specEnv["KB_STUDIO_PROJECT_ID"] = projAID
			specEnv["KB_JOURNEY_PROJECT_ALPHA_CLI_ID"] = projAID
			specEnv["KB_STUDIO_PROJECT_NAME"] = filepath.Base(projADir)
			specEnv["KB_STUDIO_PROJECT_A_NAME"] = filepath.Base(projADir)

			// Run a real workflow in Project A when KB_JOURNEY_RUN_A_ID is referenced.
			runACheck := make(map[string]struct{}, 1)
			runACheck["KB_JOURNEY_RUN_A_ID"] = struct{}{}
			for k := range runACheck {
				if specReferencesEnv(loadedSpec, loadedSteps, k) {
					if out, rErr := runManagedCLI(ctx, specManaged, specEnv, projADir, "workflow", "run", "--workflow-id=journey-hello", "--json"); rErr == nil {
						if rid := extractRunIDFromCLIOutput(out); rid != "" {
							specEnv["KB_JOURNEY_RUN_A_ID"] = rid
						}
					} else {
						return nil, diag.Wrap(rErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to seed workflow run A for spec %q.", loadedSpec.Name), diag.WithCause(rErr.Error()))
					}
				}
			}

			// Install a real second candidate plugin in Project A when KB_JOURNEY_SECOND_PLUGIN_ID is referenced.
			secondPluginCheck := make(map[string]struct{}, 1)
			secondPluginCheck["KB_JOURNEY_SECOND_PLUGIN_ID"] = struct{}{}
			for k := range secondPluginCheck {
				if specReferencesEnv(loadedSpec, loadedSteps, k) {
					if _, iErr := runManagedCLI(ctx, specManaged, specEnv, projADir, "marketplace", "install", "@kb-labs/commit", "--scope", "project", "--json"); iErr == nil {
						specEnv["KB_JOURNEY_SECOND_PLUGIN_ID"] = "@kb-labs/commit"
					} else {
						return nil, diag.Wrap(iErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to seed second plugin for spec %q.", loadedSpec.Name), diag.WithCause(iErr.Error()))
					}
				}
			}

			// Studio live, unified CLI, audit, adapter, isolation, and foundation release-boundary
			// specs expect real plugins/fixtures installed at platform scope (explore.json omits them).
			switch loadedSpec.Name {
			case "marketplace-unified-cli":
				for _, pkg := range []string{"@kb-labs/agents", "@kb-labs/release"} {
					if _, iErr := runManagedCLI(ctx, specManaged, specEnv, specManaged.PlatformRoot, "marketplace", "install", pkg, "--scope", "platform", "--json"); iErr != nil {
						return nil, diag.Wrap(iErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to install %s for spec %q: %v", pkg, loadedSpec.Name, iErr), diag.WithCause(iErr.Error()))
					}
					if _, tErr := runManagedCLI(ctx, specManaged, specEnv, specManaged.PlatformRoot, "marketplace", "trust", "grant", pkg, "--scope", "platform", "--json"); tErr != nil {
						return nil, diag.Wrap(tErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to trust grant %s for spec %q: %v", pkg, loadedSpec.Name, tErr), diag.WithCause(tErr.Error()))
					}
				}
				for _, pkg := range []string{"@kb-labs/commit", "@kb-labs/workflow-studio"} {
					if _, tErr := runManagedCLI(ctx, specManaged, specEnv, specManaged.PlatformRoot, "marketplace", "trust", "grant", pkg, "--scope", "platform", "--json"); tErr != nil {
						return nil, diag.Wrap(tErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to trust grant %s for spec %q: %v", pkg, loadedSpec.Name, tErr), diag.WithCause(tErr.Error()))
					}
				}
				if err := installMarketplaceRegistryPlugin(ctx, specManaged, specEnv, opts.WorkspaceRoot); err != nil {
					return nil, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to install @kb-labs/marketplace-registry for spec %q (S-435.5): %v", loadedSpec.Name, err), diag.WithCause(err.Error()))
				}
			case "studio-admin-and-settings-local",
				"studio-visual-and-navigation",
				"marketplace-ux-and-adapters",
				"marketplace-trust-and-sources",
				"studio-release-train-and-parity",
				"studio-agent-chat-experience",
				"studio-agent-rethink-experience",
				"studio-responsive-i18n-and-plugins",
				"installer-lifecycle-and-boundaries":
				for _, pkg := range []string{"@kb-labs/agents", "@kb-labs/release"} {
					if _, iErr := runManagedCLI(ctx, specManaged, specEnv, specManaged.PlatformRoot, "marketplace", "install", pkg, "--scope", "platform", "--json"); iErr != nil {
						return nil, diag.Wrap(iErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to install %s for spec %q: %v", pkg, loadedSpec.Name, iErr), diag.WithCause(iErr.Error()))
					}
					if _, tErr := runManagedCLI(ctx, specManaged, specEnv, specManaged.PlatformRoot, "marketplace", "trust", "grant", pkg, "--scope", "platform", "--json"); tErr != nil {
						return nil, diag.Wrap(tErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to trust grant %s for spec %q: %v", pkg, loadedSpec.Name, tErr), diag.WithCause(tErr.Error()))
					}
				}
				for _, pkg := range []string{"@kb-labs/commit", "@kb-labs/workflow-studio"} {
					if _, tErr := runManagedCLI(ctx, specManaged, specEnv, specManaged.PlatformRoot, "marketplace", "trust", "grant", pkg, "--scope", "platform", "--json"); tErr != nil {
						return nil, diag.Wrap(tErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to trust grant %s for spec %q: %v", pkg, loadedSpec.Name, tErr), diag.WithCause(tErr.Error()))
					}
				}
			case "adapter-binding":
				if err := installAnalyticsEmitterFixture(ctx, specManaged, specEnv, opts.WorkspaceRoot); err != nil {
					return nil, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to install @kb-labs/e2e-analytics-emitter fixture for spec %q (S-017).", loadedSpec.Name))
				}
			case "project-plugin-isolation":
				if out, rErr := runManagedCLI(ctx, specManaged, specEnv, specManaged.PlatformRoot, "marketplace", "remove", "@kb-labs/commit", "--scope", "platform", "--json"); rErr != nil {
					lowerErr := strings.ToLower(rErr.Error() + " " + out)
					if !strings.Contains(lowerErr, "not found") && !strings.Contains(lowerErr, "not installed") && !strings.Contains(lowerErr, "no plugin") {
						return nil, diag.Wrap(rErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to remove platform-scoped @kb-labs/commit for spec %q (S-197.5, S-350.5): %v", loadedSpec.Name, rErr), diag.WithCause(rErr.Error()))
					}
				}
				if err := stageDeterministicLLMFixture(ctx, specManaged, opts.WorkspaceRoot); err != nil {
					return nil, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to build/stage @kb-labs/e2e-llm-deterministic fixture for spec %q (S-350).", loadedSpec.Name))
				}
			case "auth-audit-and-actor-logs":
				if err := installAuditDemoFixture(ctx, specManaged, specEnv, projADir); err != nil {
					return nil, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to install @acme/audit-demo fixture for spec %q (S-479.4..6): %v", loadedSpec.Name, err), diag.WithCause(err.Error()))
				}
				if vasyaUID := specEnv["KB_JOURNEY_VASYA_USER_ID"]; vasyaUID != "" && specBaseURL != "" {
					if gErr := host.GrantProjectPluginAccessRole(ctx, specBaseURL, "admin@kb-labs.local", ownerPass, projAID, vasyaUID, "audit-demo-access", "@acme/audit-demo"); gErr != nil {
						return nil, diag.Wrap(gErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to grant vasya @acme/audit-demo access role on %s: %v", projAID, gErr), diag.WithCause(gErr.Error()))
					}
				}
				if specBaseURL != "" {
					activeVersionRoot := specManaged.PlatformRoot
					if cur, evalErr := filepath.EvalSymlinks(filepath.Join(specManaged.PlatformRoot, "current")); evalErr == nil {
						activeVersionRoot = cur
					}
					stopAgent, agentErr := host.StartProjectHostAgent(ctx, specBaseURL, "admin@kb-labs.local", ownerPass, specManaged.PlatformRoot, activeVersionRoot, specManaged.WorkDir, projAID, projADir)
					if agentErr != nil {
						return nil, diag.Wrap(agentErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to start kb-host-agent for spec %q (S-479.4): %v", loadedSpec.Name, agentErr), diag.WithCause(agentErr.Error()))
					}
					defer stopAgent()
				}
			case "quotas-hub-and-spokes-secured":
				if needsSecured {
					if adminPass := lookupSuiteEnv(specEnv, "GATEWAY_BOOTSTRAP_ADMIN_PASSWORD"); adminPass != "" {
						cliBin := strings.TrimSpace(specManaged.KBBin)
						if cliBin == "" {
							cliBin = "kb"
						}
						loginCmd := exec.CommandContext(ctx, cliBin, "auth", "login", "--gateway-url", specBaseURL, "--email", "admin@kb-labs.local", "--password-stdin")
						loginCmd.Dir = projADir
						loginCmd.Stdin = strings.NewReader(adminPass + "\n")
						merged := os.Environ()
						for k, v := range specEnv {
							merged = append(merged, k+"="+v)
						}
						loginCmd.Env = merged
						if out, lErr := loginCmd.CombinedOutput(); lErr != nil {
							return nil, diag.Wrap(lErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed secured CLI login for spec %q: %s", loadedSpec.Name, strings.TrimSpace(string(out))), diag.WithCause(lErr.Error()))
						}
					}
				}
				for _, pkg := range []string{"@kb-labs/agents", "@kb-labs/release"} {
					if _, iErr := runManagedCLI(ctx, specManaged, specEnv, projADir, "marketplace", "install", pkg, "--scope", "project", "--json"); iErr != nil {
						return nil, diag.Wrap(iErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to seed %s for spec %q.", pkg, loadedSpec.Name), diag.WithCause(iErr.Error()))
					}
					if needsSecured {
						if _, tErr := runManagedCLI(ctx, specManaged, specEnv, projADir, "marketplace", "trust", "grant", pkg, "--scope", "project", "--project-id", projAID, "--json"); tErr != nil {
							return nil, diag.Wrap(tErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to trust grant %s for spec %q.", pkg, loadedSpec.Name), diag.WithCause(tErr.Error()))
						}
					}
				}
			}
		}

		// Install a real local failing plugin for diagnostics-and-observability (S-270.2 / S-270.3).
		// Use `marketplace install` (instead of `link --external`) so artifactSha256 is
		// recorded and pinned `trust grant` works in both local and secured modes.
		failPluginCheck := make(map[string]struct{}, 1)
		failPluginCheck["KB_JOURNEY_FAILING_PLUGIN_ID"] = struct{}{}
		for k := range failPluginCheck {
			if specReferencesEnv(loadedSpec, loadedSteps, k) {
				if failDir, failID, fErr := host.CreateLocalFailingPlugin(specManaged.WorkDir); fErr == nil {
					if _, lErr := runManagedCLI(ctx, specManaged, specEnv, specManaged.PlatformRoot, "marketplace", "install", failDir, "--scope", "platform", "--json"); lErr == nil {
						if _, tErr := runManagedCLI(ctx, specManaged, specEnv, specManaged.PlatformRoot, "marketplace", "trust", "grant", failID, "--scope", "platform", "--json"); tErr != nil {
							return nil, diag.Wrap(tErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to trust grant failing plugin %s for spec %q.", failID, loadedSpec.Name), diag.WithCause(tErr.Error()))
						}
						specEnv["KB_JOURNEY_FAILING_PLUGIN_ID"] = failID
					} else {
						return nil, diag.Wrap(lErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to install failing plugin %s for spec %q.", failID, loadedSpec.Name), diag.WithCause(lErr.Error()))
					}
				}
			}
		}

		projBRefs := make(map[string]struct{}, 3)
		projBRefs["KB_STUDIO_PROJECT_B_ID"] = struct{}{}
		projBRefs["KB_JOURNEY_PROJECT_B_DIR"] = struct{}{}
		projBRefs["KB_JOURNEY_PROJECT_BETA_DIR"] = struct{}{}
		needsProjectB := specContainsToken(loadedSpec, ".spec.ts")
		for key := range projBRefs {
			if specReferencesEnv(loadedSpec, loadedSteps, key) {
				needsProjectB = true
				break
			}
		}
		if needsProjectB {
			if projBDir, projBID, projBErr := provisionIsolatedNamedProject(ctx, specManaged, specEnv, "journey-project-b", true); projBErr == nil {
				specEnv["KB_JOURNEY_PROJECT_B_DIR"] = projBDir
				specEnv["KB_JOURNEY_PROJECT_BETA_DIR"] = projBDir
				specEnv["KB_STUDIO_PROJECT_B_ID"] = projBID
				specEnv["KB_STUDIO_PROJECT_B_NAME"] = filepath.Base(projBDir)
				if loadedSpec.Name == "auth-audit-and-actor-logs" && specBaseURL != "" {
					if visErr := host.SetProjectVisibility(ctx, specBaseURL, "admin@kb-labs.local", ownerPass, projBID, "private"); visErr != nil {
						return nil, diag.Wrap(visErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to mark project-beta %s private for spec %q (S-479.4): %v", projBID, loadedSpec.Name, visErr), diag.WithCause(visErr.Error()))
					}
				}

				runBCheck := make(map[string]struct{}, 1)
				runBCheck["KB_JOURNEY_RUN_B_ID"] = struct{}{}
				for k := range runBCheck {
					if specReferencesEnv(loadedSpec, loadedSteps, k) {
						if out, rErr := runManagedCLI(ctx, specManaged, specEnv, projBDir, "workflow", "run", "--workflow-id=journey-hello", "--json"); rErr == nil {
							if rid := extractRunIDFromCLIOutput(out); rid != "" {
								specEnv["KB_JOURNEY_RUN_B_ID"] = rid
							}
						}
					}
				}
			}
		}
		unregRefs := make(map[string]struct{}, 1)
		unregRefs["KB_JOURNEY_UNREGISTERED_DIR"] = struct{}{}
		needsUnreg := false
		for key := range unregRefs {
			if specReferencesEnv(loadedSpec, loadedSteps, key) {
				needsUnreg = true
			}
		}
		if needsUnreg {
			unregDir := filepath.Join(specManaged.WorkDir, "unregistered-project")
			if mkErr := os.MkdirAll(unregDir, 0o750); mkErr == nil {
				_ = os.WriteFile(filepath.Join(unregDir, "README.md"), []byte("# Unregistered\n"), 0o600)
				gitCmd := exec.CommandContext(ctx, "git", "init")
				gitCmd.Dir = unregDir
				_ = gitCmd.Run()
				specEnv["KB_JOURNEY_UNREGISTERED_DIR"] = unregDir
			}
		}
	}

	if loadedSpec.Name == "installer-lifecycle-and-boundaries" && opts.WorkspaceRoot != "" {
		cleanups, seedErr := seedInstallerFixtureFiles(opts.WorkspaceRoot, specManaged.WorkDir, specEnv, !specRequiresTrustedRegistry(loadedSpec))
		if seedErr != nil {
			return nil, diag.Wrap(seedErr, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to seed installer fixture files for spec %q.", loadedSpec.Name), diag.WithCause(seedErr.Error()))
		}
		for _, fn := range cleanups {
			defer fn()
		}
	}

	if needsSecured {
		opts.Mode = "secured"
	}
	opts.InstallRoot = specManaged.PlatformRoot
	opts.AllowedRoots = append(append([]string(nil), opts.AllowedRoots...), specManaged.WorkDir, specManaged.PlatformRoot)
	opts.BaseURL = specBaseURL
	opts.ManagedBaseURL = specManagedBaseURL
	opts.Env = specEnv
	return executeLoadedSpec(ctx, loadedSpec, loadedSteps, stepsDir, vars, opts)
}

func executeLoadedSpec(ctx context.Context, loadedSpec *spec.JourneySpec, loadedSteps map[string]*spec.CompositeStepSpec, stepsDir string, vars map[string]any, opts specExecOptions) (*cases.RunResult, error) {
	if _, err := spec.SelectScenarios(loadedSpec.Scenarios, opts.ScenarioIDs); err != nil {
		return nil, diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
			diag.WithHint("Pass one or more scenario IDs declared in the spec's scenarios list."))
	}
	var hostStateDir string
	if len(opts.Env) == 0 {
		envMap := make(map[string]string)
		for _, entry := range os.Environ() {
			if k, v, ok := strings.Cut(entry, "="); ok {
				envMap[k] = v
			}
		}
		opts.Env = envMap
	}
	gwClient := auth.NewGatewayClient(auth.GatewayConfig{
		BaseURL: opts.BaseURL,
		Env:     opts.Env,
	})
	authMgr := gwClient.NewManager()
	adapter, err := newPrimitivesAdapter(primitivesAdapterConfig{
		WorkspaceRoot: opts.WorkspaceRoot,
		AllowedRoots:  opts.AllowedRoots,
		BaseURL:       opts.BaseURL,
		InstallRoot:   opts.InstallRoot,
		Env:           opts.Env,
		Auth:          authMgr,
		LoginDirect: func(loginCtx context.Context, origin, email, password string, role auth.Role, mode auth.Mode) (*auth.Session, error) {
			return gwClient.LoginWithCredentials(loginCtx, origin, auth.Credentials{
				Username: email,
				Password: password,
			}, role, mode)
		},
	})
	if err != nil {
		return nil, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Failed to initialize primitive runtime adapter.")
	}
	defer func() { _ = adapter.Close() }()
	if adapter.State() != nil && adapter.State().Host != nil {
		hostStateDir = adapter.State().Host.State().Dir
	}
	exec := &spec.Executor{
		Primitives:  adapter,
		StepsDir:    stepsDir,
		Steps:       loadedSteps,
		ScenarioIDs: opts.ScenarioIDs,
		RunConfig: cases.RunConfig{
			RunID:         opts.RunID,
			Mode:          opts.Mode,
			CandidateID:   opts.CandidateID,
			Selection:     opts.Selection,
			ReportDir:     opts.ReportDir,
			HostStateDir:  hostStateDir,
			ConfigPath:    opts.ConfigPath,
			StopOnFailure: opts.StopOnFailure,
			Env:           opts.Env,
		},
	}
	runVars := make(map[string]any, len(vars)+1)
	for k, v := range vars {
		runVars[k] = v
	}
	if managedURL := strings.TrimSpace(opts.ManagedBaseURL); managedURL != "" {
		if _, declared := loadedSpec.Vars["baseUrl"]; declared {
			if _, callerSet := runVars["baseUrl"]; !callerSet {
				runVars["baseUrl"] = managedURL
			}
		}
	}
	res, err := exec.RunSpec(ctx, loadedSpec, runVars)
	if err != nil {
		return nil, err
	}
	if opts.ReportDir != "" {
		if err := cases.WriteCaseRunJSON(filepath.Join(opts.ReportDir, "case-run.json"), res.CaseRun, opts.ReportDir); err != nil {
			return nil, err
		}
		if err := cases.WriteServiceJourneyJSON(filepath.Join(opts.ReportDir, "service-journey.json"), res.Report, opts.ReportDir); err != nil {
			return nil, err
		}
	}
	if opts.AssertHostLogClean && res.Passed && hostStateDir != "" {
		if err := journeydiag.AssertHostLogClean(filepath.Join(hostStateDir, "host.jsonl"), journeydiag.HostLogCheckOptions{
			LocalMode:         opts.Mode == "local",
			AllowedErrorCodes: opts.AllowedErrorCodes,
			AllowedMessages:   opts.AllowedMessages,
			Env:               opts.Env,
		}); err != nil {
			return nil, diag.New("KB_RUNTIME_UNEXPECTED",
				fmt.Sprintf("Host log zero-error gate failed for spec %q: %s", loadedSpec.Name, err.Error()),
				diag.WithHint("Fix the unexpected host error/dead-letter/local-auth entry, or allowlist intentional negative-path errors with --allow-host-error-code / --allow-host-log-message."))
		}
	}
	return res, nil
}

func sanitizeShardSlug(name string) string {
	var b strings.Builder
	lastDash := false
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			lastDash = false
		} else if !lastDash && b.Len() > 0 {
			b.WriteByte('-')
			lastDash = true
		}
	}
	slug := strings.Trim(b.String(), "-")
	if slug == "" {
		return "spec"
	}
	return slug
}

func newListShardsCommand() *cobra.Command {
	var (
		shardsFile string
		suitesDir  string
		tierFilter string
	)
	cmd := &cobra.Command{
		Use:   "list-shards",
		Short: "List vertical Journey shards defined in shards.yaml",
		RunE: func(_ *cobra.Command, _ []string) error {
			m, err := shards.Load(shardsFile)
			if err != nil {
				return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
					diag.WithHint("Check --shards-file syntax and spec assignments."))
			}
			if strings.TrimSpace(suitesDir) != "" {
				if err := m.ValidateCoverage(suitesDir); err != nil {
					return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
						diag.WithHint("Assign every *.journey.yaml under suites/ to exactly one shard."))
				}
			}
			filtered, err := m.FilterByTier(tierFilter)
			if err != nil {
				return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
					diag.WithHint("Pass --tier all, core, or plugin."))
			}
			names := make([]string, len(filtered))
			for i, sh := range filtered {
				names[i] = sh.Name
			}
			return result.Return(map[string]any{
				"schema": m.Schema,
				"count":  len(filtered),
				"names":  names,
				"shards": filtered,
			})
		},
	}
	cmd.Flags().StringVar(&shardsFile, "shards-file", "shards.yaml", "Path to the shards.yaml manifest")
	cmd.Flags().StringVar(&suitesDir, "suites-dir", "", "Optional suites directory to verify full disjoint coverage")
	cmd.Flags().StringVar(&tierFilter, "tier", "all", "Filter shards by tier: all, core, or plugin")
	return cmd
}

func newListSuitesCommand() *cobra.Command {
	var excludeHarness bool
	cmd := &cobra.Command{
		Use:   "list-suites",
		Short: "List runnable registered Go builtinSuites (excluding smoke)",
		RunE: func(_ *cobra.Command, _ []string) error {
			suites := builtinSuites(builtinSuiteConfig{})
			names := make([]string, 0, len(suites))
			for name := range suites {
				if name == "smoke" {
					continue
				}
				if excludeHarness && isWorkspaceHarnessGoSuite(name) {
					continue
				}
				names = append(names, name)
			}
			sort.Strings(names)
			return result.Return(map[string]any{
				"count": len(names),
				"names": names,
			})
		},
	}
	cmd.Flags().BoolVar(&excludeHarness, "exclude-harness", false, "Exclude compiled-workspace harness suites (release:false)")
	return cmd
}

func isWorkspaceHarnessGoSuite(name string) bool {
	switch strings.TrimSpace(name) {
	case "auth-cli-sso-and-proxy", "auth-transactions-recovery-and-streams":
		return true
	default:
		return false
	}
}

func newListCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "List registered Journey suites and claimed step IDs",
		RunE: func(_ *cobra.Command, _ []string) error {
			type stepSummary struct {
				Name     string   `json:"name"`
				ClaimIDs []string `json:"claimIds"`
				Requires []string `json:"requires,omitempty"`
				Provides []string `json:"provides,omitempty"`
			}
			type suiteSummary struct {
				Name  string        `json:"name"`
				Steps []stepSummary `json:"steps"`
			}
			var out []suiteSummary
			for _, suite := range builtinSuites(builtinSuiteConfig{}) {
				ss := suiteSummary{Name: suite.Name}
				for _, st := range suite.Steps() {
					ss.Steps = append(ss.Steps, stepSummary{
						Name:     st.Name,
						ClaimIDs: st.ClaimIDs,
						Requires: st.Requires,
						Provides: st.Provides,
					})
				}
				out = append(out, ss)
			}
			return result.Return(out)
		},
	}
}

func newValidateCommand() *cobra.Command {
	var (
		specPath         string
		shardsFile       string
		shardName        string
		stepsDir         string
		caseRunPath      string
		reportDir        string
		provenanceRoot   string
		expectedCommit   string
		expectedTree     string
		expectedIndexSHA string
		expectedDigest   string
		expectedInvSHA   string
		requireLoopback  bool
		expectedOrigin   string
	)
	cmd := &cobra.Command{
		Use:   "validate",
		Short: "Validate a declarative Journey spec, shard manifest, kb.qa-case-run/v3 report, or candidate provenance manifest",
		RunE: func(_ *cobra.Command, _ []string) error {
			if specPath == "" && shardsFile == "" && shardName == "" && caseRunPath == "" && provenanceRoot == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --spec, --shards-file, --case-run, or --provenance-root.",
					diag.WithHint("Pass --spec <file|dir>, --shards-file <shards.yaml>, --case-run <file.json>, or --provenance-root <workspace>."))
			}
			if shardName != "" && strings.TrimSpace(shardsFile) == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --shards-file when using --shard.",
					diag.WithHint("Pass --shards-file <path> pointing to shards.yaml."))
			}
			if shardsFile != "" {
				m, err := shards.Load(shardsFile)
				if err != nil {
					return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
						diag.WithHint("Check --shards-file syntax and spec assignments."))
				}
				if specPath != "" {
					if fi, err := os.Stat(specPath); err == nil && fi.IsDir() {
						if err := m.ValidateCoverage(specPath); err != nil {
							return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
								diag.WithHint("Assign every *.journey.yaml under suites/ to exactly one shard."))
						}
					}
				}
				if shardName != "" {
					resolved, err := m.ResolveSpecs(shardName)
					if err != nil {
						return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
							diag.WithHint("Run `kb-journey list-shards` to see available shards."))
					}
					var summaries []spec.ValidationSummary
					for _, p := range resolved {
						s, err := spec.ValidatePath(p, stepsDir)
						if err != nil {
							return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error(),
								diag.WithHint(fmt.Sprintf("Fix validation errors in shard %q.", shardName)))
						}
						summaries = append(summaries, s...)
					}
					return result.Return(map[string]any{
						"shard": shardName,
						"count": len(summaries),
						"specs": summaries,
					})
				}
				var summaries []spec.ValidationSummary
				if specPath != "" {
					s, err := spec.ValidatePath(specPath, stepsDir)
					if err != nil {
						return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Journey spec validation failed.")
					}
					summaries = s
				} else {
					for _, name := range m.Names() {
						resolved, err := m.ResolveSpecs(name)
						if err != nil {
							return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Failed to resolve shard.")
						}
						for _, p := range resolved {
							s, err := spec.ValidatePath(p, stepsDir)
							if err != nil {
								return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Journey spec validation failed for shard %q.", name))
							}
							summaries = append(summaries, s...)
						}
					}
				}
				return result.Return(map[string]any{
					"schema":     m.Schema,
					"shardCount": len(m.Shards),
					"shards":     m.Names(),
					"count":      len(summaries),
					"specs":      summaries,
				})
			}
			if specPath != "" {
				summaries, err := spec.ValidatePath(specPath, stepsDir)
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Journey spec validation failed.")
				}
				return result.Return(map[string]any{
					"count": len(summaries),
					"specs": summaries,
				})
			}
			if caseRunPath != "" {
				raw, err := os.ReadFile(caseRunPath)
				if err != nil {
					return err
				}
				dir := reportDir
				if dir == "" {
					dir = filepath.Dir(caseRunPath)
				}
				validated, err := cases.ValidateCaseRunRawJSON(raw, dir)
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Case run validation failed.")
				}
				return result.Return(validated)
			}
			manifest, err := registry.VerifyManifest(provenanceRoot, registry.VerifyOptions{
				ExpectedCommit:             expectedCommit,
				ExpectedTree:               expectedTree,
				ExpectedReleaseIndexSHA256: expectedIndexSHA,
				ExpectedReleaseDigest:      expectedDigest,
				ExpectedInventorySHA256:    expectedInvSHA,
				RequireLoopbackDerivation:  requireLoopback,
				ExpectedLoopbackOrigin:     expectedOrigin,
			})
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Candidate provenance validation failed.")
			}
			return result.Return(manifest)
		},
	}
	cmd.Flags().StringVar(&specPath, "spec", "", "Path to a *.journey.yaml file, *.step.yaml file, or directory to validate")
	cmd.Flags().StringVar(&shardsFile, "shards-file", "", "Path to a shards.yaml manifest to validate (and optionally check coverage against --spec dir)")
	cmd.Flags().StringVar(&shardName, "shard", "", "Optional shard name from --shards-file to validate only that shard's specs")
	cmd.Flags().StringVar(&stepsDir, "steps-dir", "", "Directory containing reusable composite *.step.yaml files")
	cmd.Flags().StringVar(&caseRunPath, "case-run", "", "Path to a kb.qa-case-run/v3 JSON file")
	cmd.Flags().StringVar(&reportDir, "report-dir", "", "Base directory for resolving evidence refs (defaults to case-run parent)")
	cmd.Flags().StringVar(&provenanceRoot, "provenance-root", "", "Workspace root containing candidate-provenance.json")
	cmd.Flags().StringVar(&expectedCommit, "expected-commit", "", "Expected lowercase 40-hex source commit")
	cmd.Flags().StringVar(&expectedTree, "expected-tree", "", "Expected lowercase 40-hex source tree")
	cmd.Flags().StringVar(&expectedIndexSHA, "expected-index-sha256", "", "Expected releaseIndexSha256")
	cmd.Flags().StringVar(&expectedDigest, "expected-release-digest", "", "Expected releaseDigest")
	cmd.Flags().StringVar(&expectedInvSHA, "expected-inventory-sha256", "", "Expected inventorySha256")
	cmd.Flags().BoolVar(&requireLoopback, "require-loopback-derivation", false, "Require valid macOS loopbackDerivation")
	cmd.Flags().StringVar(&expectedOrigin, "expected-loopback-origin", "", "Expected loopback origin URL")
	return cmd
}

func newAuditCommand() *cobra.Command {
	var (
		specPath         string
		stepsDir         string
		scenariosDir     string
		legacyJourneyDir string
		studioE2EDir     string
		failOnStale      bool
		failOnUnused     bool
	)
	cmd := &cobra.Command{
		Use:   "audit",
		Short: "Audit bidirectional coverage between product cases, declarative YAML Journey specs, composite steps, and legacy Python tests",
		RunE: func(_ *cobra.Command, _ []string) error {
			if strings.TrimSpace(specPath) == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --spec.",
					diag.WithHint("Pass --spec <file|dir> pointing to *.journey.yaml specs."))
			}
			if strings.TrimSpace(scenariosDir) == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --scenarios-dir.",
					diag.WithHint("Pass --scenarios-dir <dir> pointing to docs/qa/scenarios."))
			}
			report, err := spec.Audit(spec.AuditOptions{
				SpecPath:         specPath,
				StepsDir:         stepsDir,
				ScenariosDir:     scenariosDir,
				LegacyJourneyDir: legacyJourneyDir,
				StudioE2EDir:     studioE2EDir,
			})
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Journey audit failed.")
			}

			if failOnStale && len(report.Reverse.StaleClaims) > 0 {
				var samples []string
				for i, c := range report.Reverse.StaleClaims {
					if i >= 5 {
						break
					}
					samples = append(samples, fmt.Sprintf("%s (%s in %s)", c.ClaimID, c.Reason, c.File))
				}
				return diag.New(
					"KB_RUNTIME_INPUT_INVALID",
					fmt.Sprintf("Audit found %d stale claim(s): %s.", len(report.Reverse.StaleClaims), strings.Join(samples, ", ")),
					diag.WithHint("Update or remove YAML claims referencing unknown, deprecated, or retired case/step IDs."),
				)
			}
			if failOnUnused && len(report.Reverse.UnusedSteps) > 0 {
				var samples []string
				for i, u := range report.Reverse.UnusedSteps {
					if i >= 5 {
						break
					}
					samples = append(samples, u.File)
				}
				return diag.New(
					"KB_RUNTIME_INPUT_INVALID",
					fmt.Sprintf("Audit found %d unused composite step(s): %s.", len(report.Reverse.UnusedSteps), strings.Join(samples, ", ")),
					diag.WithHint("Reference each composite step with `uses: steps/<name>` or remove dead *.step.yaml files."),
				)
			}

			return result.Return(report)
		},
	}
	cmd.Flags().StringVar(&specPath, "spec", "", "Path to a *.journey.yaml file or directory of specs")
	cmd.Flags().StringVar(&stepsDir, "steps-dir", "", "Directory containing reusable composite *.step.yaml files")
	cmd.Flags().StringVar(&scenariosDir, "scenarios-dir", "", "Directory containing product-case markdown files (e.g. docs/qa/scenarios)")
	cmd.Flags().StringVar(&legacyJourneyDir, "legacy-journey-dir", "", "Optional legacy Python journey directory to track Python -> YAML migration")
	cmd.Flags().StringVar(&studioE2EDir, "studio-e2e-dir", "", "Optional Studio E2E directory to count @S-###.n Playwright claims")
	cmd.Flags().BoolVar(&failOnStale, "fail-on-stale", false, "Exit non-zero if any YAML claim references an unknown, deprecated, or retired case/step")
	cmd.Flags().BoolVar(&failOnUnused, "fail-on-unused-steps", false, "Exit non-zero if any composite *.step.yaml file is not referenced by any `uses:`")
	return cmd
}

func newVerifyEvidenceCommand() *cobra.Command {
	var reportDir string
	cmd := &cobra.Command{
		Use:   "verify-evidence",
		Short: "Verify kb.qa-case-run/v3 evidence files in a shard report directory (fail-closed)",
		RunE: func(_ *cobra.Command, _ []string) error {
			if strings.TrimSpace(reportDir) == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --report-dir.",
					diag.WithHint("Pass --report-dir <dir> pointing to a shard report directory."))
			}
			summary, err := cases.VerifyShardEvidence(reportDir)
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED",
					fmt.Sprintf("Evidence verification failed for %q.", reportDir),
					diag.WithHint("Ensure every shard produces valid kb.qa-case-run/v3 evidence with at least one PASS claim and zero FAIL claims."))
			}
			return result.Return(summary)
		},
	}
	cmd.Flags().StringVar(&reportDir, "report-dir", "", "Shard report directory to scan for kb.qa-case-run/v3 evidence JSON files")
	return cmd
}

func newScorecardCommand() *cobra.Command {
	var (
		reportsDir          string
		scenariosDir        string
		shardsFile          string
		candidateID         string
		sourceSHA           string
		jsonOut             string
		markdownOut         string
		requireReleaseGreen bool
		allowPlanned        bool
	)
	cmd := &cobra.Command{
		Use:   "scorecard",
		Short: "Aggregate kb.qa-case-run/v3 evidence into a kb.release-scorecard/v2 report",
		RunE: func(_ *cobra.Command, _ []string) error {
			sc, err := cases.BuildReleaseScorecard(cases.ScorecardOptions{
				ReportsDir:   reportsDir,
				ScenariosDir: scenariosDir,
				ShardsFile:   shardsFile,
				CandidateID:  candidateID,
				SourceSHA:    sourceSHA,
				AllowPlanned: allowPlanned,
			})
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Failed to build release scorecard.")
			}
			if strings.TrimSpace(jsonOut) != "" {
				if err := cases.WriteScorecardJSON(jsonOut, sc); err != nil {
					return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to write scorecard JSON to %q.", jsonOut))
				}
			}
			if strings.TrimSpace(markdownOut) != "" {
				if err := os.MkdirAll(filepath.Dir(markdownOut), 0o750); err != nil {
					return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to create dir for %q.", markdownOut))
				}
				md := cases.RenderScorecardMarkdown(sc)
				if err := os.WriteFile(markdownOut, []byte(md), 0o600); err != nil {
					return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Failed to write scorecard markdown to %q.", markdownOut))
				}
			}
			if requireReleaseGreen && !sc.Passed {
				return diag.New("KB_RUNTIME_UNEXPECTED",
					fmt.Sprintf("Release scorecard failed (passed=%d failed=%d notRun=%d planned=%d invalidFiles=%d).",
						sc.Summary.PassedSteps, sc.Summary.FailedSteps, sc.Summary.NotRunSteps,
						sc.Summary.PlannedReleaseScenarios, sc.Summary.InvalidEvidenceFiles),
					diag.WithHint("Resolve failing, not-run, planned, or invalid kb.qa-case-run/v3 evidence items before promoting."))
			}
			return result.Return(sc)
		},
	}
	cmd.Flags().StringVar(&reportsDir, "reports-dir", "", "Directory containing per-shard/suite kb.qa-case-run/v3 evidence JSON files")
	cmd.Flags().StringVar(&scenariosDir, "scenarios-dir", "", "Directory containing product case markdown files (docs/qa/scenarios)")
	cmd.Flags().StringVar(&shardsFile, "shards-file", "", "Optional shards.yaml manifest for core vs plugin tier classification")
	cmd.Flags().StringVar(&candidateID, "candidate-id", "", "Optional candidate identifier recorded in the scorecard")
	cmd.Flags().StringVar(&sourceSHA, "source-sha", "", "Optional source commit SHA recorded in the scorecard")
	cmd.Flags().StringVar(&jsonOut, "json-out", "", "Optional path to write kb.release-scorecard/v2 JSON")
	cmd.Flags().StringVar(&markdownOut, "markdown-out", "", "Optional path to write rendered Markdown scorecard")
	cmd.Flags().BoolVar(&requireReleaseGreen, "require-release-green", false, "Exit non-zero if scorecard passed=false")
	cmd.Flags().BoolVar(&allowPlanned, "allow-planned", false, "Allow release:true scenarios in planned status when computing passed")
	return cmd
}

func newSummarizeFailuresCommand() *cobra.Command {
	var (
		reportDir   string
		markdownOut string
	)
	cmd := &cobra.Command{
		Use:   "summarize-failures",
		Short: "Render a compact Markdown failure summary from diagnostic bundles under --report-dir",
		RunE: func(cmd *cobra.Command, _ []string) error {
			if strings.TrimSpace(reportDir) == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --report-dir.",
					diag.WithHint("Pass --report-dir <dir> pointing to a shard report directory."))
			}
			md, count, err := journeydiag.RenderFailureSummaryFromDir(reportDir)
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED",
					fmt.Sprintf("Failed to summarize failures under %q.", reportDir))
			}
			if count == 0 {
				return nil
			}
			if _, err := io.WriteString(clikitcommand.StreamWriter(cmd), md); err != nil {
				return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Failed to write failure summary to stdout.")
			}
			if trimmedOut := strings.TrimSpace(markdownOut); trimmedOut != "" {
				if err := os.MkdirAll(filepath.Dir(trimmedOut), 0o750); err != nil {
					return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED",
						fmt.Sprintf("Failed to create parent directory for %q.", trimmedOut))
				}
				f, err := os.OpenFile(trimmedOut, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED",
						fmt.Sprintf("Failed to open %q for appending failure summary.", trimmedOut))
				}
				if _, err := io.WriteString(f, md); err != nil {
					_ = f.Close()
					return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED",
						fmt.Sprintf("Failed to append failure summary to %q.", trimmedOut))
				}
				if err := f.Close(); err != nil {
					return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED",
						fmt.Sprintf("Failed to close %q after appending failure summary.", trimmedOut))
				}
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&reportDir, "report-dir", "", "Shard report directory containing diagnostic bundles or host dossiers")
	cmd.Flags().StringVar(&markdownOut, "markdown-out", "", "Optional path to append rendered Markdown when failure count > 0")
	return cmd
}

// builtinSuiteAllowsCandidateNpmOnly reports whether a built-in Go suite is
// candidate-compatible and installs candidate plugins from the local npm
// fixture without testing trusted Marketplace Registry endpoints.
func builtinSuiteAllowsCandidateNpmOnly(name string) bool {
	switch strings.TrimSpace(name) {
	case "installer-p0-core", "projects-identity-scope", "workflows-resilience":
		return true
	default:
		return false
	}
}

func installJourneyWorkflowCommandFixture(ctx context.Context, managed *host.ManagedHost, hostEnv map[string]string, projectDir string) error {
	pluginDir, pluginID, err := host.CreateJourneyWorkflowCommandPlugin(managed.WorkDir)
	if err != nil {
		return err
	}
	if _, err := runManagedCLI(ctx, managed, hostEnv, projectDir, "marketplace", "install", pluginDir, "--scope", "project", "--json"); err != nil {
		return err
	}
	if _, err := runManagedCLI(ctx, managed, hostEnv, projectDir, "marketplace", "trust", "grant", pluginID, "--scope", "project", "--json"); err != nil {
		return err
	}
	return nil
}

func installAuditDemoFixture(ctx context.Context, managed *host.ManagedHost, hostEnv map[string]string, projectDir string) error {
	baseDir := projectDir
	if strings.TrimSpace(baseDir) == "" {
		baseDir = managed.WorkDir
	}
	pluginDir, pluginID, err := host.CreateAuditDemoPlugin(baseDir)
	if err != nil {
		return err
	}
	activeRoot := filepath.Join(managed.PlatformRoot, "current")
	if info, statErr := os.Stat(activeRoot); statErr != nil || !info.IsDir() {
		activeRoot = managed.PlatformRoot
	}
	if _, err := runManagedCLI(ctx, managed, hostEnv, activeRoot, "marketplace", "install", pluginDir, "--scope", "platform", "--json"); err != nil {
		return err
	}
	if _, err := runManagedCLI(ctx, managed, hostEnv, activeRoot, "marketplace", "trust", "grant", pluginID, "--scope", "platform", "--json"); err != nil {
		return err
	}
	return nil
}

func installAnalyticsEmitterFixture(ctx context.Context, managed *host.ManagedHost, hostEnv map[string]string, workspaceRoot string) error {
	if strings.TrimSpace(workspaceRoot) == "" {
		return fmt.Errorf("workspace root is required to build @kb-labs/e2e-analytics-emitter")
	}
	srcDir := filepath.Join(workspaceRoot, "e2e", "fixtures", "journey", "analytics-emitter")
	buildCmd := exec.CommandContext(ctx, "node", "./build.mjs")
	buildCmd.Dir = srcDir
	if out, err := buildCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("build @kb-labs/e2e-analytics-emitter failed: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	dstDir := filepath.Join(managed.WorkDir, "analytics-emitter")
	if err := copyFixtureTree(srcDir, dstDir); err != nil {
		return fmt.Errorf("copy analytics-emitter fixture: %w", err)
	}
	if _, err := runManagedCLI(ctx, managed, hostEnv, managed.PlatformRoot, "marketplace", "install", dstDir, "--scope", "platform", "--json"); err != nil {
		return err
	}
	if _, err := runManagedCLI(ctx, managed, hostEnv, managed.PlatformRoot, "marketplace", "trust", "grant", "@kb-labs/e2e-analytics-emitter", "--scope", "platform", "--json"); err != nil {
		return err
	}
	return nil
}

func stageDeterministicLLMFixture(ctx context.Context, managed *host.ManagedHost, workspaceRoot string) error {
	if strings.TrimSpace(workspaceRoot) == "" {
		return fmt.Errorf("workspace root is required to build @kb-labs/e2e-llm-deterministic")
	}
	srcDir := filepath.Join(workspaceRoot, "e2e", "fixtures", "adapters", "llm-deterministic")
	buildCmd := exec.CommandContext(ctx, "node", "./build.mjs")
	buildCmd.Dir = srcDir
	if out, err := buildCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("build @kb-labs/e2e-llm-deterministic failed: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	dstDir := filepath.Join(managed.PlatformRoot, "current", "fixtures", "llm-deterministic")
	if err := copyFixtureTree(srcDir, dstDir); err != nil {
		return fmt.Errorf("stage llm-deterministic fixture: %w", err)
	}
	return nil
}

func copyFixtureTree(srcDir, dstDir string) error {
	if err := os.RemoveAll(dstDir); err != nil {
		return err
	}
	return filepath.WalkDir(srcDir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dstDir, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o750)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, info.Mode().Perm())
	})
}

func installMarketplaceRegistryPlugin(ctx context.Context, managed *host.ManagedHost, hostEnv map[string]string, workspaceRoot string) error {
	// Prefer the published candidate package when available in the registry.
	if _, err := runManagedCLI(ctx, managed, hostEnv, managed.PlatformRoot, "marketplace", "install", "@kb-labs/marketplace-registry", "--scope", "platform", "--json"); err == nil {
		return nil
	}
	if strings.TrimSpace(workspaceRoot) == "" {
		return fmt.Errorf("@kb-labs/marketplace-registry is unavailable in registry and --workspace-root is empty")
	}
	localDir := filepath.Join(workspaceRoot, "plugins", "marketplace-registry")
	manifestPath := filepath.Join(localDir, "dist", "manifest.js")
	if _, err := os.Stat(manifestPath); os.IsNotExist(err) {
		installCmd := exec.CommandContext(ctx, "pnpm", "install", "--frozen-lockfile", "--filter", "@kb-labs/marketplace-registry...")
		installCmd.Dir = workspaceRoot
		if out, iErr := installCmd.CombinedOutput(); iErr != nil {
			return fmt.Errorf("pnpm install @kb-labs/marketplace-registry... failed: %w (%s)", iErr, strings.TrimSpace(string(out)))
		}
		buildCmd := exec.CommandContext(ctx, "pnpm", "--filter", "@kb-labs/marketplace-registry...", "build")
		buildCmd.Dir = workspaceRoot
		if out, bErr := buildCmd.CombinedOutput(); bErr != nil {
			return fmt.Errorf("build @kb-labs/marketplace-registry fixture at %s failed: %w (%s)", localDir, bErr, strings.TrimSpace(string(out)))
		}
	}
	if _, err := os.Stat(manifestPath); err != nil {
		return fmt.Errorf("@kb-labs/marketplace-registry dist/manifest.js not found at %s: %w", manifestPath, err)
	}
	if _, err := runManagedCLI(ctx, managed, hostEnv, managed.PlatformRoot, "marketplace", "install", localDir, "--scope", "platform", "--json"); err != nil {
		return fmt.Errorf("install local @kb-labs/marketplace-registry from %s: %w", localDir, err)
	}
	if _, err := runManagedCLI(ctx, managed, hostEnv, managed.PlatformRoot, "marketplace", "trust", "grant", "@kb-labs/marketplace-registry", "--scope", "platform", "--json"); err != nil {
		return fmt.Errorf("trust grant @kb-labs/marketplace-registry: %w", err)
	}
	return nil
}

func provisionSecuredMCPHost(ctx context.Context, provisionFrom, workspaceRoot string) (*mcp.Config, func(), error) {
	noop := func() {}
	homeDir, err := os.MkdirTemp("", "kb-journey-home-*")
	if err != nil {
		return nil, noop, fmt.Errorf("create secured MCP home dir: %w", err)
	}
	platformRoot := filepath.Join(homeDir, "kb-platform")
	ownerPass, err := generateEphemeralPassword()
	if err != nil {
		_ = os.RemoveAll(homeDir)
		return nil, noop, err
	}
	memberPass, err := generateEphemeralPassword()
	if err != nil {
		_ = os.RemoveAll(homeDir)
		return nil, noop, err
	}
	activatePass, err := generateEphemeralPassword()
	if err != nil {
		_ = os.RemoveAll(homeDir)
		return nil, noop, err
	}
	provEnv := collectProvisionEnv()
	if provEnv == nil {
		provEnv = make(map[string]string)
	}
	const adminEmail = "admin@kb-labs.local"
	provEnv["GATEWAY_BOOTSTRAP_ADMIN_EMAIL"] = adminEmail
	provEnv["GATEWAY_BOOTSTRAP_ADMIN_PASSWORD"] = ownerPass
	provEnv["KB_SECURED_MODE"] = "true"
	provEnv["KB_DEPLOYMENT_MODE"] = "secured"
	provEnv["HOME"] = homeDir

	secHost, err := host.ProvisionManagedHost(ctx, host.ManagedHostConfig{
		SnapshotDir:           provisionFrom,
		PlatformRoot:          platformRoot,
		AllowCandidateNpmOnly: true,
		Env:                   provEnv,
	})
	if err != nil {
		_ = os.RemoveAll(homeDir)
		return nil, noop, fmt.Errorf("provision secured MCP host: %w", err)
	}
	cleanup := func() {
		tc, cancel := context.WithTimeout(context.Background(), host.DefaultStopGrace+5*time.Second)
		_ = secHost.Close(tc)
		cancel()
		_ = os.RemoveAll(homeDir)
	}
	if err := enableSecuredHostConfig(secHost.PlatformRoot, adminEmail); err != nil {
		cleanup()
		return nil, noop, fmt.Errorf("enable secured config on MCP host: %w", err)
	}
	if !secHost.CanStart() {
		cleanup()
		return nil, noop, fmt.Errorf("secured MCP snapshot %q is not startable", provisionFrom)
	}
	if err := secHost.Start(ctx); err != nil {
		cleanup()
		return nil, noop, fmt.Errorf("start secured MCP host: %w", err)
	}
	secEnv := secHost.EnvMap()
	secEnv["HOME"] = homeDir
	if kbHome := lookupSuiteEnv(secEnv, "KB_HOME"); kbHome != "" {
		if err := host.AuthenticateCLISession(ctx, secHost.BaseURL, kbHome, adminEmail, ownerPass); err != nil {
			cleanup()
			return nil, noop, fmt.Errorf("authenticate secured MCP CLI session: %w", err)
		}
	}
	if _, err := host.SeedSecuredAuthFixtures(ctx, secHost.BaseURL, adminEmail, ownerPass, memberPass, activatePass); err != nil {
		cleanup()
		return nil, noop, fmt.Errorf("seed secured MCP auth fixtures: %w", err)
	}
	adminToken, err := loginCLIBearerToken(ctx, secHost.BaseURL, adminEmail, ownerPass)
	if err != nil {
		cleanup()
		return nil, noop, fmt.Errorf("acquire secured MCP admin token: %w", err)
	}
	secEnv["KB_JOURNEY_ADMIN_TOKEN"] = adminToken
	projADir, projAID, err := provisionIsolatedNamedProject(ctx, secHost, secEnv, "secured-mcp-project-a", true)
	if err != nil {
		cleanup()
		return nil, noop, fmt.Errorf("register secured MCP project A: %w", err)
	}
	_, projBID, err := provisionIsolatedNamedProject(ctx, secHost, secEnv, "secured-mcp-project-b", true)
	if err != nil {
		cleanup()
		return nil, noop, fmt.Errorf("register secured MCP project B: %w", err)
	}
	secEnv["KB_PROJECT_ID"] = projAID
	secEnv["KB_JOURNEY_PROJECT_B_ID"] = projBID
	secEnv["KB_JOURNEY_PROJECT_DIR"] = projADir
	secEnv["KB_PROJECT_ROOT"] = projADir
	return &mcp.Config{
		BaseURL:       secHost.BaseURL,
		ProjectID:     projAID,
		ProjectDir:    projADir,
		PlatformRoot:  secHost.PlatformRoot,
		RepoRoot:      workspaceRoot,
		CLIBin:        secHost.KBBin,
		AdminToken:    adminToken,
		AdminEmail:    adminEmail,
		AdminPassword: ownerPass,
		HomeDir:       homeDir,
		Env:           secEnv,
	}, cleanup, nil
}

func loginCLIBearerToken(ctx context.Context, baseURL, email, password string) (string, error) {
	payload, err := json.Marshal(map[string]string{"email": email, "password": password})
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(baseURL, "/")+"/auth/login/cli", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("POST /auth/login/cli returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return "", err
	}
	if tok, ok := doc["accessToken"].(string); ok && strings.TrimSpace(tok) != "" {
		return strings.TrimSpace(tok), nil
	}
	if data, ok := doc["data"].(map[string]any); ok {
		if tok, ok := data["accessToken"].(string); ok && strings.TrimSpace(tok) != "" {
			return strings.TrimSpace(tok), nil
		}
	}
	return "", fmt.Errorf("POST /auth/login/cli returned no accessToken")
}

func resolveRegisteredProjectID(ctx context.Context, managed *host.ManagedHost, hostEnv map[string]string, projectDir string) (string, error) {
	if managed == nil || strings.TrimSpace(projectDir) == "" {
		return "", fmt.Errorf("managed host and projectDir are required")
	}
	if out, err := runManagedCLI(ctx, managed, hostEnv, projectDir, "project", "show", "--json"); err == nil {
		if id := extractProjectIDFromJSON(out); id != "" {
			return id, nil
		}
	}
	out, err := runManagedCLI(ctx, managed, hostEnv, projectDir, "project", "list", "--json")
	if err != nil {
		return "", err
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		return "", fmt.Errorf("decode project list JSON: %w", err)
	}
	normDir, err := filepath.EvalSymlinks(projectDir)
	if err != nil {
		normDir = filepath.Clean(projectDir)
	}
	var items []any
	if data, ok := doc["data"].(map[string]any); ok {
		if arr, ok := data["projects"].([]any); ok {
			items = arr
		}
	} else if arr, ok := doc["data"].([]any); ok {
		items = arr
	}
	for _, raw := range items {
		item, _ := raw.(map[string]any)
		p, _ := item["path"].(string)
		id, _ := item["id"].(string)
		if p == "" || id == "" {
			continue
		}
		np, evalErr := filepath.EvalSymlinks(p)
		if evalErr != nil {
			np = filepath.Clean(p)
		}
		if np == normDir {
			return strings.TrimSpace(id), nil
		}
	}
	return "", fmt.Errorf("project %q not found in project list", projectDir)
}

func resolveActiveStorageBaseDir(ctx context.Context, managed *host.ManagedHost, hostEnv map[string]string, projectDir string) string {
	if out, err := runManagedCLI(ctx, managed, hostEnv, projectDir, "config", "get", "--scope", "platform", "platform.adapterOptions.storage", "--json"); err == nil {
		var doc map[string]any
		if json.Unmarshal([]byte(out), &doc) == nil {
			if data, ok := doc["data"].(map[string]any); ok {
				if val, ok := data["value"].(map[string]any); ok {
					if baseDir, ok := val["baseDir"].(string); ok && strings.TrimSpace(baseDir) != "" {
						return strings.TrimSpace(baseDir)
					}
				}
			}
		}
	}
	for _, cfgPath := range []string{
		filepath.Join(managed.PlatformRoot, "current", "state", "kb.config.json"),
		filepath.Join(managed.PlatformRoot, "state", "kb.config.json"),
	} {
		raw, err := os.ReadFile(cfgPath)
		if err != nil {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		plat, _ := doc["platform"].(map[string]any)
		opts, _ := plat["adapterOptions"].(map[string]any)
		storage, _ := opts["storage"].(map[string]any)
		if baseDir, ok := storage["baseDir"].(string); ok && strings.TrimSpace(baseDir) != "" {
			return strings.TrimSpace(baseDir)
		}
	}
	return ""
}

func seedLegacyQueuedWorkflowRun(ctx context.Context, managed *host.ManagedHost, hostEnv map[string]string, projectDir, projectID string) error {
	if managed == nil || strings.TrimSpace(projectID) == "" {
		return fmt.Errorf("managed host and projectId are required")
	}
	kbHome := lookupSuiteEnv(hostEnv, "KB_HOME")
	if kbHome == "" {
		kbHome = filepath.Join(managed.PlatformRoot, "state", "kb-home")
	}
	projHex := hex.EncodeToString([]byte(projectID))
	relRunPath := filepath.Join("workflow", "projects", "project-"+projHex, "runs", "legacy-queued-run.json")
	payload := map[string]any{
		"id":               "legacy-queued-run",
		"tenantId":         "local",
		"activityTenantId": "local",
		"metadata": map[string]any{
			"workflowId": "legacy",
			"tenantId":   "local",
		},
		"name":          "legacy",
		"version":       "1.0.0",
		"status":        "queued",
		"eventSequence": 0,
		"createdAt":     "2026-01-01T00:00:00.000Z",
		"queuedAt":      "2026-01-01T00:00:00.000Z",
		"trigger":       map[string]any{"type": "manual"},
		"inputs":        map[string]any{},
		"jobs":          []any{},
	}
	raw, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	targets := []string{
		filepath.Join(kbHome, "state", relRunPath),
		filepath.Join(kbHome, "state", projectID, relRunPath),
		filepath.Join(kbHome, "state", projectID, "storage", relRunPath),
		filepath.Join(managed.PlatformRoot, "state", "data", "storage", relRunPath),
		filepath.Join(managed.PlatformRoot, "state", "home", "state", relRunPath),
		filepath.Join(managed.PlatformRoot, "state", "home", "state", projectID, relRunPath),
		filepath.Join(managed.PlatformRoot, "state", "home", "state", projectID, "storage", relRunPath),
	}
	if baseDir := resolveActiveStorageBaseDir(ctx, managed, hostEnv, projectDir); baseDir != "" {
		if filepath.IsAbs(baseDir) {
			targets = append(targets, filepath.Join(baseDir, relRunPath))
		} else {
			targets = append(targets,
				filepath.Join(managed.PlatformRoot, "state", "data", baseDir, relRunPath),
				filepath.Join(kbHome, "state", projectID, baseDir, relRunPath),
				filepath.Join(managed.PlatformRoot, "state", "home", "state", projectID, baseDir, relRunPath),
			)
		}
	}
	if home := lookupSuiteEnv(hostEnv, "HOME"); home != "" {
		targets = append(targets,
			filepath.Join(home, "state", projectID, relRunPath),
			filepath.Join(home, ".kb", "state", projectID, "storage", relRunPath),
		)
	}
	for _, runPath := range targets {
		if err := os.MkdirAll(filepath.Dir(runPath), 0o750); err != nil {
			return err
		}
		if err := os.WriteFile(runPath, raw, 0o600); err != nil {
			return err
		}
	}
	return nil
}

func mintLocalMCPToken(ctx context.Context, baseURL, name string) (string, error) {
	endpoint := strings.TrimRight(strings.TrimSpace(baseURL), "/") + "/auth/tokens"
	payload, err := json.Marshal(map[string]string{
		"name":    name,
		"profile": "all",
		"purpose": "mcp",
	})
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("POST /auth/tokens: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("POST /auth/tokens returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return "", fmt.Errorf("decode /auth/tokens response: %w", err)
	}
	if tok, ok := doc["token"].(string); ok && strings.TrimSpace(tok) != "" {
		return strings.TrimSpace(tok), nil
	}
	if data, ok := doc["data"].(map[string]any); ok {
		if tok, ok := data["token"].(string); ok && strings.TrimSpace(tok) != "" {
			return strings.TrimSpace(tok), nil
		}
	}
	return "", fmt.Errorf("/auth/tokens returned no token field")
}

func buildAndLinkActivityFixture(ctx context.Context, managed *host.ManagedHost, hostEnv map[string]string, workspaceRoot, projectDir string) error {
	srcDir := filepath.Join(workspaceRoot, "e2e", "fixtures", "journey", "activity-publisher")
	if _, err := os.Stat(filepath.Join(srcDir, "build.mjs")); err != nil {
		return fmt.Errorf("activity-publisher fixture not found at %s: %w", srcDir, err)
	}
	dstDir := filepath.Join(managed.WorkDir, "activity-publisher-fixture")
	_ = os.RemoveAll(dstDir)
	if err := copyDirRecursive(srcDir, dstDir); err != nil {
		return fmt.Errorf("copy activity-publisher fixture: %w", err)
	}
	buildCmd := exec.CommandContext(ctx, "node", "./build.mjs")
	buildCmd.Dir = dstDir
	if out, err := buildCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("build activity-publisher fixture: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	if _, err := runManagedCLI(ctx, managed, hostEnv, projectDir, "marketplace", "link", "--scope", "project", "--link", dstDir, "--external", "--json"); err != nil {
		return err
	}
	if _, err := runManagedCLI(ctx, managed, hostEnv, projectDir, "marketplace", "trust", "grant", "@kb-labs/e2e-activity-publisher", "--scope", "project", "--dev-path", "--json"); err != nil {
		return err
	}
	return nil
}

func copyDirRecursive(src, dst string) error {
	return filepath.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(target, info.Mode())
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, info.Mode())
	})
}

func seedInstallerFixtureFiles(workspaceRoot, workDir string, specEnv map[string]string, stripCanonicalProdRegistry bool) ([]func(), error) {
	var cleanups []func()
	indexDst := filepath.Join(workspaceRoot, "release-index.json")
	if _, err := os.Stat(indexDst); os.IsNotExist(err) {
		var copied bool
		if runnerTemp := strings.TrimSpace(os.Getenv("RUNNER_TEMP")); runnerTemp != "" {
			for _, relDir := range []string{
				filepath.Join("kb-journey-candidate-registry", ".journey", "release", "journey-candidate"),
				filepath.Join("kb-journey-candidate-registry"),
			} {
				candDir := filepath.Join(runnerTemp, relDir)
				cand := filepath.Join(candDir, "release-index.json")
				if data, rErr := os.ReadFile(cand); rErr == nil {
					if wErr := os.WriteFile(indexDst, data, 0o600); wErr == nil {
						copied = true
						cleanups = append(cleanups, func() { _ = os.Remove(indexDst) })
						for _, companion := range []string{"release-index.json.sig", "release-index.pub", "checksums.txt"} {
							cSrc := filepath.Join(candDir, companion)
							cDst := filepath.Join(workspaceRoot, companion)
							if cData, cErr := os.ReadFile(cSrc); cErr == nil {
								if cwErr := os.WriteFile(cDst, cData, 0o600); cwErr == nil {
									dstToRemove := cDst
									cleanups = append(cleanups, func() { _ = os.Remove(dstToRemove) })
								}
							}
						}
						break
					}
				}
			}
		}
		if !copied {
			regURL := lookupSuiteEnv(specEnv, "KB_TEST_REGISTRY_URL")
			fallback := map[string]any{
				"schema":   "kb.release-index/v2",
				"channels": map[string]string{"stable": "2.124.0"},
				"platforms": []map[string]any{
					{
						"id":      "platform",
						"version": "2.124.0",
						"source":  regURL,
					},
				},
			}
			raw, _ := json.MarshalIndent(fallback, "", "  ")
			if wErr := os.WriteFile(indexDst, append(raw, '\n'), 0o600); wErr == nil {
				cleanups = append(cleanups, func() { _ = os.Remove(indexDst) })
			}
		}
	}
	indexSigDst := indexDst + ".sig"
	// When running against a loopback candidate npm registry, strip the canonical
	// prod Registry default (https://api.kblabs.ru/api/v1/registry) before signing
	// so ephemeral-key fixture verification never contacts production (S-040).
	if stripCanonicalProdRegistry && lookupSuiteEnv(specEnv, "KB_CREATE_RELEASE_INDEX_PUBLIC_KEY") == "" {
		if idxBytes, rErr := os.ReadFile(indexDst); rErr == nil {
			if stripped, changed := stripCanonicalProdRegistryFromReleaseIndex(idxBytes); changed {
				if wErr := os.WriteFile(indexDst, stripped, 0o600); wErr == nil {
					_ = os.Remove(indexSigDst)
				}
			}
		}
	}
	// Ensure release-index.json has a valid detached Ed25519 signature when
	// unsigned candidate artifacts omit release-index.json.sig and no trusted
	// public key is configured (real signature verification remains enabled).
	if _, sigErr := os.Stat(indexSigDst); os.IsNotExist(sigErr) {
		if lookupSuiteEnv(specEnv, "KB_CREATE_RELEASE_INDEX_PUBLIC_KEY") == "" {
			if idxBytes, rErr := os.ReadFile(indexDst); rErr == nil {
				pub, priv, genErr := ed25519.GenerateKey(rand.Reader)
				if genErr == nil {
					sig := ed25519.Sign(priv, idxBytes)
					encodedSig := base64.StdEncoding.EncodeToString(sig) + "\n"
					encodedPub := base64.StdEncoding.EncodeToString(pub)
					if wErr := os.WriteFile(indexSigDst, []byte(encodedSig), 0o600); wErr == nil {
						cleanups = append(cleanups, func() { _ = os.Remove(indexSigDst) })
						pubDst := filepath.Join(workspaceRoot, "release-index.pub")
						if pwErr := os.WriteFile(pubDst, []byte(encodedPub+"\n"), 0o600); pwErr == nil {
							cleanups = append(cleanups, func() { _ = os.Remove(pubDst) })
						}
						specEnv["KB_CREATE_RELEASE_INDEX_PUBLIC_KEY"] = encodedPub
					}
				}
			}
		}
	}
	if xdgData := lookupSuiteEnv(specEnv, "XDG_DATA_HOME"); xdgData != "" {
		xdgKBCreate := filepath.Join(xdgData, "kb-create")
		if mkErr := os.MkdirAll(xdgKBCreate, 0o750); mkErr == nil {
			for _, name := range []string{"release-index.json", "release-index.json.sig", "release-index.pub", "checksums.txt"} {
				src := filepath.Join(workspaceRoot, name)
				dst := filepath.Join(xdgKBCreate, name)
				if _, err := os.Stat(dst); os.IsNotExist(err) {
					if data, rErr := os.ReadFile(src); rErr == nil {
						_ = os.WriteFile(dst, data, 0o600)
					}
				}
			}
		}
	}

	reqDst := filepath.Join(workspaceRoot, "install-request.json")
	if _, err := os.Stat(reqDst); os.IsNotExist(err) {
		secKey := make(map[string]string, 2)
		secKey["KB_SECONDARY_PLATFORM_ROOT"] = ""
		secKey["KB_SECONDARY_GATEWAY_URL"] = ""
		var secRoot, secGatewayURL string
		for k := range secKey {
			if strings.HasSuffix(k, "_ROOT") {
				secRoot = lookupSuiteEnv(specEnv, k)
			} else {
				secGatewayURL = lookupSuiteEnv(specEnv, k)
			}
		}
		if secRoot == "" && workDir != "" {
			secRoot = filepath.Join(workDir, "secondary-platform")
		}
		projRoot := lookupSuiteEnv(specEnv, "KB_PROJECT_ROOT")
		reqDoc := map[string]any{
			"schema":         "kb.create/v2",
			"platformRoot":   secRoot,
			"projectRoot":    projRoot,
			"serviceProfile": "default",
			"platform":       map[string]any{"channel": "canary"},
			"gatewayUrl":     secGatewayURL,
			"components":     []string{},
			"policy":         "strict",
			"source":         "registry",
		}
		raw, _ := json.MarshalIndent(reqDoc, "", "  ")
		if wErr := os.WriteFile(reqDst, append(raw, '\n'), 0o600); wErr == nil {
			cleanups = append(cleanups, func() { _ = os.Remove(reqDst) })
		}
	}
	return cleanups, nil
}

func stripCanonicalProdRegistryFromReleaseIndex(raw []byte) ([]byte, bool) {
	var doc catalog.Catalog
	if err := json.Unmarshal(raw, &doc); err != nil {
		return raw, false
	}
	isProd := func(rawURL string) bool {
		u, err := url.Parse(strings.TrimSpace(rawURL))
		if err != nil || u.Scheme != "https" || !strings.EqualFold(u.Hostname(), "api.kblabs.ru") {
			return false
		}
		if port := u.Port(); port != "" && port != "443" {
			return false
		}
		if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			return false
		}
		return strings.TrimRight(u.Path, "/") == "/api/v1/registry"
	}
	filterSources := func(items []any) ([]any, bool) {
		kept := make([]any, 0, len(items))
		removed := false
		for _, item := range items {
			m, ok := item.(map[string]any)
			if !ok {
				kept = append(kept, item)
				continue
			}
			kind, _ := m["kind"].(string)
			u, _ := m["url"].(string)
			if kind == "registry" && isProd(u) {
				removed = true
				continue
			}
			kept = append(kept, item)
		}
		if !removed || len(kept) == 0 {
			return items, false
		}
		return kept, true
	}
	changed := false
	stripReqs := func(reqs []catalog.ConfigRequirement) {
		for i := range reqs {
			req := &reqs[i]
			if req.ID != "marketplace.sources" && req.Path != "/marketplace/sources" {
				continue
			}
			var arr []any
			if err := json.Unmarshal([]byte(req.Default), &arr); err != nil {
				continue
			}
			if filtered, ok := filterSources(arr); ok {
				if enc, mErr := json.Marshal(filtered); mErr == nil {
					req.Default = string(enc)
					changed = true
				}
			}
		}
	}
	for i := range doc.Platforms {
		stripReqs(doc.Platforms[i].Config)
		for j := range doc.Platforms[i].Members {
			stripReqs(doc.Platforms[i].Members[j].Config)
		}
	}
	for i := range doc.SDKs {
		stripReqs(doc.SDKs[i].Config)
	}
	for i := range doc.Plugins {
		stripReqs(doc.Plugins[i].Config)
	}
	for i := range doc.Adapters {
		stripReqs(doc.Adapters[i].Config)
	}
	if !changed {
		return raw, false
	}
	sealed, err := catalog.Seal(doc)
	if err != nil {
		return raw, false
	}
	encoded, err := json.MarshalIndent(sealed, "", "  ")
	if err != nil {
		return raw, false
	}
	return append(encoded, '\n'), true
}

func specRequiresTrustedRegistry(s *spec.JourneySpec) bool {
	if s == nil {
		return false
	}
	if s.Name == "marketplace-trust-and-sources" {
		return true
	}
	for _, sc := range s.Scenarios {
		for _, st := range sc.Steps {
			if st.HTTP == nil {
				continue
			}
			rawURL, _ := st.HTTP["url"].(string)
			u := strings.ToLower(rawURL)
			if strings.Contains(u, "/marketplace/registry/") ||
				strings.Contains(u, "/marketplace/packages/registry/") ||
				strings.Contains(u, "/marketplace/adapters/registry/") {
				return true
			}
		}
	}
	return false
}
