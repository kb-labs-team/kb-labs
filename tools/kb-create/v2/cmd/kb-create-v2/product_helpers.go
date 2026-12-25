package v2cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/gateway"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/versionroot"
	"github.com/kb-labs/create/v2/wizard"
	"github.com/spf13/cobra"
)

const defaultDocsBaseURL = "https://docs.kblabs.ru"

func docsBaseURL() string {
	if custom := strings.TrimSpace(os.Getenv("KB_DOCS_BASE_URL")); custom != "" {
		return strings.TrimRight(custom, "/")
	}
	return defaultDocsBaseURL
}

func docsErrorURL(code string) string {
	code = strings.TrimSpace(code)
	if code == "" {
		return docsBaseURL() + "/errors"
	}
	return docsBaseURL() + "/errors/" + code
}

type installerLogEntry struct {
	Timestamp      string `json:"timestamp"`
	Version        string `json:"version"`
	OS             string `json:"os"`
	Arch           string `json:"arch"`
	Operation      string `json:"operation"`
	Outcome        string `json:"outcome"`
	DurationMS     int64  `json:"durationMs"`
	CorrelationID  string `json:"correlationId,omitempty"`
	Code           string `json:"code,omitempty"`
	Message        string `json:"message,omitempty"`
	Reason         string `json:"reason,omitempty"`
	Hint           string `json:"hint,omitempty"`
	Cause          string `json:"cause,omitempty"`
	DocsURL        string `json:"docsUrl,omitempty"`
	LogPath        string `json:"logPath,omitempty"`
	DiagnosticPath string `json:"diagnosticPath,omitempty"`
}

func installerLogFilePath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(gateway.DataDir(home), "logs", "kb-create.jsonl"), nil
}

// recordInstallerLog appends one secret-redacted structured JSONL event for
// every kb-create operation so users and their AI agents always have an exact
// failure trail. It is strictly best-effort and never creates $HOME/.kb.
func recordInstallerLog(operation string, elapsed time.Duration, failure *diag.Diag) string {
	path, err := installerLogFilePath()
	if err != nil {
		return ""
	}
	entry := installerLogEntry{
		Timestamp:  time.Now().UTC().Format(time.RFC3339Nano),
		Version:    buildVersion,
		OS:         runtime.GOOS,
		Arch:       runtime.GOARCH,
		Operation:  operation,
		Outcome:    "ok",
		DurationMS: elapsed.Milliseconds(),
	}
	if failure != nil {
		entry.Outcome = "error"
		entry.CorrelationID = failure.CorrelationID
		entry.Code = failure.Code
		entry.Message = diag.RedactText(failure.Message)
		entry.Reason = diag.RedactText(failure.Reason)
		entry.Hint = diag.RedactText(failure.Hint)
		if failure.Cause != "" {
			entry.Cause = diag.RedactText(failure.Cause)
		}
		entry.DocsURL = docsErrorURL(failure.Code)
		if failure.Meta != nil {
			if lp, ok := failure.Meta["logPath"].(string); ok {
				entry.LogPath = lp
			}
			if dp, ok := failure.Meta["diagnosticPath"].(string); ok {
				entry.DiagnosticPath = dp
			}
		}
	}
	data, err := json.Marshal(entry)
	if err != nil {
		return ""
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return ""
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return ""
	}
	defer file.Close()
	if _, err := file.Write(append(data, '\n')); err != nil {
		return ""
	}
	return path
}

func withErrorDocLink(failure *diag.Diag) *diag.Diag {
	if failure == nil {
		return nil
	}
	link := docsErrorURL(failure.Code)
	if !strings.Contains(failure.Hint, link) {
		if strings.TrimSpace(failure.Hint) == "" {
			failure.Hint = "Docs: " + link
		} else {
			failure.Hint += " · Docs: " + link
		}
	}
	return failure
}

