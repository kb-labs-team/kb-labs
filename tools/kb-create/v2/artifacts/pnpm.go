// Package artifacts contains V2's exact-artifact executor. It receives only
// immutable artifact versions from ResolvedInstallPlan; it never resolves npm
// tags, scans node_modules for product decisions, or imports legacy pm code.
package artifacts

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/installed"
	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/create/v2/semrange"
	"gopkg.in/yaml.v3"
)

type Runner interface {
	Run(context.Context, io.Writer, string, ...string) error
}

type CommandRunner struct {
	environment  []string
	corepackHome string
	registry     string
	offline      bool
	redactions   []string
	maxCapture   int
	runTool      func(context.Context, toolchain.Invocation) (toolchain.Result, error)
}

const externalCommandStderrTailBytes = 4096

type externalCommandFailure struct {
	exitCode      int
	stdoutTail    string
	stderrTail    string
	stdoutOmitted bool
	stderrOmitted bool
	cause         error
}

func (f *externalCommandFailure) Error() string { return f.cause.Error() }
func (f *externalCommandFailure) Unwrap() error { return f.cause }

func (r CommandRunner) Run(ctx context.Context, output io.Writer, name string, args ...string) error {
	var env []string
	if len(r.environment) > 0 {
		env = packageManagerEnvironment(os.Environ(), r.environment)
	} else if r.offline {
		env = packageManagerEnvironment(os.Environ(), offlineIsolationEnvironment())
	}
	var executable string
	if name == "pnpm" {
		var node, script string
		var err error
		if r.corepackHome == "" {
			node, script, err = toolchain.PnpmExecutable()
		} else {
			node, script, err = toolchain.PnpmExecutableAt(r.corepackHome)
		}
		if err != nil {
			if r.corepackHome == "" {
				return err
			}
			source := "Corepack's default npm registry"
			if !r.offline {
				var provision toolchain.Result
				provision, err = r.run(ctx, toolchain.Invocation{
					Tool: "corepack", Executable: "corepack", Args: []string{"install", "-g", "pnpm@" + toolchain.SupportedPnpm}, Env: env,
					Operation: toolchain.OperationPackageManager, SafeCaptureOutput: true, Redactions: r.redactions,
					MaxCapturedOutputBytes: r.maxCapture,
				})
				writeCapturedOutput(output, provision)
				if err == nil {
					node, script, err = toolchain.PnpmExecutableAt(r.corepackHome)
				}
			}
			if err != nil {
				var diagnostic *diag.Diag
				if errors.As(err, &diagnostic) {
					return diagnostic
				}
				failure := contracts.NewDiag(contracts.CodeApplyFailed, fmt.Sprintf("Could not provision pnpm %s from %s.", toolchain.SupportedPnpm, source), "Check the default npm registry and rerun the install command.", err)
				var commandFailure *toolchain.CommandError
				if errors.As(err, &commandFailure) {
					failure.Meta = map[string]any{
						"packageManagerExitCode":   fmt.Sprint(commandFailure.ExitCode),
						"packageManagerStderrTail": packageManagerStderrTail(commandFailure.StderrTail, commandFailure.StdoutOmitted, commandFailure.StderrOmitted),
					}
				}
				return failure
			}
		}
		executable = node
		args = append([]string{script}, args...)
	} else {
		executable = name
	}
	result, err := r.run(ctx, toolchain.Invocation{
		Tool: name, Executable: executable, Args: args, Env: env, Operation: toolchain.OperationPackageManager,
		SafeCaptureOutput: true, Redactions: r.redactions, MaxCapturedOutputBytes: r.maxCapture,
	})
	writeCapturedOutput(output, result)
	if err != nil {
		var commandFailure *toolchain.CommandError
		if errors.As(err, &commandFailure) {
			return &externalCommandFailure{
				exitCode: commandFailure.ExitCode, stdoutTail: commandFailure.StdoutTail, stderrTail: commandFailure.StderrTail,
				stdoutOmitted: commandFailure.StdoutOmitted, stderrOmitted: commandFailure.StderrOmitted, cause: err,
			}
		}
		return err
	}
	return nil
}

func (r CommandRunner) run(ctx context.Context, invocation toolchain.Invocation) (toolchain.Result, error) {
	if r.runTool != nil {
		return r.runTool(ctx, invocation)
	}
	return toolchain.Run(ctx, invocation)
}

func writeCapturedOutput(output io.Writer, result toolchain.Result) {
	if output != nil {
		_, _ = io.WriteString(output, result.Stdout)
		_, _ = io.WriteString(output, result.Stderr)
	}
}

func packageManagerStderrTail(stderr string, stdoutOmitted, stderrOmitted bool) string {
	var notices []string
	if stdoutOmitted {
		notices = append(notices, "captured stdout omitted because it exceeded the safe limit")
	}
	if stderrOmitted {
		notices = append(notices, "captured stderr omitted because it exceeded the safe limit")
	}
	if len(notices) == 0 {
		return tailText([]byte(stderr), externalCommandStderrTailBytes)
	}
	notice := strings.Join(notices, "; ")
	if len(notice) >= externalCommandStderrTailBytes {
		return tailText([]byte(notice), externalCommandStderrTailBytes)
	}
	available := externalCommandStderrTailBytes - len(notice) - 1
	if stderrOmitted {
		stderr = ""
	}
	tail := tailText([]byte(stderr), available)
	if tail == "" {
		return notice
	}
	return tail + "\n" + notice
}

func tailText(content []byte, limit int) string {
	value := strings.ToValidUTF8(diag.RedactText(string(content)), "�")
	data := []byte(value)
	if len(data) > limit {
		data = data[len(data)-limit:]
		for len(data) > 0 && !utf8.Valid(data) {
			data = data[1:]
		}
	}
	return strings.TrimRight(string(data), "\r\n")
}

func offlineIsolationEnvironment() []string {
	return []string{
		"npm_config_offline=true",
		"npm_config_userconfig=" + os.DevNull,
		"npm_config_globalconfig=" + os.DevNull,
	}
}

func packageManagerEnvironment(base, overrides []string) []string {
	owned := map[string]struct{}{
		"pnpm_home":       {},
		"npm_token":       {},
		"node_auth_token": {},
	}
	for _, entry := range overrides {
		name, _, _ := strings.Cut(entry, "=")
		owned[strings.ToLower(name)] = struct{}{}
	}
	result := make([]string, 0, len(base)+len(overrides))
	for _, entry := range base {
		name, _, _ := strings.Cut(entry, "=")
		if _, replaced := owned[strings.ToLower(name)]; !replaced {
			result = append(result, entry)
		}
	}
	return append(result, overrides...)
}

type PnpmConfig struct {
	Root                   string
	CacheRoot              string
	PackageManagerRoot     string
	Registry               string
	DefaultRegistry        string
	ReleaseCatalog         catalog.Verified
	PreviousReleaseCatalog *catalog.Verified
	MarketplaceRoot        string
	Offline                bool
	Redactions             []string
	Client                 *http.Client
	Runner                 Runner
	// Log receives package-manager output after bounded capture and redaction.
	Log io.Writer
}

type Pnpm struct {
	config PnpmConfig
}

// NewPnpm creates an installer only after every required path and the release
// catalog have been validated.
func NewPnpm(config PnpmConfig) (Pnpm, error) {
	for name, value := range map[string]string{
		"root": config.Root, "cache root": config.CacheRoot,
		"package-manager root": config.PackageManagerRoot,
	} {
		if strings.TrimSpace(value) == "" {
			cause := fmt.Errorf("package installer %s is required", name)
			return Pnpm{}, contracts.NewDiag(contracts.CodeApplyFailed, "Could not configure the package installer.",
				"Correct the installer configuration and retry the operation that requested package installation.", cause)
		}
	}
	if _, err := config.ReleaseCatalog.Catalog(); err != nil {
		return Pnpm{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "The package installer requires a verified release index.",
			"Provide a valid sealed release index and retry the operation that requested package installation.", err)
	}
	if config.PreviousReleaseCatalog != nil {
		if _, err := config.PreviousReleaseCatalog.Catalog(); err != nil {
			return Pnpm{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "The previous package release index is invalid.",
				"Provide a valid sealed previous release index and retry the operation that requested package installation.", err)
		}
	}
	return Pnpm{config: config}, nil
}

// pnpm refuses to run any dependency's install/postinstall script unless it
// is explicitly allow-listed, and treats even one unapproved script as a
// fatal error rather than a skip — so every package the exact-artifact set
// can pull in with a legitimate build step must be named here, not just the
// one that happens to be exercised by a given install. The standalone
// installed platform has no workspace manifest from which pnpm could inherit
// an existing approval, so this carries the same narrowly-scoped permissions
// the monorepo's own tooling already relies on into the executor invocation:
// better-sqlite3 (native binary, used by the shipped SQLite adapters),
// esbuild and unrs-resolver (native binaries pulled in transitively by
// tsup-based tooling).
//
// This is written into pnpm-workspace.yaml's `allowBuilds` map (the format
// `pnpm approve-builds --all` itself writes) rather than passed as a CLI
// `--allow-build=` flag: pnpm 11.4.0 (pinned in the E2E image and this
// repo's own packageManager field) mis-parses a comma-joined value as a
// single "name@version-union" spec — and therefore fails with pnpm's invalid
// version-union error — the moment the list has more than one
// entry and includes a scoped package (contains "@"). Confirmed directly
// against pnpm 11.4.0:
// the CLI flag breaks on this exact list (comma-joined or repeated), while
// this config file's `allowBuilds` map handles it cleanly.
var approvedNativeBuilds = []string{"better-sqlite3", "esbuild", "unrs-resolver"}

