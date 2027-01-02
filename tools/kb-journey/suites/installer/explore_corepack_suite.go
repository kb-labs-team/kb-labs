// Package installer implements binary-backed Go Journey suites for installer
// and Corepack package-manager isolation verification.
package installer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	defaultHelpTimeout = 90 * time.Second
	layoutContractRel  = "tools/kb-create/v2/contracts/platform-layout.json"
)

// ExploreCorepackConfig configures the S-298.1 Corepack explore install suite.
type ExploreCorepackConfig struct {
	PlatformRoot string
	HomeDir      string
	RepoRoot     string
	LauncherBin  string
	Env          map[string]string
	HelpTimeout  time.Duration
}

// NewExploreCorepackSuite returns a Go Journey suite claiming S-298.1.
func NewExploreCorepackSuite(cfg ExploreCorepackConfig) *cases.Suite {
	resolved := normalizeExploreCorepackConfig(cfg)
	suite := cases.NewSuite("installer-explore-corepack")

	suite.Step("explore install exposes Marketplace Commit through Corepack", []string{"S-298.1"}, func(ctx *cases.Context) error {
		return runExploreCorepackCheck(ctx, resolved)
	})

	return suite
}

func lookupEnv(env map[string]string, key string) string {
	if env != nil {
		if v := strings.TrimSpace(env[key]); v != "" {
			return v
		}
	}
	return strings.TrimSpace(os.Getenv(key))
}

func normalizeExploreCorepackConfig(cfg ExploreCorepackConfig) ExploreCorepackConfig {
	out := cfg
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupEnv(out.Env, "KB_JOURNEY_PLATFORM_ROOT")
	}
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupEnv(out.Env, "KB_PLATFORM_ROOT")
	}
	if strings.TrimSpace(out.HomeDir) == "" {
		out.HomeDir = lookupEnv(out.Env, "HOME")
	}
	if strings.TrimSpace(out.RepoRoot) == "" {
		out.RepoRoot = lookupEnv(out.Env, "KB_JOURNEY_REPO_ROOT")
	}
	if strings.TrimSpace(out.LauncherBin) == "" && strings.TrimSpace(out.PlatformRoot) != "" {
		candidates := []string{
			filepath.Join(out.PlatformRoot, "current", ".kb", "v2", "bin", "kb"),
			filepath.Join(out.PlatformRoot, ".kb", "v2", "bin", "kb"),
			filepath.Join(out.PlatformRoot, "bin", "kb"),
		}
		out.LauncherBin = candidates[0]
		for _, candidate := range candidates {
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
				out.LauncherBin = candidate
				break
			}
		}
	}
	if out.HelpTimeout <= 0 {
		out.HelpTimeout = defaultHelpTimeout
	}
	return out
}