// withActionableRecovery ensures human-mode failures surface a concrete next
// step plus docs, log, and diagnostic dossier paths without mutating declared
// catalog Meta fields (preserving strict diagnostic envelope contracts).
func withActionableRecovery(failure *diag.Diag, logFile string, humanMode bool) *diag.Diag {
	if failure == nil {
		return nil
	}
	if !humanMode {
		return failure
	}
	if strings.TrimSpace(failure.Hint) == "" {
		failure.Hint = "Run `kb-create doctor` to inspect the installation."
	}
	withErrorDocLink(failure)
	if logFile != "" && !strings.Contains(failure.Hint, logFile) {
		failure.Hint += " · Log: " + logFile
	}
	if failure.Meta != nil {
		if dossierPath, ok := failure.Meta["diagnosticPath"].(string); ok && dossierPath != "" && !strings.Contains(failure.Hint, dossierPath) {
			failure.Hint += " · Diagnostic: " + dossierPath
		}
	}
	return failure
}

func browserOpenSuppressed(noOpen bool) bool {
	if noOpen {
		return true
	}
	if v := strings.TrimSpace(os.Getenv("KB_NO_OPEN")); v == "1" || strings.EqualFold(v, "true") {
		return true
	}
	if ci := strings.TrimSpace(os.Getenv("CI")); ci != "" && ci != "0" && !strings.EqualFold(ci, "false") {
		return true
	}
	return false
}

func openBrowserURL(target string) error {
	target = strings.TrimSpace(target)
	if target == "" {
		return nil
	}
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		return fmt.Errorf("refusing to open non-http URL %q", target)
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", target)
	case "linux":
		cmd = exec.Command("xdg-open", target)
	default:
		return fmt.Errorf("browser open is not supported on %s", runtime.GOOS)
	}
	return cmd.Start()
}

func renderProductSuccessCard(out io.Writer, studioURL string, hasStudio bool, mcpURL string, opened bool) error {
	var b strings.Builder
	b.WriteString("\n✓ KB Labs is ready\n")
	if hasStudio && studioURL != "" {
		suffix := ""
		if opened {
			suffix = "  (opening in browser…)"
		}
		fmt.Fprintf(&b, "\n  Studio      %s%s\n", studioURL, suffix)
	}
	if mcpURL != "" {
		fmt.Fprintf(&b, "  MCP Hub     %s\n", mcpURL)
	}
	b.WriteString("  CLI         kb --help\n")
	b.WriteString("\n  Next inside Studio:\n")
	b.WriteString("    1. Connect a Git repo (zero .kb/ files written)\n")
	b.WriteString("    2. Copy MCP config for Claude Code / Cursor / Codex\n")
	b.WriteString("    3. Ask your agent to run a task or build a plugin — approve in 1 click\n")
	fmt.Fprintf(&b, "\n  Docs        %s/getting-started  ·  kb-create doctor\n", docsBaseURL())
	if runtime.GOOS == "darwin" {
		b.WriteString("  Desktop     KB Labs Studio.app available at https://kblabs.ru/download\n")
	}
	_, err := io.WriteString(out, b.String())
	return err
}

func resolveInstalledStudioURL(root string, active contracts.InstallReceipt) string {
	_ = root
	hasStudio := false
	if active.Plan.Request.Components != nil {
		for _, c := range *active.Plan.Request.Components {
			if c == "studio" {
				hasStudio = true
				break
			}
		}
	}
	if !hasStudio {
		return ""
	}
	return recordedGatewayURL(active)
}