// pnpm 11.4 injects `node-gyp rebuild` for packages containing binding.gyp,
// even when their manifest sets gypfile:false. The first-party SQLite
// adapters pin this verified N-API release, which ships binaries for the
// supported host matrix. Keep the package-wide approval so other versions
// retain their native build fallback; deny only this exact verified release.
var prebuiltNativeBuildVersions = map[string][]string{
	"better-sqlite3": {"13.0.3"},
}

func (p Pnpm) Install(items []contracts.Artifact) error {
	verified, err := p.verifyTarballs(items)
	if err != nil {
		return err
	}
	return p.installVerified(items, verified)
}

// InstallWithRuntime installs direct roots and materializes an exact sealed
// platform runtime closure through overrides without promoting it to roots.
func (p Pnpm) InstallWithRuntime(items, runtimeItems []contracts.Artifact, runtimeProviders []string) error {
	allItems := append(append([]contracts.Artifact(nil), items...), runtimeItems...)
	verified, err := p.verifyTarballs(allItems)
	if err != nil {
		return err
	}
	return p.installVerifiedWithRuntime(items, runtimeItems, runtimeProviders, verified)
}

func (p Pnpm) installVerified(items []contracts.Artifact, verified map[string][]byte) error {
	return p.installVerifiedWithRuntime(items, nil, nil, verified)
}

func (p Pnpm) installVerifiedWithRuntime(items, runtimeItems []contracts.Artifact, runtimeProviders []string, verified map[string][]byte) error {
	allItems := append(append([]contracts.Artifact(nil), items...), runtimeItems...)
	for _, item := range allItems {
		data, ok := verified[item.SHA256]
		if !ok {
			continue
		}
		path := filepath.Join(p.config.CacheRoot, "packages", item.SHA256+".tgz")
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			return err
		}
		if err := os.WriteFile(path, data, 0o600); err != nil {
			return err
		}
	}
	if err := p.prepare(); err != nil {
		return err
	}
	if err := p.mergeMinimumReleaseAgeExclude(allItems); err != nil {
		return err
	}
	specs, err := p.specs(items)
	if err != nil {
		return err
	}
	if err := p.mergeSealedArtifactOverridesWithRuntime(allItems, runtimeItems, false); err != nil {
		return err
	}
	if err := p.mergePlatformRuntimePeerProviders(runtimeItems, runtimeProviders); err != nil {
		return err
	}
	if len(specs) == 0 {
		if err := p.materializeManifests(items); err != nil {
			return err
		}
		return p.verifyAndRecord(items)
	}
	if err := p.run("add", specs...); err != nil {
		return err
	}
	if err := p.materializeManifests(items); err != nil {
		return err
	}
	return p.verifyAndRecord(items)
}

func (p Pnpm) verifyTarballs(items []contracts.Artifact) (map[string][]byte, error) {
	verified := make(map[string][]byte)
	for _, item := range items {
		if item.IsBinary() || item.Tarball == "" {
			continue
		}
		if item.SHA256 == "" {
			return nil, fmt.Errorf("artifact %q tarball requires sha256", item.ID)
		}
		if p.config.CacheRoot == "" {
			return nil, fmt.Errorf("artifact %q tarball requires the install root shared cache", item.ID)
		}
		path := filepath.Join(p.config.CacheRoot, "packages", item.SHA256+".tgz")
		data, err := os.ReadFile(path)
		if os.IsNotExist(err) {
			if p.config.Offline {
				return nil, fmt.Errorf("offline package %s is absent from V2 cache", item.ID)
			}
			target := item.ResolvedURL
			if target == "" {
				return nil, fmt.Errorf("artifact %s lacks a resolved download URL", item.ID)
			}
			data, err = fetchArtifact(p.config.Client, item, target)
			if err != nil {
				return nil, err
			}
		} else if err != nil {
			return nil, err
		}
		if actual := fmt.Sprintf("%x", sha256.Sum256(data)); actual != item.SHA256 {
			if p.config.Offline {
				return nil, fmt.Errorf("package %s checksum mismatch in offline cache: expected %s, got %s", item.ID, item.SHA256, actual)
			}
			return nil, downloadFailure(item, item.ResolvedURL, fmt.Errorf("checksum mismatch: expected %s, got %s", item.SHA256, actual))
		}
		if integrity := item.Provenance.Integrity; integrity != "" && !matchesArchiveIntegrity(data, integrity) {
			return nil, downloadFailure(item, item.ResolvedURL, fmt.Errorf("SRI integrity does not match the exact archive bytes"))
		}
		verified[item.SHA256] = data
	}
	return verified, nil
}

func matchesArchiveIntegrity(data []byte, integrity string) bool {
	for _, token := range strings.Fields(integrity) {
		algorithm, expected, ok := strings.Cut(token, "-")
		if !ok {
			continue
		}
		var digest []byte
		switch algorithm {
		case "sha256":
			sum := sha256.Sum256(data)
			digest = sum[:]
		case "sha384":
			sum := sha512.Sum384(data)
			digest = sum[:]
		case "sha512":
			sum := sha512.Sum512(data)
			digest = sum[:]
		default:
			continue
		}
		if base64.StdEncoding.EncodeToString(digest) == expected {
			return true
		}
	}
	return false
}

func (p Pnpm) materializeManifests(items []contracts.Artifact) error {
	for _, item := range items {
		if item.IsBinary() {
			continue
		}
		if err := installed.Write(p.config.Root, item); err != nil {
			return err
		}
	}
	return nil
}
func (p Pnpm) Restore(items []contracts.Artifact) error {
	return p.RestoreWithRuntime(items, nil, nil)
}

func (p Pnpm) RestoreWithRuntime(items, runtimeItems []contracts.Artifact, runtimeProviders []string) error {
	allItems := append(append([]contracts.Artifact(nil), items...), runtimeItems...)
	verified, err := p.verifyTarballs(allItems)
	if err != nil {
		return err
	}
	for _, item := range allItems {
		data, ok := verified[item.SHA256]
		if !ok {
			continue
		}
		path := filepath.Join(p.config.CacheRoot, "packages", item.SHA256+".tgz")
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			return err
		}
		if err := os.WriteFile(path, data, 0o600); err != nil {
			return err
		}
	}
	if err := p.prepare(); err != nil {
		return err
	}
	if err := p.mergeMinimumReleaseAgeExclude(allItems); err != nil {
		return err
	}
	// Restore starts from the target generation's package-manager snapshot. Keep
	// its Marketplace archive overrides intact so the frozen lockfile and the
	// restored workspace remain a single, exact graph during offline rollback.
	if err := p.mergeSealedArtifactOverridesWithRuntime(allItems, runtimeItems, true); err != nil {
		return err
	}
	if err := p.mergePlatformRuntimePeerProviders(runtimeItems, runtimeProviders); err != nil {
		return err
	}
	restoreModules, finishRestore, err := p.prepareModulesRestore()
	if err != nil {
		return err
	}
	// Rollback must be able to repair a partial node_modules tree in a
	// non-interactive supervisor. Rebuilding from the snapshot lockfile also
	// avoids pnpm 11's stale "Already up to date" result when a link is missing.
	installArgs := []string{"--config.confirmModulesPurge=false"}
	if _, err := os.Stat(filepath.Join(p.config.Root, "pnpm-lock.yaml")); err == nil {
		installArgs = append(installArgs, "--frozen-lockfile")
	} else if !errors.Is(err, os.ErrNotExist) {
		if restoreModules {
			return finishRestore(err)
		}
		return err
	} else {
		// Older snapshots can predate the lockfile. Preserve their existing
		// restore behavior; a snapshot with a lockfile always uses it frozen.
	}
	if err := p.run("install", installArgs...); err != nil {
		if restoreModules {
			return finishRestore(err)
		}
		return err
	}
	if err := p.materializeManifests(items); err != nil {
		if restoreModules {
			return finishRestore(err)
		}
		return err
	}
	if err := p.verifyAndRecord(items); err != nil {
		if restoreModules {
			return finishRestore(err)
		}
		return err
	}
	if restoreModules {
		if err := finishRestore(nil); err != nil {
			return err
		}
	}
	return nil
}

type modulesRestoreJournal struct {
	Version    int    `json:"version"`
	State      string `json:"state"`
	HadModules bool   `json:"hadModules"`
}