func runExploreCorepackCheck(ctx *cases.Context, cfg ExploreCorepackConfig) error {
	if strings.TrimSpace(cfg.PlatformRoot) == "" {
		return errors.New("platform root is required (configure PlatformRoot or KB_JOURNEY_PLATFORM_ROOT / KB_PLATFORM_ROOT)")
	}
	if strings.TrimSpace(cfg.HomeDir) == "" {
		return errors.New("HOME directory is required for user package-manager state checks")
	}
	repoRoot := cfg.RepoRoot
	if repoRoot == "" {
		detected, err := findRepoRoot()
		if err != nil {
			return err
		}
		repoRoot = detected
	}

	// 1. Receipt records @kb-labs/commit installed from Marketplace.
	receiptPath := filepath.Join(cfg.PlatformRoot, "current", ".kb", "v2", "receipt.json")
	receiptBytes, err := os.ReadFile(receiptPath)
	if err != nil {
		return fmt.Errorf("installed receipt could not be read: %w", err)
	}
	var receipt map[string]any
	if err := json.Unmarshal(receiptBytes, &receipt); err != nil {
		return fmt.Errorf("installed receipt is invalid JSON: %w", err)
	}
	if !hasCommitMarketplaceRecord(receipt) {
		return errors.New("explore install receipt does not record @kb-labs/commit from Marketplace")
	}

	// 2. Release-pinned Corepack pnpm package resides under platform-managed state.
	pnpmVersion, err := readPinnedPnpmVersion(filepath.Join(repoRoot, "package.json"))
	if err != nil {
		return err
	}
	pmRelPath, err := readInstallerPackageManagerPath(filepath.Join(repoRoot, layoutContractRel))
	if err != nil {
		return err
	}
	corepackPnpm := filepath.Join(cfg.PlatformRoot, pmRelPath, "corepack", "v1", "pnpm", pnpmVersion, "bin", "pnpm.cjs")
	if info, err := os.Stat(corepackPnpm); err != nil || info.IsDir() {
		return fmt.Errorf("release-pinned Corepack pnpm package is missing from platform-managed state: %s", corepackPnpm)
	}

	// 3. No user-level package-manager state created under HOME.
	for _, rel := range []string{
		filepath.Join(".cache", "node", "corepack"),
		filepath.Join(".local", "share", "pnpm"),
		filepath.Join(".cache", "pnpm"),
	} {
		target := filepath.Join(cfg.HomeDir, rel)
		if _, err := os.Lstat(target); err == nil {
			return fmt.Errorf("install created package-manager state under user HOME: %s", target)
		}
	}

	// 4. No standalone non-Corepack pnpm executable on PATH.
	searchPath := os.Getenv("PATH")
	if v, ok := cfg.Env["PATH"]; ok {
		searchPath = v
	}
	pnpmCLI := lookPathIn(searchPath, "pnpm")
	corepackCLI := lookPathIn(searchPath, "corepack")
	if pnpmCLI != "" && !isCorepackPnpmShim(pnpmCLI, corepackCLI) {
		return fmt.Errorf("PATH contains standalone pnpm executable instead of only Corepack: %s", pnpmCLI)
	}

	// 5. Run installed `kb commit --help` in a fresh temporary project directory.
	freshProject, err := os.MkdirTemp(cfg.HomeDir, "s298-fresh-project-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(freshProject) }()

	parent := ctx.Ctx
	if parent == nil {
		parent = context.Background()
	}
	cmdCtx, cancel := context.WithTimeout(parent, cfg.HelpTimeout)
	defer cancel()

	launcher := cfg.LauncherBin
	if launcher == "" {
		launcher = filepath.Join(cfg.PlatformRoot, "bin", "kb")
	}
	cmd := exec.CommandContext(cmdCtx, launcher, "commit", "--help")
	cmd.Dir = freshProject
	cmd.Env = mergeEnv(os.Environ(), cfg.Env)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	started := time.Now().UTC()
	runErr := cmd.Run()
	finished := time.Now().UTC()
	exitCode := 0
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return fmt.Errorf("run %s commit --help: %w", launcher, runErr)
		}
	}
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    launcher,
		Argv:       []string{"commit", "--help"},
		Cwd:        freshProject,
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     truncateOutput(stdout.String()),
		Stderr:     truncateOutput(stderr.String()),
	})

	return assertCommitHelpOutput(exitCode, stdout.String(), stderr.String(), freshProject)
}

func hasCommitMarketplaceRecord(receipt map[string]any) bool {
	installs, _ := receipt["marketplaceInstalls"].([]any)
	for _, raw := range installs {
		entry, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id, _ := entry["id"].(string)
		spec, _ := entry["spec"].(string)
		version, _ := entry["version"].(string)
		source, _ := entry["source"].(string)
		if id == "@kb-labs/commit" && version != "" && source != "" &&
			(spec == "@kb-labs/commit" || spec == "@kb-labs/commit@canary" || spec == "@kb-labs/commit@"+version) {
			return true
		}
	}
	return false
}