func runBareRootCommand(ctx context.Context, cmd *cobra.Command, deps commandDependencies) error {
	started := time.Now()
	failBare := func(failure *diag.Diag) error {
		logFile := recordInstallerLog("kb-create", time.Since(started), failure)
		return runSafely(func() error { return withActionableRecovery(failure, logFile, true) })
	}
	input := deps.InstallInput
	if input == nil {
		input = clikitcommand.FromCommand(cmd).Input()
	}
	out := deps.InstallOutput
	if out == nil {
		out = clikitcommand.FromCommand(cmd).ProgressWriter()
	}
	if jsonMode(cmd) || (!isTerminalReader(input) && os.Getenv("KB_CREATE_PRODUCT_UI") != "1") {
		return cmd.Help()
	}
	root, resolveDiag := resolvePlatformRoot("", deps.Executable)
	if resolveDiag != nil {
		return failBare(resolveDiag)
	}
	layout, err := versionroot.ForPlatformPath(root)
	if err != nil {
		return failBare(asDiag(err))
	}
	active, receiptErr := receipt.Read(layout.PlatformRoot())
	if receiptErr != nil {
		// Fresh install -> launch product setup wizard directly.
		res, failure := executeInstall(ctx, installCommandInput{
			Executable:   deps.Executable,
			UseProductUI: true,
			Arguments:    clikitcommand.Arguments(cmd),
		}, deps)
		if failure != nil {
			return failBare(failure)
		}
		recordInstallerLog("kb-create", time.Since(started), nil)
		_ = res
		return nil
	}

	// Already installed -> compact status + quick actions menu.
	status := wizard.InstalledStatus{
		Version:      active.Plan.ServiceGraph.PlatformVersion,
		Channel:      string(active.Plan.PlatformChannel),
		PlatformRoot: root,
		StudioURL:    resolveInstalledStudioURL(root, active),
	}
	if payload, statusErr := executeStatus(ctx, statusCommandInput{PlatformRoot: root, Executable: deps.Executable}); statusErr == nil {
		status.Running, _ = payload["running"].(bool)
		status.Healthy, _ = payload["reachable"].(bool)
		if studio, ok := payload["studioUrl"].(string); ok && studio != "" {
			status.StudioURL = studio
		}
	}

	action, menuErr := wizard.RunInstalledDashboard(input, out, status)
	if menuErr != nil {
		if errors.Is(menuErr, wizard.ErrCancelled) {
			return nil
		}
		return failBare(asDiag(menuErr))
	}
	switch action {
	case "open-studio":
		if deps.OpenBrowser != nil && status.StudioURL != "" && !browserOpenSuppressed(false) {
			_ = deps.OpenBrowser(status.StudioURL)
		}
		_, _ = fmt.Fprintf(out, "Studio: %s\n", status.StudioURL)
		recordInstallerLog("kb-create:open-studio", time.Since(started), nil)
		return nil
	case "start":
		_, failure := executeHostStart(ctx, hostCommand{PlatformRoot: root, Executable: deps.Executable, Version: buildVersion})
		if failure != nil {
			return failBare(failure)
		}
		_, _ = fmt.Fprintln(out, "KB Labs host started.")
		recordInstallerLog("kb-create:start", time.Since(started), nil)
		return nil
	case "restart":
		_, failure := executeHostRestart(ctx, hostCommand{PlatformRoot: root, Executable: deps.Executable, Version: buildVersion})
		if failure != nil {
			return failBare(failure)
		}
		_, _ = fmt.Fprintln(out, "KB Labs host restarted.")
		recordInstallerLog("kb-create:restart", time.Since(started), nil)
		return nil
	case "doctor":
		report, failure := executeDoctor(ctx, doctorCommandInput{Command: cmd, PlatformRoot: root, Executable: deps.Executable})
		if failure != nil {
			return failBare(failure)
		}
		_, _ = fmt.Fprintln(out, renderDoctor(report))
		recordInstallerLog("kb-create:doctor", time.Since(started), nil)
		return nil
	case "update":
		updated, failure := executeUpdate(ctx, updateCommandInput{Direct: directRequest{PlatformRoot: root}, Executable: deps.Executable, ArtifactRunner: deps.ArtifactRunner}, deps)
		if failure != nil {
			return failBare(failure)
		}
		_, _ = fmt.Fprintln(out, renderUpdate(updated))
		recordInstallerLog("kb-create:update", time.Since(started), nil)
		return nil
	case "reinstall":
		_, failure := executeInstall(ctx, installCommandInput{Direct: directRequest{PlatformRoot: root}, Executable: deps.Executable, UseProductUI: true}, deps)
		if failure != nil {
			return failBare(failure)
		}
		recordInstallerLog("kb-create:reinstall", time.Since(started), nil)
		return nil
	case "uninstall":
		var artifactInstaller = deps.Runtime.Artifacts
		removed, failure := executeUninstall(ctx, uninstallCommandInput{PlatformRoot: root, Executable: deps.Executable, Command: cmd, Artifacts: artifactInstaller, ArtifactRunner: deps.ArtifactRunner})
		if failure != nil {
			return failBare(failure)
		}
		_, _ = fmt.Fprintln(out, renderUninstall(removed))
		recordInstallerLog("kb-create:uninstall", time.Since(started), nil)
		return nil
	case "quit":
		return nil
	default:
		return nil
	}
}