// prepareModulesRestore moves the generated modules tree aside before a
// rollback install. pnpm 11 can report "Already up to date" without repairing
// a missing dependency link when its installed-state metadata is stale, so a
// rollback must materialize from the lockfile rather than trust that cache.
// The journal remains outside the package tree being cleaned and recovers
// interrupted transactions on the next rollback attempt.
func (p Pnpm) prepareModulesRestore() (bool, func(error) error, error) {
	modulesDir := filepath.Join(p.config.Root, "node_modules")
	transactionsRoot := modulesRestoreTransactionsPath(p.config.Root)
	if err := os.MkdirAll(transactionsRoot, 0o700); err != nil {
		return false, nil, err
	}
	info, err := os.Lstat(transactionsRoot)
	if err != nil {
		return false, nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false, nil, fmt.Errorf("package modules restore path is not a private directory")
	}
	if err := os.Chmod(transactionsRoot, 0o700); err != nil {
		return false, nil, err
	}
	for _, directory := range []string{p.config.Root, filepath.Join(p.config.Root, ".kb"), filepath.Join(p.config.Root, ".kb", "v2"), transactionsRoot} {
		if err := syncDirectory(directory); err != nil {
			return false, nil, err
		}
	}
	if err := recoverInterruptedModulesRestore(transactionsRoot, modulesDir); err != nil {
		return false, nil, err
	}
	transactionDir, err := os.MkdirTemp(transactionsRoot, "txn-")
	if err != nil {
		return false, nil, err
	}
	if err := syncDirectory(transactionsRoot); err != nil {
		_ = os.RemoveAll(transactionDir)
		return false, nil, err
	}
	_, statErr := os.Lstat(modulesDir)
	hadModules := statErr == nil
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		_ = os.Remove(transactionDir)
		return false, nil, statErr
	}
	if hadModules {
		info, err := os.Lstat(modulesDir)
		if err != nil {
			return false, nil, err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			_ = os.RemoveAll(transactionDir)
			return false, nil, fmt.Errorf("package modules restore requires a real directory")
		}
	}
	journal := modulesRestoreJournal{Version: 1, State: "prepared", HadModules: hadModules}
	if err := writeModulesRestoreJournal(transactionDir, journal); err != nil {
		_ = os.RemoveAll(transactionDir)
		return false, nil, err
	}
	backupModules := filepath.Join(transactionDir, "prior-node-modules")
	if hadModules {
		if err := os.Rename(modulesDir, backupModules); err != nil {
			_ = os.RemoveAll(transactionDir)
			return false, nil, err
		}
		if err := syncDirectory(p.config.Root); err != nil {
			return false, nil, err
		}
		if err := syncDirectory(transactionDir); err != nil {
			return false, nil, err
		}
	}
	finished := false
	finish := func(installErr error) error {
		if finished {
			return installErr
		}
		finished = true
		if installErr != nil {
			if err := recoverOneModulesRestore(modulesDir, transactionDir); err != nil {
				return fmt.Errorf("recover package modules after failed rollback install: %w (install error: %v)", err, installErr)
			}
			return installErr
		}
		journal.State = "committed"
		if err := writeModulesRestoreJournal(transactionDir, journal); err != nil {
			return fmt.Errorf("mark package modules restore committed: %w", err)
		}
		return cleanupCommittedModulesRestore(transactionsRoot, transactionDir)
	}
	return true, finish, nil
}

func modulesRestoreTransactionsPath(root string) string {
	return filepath.Join(root, ".kb", "v2", "module-restore-transactions")
}

func writeModulesRestoreJournal(transactionDir string, journal modulesRestoreJournal) error {
	data, err := json.Marshal(journal)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(transactionDir, ".journal-*")
	if err != nil {
		return err
	}
	temporaryPath := file.Name()
	defer os.Remove(temporaryPath)
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(temporaryPath, filepath.Join(transactionDir, "journal.json")); err != nil {
		return err
	}
	return syncDirectory(transactionDir)
}

func decodeModulesRestoreJournal(data []byte) (modulesRestoreJournal, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return modulesRestoreJournal{}, err
	}
	if len(fields) != 3 {
		return modulesRestoreJournal{}, fmt.Errorf("journal must contain exactly version, state, and hadModules")
	}
	var journal modulesRestoreJournal
	if raw, ok := fields["version"]; !ok {
		return journal, fmt.Errorf("journal version is required")
	} else if err := json.Unmarshal(raw, &journal.Version); err != nil {
		return journal, fmt.Errorf("journal version must be an integer: %w", err)
	}
	if raw, ok := fields["state"]; !ok {
		return journal, fmt.Errorf("journal state is required")
	} else if err := json.Unmarshal(raw, &journal.State); err != nil {
		return journal, fmt.Errorf("journal state must be a string: %w", err)
	}
	raw, ok := fields["hadModules"]
	if !ok {
		return journal, fmt.Errorf("journal hadModules is required")
	}
	switch string(bytes.TrimSpace(raw)) {
	case "true":
		journal.HadModules = true
	case "false":
		journal.HadModules = false
	default:
		return journal, fmt.Errorf("journal hadModules must be a boolean")
	}
	return journal, nil
}

func syncDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

// recoverInterruptedModulesRestore treats only the private transaction
// namespace as owned. Unknown, incomplete, or unsupported journals fail
// closed so a retry cannot delete a user-created tree.
func recoverInterruptedModulesRestore(transactionsRoot, modulesDir string) error {
	entries, err := os.ReadDir(transactionsRoot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var transactions []string
	var cleanupDirs []string
	for _, entry := range entries {
		path := filepath.Join(transactionsRoot, entry.Name())
		switch {
		case strings.HasPrefix(entry.Name(), "txn-"):
			if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
				return fmt.Errorf("package restore transaction is not a directory")
			}
			transactions = append(transactions, path)
		case strings.HasPrefix(entry.Name(), "cleanup-"):
			cleanupDirs = append(cleanupDirs, path)
		default:
			return fmt.Errorf("unrecognized package restore transaction entry")
		}
	}
	if len(transactions) > 1 {
		return fmt.Errorf("multiple interrupted package modules restores need manual inspection")
	}
	if len(transactions) == 0 {
		return removeModulesRestoreCleanupDirs(cleanupDirs)
	}
	transactionDir := transactions[0]
	journalPath := filepath.Join(transactionDir, "journal.json")
	data, err := os.ReadFile(journalPath)
	if errors.Is(err, os.ErrNotExist) {
		entries, readErr := os.ReadDir(transactionDir)
		if readErr != nil {
			return readErr
		}
		for _, entry := range entries {
			if !strings.HasPrefix(entry.Name(), ".journal-") {
				return fmt.Errorf("incomplete package restore journal has unrecognized contents")
			}
		}
		if err := os.RemoveAll(transactionDir); err != nil {
			return err
		}
		return syncDirectory(transactionsRoot)
	}
	if err != nil {
		return err
	}
	journal, err := decodeModulesRestoreJournal(data)
	if err != nil {
		return fmt.Errorf("decode interrupted package modules restore journal: %w", err)
	}
	if journal.Version != 1 || (journal.State != "prepared" && journal.State != "committed") {
		return fmt.Errorf("unsupported package modules restore journal")
	}
	if err := validateModulesRestoreContents(transactionDir, journal); err != nil {
		return err
	}
	if journal.State == "committed" {
		backupModules := filepath.Join(transactionDir, "prior-node-modules")
		if _, err := os.Lstat(modulesDir); errors.Is(err, os.ErrNotExist) && journal.HadModules {
			if _, backupErr := os.Lstat(backupModules); backupErr == nil {
				if err := os.Rename(backupModules, modulesDir); err != nil {
					return fmt.Errorf("restore prior package modules after committed tree disappeared: %w", err)
				}
				if err := syncDirectory(filepath.Dir(modulesDir)); err != nil {
					return err
				}
				if err := syncDirectory(transactionDir); err != nil {
					return err
				}
			} else if !errors.Is(backupErr, os.ErrNotExist) {
				return backupErr
			} else {
				cleanupPath := filepath.Join(transactionsRoot, "cleanup-"+strings.TrimPrefix(filepath.Base(transactionDir), "txn-"))
				if cleanupInfo, cleanupErr := os.Lstat(cleanupPath); cleanupErr == nil {
					if !cleanupInfo.IsDir() || cleanupInfo.Mode()&os.ModeSymlink != 0 {
						return fmt.Errorf("prior package modules cleanup entry is not a directory")
					}
					if err := os.Rename(cleanupPath, modulesDir); err != nil {
						return fmt.Errorf("restore prior package modules from cleanup after committed tree disappeared: %w", err)
					}
					if err := syncDirectory(transactionsRoot); err != nil {
						return err
					}
					if err := syncDirectory(filepath.Dir(modulesDir)); err != nil {
						return err
					}
				} else if !errors.Is(cleanupErr, os.ErrNotExist) {
					return cleanupErr
				}
			}
		} else if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err := cleanupCommittedModulesRestore(transactionsRoot, transactionDir); err != nil {
			return err
		}
		return removeModulesRestoreCleanupDirs(cleanupDirs)
	}
	if err := recoverOneModulesRestore(modulesDir, transactionDir); err != nil {
		return err
	}
	return removeModulesRestoreCleanupDirs(cleanupDirs)
}