func readPinnedPnpmVersion(packageJSONPath string) (string, error) {
	raw, err := os.ReadFile(packageJSONPath)
	if err != nil {
		return "", fmt.Errorf("read workspace package.json: %w", err)
	}
	var doc struct {
		PackageManager string `json:"packageManager"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return "", err
	}
	if !strings.HasPrefix(doc.PackageManager, "pnpm@") {
		return "", fmt.Errorf("workspace packageManager %q does not declare a pinned pnpm version", doc.PackageManager)
	}
	ver := strings.TrimPrefix(doc.PackageManager, "pnpm@")
	if ver == "" {
		return "", errors.New("workspace packageManager pnpm version is empty")
	}
	return ver, nil
}

func readInstallerPackageManagerPath(layoutPath string) (string, error) {
	raw, err := os.ReadFile(layoutPath)
	if err != nil {
		return "", fmt.Errorf("read platform layout contract: %w", err)
	}
	var doc struct {
		PackageManagerStateDirectories struct {
			Installer struct {
				Path string `json:"path"`
			} `json:"installer"`
		} `json:"packageManagerStateDirectories"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return "", err
	}
	p := strings.TrimSpace(doc.PackageManagerStateDirectories.Installer.Path)
	if p == "" {
		return "", errors.New("platform layout contract missing packageManagerStateDirectories.installer.path")
	}
	return p, nil
}

func isCorepackPnpmShim(pnpmPath, corepackPath string) bool {
	if pnpmPath == "" || corepackPath == "" {
		return false
	}
	pnpmResolved, err := filepath.EvalSymlinks(pnpmPath)
	if err != nil {
		return false
	}
	corepackResolved, err := filepath.EvalSymlinks(corepackPath)
	if err != nil {
		return false
	}
	base := filepath.Base(pnpmResolved)
	if base != "pnpm.js" && base != "pnpm.cjs" {
		return false
	}
	pnpmRoot := findCorepackPackageRoot(pnpmResolved)
	return pnpmRoot != "" && pnpmRoot == findCorepackPackageRoot(corepackResolved)
}

func findCorepackPackageRoot(target string) string {
	dir := filepath.Dir(target)
	for {
		manifest := filepath.Join(dir, "package.json")
		if raw, err := os.ReadFile(manifest); err == nil {
			var doc struct {
				Name string `json:"name"`
			}
			if json.Unmarshal(raw, &doc) == nil && doc.Name == "corepack" {
				return dir
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}

func lookPathIn(pathEnv, name string) string {
	for _, dir := range filepath.SplitList(pathEnv) {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, name)
		info, err := os.Stat(candidate)
		if err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate
		}
	}
	return ""
}

func assertCommitHelpOutput(exitCode int, stdout, stderr, freshProject string) error {
	combined := stdout + "\n" + stderr
	if exitCode != 0 {
		return fmt.Errorf("kb commit --help failed in fresh project: %s", truncateOutput(combined))
	}
	lowerOut := strings.ToLower(stdout)
	if !strings.Contains(lowerOut, "usage:") &&
		!strings.Contains(lowerOut, "commands:") &&
		!strings.Contains(lowerOut, "options:") &&
		!strings.Contains(lowerOut, "commands") &&
		!strings.Contains(lowerOut, "pipeline") &&
		!strings.Contains(lowerOut, "commit plan") {
		return errors.New("kb commit --help returned successfully without command help output")
	}
	lowerAll := strings.ToLower(combined)
	for _, marker := range []string{"plugin_store_missing", "lock schema", "project lock schema"} {
		if strings.Contains(lowerAll, marker) {
			return fmt.Errorf("kb commit --help reported forbidden diagnostic %q", marker)
		}
	}
	if _, err := os.Lstat(filepath.Join(freshProject, "pnpm-lock.yaml")); err == nil {
		return errors.New("kb commit --help created a project pnpm-lock.yaml in the fresh project")
	}
	return nil
}

func findRepoRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, layoutContractRel)); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("could not locate repository root containing %s", layoutContractRel)
		}
		dir = parent
	}
}

func mergeEnv(base []string, overrides map[string]string) []string {
	m := make(map[string]string, len(base)+len(overrides))
	for _, entry := range base {
		if k, v, ok := strings.Cut(entry, "="); ok {
			m[k] = v
		}
	}
	for k, v := range overrides {
		m[k] = v
	}
	out := make([]string, 0, len(m))
	for k, v := range m {
		out = append(out, k+"="+v)
	}
	return out
}

func truncateOutput(s string) string {
	trimmed := strings.TrimSpace(s)
	if len(trimmed) > 500 {
		return trimmed[len(trimmed)-500:]
	}
	return trimmed
}