func removeModulesRestoreCleanupDirs(cleanupDirs []string) error {
	for _, path := range cleanupDirs {
		if err := removeOwnedCleanupPath(path); err != nil {
			return fmt.Errorf("finish package modules backup cleanup: %w", err)
		}
	}
	if len(cleanupDirs) == 0 {
		return nil
	}
	return syncDirectory(filepath.Dir(cleanupDirs[0]))
}

func validateModulesRestoreContents(transactionDir string, journal modulesRestoreJournal) error {
	entries, err := os.ReadDir(transactionDir)
	if err != nil {
		return err
	}
	allowed := map[string]bool{"journal.json": true}
	if journal.HadModules {
		allowed["prior-node-modules"] = true
	}
	for _, entry := range entries {
		if !allowed[entry.Name()] && !strings.HasPrefix(entry.Name(), ".journal-") {
			return fmt.Errorf("package modules restore journal has unrecognized contents")
		}
	}
	if journal.HadModules {
		priorPath := filepath.Join(transactionDir, "prior-node-modules")
		if info, err := os.Lstat(priorPath); err == nil {
			if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("prior package modules backup is not a directory")
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

func recoverOneModulesRestore(modulesDir, transactionDir string) error {
	data, err := os.ReadFile(filepath.Join(transactionDir, "journal.json"))
	if err != nil {
		return err
	}
	journal, err := decodeModulesRestoreJournal(data)
	if err != nil {
		return err
	}
	if journal.Version != 1 || journal.State != "prepared" {
		return fmt.Errorf("cannot recover unsupported package modules restore state")
	}
	if err := validateModulesRestoreContents(transactionDir, journal); err != nil {
		return err
	}
	backupModules := filepath.Join(transactionDir, "prior-node-modules")
	if journal.HadModules {
		if _, err := os.Lstat(backupModules); err == nil {
			if err := os.RemoveAll(modulesDir); err != nil {
				return fmt.Errorf("remove partial package modules after interrupted restore: %w", err)
			}
			if err := os.Rename(backupModules, modulesDir); err != nil {
				return fmt.Errorf("restore package modules after interrupted restore: %w", err)
			}
			if err := syncDirectory(filepath.Dir(modulesDir)); err != nil {
				return err
			}
			if err := syncDirectory(transactionDir); err != nil {
				return err
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	} else if err := os.RemoveAll(modulesDir); err != nil {
		return fmt.Errorf("remove partial package modules after interrupted restore: %w", err)
	} else if err := syncDirectory(filepath.Dir(modulesDir)); err != nil {
		return err
	}
	if err := os.RemoveAll(transactionDir); err != nil {
		return err
	}
	return syncDirectory(filepath.Dir(transactionDir))
}

func cleanupCommittedModulesRestore(transactionsRoot, transactionDir string) error {
	backupModules := filepath.Join(transactionDir, "prior-node-modules")
	if _, err := os.Lstat(backupModules); err == nil {
		cleanupPath := filepath.Join(transactionsRoot, "cleanup-"+strings.TrimPrefix(filepath.Base(transactionDir), "txn-"))
		if err := os.Rename(backupModules, cleanupPath); err != nil {
			return fmt.Errorf("stage prior package modules for cleanup: %w", err)
		}
		if err := syncDirectory(transactionDir); err != nil {
			return err
		}
		if err := syncDirectory(transactionsRoot); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.RemoveAll(transactionDir); err != nil {
		return fmt.Errorf("remove committed package modules transaction: %w", err)
	}
	if err := syncDirectory(transactionsRoot); err != nil {
		return err
	}
	entries, err := os.ReadDir(transactionsRoot)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "cleanup-") {
			if err := removeOwnedCleanupPath(filepath.Join(transactionsRoot, entry.Name())); err != nil {
				return fmt.Errorf("remove prior package modules after successful rollback: %w", err)
			}
		}
	}
	return syncDirectory(transactionsRoot)
}

func removeOwnedCleanupPath(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return os.Remove(path)
	}
	return os.RemoveAll(path)
}

func (p Pnpm) verifyAndRecord(items []contracts.Artifact) error {
	verified, err := VerifyInstalledProvenance(p.config.Root, items)
	if err != nil {
		return err
	}
	return p.accept(verified)
}

func (p Pnpm) accept(verified VerifiedArtifactSet) error {
	if len(verified.Manifest().Packages) > 0 {
		return WriteInstalledProvenance(p.config.Root, verified.Manifest())
	}
	return nil
}
func (p Pnpm) Uninstall(items []contracts.Artifact) error {
	if err := p.prepare(); err != nil {
		return err
	}
	packages, err := packageNames(items)
	if err != nil {
		return err
	}
	if len(packages) == 0 {
		return nil
	}
	// Removing a package must use its manifest key, not its immutable tarball
	// spec. `specs` intentionally skips an already-installed artifact for the
	// idempotent install path; reusing it here previously made uninstall a
	// successful no-op for every installed package.
	return p.run("remove", packages...)
}

func (p Pnpm) run(command string, specs ...string) error {
	if p.config.Root == "" {
		return fmt.Errorf("V2 platform root is required")
	}
	args := []string{command, "--dir", p.config.Root, "--reporter=append-only"}
	// Pass the install-owned store explicitly as well as through the managed
	// environment. Marketplace invokes pnpm with --store-dir; matching that
	// precedence here keeps later mutations from switching node_modules stores.
	if p.config.PackageManagerRoot != "" {
		args = append(args, "--store-dir="+contracts.PackageManagerPnpmStoreDirectory(p.config.PackageManagerRoot))
	}
	if p.config.Offline && command != "remove" {
		args = append(args, "--offline")
	}
	// remove works exclusively on the already-installed lockfile. pnpm remove
	// does not accept the bare --offline flag, so pass --config.offline=true to
	// keep uninstall offline instead of hitting an unreachable registry.
	// In pnpm 11.4.0, nopt parses --config.minimumReleaseAge=0 as the truthy
	// string "0"; pass null to clear it, trust the existing lockfile, and skip
	// interactive modules purge prompts during local cleanup.
	if command == "remove" {
		args = append(args, "--config.offline=true", "--config.minimumReleaseAge=null", "--config.trustLockfile=true", "--config.confirmModulesPurge=false")
	}
	args = append(args, specs...)
	runner := p.config.Runner
	if runner == nil {
		if p.config.PackageManagerRoot == "" {
			return fmt.Errorf("pnpm package-manager state root is required")
		}
		runner = CommandRunner{environment: p.packageManagerEnvironment(), corepackHome: p.corepackHome(), registry: p.config.Registry, offline: p.config.Offline, redactions: p.config.Redactions}
	}
	log := p.config.Log
	if log == nil {
		log = io.Discard
	}
	if err := runner.Run(context.Background(), log, "pnpm", args...); err != nil {
		var diagnostic *diag.Diag
		if errors.As(err, &diagnostic) {
			return diagnostic
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() < 0 {
			failure := contracts.NewDiag(contracts.CodePackageManagerKilled, "The package manager was killed, likely out of memory. The tuned install peaked at 992.3 MiB RSS (the unbounded run reached 1.14 GiB); this install requires 1.20 GiB available memory.", "Free memory, then rerun `kb-create install`.", err)
			failure.Meta = map[string]any{"requiredAvailableMemory": "1.20 GiB", "unboundedPeakMemory": "1.14 GiB", "tunedPeakMemory": "992.3 MiB"}
			return failure
		}
		var commandFailure *externalCommandFailure
		if errors.As(err, &commandFailure) {
			cause := fmt.Errorf("pnpm %s exact artifacts: %w", command, err)
			rawStderrTail := strings.TrimSpace(commandFailure.stderrTail)
			rawStdoutTail := strings.TrimSpace(commandFailure.stdoutTail)
			diagnosticTail := commandFailure.stderrTail
			if rawStderrTail != "" {
				cause = fmt.Errorf("%w; pnpm stderr tail: %s", cause, rawStderrTail)
			} else if rawStdoutTail != "" {
				cause = fmt.Errorf("%w; pnpm stdout tail: %s", cause, rawStdoutTail)
				diagnosticTail = commandFailure.stdoutTail
			}
			stderrTail := packageManagerStderrTail(diagnosticTail, commandFailure.stdoutOmitted, commandFailure.stderrOmitted)
			humanMessage := "The package manager could not apply the exact artifacts."
			if command == "remove" && strings.TrimSpace(stderrTail) != "" {
				humanMessage = fmt.Sprintf("The package manager could not remove the exact artifacts: %s", stderrTail)
			} else if strings.TrimSpace(stderrTail) != "" {
				humanMessage = fmt.Sprintf("The package manager could not apply the exact artifacts: %s", stderrTail)
			}
			failure := contracts.NewDiag(contracts.CodeApplyFailed,
				humanMessage,
				"Read the installer log and fix the reported pnpm failure, then rerun `kb-create install`.",
				cause)
			failure.Meta = map[string]any{
				"packageManagerExitCode":   fmt.Sprint(commandFailure.exitCode),
				"packageManagerStderrTail": stderrTail,
			}
			return failure
		}
		return fmt.Errorf("pnpm %s exact artifacts: %w", command, err)
	}
	return nil
}

func (p Pnpm) packageManagerEnvironment() []string {
	root := p.config.PackageManagerRoot
	env := []string{
		"COREPACK_HOME=" + p.corepackHome(),
		"XDG_CACHE_HOME=" + filepath.Join(root, "xdg-cache"),
		"XDG_DATA_HOME=" + filepath.Join(root, "xdg-data"),
		"XDG_STATE_HOME=" + filepath.Join(root, "xdg-state"),
		"npm_config_cache=" + contracts.PackageManagerPnpmCacheDirectory(root),
		"npm_config_devdir=" + filepath.Join(root, "node-gyp"),
		"npm_config_store_dir=" + contracts.PackageManagerPnpmStoreDirectory(root),
		"PNPM_HOME=" + contracts.PackageManagerPnpmCacheDirectory(root),
		"PNPM_STORE_DIR=" + contracts.PackageManagerPnpmStoreDirectory(root),
	}
	if p.config.Offline {
		env = append(env, offlineIsolationEnvironment()...)
	} else {
		env = append(env, "npm_config_userconfig="+os.DevNull, "npm_config_globalconfig="+os.DevNull)
	}
	return env
}

func (p Pnpm) corepackHome() string { return filepath.Join(p.config.PackageManagerRoot, "corepack") }

func (p Pnpm) prepare() error {
	if p.config.Root == "" {
		return fmt.Errorf("V2 platform root is required")
	}
	if err := os.MkdirAll(p.config.Root, 0o750); err != nil {
		return err
	}
	if err := p.preparePackageJSON(); err != nil {
		return err
	}
	if err := p.prepareNpmrc(); err != nil {
		return err
	}
	return p.prepareWorkspaceYAML()
}

func (p Pnpm) prepareNpmrc() error {
	if p.config.Registry == "" && p.config.DefaultRegistry == "" {
		return nil
	}
	path := filepath.Join(p.config.Root, ".npmrc")
	data, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	filtered := make([]string, 0, len(lines)+2)
	for _, line := range lines {
		key, _, found := strings.Cut(line, "=")
		if found && ((p.config.Registry != "" && strings.TrimSpace(key) == "@kb-labs:registry") ||
			(p.config.DefaultRegistry != "" && strings.TrimSpace(key) == "registry")) {
			continue
		}
		if line != "" {
			filtered = append(filtered, line)
		}
	}
	if p.config.DefaultRegistry != "" {
		filtered = append(filtered, "registry="+p.config.DefaultRegistry)
	}
	if p.config.Registry != "" {
		filtered = append(filtered, "@kb-labs:registry="+p.config.Registry)
	}
	return os.WriteFile(path, []byte(strings.Join(filtered, "\n")+"\n"), 0o600)
}

func (p Pnpm) preparePackageJSON() error {
	path := filepath.Join(p.config.Root, "package.json")
	if _, err := os.Stat(path); err == nil {
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	// The launcher preflight deliberately supports the pnpm 11.x line, not one
	// particular patch release. Do not pin packageManager here: Corepack rejects
	// a supported newer pnpm when a generated project claims it must be exactly
	// 11.4.0, which made a later V2 update (and its rollback) impossible.
	data, _ := json.MarshalIndent(map[string]any{"name": "kb-platform", "private": true}, "", "  ")
	return os.WriteFile(path, append(data, '\n'), 0o600)
}

// prepareWorkspaceYAML creates the base settings only when the file is absent.
// Plan release-age exclusions are merged separately on every install/restore,
// preserving pnpm and user entries from previous operations.
func (p Pnpm) prepareWorkspaceYAML() error {
	path := filepath.Join(p.config.Root, "pnpm-workspace.yaml")
	if _, err := os.Stat(path); err == nil {
		return p.mergeNativeBuildPolicy(path)
	} else if !os.IsNotExist(err) {
		return err
	}
	if p.config.MarketplaceRoot != "" && p.config.MarketplaceRoot != p.config.Root {
		data, err := os.ReadFile(filepath.Join(p.config.MarketplaceRoot, "pnpm-workspace.yaml"))
		if err == nil {
			if err := os.WriteFile(path, data, 0o600); err != nil {
				return err
			}
			return p.mergeNativeBuildPolicy(path)
		}
		if !os.IsNotExist(err) {
			return fmt.Errorf("read previous pnpm workspace configuration: %w", err)
		}
	}
	var buf bytes.Buffer
	buf.WriteString("autoInstallPeers: false\n")
	buf.WriteString("minimumReleaseAge: 10080\n")
	buf.WriteString("strictDepBuilds: true\n")
	buf.WriteString("blockExoticSubdeps: true\n")
	buf.WriteString("childConcurrency: 1\n")
	buf.WriteString("networkConcurrency: 4\n")
	buf.WriteString("sideEffectsCache: false\n")
	buf.WriteString("allowBuilds:\n")
	for _, name := range approvedNativeBuilds {
		fmt.Fprintf(&buf, "  %q: true\n", name)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		return err
	}
	return p.mergeNativeBuildPolicy(path)
}

func (p Pnpm) mergeNativeBuildPolicy(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read pnpm workspace build policy: %w", err)
	}
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		return fmt.Errorf("parse pnpm workspace build policy: %w", err)
	}
	if len(document.Content) == 0 || document.Content[0].Kind != yaml.MappingNode {
		return fmt.Errorf("pnpm workspace build policy must be a mapping")
	}
	root := document.Content[0]
	var allowBuilds *yaml.Node
	for index := 0; index+1 < len(root.Content); index += 2 {
		if root.Content[index].Value == "allowBuilds" {
			allowBuilds = root.Content[index+1]
			break
		}
	}
	if allowBuilds == nil {
		allowBuilds = &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		root.Content = append(root.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "allowBuilds"}, allowBuilds)
	} else if allowBuilds.Kind != yaml.MappingNode {
		return fmt.Errorf("pnpm workspace allowBuilds must be a mapping")
	}
	changed := false
	setRootScalar := func(key, tag, value string) {
		for index := 0; index+1 < len(root.Content); index += 2 {
			if root.Content[index].Value != key {
				continue
			}
			valueNode := root.Content[index+1]
			if valueNode.Kind != yaml.ScalarNode || valueNode.Tag != tag || valueNode.Value != value {
				valueNode.Kind, valueNode.Tag, valueNode.Value = yaml.ScalarNode, tag, value
				changed = true
			}
			return
		}
		root.Content = append(root.Content,
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key},
			&yaml.Node{Kind: yaml.ScalarNode, Tag: tag, Value: value},
		)
		changed = true
	}
	setRootScalar("minimumReleaseAge", "!!int", "10080")
	setRootScalar("strictDepBuilds", "!!bool", "true")
	setRootScalar("blockExoticSubdeps", "!!bool", "true")
	set := func(name string, value bool) {
		for index := 0; index+1 < len(allowBuilds.Content); index += 2 {
			if allowBuilds.Content[index].Value != name {
				continue
			}
			valueNode := allowBuilds.Content[index+1]
			want := fmt.Sprint(value)
			if valueNode.Value != want || valueNode.Tag != "!!bool" {
				valueNode.Kind, valueNode.Tag, valueNode.Value = yaml.ScalarNode, "!!bool", want
				changed = true
			}
			return
		}
		allowBuilds.Content = append(allowBuilds.Content,
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: name},
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!bool", Value: fmt.Sprint(value)},
		)
		changed = true
	}
	for name, versions := range prebuiltNativeBuildVersions {
		for _, version := range versions {
			set(name+"@"+version, false)
		}
	}
	if !changed {
		return nil
	}
	updated, err := yaml.Marshal(&document)
	if err != nil {
		return fmt.Errorf("encode pnpm workspace build policy: %w", err)
	}
	return os.WriteFile(path, updated, 0o600)
}

// mergeMinimumReleaseAgeExclude trusts only exact versions in the verified
// plan. This lets pnpm install freshly published sealed artifacts without
// weakening its release-age policy for dependencies resolved outside the plan.
func (p Pnpm) mergeMinimumReleaseAgeExclude(items []contracts.Artifact) error {
	path := filepath.Join(p.config.Root, "pnpm-workspace.yaml")
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read pnpm workspace configuration: %w", err)
	}
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		return fmt.Errorf("parse pnpm workspace configuration: %w", err)
	}
	if len(document.Content) == 0 || document.Content[0].Kind != yaml.MappingNode {
		return fmt.Errorf("pnpm workspace configuration must be a YAML mapping")
	}
	root := document.Content[0]
	var exclusions *yaml.Node
	for i := 0; i+1 < len(root.Content); i += 2 {
		if root.Content[i].Value == "minimumReleaseAgeExclude" {
			exclusions = root.Content[i+1]
			break
		}
	}
	if exclusions == nil {
		exclusions = &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
		root.Content = append(root.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "minimumReleaseAgeExclude"}, exclusions)
	} else if exclusions.Kind != yaml.SequenceNode {
		return fmt.Errorf("pnpm workspace minimumReleaseAgeExclude must be a list")
	}
	previous := make(map[string]bool)
	pins := make(map[string]bool)
	if p.config.PreviousReleaseCatalog != nil {
		source, err := p.config.PreviousReleaseCatalog.Catalog()
		if err != nil {
			return fmt.Errorf("verify previous release index: %w", err)
		}
		for _, item := range source.Provenance {
			previous[item.Package+"@"+item.Version] = true
		}
		root := p.config.MarketplaceRoot
		if root == "" {
			root = p.config.Root
		}
		pins, err = marketplace.MarketplacePins(root)
		if err != nil {
			return fmt.Errorf("read Marketplace pins: %w", err)
		}
	}
	versionsByPackage := make(map[string]map[string]struct{}, len(exclusions.Content)+len(items))
	retained := make([]string, 0, len(exclusions.Content))
	for _, entry := range exclusions.Content {
		if entry.Kind != yaml.ScalarNode || entry.Tag != "!!str" {
			return fmt.Errorf("pnpm workspace minimumReleaseAgeExclude entries must be strings")
		}
		packageName, versions, ok := exactReleaseAgeExclusion(entry.Value)
		if !ok {
			retained = append(retained, entry.Value)
			continue
		}
		for _, version := range versions {
			key := packageName + "@" + version
			if !previous[key] || pins[key] {
				addExactReleaseAgeVersions(versionsByPackage, packageName, version)
			}
		}
	}
	for pin := range pins {
		name, versions, ok := exactReleaseAgeExclusion(pin)
		if !ok || len(versions) != 1 {
			return fmt.Errorf("Marketplace pin %q is not an exact package version", pin)
		}
		addExactReleaseAgeVersions(versionsByPackage, name, versions...)
	}
	source, err := p.config.ReleaseCatalog.Catalog()
	if err != nil {
		return fmt.Errorf("verify release index for package installation: %w", err)
	}
	for _, item := range source.Provenance {
		if _, err := semrange.ParseVersion(item.Version); err != nil {
			return fmt.Errorf("sealed package %s has invalid version: %w", item.Package, err)
		}
		addExactReleaseAgeVersions(versionsByPackage, item.Package, item.Version)
	}
	packages := make([]string, 0, len(versionsByPackage))
	for packageName := range versionsByPackage {
		packages = append(packages, packageName)
	}
	sort.Strings(packages)
	for _, packageName := range packages {
		versions := make([]string, 0, len(versionsByPackage[packageName]))
		for version := range versionsByPackage[packageName] {
			versions = append(versions, version)
		}
		sort.Strings(versions)
		retained = append(retained, packageName+"@"+strings.Join(versions, " || "))
	}
	exclusions.Content = exclusions.Content[:0]
	for _, entry := range retained {
		exclusions.Content = append(exclusions.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: entry})
	}
	merged, err := yaml.Marshal(&document)
	if err != nil {
		return fmt.Errorf("encode pnpm workspace configuration: %w", err)
	}
	if err := os.WriteFile(path, merged, 0o600); err != nil {
		return fmt.Errorf("write pnpm workspace configuration: %w", err)
	}
	return nil
}

func exactReleaseAgeExclusion(value string) (string, []string, bool) {
	separator := strings.LastIndex(value, "@")
	if separator < 1 {
		return "", nil, false
	}
	packageName := value[:separator]
	versions := strings.Split(value[separator+1:], "||")
	for index, version := range versions {
		version = strings.TrimSpace(version)
		if _, err := semrange.ParseVersion(version); err != nil {
			return "", nil, false
		}
		versions[index] = version
	}
	return packageName, versions, true
}

func addExactReleaseAgeVersions(target map[string]map[string]struct{}, packageName string, versions ...string) {
	if target[packageName] == nil {
		target[packageName] = make(map[string]struct{}, len(versions))
	}
	for _, version := range versions {
		target[packageName][version] = struct{}{}
	}
}

// mergeSealedArtifactOverrides makes kb-create the owner of pnpm's single-copy
// rule. Each sealed package name must resolve to its exact cached archive,
// including when it appears as a transitive dependency of another artifact.
func (p Pnpm) mergeSealedArtifactOverrides(items []contracts.Artifact) error {
	return p.mergeSealedArtifactOverridesMode(items, nil, false)
}

func (p Pnpm) mergeSealedArtifactOverridesPreservingMarketplace(items []contracts.Artifact) error {
	return p.mergeSealedArtifactOverridesMode(items, nil, true)
}

func (p Pnpm) mergeSealedArtifactOverridesWithRuntime(items, runtimeItems []contracts.Artifact, preserveMarketplace bool) error {
	return p.mergeSealedArtifactOverridesMode(items, runtimeItems, preserveMarketplace)
}

func isManagedPlatformRuntimeCachePath(value, relativePrefix, absolutePrefix string) bool {
	return strings.HasPrefix(value, relativePrefix) || strings.HasPrefix(value, absolutePrefix)
}

func sameFilePackageSpec(left, right, root string) bool {
	resolve := func(value string) (string, bool) {
		if !strings.HasPrefix(value, "file:") {
			return "", false
		}
		value = filepath.FromSlash(strings.TrimPrefix(value, "file:"))
		if !filepath.IsAbs(value) {
			value = filepath.Join(root, value)
		}
		absolute, err := filepath.Abs(value)
		if err != nil {
			return "", false
		}
		return filepath.Clean(absolute), true
	}
	leftPath, leftOK := resolve(left)
	rightPath, rightOK := resolve(right)
	if !leftOK || !rightOK {
		return false
	}
	if leftPath == rightPath {
		return true
	}
	leftRealPath, leftErr := filepath.EvalSymlinks(leftPath)
	rightRealPath, rightErr := filepath.EvalSymlinks(rightPath)
	return leftErr == nil && rightErr == nil && filepath.Clean(leftRealPath) == filepath.Clean(rightRealPath)
}

func (p Pnpm) sameCacheFilePackageSpec(left, right string) bool {
	resolveProjection := func(value string) string {
		if !strings.HasPrefix(value, "file:") || p.config.CacheRoot == "" {
			return value
		}
		raw := filepath.Clean(filepath.FromSlash(strings.TrimPrefix(value, "file:")))
		projection := filepath.Clean(filepath.Join(".kb", "v2", "cache"))
		if filepath.IsAbs(raw) || (raw != projection && !strings.HasPrefix(raw, projection+string(filepath.Separator))) {
			return value
		}
		relative := strings.TrimPrefix(raw, projection+string(filepath.Separator))
		return "file:" + filepath.ToSlash(filepath.Join(p.config.CacheRoot, relative))
	}
	return sameFilePackageSpec(resolveProjection(left), resolveProjection(right), p.config.Root)
}

func (p Pnpm) validateRuntimePackageOwnership(runtimeItems []contracts.Artifact, overrides *yaml.Node, packageCachePrefix string) error {
	runtimeSpecs := make(map[string]string, len(runtimeItems))
	for _, artifact := range runtimeItems {
		if artifact.IsBinary() || artifact.Tarball == "" {
			continue
		}
		if artifact.Package == "" || artifact.SHA256 == "" {
			return fmt.Errorf("runtime artifact %q must declare package and sha256", artifact.ID)
		}
		runtimeSpecs[artifact.Package] = "file:" + filepath.ToSlash(filepath.Join(p.config.CacheRoot, "packages", artifact.SHA256+".tgz"))
	}
	if len(runtimeSpecs) == 0 {
		return nil
	}
	managedPrefix := "file:" + filepath.ToSlash(filepath.Join(p.config.CacheRoot, "packages")) + "/"
	for packageName, expected := range runtimeSpecs {
		for i := 0; i+1 < len(overrides.Content); i += 2 {
			if overrides.Content[i].Value != packageName {
				continue
			}
			value := overrides.Content[i+1]
			if value.Kind != yaml.ScalarNode || (!p.sameCacheFilePackageSpec(value.Value, expected) &&
				!isManagedPlatformRuntimeCachePath(value.Value, "file:.kb/v2/cache/packages/", managedPrefix)) {
				return fmt.Errorf("platform runtime package %q conflicts with a user pnpm override", packageName)
			}
			break
		}
	}

	manifestPath := filepath.Join(p.config.Root, "package.json")
	data, err := os.ReadFile(manifestPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var manifest map[string]json.RawMessage
	if err := json.Unmarshal(data, &manifest); err != nil {
		return fmt.Errorf("parse package manifest before adding runtime overrides: %w", err)
	}
	managed := make(map[string]string)
	if raw := manifest[platformRuntimeProviderMetadataKey]; len(raw) > 0 {
		if err := json.Unmarshal(raw, &managed); err != nil || managed == nil {
			return fmt.Errorf("platform runtime provider ownership metadata is malformed")
		}
	}
	for _, section := range []string{"dependencies", "optionalDependencies", "devDependencies", "peerDependencies"} {
		var dependencies map[string]json.RawMessage
		if raw := manifest[section]; len(raw) > 0 {
			if err := json.Unmarshal(raw, &dependencies); err != nil || dependencies == nil {
				return fmt.Errorf("package manifest %s must be a mapping before adding runtime overrides", section)
			}
		}
		for packageName, expected := range runtimeSpecs {
			raw := dependencies[packageName]
			if len(raw) == 0 {
				continue
			}
			var current string
			if err := json.Unmarshal(raw, &current); err != nil {
				return fmt.Errorf("platform runtime package %q conflicts with a non-string user %s entry", packageName, section)
			}
			if p.sameCacheFilePackageSpec(current, expected) {
				continue
			}
			ownedSpec, wasManaged := managed[packageName]
			if section == "dependencies" && wasManaged && ownedSpec == current &&
				isManagedPlatformRuntimeCachePath(current, "file:.kb/v2/cache/packages/", managedPrefix) {
				continue
			}
			return fmt.Errorf("platform runtime package %q conflicts with an explicit user %s entry", packageName, section)
		}
	}
	return nil
}

func (p Pnpm) mergeSealedArtifactOverridesMode(items, runtimeItems []contracts.Artifact, preserveMarketplace bool) error {
	path := filepath.Join(p.config.Root, "pnpm-workspace.yaml")
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read pnpm workspace configuration: %w", err)
	}
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		return fmt.Errorf("parse pnpm workspace configuration: %w", err)
	}
	if len(document.Content) == 0 || document.Content[0].Kind != yaml.MappingNode {
		return fmt.Errorf("pnpm workspace configuration must be a YAML mapping")
	}
	sealed := make(map[string]string, len(items))
	for _, item := range items {
		if item.IsBinary() || item.Tarball == "" {
			continue
		}
		if item.Package == "" || item.SHA256 == "" {
			return fmt.Errorf("sealed artifact %q must declare package and sha256 for pnpm override", item.ID)
		}
		sealed[item.Package] = "file:" + filepath.ToSlash(filepath.Join(p.config.CacheRoot, "packages", item.SHA256+".tgz"))
	}
	if len(sealed) > 0 && p.config.CacheRoot == "" {
		return fmt.Errorf("sealed package overrides require the install root shared cache")
	}
	if len(sealed) == 0 && p.config.CacheRoot == "" {
		return nil
	}
	root := document.Content[0]
	var overrides *yaml.Node
	for i := 0; i+1 < len(root.Content); i += 2 {
		if root.Content[i].Value == "overrides" {
			overrides = root.Content[i+1]
			break
		}
	}
	if overrides == nil {
		overrides = &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		root.Content = append(root.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "overrides"}, overrides)
	} else if overrides.Kind != yaml.MappingNode {
		return fmt.Errorf("pnpm workspace overrides must be a mapping")
	}

	packageCachePrefix := ""
	if p.config.CacheRoot != "" {
		packageCachePrefix = "file:" + filepath.ToSlash(filepath.Join(p.config.CacheRoot, "packages")) + "/"
	}
	if len(runtimeItems) > 0 {
		if err := p.validateRuntimePackageOwnership(runtimeItems, overrides, packageCachePrefix); err != nil {
			return err
		}
	}
	marketplaceOverrides := map[string]string{}
	if !preserveMarketplace {
		var err error
		marketplaceOverrides, err = p.marketplaceRuntimeOverrideOwners()
		if err != nil {
			return err
		}
	}
	for i := 0; i+1 < len(overrides.Content); {
		name := overrides.Content[i].Value
		value := overrides.Content[i+1]
		_, replace := sealed[name]
		managed := false
		if value.Kind == yaml.ScalarNode {
			managed = isManagedPlatformRuntimeCachePath(value.Value, "file:.kb/v2/cache/packages/", packageCachePrefix)
			if !managed && !preserveMarketplace {
				if ownedSpec, ok := marketplaceOverrides[name]; ok {
					managed = p.sameMarketplaceRuntimeCacheSpec(value.Value, ownedSpec)
				}
			}
		}
		if replace || managed {
			overrides.Content = append(overrides.Content[:i], overrides.Content[i+2:]...)
			continue
		}
		i += 2
	}
	for _, name := range sortedKeys(sealed) {
		overrides.Content = append(overrides.Content,
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: name},
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: sealed[name]},
		)
	}
	merged, err := yaml.Marshal(&document)
	if err != nil {
		return fmt.Errorf("encode pnpm workspace configuration: %w", err)
	}
	if err := os.WriteFile(path, merged, 0o600); err != nil {
		return fmt.Errorf("write pnpm workspace configuration: %w", err)
	}
	if preserveMarketplace {
		return nil
	}
	return p.pruneMarketplaceRuntimeProviders()
}

// pruneMarketplaceRuntimeProviders removes only dependency entries recorded in
// the explicit ownership map and still pointing at the exact reserved archive.
// User entries that merely resemble Marketplace cache paths survive unchanged.
func (p Pnpm) pruneMarketplaceRuntimeProviders() error {
	manifestPath := filepath.Join(p.config.Root, "package.json")
	data, err := os.ReadFile(manifestPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var manifest map[string]json.RawMessage
	if err := json.Unmarshal(data, &manifest); err != nil {
		return fmt.Errorf("parse package manifest: %w", err)
	}
	owned := map[string]string{}
	if raw := manifest[marketplaceRuntimeProviderMetadataKey]; len(raw) > 0 {
		if err := json.Unmarshal(raw, &owned); err != nil || owned == nil {
			return fmt.Errorf("Marketplace runtime provider ownership metadata is malformed")
		}
	}
	ownedOverrides := map[string]string{}
	if raw := manifest[marketplaceRuntimeOverrideMetadataKey]; len(raw) > 0 {
		if err := json.Unmarshal(raw, &ownedOverrides); err != nil || ownedOverrides == nil {
			return fmt.Errorf("Marketplace runtime override ownership metadata is malformed")
		}
	}
	changed := false
	for _, section := range []string{"dependencies"} {
		var dependencies map[string]json.RawMessage
		if raw := manifest[section]; len(raw) > 0 {
			if err := json.Unmarshal(raw, &dependencies); err != nil {
				return fmt.Errorf("parse package manifest %s: %w", section, err)
			}
		}
		for name, ownedSpec := range owned {
			raw, exists := dependencies[name]
			var current string
			if exists && json.Unmarshal(raw, &current) == nil && p.sameMarketplaceRuntimeCacheSpec(current, ownedSpec) {
				delete(dependencies, name)
				changed = true
			}
			delete(owned, name)
			changed = true
		}
		if changed {
			encoded, err := json.Marshal(dependencies)
			if err != nil {
				return err
			}
			manifest[section] = encoded
		}
	}
	if len(ownedOverrides) > 0 {
		for name := range ownedOverrides {
			delete(ownedOverrides, name)
		}
		changed = true
	}
	if len(owned) == 0 {
		delete(manifest, marketplaceRuntimeProviderMetadataKey)
	} else {
		encodedOwned, err := json.Marshal(owned)
		if err != nil {
			return err
		}
		manifest[marketplaceRuntimeProviderMetadataKey] = encodedOwned
	}
	if len(ownedOverrides) == 0 {
		delete(manifest, marketplaceRuntimeOverrideMetadataKey)
	} else {
		encodedOverrides, err := json.Marshal(ownedOverrides)
		if err != nil {
			return err
		}
		manifest[marketplaceRuntimeOverrideMetadataKey] = encodedOverrides
	}
	if !changed {
		return nil
	}
	encoded, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(manifestPath, append(encoded, '\n'), 0o600)
}

func (p Pnpm) marketplaceRuntimeOverrideOwners() (map[string]string, error) {
	data, err := os.ReadFile(filepath.Join(p.config.Root, "package.json"))
	if errors.Is(err, os.ErrNotExist) {
		return map[string]string{}, nil
	}
	if err != nil {
		return nil, err
	}
	var manifest map[string]json.RawMessage
	if err := json.Unmarshal(data, &manifest); err != nil {
		return nil, fmt.Errorf("parse package manifest: %w", err)
	}
	owned := map[string]string{}
	if raw := manifest[marketplaceRuntimeOverrideMetadataKey]; len(raw) > 0 {
		if err := json.Unmarshal(raw, &owned); err != nil || owned == nil {
			return nil, fmt.Errorf("Marketplace runtime override ownership metadata is malformed")
		}
	}
	return owned, nil
}

func (p Pnpm) sameMarketplaceRuntimeCacheSpec(left, right string) bool {
	return p.isMarketplaceRuntimeCachePath(left) && p.isMarketplaceRuntimeCachePath(right) && p.sameCacheFilePackageSpec(left, right)
}

func (p Pnpm) isMarketplaceRuntimeCachePath(spec string) bool {
	if !strings.HasPrefix(spec, "file:") {
		return false
	}
	rawPath := filepath.Clean(filepath.FromSlash(strings.TrimPrefix(spec, "file:")))
	filename := filepath.Base(rawPath)
	if !strings.HasSuffix(filename, ".tgz") {
		return false
	}
	digest := strings.TrimSuffix(filename, ".tgz")
	if len(digest) != 64 || strings.ToLower(digest) != digest {
		return false
	}
	if _, err := hex.DecodeString(digest); err != nil {
		return false
	}
	projection := filepath.Clean(filepath.Join(".kb", "v2", "cache", "marketplace", "packages"))
	if !filepath.IsAbs(rawPath) && filepath.Dir(rawPath) == projection {
		return true
	}
	if p.config.CacheRoot == "" || !filepath.IsAbs(rawPath) {
		return false
	}
	cacheDir := filepath.Clean(filepath.Join(p.config.CacheRoot, "marketplace", "packages"))
	if filepath.Dir(rawPath) == cacheDir {
		return true
	}
	resolvedRawDir, rawErr := filepath.EvalSymlinks(filepath.Dir(rawPath))
	resolvedCacheDir, cacheErr := filepath.EvalSymlinks(cacheDir)
	return rawErr == nil && cacheErr == nil && filepath.Clean(resolvedRawDir) == filepath.Clean(resolvedCacheDir)
}

const platformRuntimeProviderMetadataKey = "kbCreatePlatformRuntimeProviders"
const marketplaceRuntimeProviderMetadataKey = "kbCreateMarketplaceRuntimeProviders"
const marketplaceRuntimeOverrideMetadataKey = "kbCreateMarketplaceRuntimeOverrides"

// mergePlatformRuntimePeerProviders materializes only peer-only platform
// closure packages at the workspace root. The private ownership map lets an
// update replace/remove our exact file dependencies while preserving user
// dependencies and user edits to formerly managed entries.
func (p Pnpm) mergePlatformRuntimePeerProviders(runtimeItems []contracts.Artifact, providers []string) error {
	path := filepath.Join(p.config.Root, "package.json")
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read platform package manifest for runtime peer providers: %w", err)
	}
	var manifest map[string]json.RawMessage
	if err := json.Unmarshal(data, &manifest); err != nil {
		return fmt.Errorf("parse platform package manifest for runtime peer providers: %w", err)
	}
	dependencies := make(map[string]json.RawMessage)
	if raw := manifest["dependencies"]; len(raw) > 0 {
		if err := json.Unmarshal(raw, &dependencies); err != nil || dependencies == nil {
			return fmt.Errorf("platform package manifest dependencies must be a mapping")
		}
	}
	managed := make(map[string]string)
	if raw := manifest[platformRuntimeProviderMetadataKey]; len(raw) > 0 {
		if err := json.Unmarshal(raw, &managed); err != nil || managed == nil {
			return fmt.Errorf("platform runtime peer provider ownership metadata is malformed")
		}
	}
	changed := false
	for packageName, previousSpec := range managed {
		var current string
		if raw := dependencies[packageName]; len(raw) > 0 && json.Unmarshal(raw, &current) == nil && p.sameCacheFilePackageSpec(current, previousSpec) {
			delete(dependencies, packageName)
			changed = true
		}
		if _, exists := managed[packageName]; exists {
			delete(managed, packageName)
			changed = true
		}
	}
	runtimeByPackage := make(map[string]contracts.Artifact, len(runtimeItems))
	for _, artifact := range runtimeItems {
		runtimeByPackage[artifact.Package] = artifact
	}
	seen := make(map[string]bool, len(providers))
	for _, packageName := range providers {
		artifact, ok := runtimeByPackage[packageName]
		if !ok || packageName == "" || seen[packageName] {
			return fmt.Errorf("platform runtime peer provider %q is not a unique exact sealed runtime artifact", packageName)
		}
		seen[packageName] = true
		if p.config.CacheRoot == "" {
			return fmt.Errorf("platform runtime peer provider %q requires the install root shared cache", packageName)
		}
		providerSpec := "file:" + filepath.ToSlash(filepath.Join(p.config.CacheRoot, "packages", artifact.SHA256+".tgz"))
		if raw := dependencies[packageName]; len(raw) > 0 {
			var existing string
			if json.Unmarshal(raw, &existing) != nil {
				return fmt.Errorf("platform runtime peer provider %q conflicts with a non-string user dependency", packageName)
			}
			if !p.sameCacheFilePackageSpec(existing, providerSpec) {
				return fmt.Errorf("platform runtime peer provider %q conflicts with an explicit user dependency", packageName)
			}
			continue // An identical pre-existing dependency remains user-owned.
		}
		encoded, err := json.Marshal(providerSpec)
		if err != nil {
			return err
		}
		dependencies[packageName] = encoded
		managed[packageName] = providerSpec
		changed = true
	}
	if !changed {
		return nil
	}
	encodedDependencies, err := json.Marshal(dependencies)
	if err != nil {
		return err
	}
	manifest["dependencies"] = encodedDependencies
	if len(managed) == 0 {
		delete(manifest, platformRuntimeProviderMetadataKey)
	} else {
		encodedManaged, err := json.Marshal(managed)
		if err != nil {
			return err
		}
		manifest[platformRuntimeProviderMetadataKey] = encodedManaged
	}
	encodedManifest, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(encodedManifest, '\n'), 0o600)
}

func sortedKeys(values map[string]string) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func (p Pnpm) specs(items []contracts.Artifact) ([]string, error) {
	seen := make(map[string]struct{}, len(items))
	result := make([]string, 0, len(items))
	for _, item := range items {
		if item.IsBinary() {
			continue
		}
		if item.Package == "" || item.Version == "" {
			return nil, fmt.Errorf("artifact %q must declare package and exact version", item.ID)
		}
		// Update is deliberately idempotent: pnpm add file:<tarball> can
		// rewrite an otherwise healthy lockfile and fail when the exact package
		// is already linked. Trust the installed package metadata, while still
		// installing missing or version-different artifacts.
		if p.installedExact(item.Package, item.Version) {
			continue
		}
		spec := item.Package + "@" + item.Version
		if item.Tarball != "" {
			path, err := p.tarball(item)
			if err != nil {
				return nil, err
			}
			spec = "file:" + path
		}
		if _, exists := seen[spec]; !exists {
			seen[spec] = struct{}{}
			result = append(result, spec)
		}
	}
	sort.Strings(result)
	return result, nil
}

func packageNames(items []contracts.Artifact) ([]string, error) {
	seen := make(map[string]struct{}, len(items))
	result := make([]string, 0, len(items))
	for _, item := range items {
		if item.IsBinary() {
			continue
		}
		if item.Package == "" || item.Version == "" {
			return nil, fmt.Errorf("artifact %q must declare package and exact version", item.ID)
		}
		if _, exists := seen[item.Package]; exists {
			continue
		}
		seen[item.Package] = struct{}{}
		result = append(result, item.Package)
	}
	sort.Strings(result)
	return result, nil
}

func (p Pnpm) installedExact(pkg, version string) bool {
	data, err := os.ReadFile(filepath.Join(p.config.Root, "node_modules", filepath.FromSlash(pkg), "package.json"))
	if err != nil {
		return false
	}
	var manifest struct {
		Version string `json:"version"`
	}
	return json.Unmarshal(data, &manifest) == nil && manifest.Version == version
}

func (p Pnpm) tarball(item contracts.Artifact) (string, error) {
	if item.SHA256 == "" {
		return "", fmt.Errorf("artifact %q tarball requires sha256", item.ID)
	}
	if p.config.CacheRoot == "" {
		return "", fmt.Errorf("artifact %q tarball requires the install root shared cache", item.ID)
	}
	path := filepath.Join(p.config.CacheRoot, "packages", item.SHA256+".tgz")
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		if p.config.Offline {
			return "", fmt.Errorf("offline package %s is absent from V2 cache", item.ID)
		}
		target := item.ResolvedURL
		if target == "" {
			return "", fmt.Errorf("artifact %s lacks a resolved download URL", item.ID)
		}
		data, err = fetchArtifact(p.config.Client, item, target)
		if err != nil {
			return "", err
		}
		if actual := fmt.Sprintf("%x", sha256.Sum256(data)); actual != item.SHA256 {
			return "", downloadFailure(item, target, fmt.Errorf("checksum mismatch: expected %s, got %s", item.SHA256, actual))
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			return "", err
		}
		if err := os.WriteFile(path+".tmp", data, 0o600); err != nil {
			return "", err
		}
		if err := os.Rename(path+".tmp", path); err != nil {
			return "", err
		}
	} else if err != nil {
		return "", err
	}
	if actual := fmt.Sprintf("%x", sha256.Sum256(data)); actual != item.SHA256 {
		return "", fmt.Errorf("package %s checksum mismatch: expected %s, got %s", item.ID, item.SHA256, actual)
	}
	return path, nil
}
