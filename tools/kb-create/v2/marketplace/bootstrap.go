package marketplace

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"

	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/versionroot"
)

const (
	BootstrapSchema         = "kb.marketplace.bootstrap/v1"
	BootstrapResultSchema   = "kb.marketplace.bootstrap-result/v1"
	BootstrapProgressSchema = "kb.marketplace.bootstrap-progress/v1"
)

type BootstrapProgressEvent struct {
	Schema     string `json:"schema"`
	OpID       string `json:"opId"`
	Stage      string `json:"stage"`
	SourceKind string `json:"sourceKind,omitempty"`
	Completed  int    `json:"completed"`
	Total      int    `json:"total"`
	ElapsedMs  int64  `json:"elapsedMs"`
	Status     string `json:"status"`
}

var (
	safeProgressStages = map[string]struct{}{
		"validate": {}, "prepare": {}, "materialize": {}, "resolve": {}, "verify": {}, "commit": {}, "rollback": {}, "complete": {}, "heartbeat": {},
	}
	safeProgressSourceKinds = map[string]struct{}{
		"": {}, "registry": {}, "npm": {}, "mixed": {}, "local": {}, "cache": {},
	}
	safeProgressStatuses = map[string]struct{}{
		"started": {}, "running": {}, "ok": {}, "failed": {}, "heartbeat": {},
	}
)

var (
	marketplaceInstallCauseCodes    = regexp.MustCompile(`^Marketplace install failed \((NOT_FOUND|INSTALL_FAILED|RELEASE_TOO_FRESH|INTEGRITY_MISMATCH)\); package-manager recovery failed \((PNPM_OFFLINE_RECONCILE_FAILED|PACKAGE_MANAGER_STATE_RESTORE_FAILED)\)\.?$`)
	marketplaceInstallPrimaryCode   = regexp.MustCompile(`^Package manager operation failed \((NOT_FOUND|INSTALL_FAILED|RELEASE_TOO_FRESH|INTEGRITY_MISMATCH)\)\.?$`)
	safePackageManagerFailureStages = map[string]struct{}{
		"pnpm-add": {}, "post-add-manifest": {}, "post-add-lockfile": {}, "post-add-integrity-check": {}, "post-add-content-hash": {},
	}
	safePackageManagerErrnos = map[string]struct{}{
		"EACCES": {}, "EIO": {}, "EISDIR": {}, "EMFILE": {}, "ENFILE": {}, "ENOENT": {},
		"ENOSPC": {}, "ENOTDIR": {}, "EPERM": {}, "EROFS": {},
	}
	safePackageManagerSyscalls = map[string]struct{}{
		"access": {}, "chmod": {}, "chown": {}, "close": {}, "copyfile": {}, "fchmod": {}, "fchown": {}, "fdatasync": {}, "fstat": {},
		"fsync": {}, "ftruncate": {}, "futimes": {}, "lchown": {}, "link": {}, "lstat": {}, "mkdir": {}, "mkdtemp": {},
		"open": {}, "opendir": {}, "read": {}, "readdir": {}, "readlink": {}, "realpath": {}, "rename": {}, "rmdir": {},
		"scandir": {}, "spawn": {}, "stat": {}, "symlink": {}, "truncate": {}, "unlink": {}, "utimes": {}, "write": {},
	}
	safePackageManagerPathCategories = map[string]struct{}{
		"package-manager-executable": {}, "cache": {}, "store": {}, "project": {}, "native-addon": {}, "workspace": {}, "unknown": {},
	}
	safeRegistryDiagnosticReasons = map[string]struct{}{
		"REGISTRY_SOURCE_MISSING": {}, "REGISTRY_KEY_MISMATCH": {}, "REGISTRY_SOURCE_AMBIGUOUS": {},
		"REGISTRY_PROVENANCE_UNSUPPORTED": {}, "REGISTRY_ARCHIVE_UNAVAILABLE": {},
	}
	safePackageManagerDiagnostics = map[string]struct{}{
		"ERR_PNPM_ADDING_TO_ROOT": {}, "ERR_PNPM_FETCH_404": {}, "ERR_PNPM_LOCKFILE_CONFIG_MISMATCH": {},
		"ERR_PNPM_META_FETCH_FAIL": {}, "ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION": {}, "ERR_PNPM_NO_MATURE_MATCHING_VERSION": {},
		"ERR_PNPM_NO_OFFLINE_META": {}, "ERR_PNPM_NO_OFFLINE_TARBALL": {}, "ERR_PNPM_OUTDATED_LOCKFILE": {},
		"ERR_PNPM_PEER_DEP_ISSUES": {}, "ERR_PNPM_TARBALL_INTEGRITY": {}, "ERR_PNPM_TARBALL_INTEGRITY_FAILED": {},
		"ERR_PNPM_UNEXPECTED_STORE": {},
		"PNPM_OBSERVED_ECONNRESET": {}, "PNPM_OBSERVED_ECONNREFUSED": {}, "PNPM_OBSERVED_EHOSTUNREACH": {},
		"PNPM_OBSERVED_ENETUNREACH": {}, "PNPM_OBSERVED_ENOTFOUND": {}, "PNPM_OBSERVED_EAI_AGAIN": {},
		"PNPM_OBSERVED_ERRNO_EACCES": {}, "PNPM_OBSERVED_ERRNO_EIO": {}, "PNPM_OBSERVED_ERRNO_EISDIR": {},
		"PNPM_OBSERVED_ERRNO_EMFILE": {}, "PNPM_OBSERVED_ERRNO_ENFILE": {}, "PNPM_OBSERVED_ERRNO_ENOENT": {},
		"PNPM_OBSERVED_ERRNO_ENOSPC": {}, "PNPM_OBSERVED_ERRNO_ENOTDIR": {}, "PNPM_OBSERVED_ERRNO_EPERM": {},
		"PNPM_OBSERVED_ERRNO_EROFS":       {},
		"PNPM_ENOENT_STDERR_NDJSON_ERROR": {}, "PNPM_ENOENT_STDOUT_NDJSON_ERROR": {},
		"PNPM_ENOENT_STDERR_NDJSON_STACK": {}, "PNPM_ENOENT_STDOUT_NDJSON_STACK": {},
		"PNPM_ENOENT_STDERR_PLAINTEXT": {}, "PNPM_ENOENT_STDOUT_PLAINTEXT": {},
		"PNPM_ENOENT_STDERR_CWD":                       {},
		"PNPM_ENOENT_STDERR_PLAIN_ERROR_PREFIX_SHORT":  {},
		"PNPM_ENOENT_STDERR_PLAIN_ERROR_PREFIX_MEDIUM": {},
		"PNPM_ENOENT_STDERR_PLAIN_ERROR_PREFIX_LONG":   {},
		"PNPM_ENOENT_STDERR_PLAIN_CODE_PREFIX_SHORT":   {},
		"PNPM_ENOENT_STDERR_PLAIN_CODE_PREFIX_MEDIUM":  {},
		"PNPM_ENOENT_STDERR_PLAIN_CODE_PREFIX_LONG":    {},
		"PNPM_ENOENT_STDERR_PLAIN_STACK_LINE_SHORT":    {},
		"PNPM_ENOENT_STDERR_PLAIN_STACK_LINE_MEDIUM":   {},
		"PNPM_ENOENT_STDERR_PLAIN_STACK_LINE_LONG":     {},
		"PNPM_ENOENT_STDERR_PLAIN_EMBEDDED_SHORT":      {},
		"PNPM_ENOENT_STDERR_PLAIN_EMBEDDED_MEDIUM":     {},
		"PNPM_ENOENT_STDERR_PLAIN_EMBEDDED_LONG":       {},
		"PNPM_ENOENT_STDOUT_PLAIN_ERROR_PREFIX_SHORT":  {},
		"PNPM_ENOENT_STDOUT_PLAIN_ERROR_PREFIX_MEDIUM": {},
		"PNPM_ENOENT_STDOUT_PLAIN_ERROR_PREFIX_LONG":   {},
		"PNPM_ENOENT_STDOUT_PLAIN_CODE_PREFIX_SHORT":   {},
		"PNPM_ENOENT_STDOUT_PLAIN_CODE_PREFIX_MEDIUM":  {},
		"PNPM_ENOENT_STDOUT_PLAIN_CODE_PREFIX_LONG":    {},
		"PNPM_ENOENT_STDOUT_PLAIN_STACK_LINE_SHORT":    {},
		"PNPM_ENOENT_STDOUT_PLAIN_STACK_LINE_MEDIUM":   {},
		"PNPM_ENOENT_STDOUT_PLAIN_STACK_LINE_LONG":     {},
		"PNPM_ENOENT_STDOUT_PLAIN_EMBEDDED_SHORT":      {},
		"PNPM_ENOENT_STDOUT_PLAIN_EMBEDDED_MEDIUM":     {},
		"PNPM_ENOENT_STDOUT_PLAIN_EMBEDDED_LONG":       {},

		"PNPM_ENOENT_STDERR_PLAIN_ERROR_PREFIX": {},
		"PNPM_ENOENT_STDERR_PLAIN_CODE_PREFIX":  {},
		"PNPM_ENOENT_STDERR_PLAIN_STACK_LINE":   {},
		"PNPM_ENOENT_STDERR_PLAIN_EMBEDDED":     {},
		"PNPM_ENOENT_STDOUT_PLAIN_ERROR_PREFIX": {},
		"PNPM_ENOENT_STDOUT_PLAIN_CODE_PREFIX":  {},
		"PNPM_ENOENT_STDOUT_PLAIN_STACK_LINE":   {},
		"PNPM_ENOENT_STDOUT_PLAIN_EMBEDDED":     {},

		"PNPM_ENOENT_STDERR_PLAIN_OPEN":     {},
		"PNPM_ENOENT_STDERR_PLAIN_STAT":     {},
		"PNPM_ENOENT_STDERR_PLAIN_LSTAT":    {},
		"PNPM_ENOENT_STDERR_PLAIN_SCANDIR":  {},
		"PNPM_ENOENT_STDERR_PLAIN_ACCESS":   {},
		"PNPM_ENOENT_STDERR_PLAIN_SPAWN":    {},
		"PNPM_ENOENT_STDERR_PLAIN_READLINK": {},
		"PNPM_ENOENT_STDERR_PLAIN_REALPATH": {},
		"PNPM_ENOENT_STDERR_PLAIN_MKDIR":    {},
		"PNPM_ENOENT_STDERR_PLAIN_RENAME":   {},
		"PNPM_ENOENT_STDOUT_PLAIN_OPEN":     {},
		"PNPM_ENOENT_STDOUT_PLAIN_STAT":     {},
		"PNPM_ENOENT_STDOUT_PLAIN_LSTAT":    {},
		"PNPM_ENOENT_STDOUT_PLAIN_SCANDIR":  {},
		"PNPM_ENOENT_STDOUT_PLAIN_ACCESS":   {},
		"PNPM_ENOENT_STDOUT_PLAIN_SPAWN":    {},
		"PNPM_ENOENT_STDOUT_PLAIN_READLINK": {},
		"PNPM_ENOENT_STDOUT_PLAIN_REALPATH": {},
		"PNPM_ENOENT_STDOUT_PLAIN_MKDIR":    {},
		"PNPM_ENOENT_STDOUT_PLAIN_RENAME":   {},

		"PNPM_OPERATION_TIMEOUT": {}, "PNPM_OBSERVED_TLS_CERTIFICATE_ERROR": {},
		"PNPM_OBSERVED_HTTP_401": {}, "PNPM_OBSERVED_HTTP_403": {}, "PNPM_OBSERVED_HTTP_408": {},
		"PNPM_OBSERVED_HTTP_429": {}, "PNPM_OBSERVED_HTTP_500": {}, "PNPM_OBSERVED_HTTP_502": {},
		"PNPM_OBSERVED_HTTP_503": {}, "PNPM_OBSERVED_HTTP_504": {},
		"No recognized pnpm error code": {},
	}
)

type BootstrapPnpm struct {
	Node         string `json:"node"`
	Script       string `json:"script"`
	CorepackHome string `json:"corepackHome"`
	Offline      bool   `json:"offline"`
	CacheDir     string `json:"cacheDir"`
	StoreDir     string `json:"storeDir"`
}

type BootstrapSealedArtifact struct {
	Package string `json:"package"`
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

type BootstrapPlatformRuntimeArtifact struct {
	Package   string `json:"package"`
	Version   string `json:"version"`
	SHA256    string `json:"sha256"`
	Integrity string `json:"integrity"`
}

type BootstrapAdapterPin struct {
	ID                  string                         `json:"id"`
	Package             string                         `json:"package"`
	Version             string                         `json:"version"`
	SHA256              string                         `json:"sha256"`
	Integrity           string                         `json:"integrity"`
	Source              contracts.MarketplaceSourcePin `json:"source"`
	RuntimeDependencies []contracts.RuntimeDependency  `json:"runtimeDependencies,omitempty"`
}

type BootstrapRequest struct {
	Schema                   string                             `json:"schema"`
	Adapters                 []BootstrapAdapterPin              `json:"adapters"`
	PreservedEntries         []PreservedEntry                   `json:"preservedEntries,omitempty"`
	SealedArtifacts          []BootstrapSealedArtifact          `json:"sealedArtifacts"`
	PlatformRuntimeArtifacts []BootstrapPlatformRuntimeArtifact `json:"platformRuntimeArtifacts"`
	PlatformRuntimeCacheRoot string                             `json:"platformRuntimeCacheRoot"`
	Pnpm                     BootstrapPnpm                      `json:"pnpm"`
	MutationLock             *MutationLockToken                 `json:"mutationLock,omitempty"`
}

type BootstrapSource struct {
	Kind string `json:"kind"`
	URL  string `json:"url"`
}

type BootstrapInstalled struct {
	ID              string          `json:"id"`
	Kind            string          `json:"kind"`
	Package         string          `json:"package"`
	Version         string          `json:"version"`
	SHA256          string          `json:"sha256"`
	Integrity       string          `json:"integrity"`
	Source          BootstrapSource `json:"source"`
	SignatureStatus string          `json:"signatureStatus"`
	Enabled         bool            `json:"enabled"`
	ManagedBy       string          `json:"managedBy,omitempty"`
	ResolvedPath    string          `json:"resolvedPath,omitempty"`
}

type BootstrapResult struct {
	Schema    string               `json:"schema"`
	Installed []BootstrapInstalled `json:"installed"`
}

type BootstrapEnvelope struct {
	OK    bool             `json:"ok"`
	Data  *BootstrapResult `json:"data,omitempty"`
	Error *struct {
		Code    string         `json:"code"`
		Message string         `json:"message"`
		Cause   string         `json:"cause,omitempty"`
		Hint    string         `json:"hint,omitempty"`
		Details map[string]any `json:"details,omitempty"`
	} `json:"error,omitempty"`
}

type BootstrapRunner func(context.Context, toolchain.Invocation) (toolchain.Result, error)

// MachineBootstrapper calls the staged Marketplace app's one-shot command.
// Resolution and package placement remain owned by Marketplace.
type MachineBootstrapper struct {
	NodePath           string
	PnpmScript         string
	Runner             BootstrapRunner
	Offline            bool
	MutationLock       MutationLockToken
	MarketplaceSources *contracts.MarketplaceSources
	// ProgressWriter receives validated, redacted kb.marketplace.bootstrap-progress/v1
	// NDJSON lines streamed live from stderr while the bootstrap subprocess runs.
	ProgressWriter io.Writer
	// ProgressHandler receives each validated, redacted bootstrap progress event live.
	ProgressHandler func(BootstrapProgressEvent)
}

// bootstrapInstallFailure carries only values checked against the local enum
// allowlists. Raw Marketplace paths and output never cross this boundary.
type bootstrapInstallFailure struct {
	message           string
	details           map[string]string
	structuredDetails map[string]any
	resourceState     map[string]bool
}

func (failure *bootstrapInstallFailure) Error() string { return failure.message }

func (failure *bootstrapInstallFailure) MarketplacePackageManagerDetails() map[string]string {
	return failure.details
}

func (failure *bootstrapInstallFailure) MarketplaceRegistryDiagnosticDetails() map[string]any {
	return failure.structuredDetails
}

// PostFailureResourceState reports only whether the resources could be statted
// after the subprocess returned. It does not identify the cause of the failure.
func (failure *bootstrapInstallFailure) PostFailureResourceState() map[string]bool {
	return failure.resourceState
}

func postFailureResourceState(stageRoot string, pnpm BootstrapPnpm) map[string]bool {
	exists := func(path string) bool {
		_, err := os.Stat(path)
		return err == nil
	}
	return map[string]bool{
		"stageRootAccessible": exists(stageRoot),
		"nodeAccessible":      exists(pnpm.Node),
		"scriptAccessible":    exists(pnpm.Script),
		"storeAccessible":     exists(pnpm.StoreDir),
		"pnpmHomeAccessible":  exists(pnpm.CacheDir),
		"npmCacheAccessible":  exists(filepath.Join(filepath.Dir(pnpm.CorepackHome), "npm-cache")),
		"xdgCacheAccessible":  exists(filepath.Join(filepath.Dir(pnpm.CorepackHome), "xdg-cache")),
	}
}

func (bootstrapper MachineBootstrapper) Bootstrap(ctx context.Context, stageRoot string, pins []contracts.MarketplacePackagePin, preserved []PreservedEntry, sealed, platformRuntime []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
	if stageRoot == "" || len(pins) == 0 && len(preserved) == 0 {
		return nil, fmt.Errorf("Marketplace bootstrap requires a staged root and default pins or preserved entries")
	}
	if bootstrapper.MutationLock.Path == "" || bootstrapper.MutationLock.Token == "" {
		return nil, fmt.Errorf("Marketplace bootstrap requires an active mutation lease")
	}
	nodePath, pnpmScript := bootstrapper.NodePath, bootstrapper.PnpmScript
	layout, err := versionroot.ForPlatformPath(stageRoot)
	if err != nil {
		return nil, fmt.Errorf("resolve staged package-manager state: %w", err)
	}
	packageManagerRoot := layout.PackageManagerStateDir()
	platformRuntimeCacheRoot, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		return nil, fmt.Errorf("resolve staged platform runtime cache: %w", err)
	}
	corepackHome := filepath.Join(packageManagerRoot, "corepack")
	kbHome := contracts.KBHomeDirectory(layout.Root)
	if override := strings.TrimSpace(os.Getenv(contracts.KBHomeEnv)); override != "" {
		kbHome = override
	}
	if nodePath == "" || pnpmScript == "" {
		resolvedNode, resolvedScript, err := toolchain.PnpmExecutableAt(corepackHome)
		if err != nil {
			return nil, fmt.Errorf("resolve pinned pnpm runtime for Marketplace bootstrap: %w", err)
		}
		if nodePath == "" {
			nodePath = resolvedNode
		}
		if pnpmScript == "" {
			pnpmScript = resolvedScript
		}
	}
	nodePath, err = filepath.Abs(nodePath)
	if err != nil {
		return nil, fmt.Errorf("resolve Node.js executable for Marketplace bootstrap: %w", err)
	}
	pnpmScript, err = filepath.Abs(pnpmScript)
	if err != nil {
		return nil, fmt.Errorf("resolve pinned pnpm script for Marketplace bootstrap: %w", err)
	}
	stageRoot, err = filepath.Abs(stageRoot)
	if err != nil {
		return nil, fmt.Errorf("resolve Marketplace bootstrap stage: %w", err)
	}
	if !filepath.IsAbs(kbHome) {
		kbHome = filepath.Join(stageRoot, kbHome)
	}
	kbHome, err = filepath.Abs(kbHome)
	if err != nil {
		return nil, fmt.Errorf("resolve Marketplace KB home: %w", err)
	}
	platformRuntimeCacheRoot, err = filepath.Abs(platformRuntimeCacheRoot)
	if err != nil {
		return nil, fmt.Errorf("resolve platform runtime cache: %w", err)
	}
	entrypoint := filepath.Join(stageRoot, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if _, err := os.Stat(entrypoint); err != nil {
		return nil, fmt.Errorf("resolve staged Marketplace bootstrap entrypoint: %w", err)
	}
	request := BootstrapRequest{
		Schema:                   BootstrapSchema,
		Adapters:                 make([]BootstrapAdapterPin, 0, len(pins)),
		PreservedEntries:         append([]PreservedEntry(nil), preserved...),
		SealedArtifacts:          make([]BootstrapSealedArtifact, 0, len(sealed)),
		PlatformRuntimeArtifacts: make([]BootstrapPlatformRuntimeArtifact, 0, len(platformRuntime)),
		PlatformRuntimeCacheRoot: platformRuntimeCacheRoot,
		Pnpm:                     BootstrapPnpm{Node: nodePath, Script: pnpmScript, CorepackHome: corepackHome, Offline: bootstrapper.Offline, CacheDir: contracts.PackageManagerPnpmCacheDirectory(packageManagerRoot), StoreDir: contracts.PackageManagerPnpmStoreDirectory(packageManagerRoot)},
	}
	lockToken := bootstrapper.MutationLock
	request.MutationLock = &lockToken
	for _, pin := range pins {
		request.Adapters = append(request.Adapters, BootstrapAdapterPin{ID: pin.ID, Package: pin.Package, Version: pin.Version, SHA256: pin.SHA256, Integrity: pin.Integrity, Source: pin.Source, RuntimeDependencies: pin.RuntimeDependencies})
	}
	for _, artifact := range sealed {
		if artifact.Package == "" || artifact.SHA256 == "" {
			return nil, fmt.Errorf("sealed platform artifact must declare package and SHA-256")
		}
		for _, pin := range pins {
			if artifact.Package == pin.Package {
				return nil, fmt.Errorf("Marketplace adapter root %q leaked into sealed platform artifacts", artifact.Package)
			}
		}
		for _, entry := range preserved {
			if entry.Kind == "adapter" && entry.Entry.Source == "marketplace" && artifact.Package == entry.Package {
				return nil, fmt.Errorf("preserved Marketplace adapter root %q leaked into sealed platform artifacts", artifact.Package)
			}
		}
		request.SealedArtifacts = append(request.SealedArtifacts, BootstrapSealedArtifact{Package: artifact.Package, Version: artifact.Version, SHA256: artifact.SHA256})
	}
	for _, artifact := range platformRuntime {
		if artifact.Package == "" || artifact.Version == "" || artifact.SHA256 == "" || artifact.Provenance.Integrity == "" || artifact.Kind != "platform-runtime-dependency" {
			return nil, fmt.Errorf("platform runtime artifact must declare package, exact version, SHA-256, integrity and runtime-dependency role")
		}
		for _, sealedArtifact := range request.SealedArtifacts {
			if artifact.Package == sealedArtifact.Package {
				return nil, fmt.Errorf("transitive platform runtime package %q leaked into top-level sealed artifacts", artifact.Package)
			}
		}
		request.PlatformRuntimeArtifacts = append(request.PlatformRuntimeArtifacts, BootstrapPlatformRuntimeArtifact{Package: artifact.Package, Version: artifact.Version, SHA256: artifact.SHA256, Integrity: artifact.Provenance.Integrity})
	}
	sort.Slice(request.SealedArtifacts, func(i, j int) bool { return request.SealedArtifacts[i].Package < request.SealedArtifacts[j].Package })
	sort.Slice(request.PlatformRuntimeArtifacts, func(i, j int) bool {
		return request.PlatformRuntimeArtifacts[i].Package < request.PlatformRuntimeArtifacts[j].Package
	})
	input, err := json.Marshal(request)
	if err != nil {
		return nil, fmt.Errorf("encode Marketplace bootstrap request: %w", err)
	}
	runner := bootstrapper.Runner
	if runner == nil {
		runner = toolchain.Run
	}
	env := bootstrapEnvironment(request.Pnpm, kbHome, bootstrapper.MarketplaceSources)
	var liveStderr func(string)
	if bootstrapper.ProgressWriter != nil || bootstrapper.ProgressHandler != nil {
		redactions := collectBootstrapRedactions(bootstrapper.MarketplaceSources, env)
		liveStderr = newBootstrapProgressForwarder(bootstrapper.ProgressWriter, bootstrapper.ProgressHandler, redactions)
	}
	command, runErr := runner(ctx, toolchain.Invocation{
		Tool: "Marketplace bootstrap", Executable: nodePath,
		Args: []string{entrypoint, "bootstrap-adapters", "--json"}, Dir: stageRoot,
		Operation: toolchain.OperationPackageManager, Env: env, SafeCaptureOutput: true,
		MaxCapturedOutputBytes: 64 * 1024, Stdin: bytes.NewReader(input),
		LiveStderrLineWriter: liveStderr,
		Redactions:           collectBootstrapRedactions(bootstrapper.MarketplaceSources, env),
	})
	var envelope BootstrapEnvelope
	if err := json.Unmarshal([]byte(command.Stdout), &envelope); err != nil {
		if runErr != nil {
			return nil, fmt.Errorf("run Marketplace bootstrap command: %w", runErr)
		}
		return nil, fmt.Errorf("decode Marketplace bootstrap response: %w", err)
	}
	if !envelope.OK {
		if envelope.Error == nil {
			return nil, fmt.Errorf("Marketplace bootstrap returned a failed response without an error envelope")
		}
		if envelope.Error.Code == "KB_MARKETPLACE_MUTATION_BUSY" {
			message := envelope.Error.Message
			return nil, &MutationBusyError{Stale: strings.Contains(strings.ToLower(message), "stale"), Message: message}
		}
		message := fmt.Sprintf("Marketplace bootstrap failed: %s: %s", envelope.Error.Code, envelope.Error.Message)
		if codes := marketplaceInstallCauseCodes.FindStringSubmatch(envelope.Error.Cause); codes != nil {
			message += fmt.Sprintf(" Primary failure: %s; recovery failure: %s.", codes[1], codes[2])
		} else if codes := marketplaceInstallPrimaryCode.FindStringSubmatch(envelope.Error.Cause); codes != nil {
			message += fmt.Sprintf(" Primary failure: %s.", codes[1])
		}
		if envelope.Error.Hint != "" {
			message += " Hint: " + envelope.Error.Hint
		}
		details := map[string]string{}
		if diagnostic, ok := envelope.Error.Details["packageManagerDiagnostic"].(string); ok && isSafePackageManagerDiagnostic(diagnostic) {
			details["packageManagerDiagnostic"] = diagnostic
			message += " Package manager: " + diagnostic
		}
		if stage, ok := envelope.Error.Details["packageManagerStage"].(string); ok {
			if _, safe := safePackageManagerFailureStages[stage]; safe {
				details["packageManagerStage"] = stage
				message += " Package manager stage: " + stage + "."
			}
		}
		if errno, ok := envelope.Error.Details["packageManagerErrno"].(string); ok {
			if _, safe := safePackageManagerErrnos[errno]; safe {
				details["packageManagerErrno"] = errno
				message += " Filesystem errno: " + errno + "."
			}
		}
		if syscall, ok := envelope.Error.Details["packageManagerSyscall"].(string); ok {
			if _, safe := safePackageManagerSyscalls[syscall]; safe {
				details["packageManagerSyscall"] = syscall
				message += " Package manager syscall: " + syscall + "."
			}
		}
		if category, ok := envelope.Error.Details["packageManagerPathCategory"].(string); ok {
			if _, safe := safePackageManagerPathCategories[category]; safe {
				details["packageManagerPathCategory"] = category
				message += " Missing path category: " + category + "."
			}
		}
		var structured map[string]any
		if envelope.Error.Code == "KB_RUNTIME_INPUT_INVALID" {
			structured = extractRegistryDiagnosticDetails(envelope.Error.Details)
		}
		if reason, ok := structured["reason"].(string); ok {
			message += " Reason: " + reason + "."
		}
		var state map[string]bool
		if details["packageManagerErrno"] == "ENOENT" || strings.Contains("\n"+details["packageManagerDiagnostic"]+"\n", "\nPNPM_OBSERVED_ERRNO_ENOENT\n") {
			state = postFailureResourceState(stageRoot, request.Pnpm)
		}
		return nil, &bootstrapInstallFailure{message: message, details: details, structuredDetails: structured, resourceState: state}
	}
	if runErr != nil {
		return nil, fmt.Errorf("run Marketplace bootstrap command: %w", runErr)
	}
	if envelope.Data == nil || envelope.Data.Schema != BootstrapResultSchema {
		return nil, fmt.Errorf("Marketplace bootstrap response has an unsupported result schema")
	}
	configuredKeys := collectConfiguredRegistryKeys(stageRoot, bootstrapper.MarketplaceSources, env)
	if err := verifyStagedBootstrapStateWithKeys(stageRoot, request, configuredKeys); err != nil {
		return nil, fmt.Errorf("verify staged Marketplace bootstrap state: %w", err)
	}
	if err := verifyStagedSQLiteRuntime(ctx, runner, nodePath, stageRoot, kbHome, request); err != nil {
		return nil, err
	}
	stagedLock, err := readLock(stageRoot)
	if err != nil {
		return nil, fmt.Errorf("read verified staged Marketplace lock: %w", err)
	}
	pinByID := make(map[string]BootstrapAdapterPin, len(request.Adapters))
	for _, pin := range request.Adapters {
		pinByID[pin.ID] = pin
	}
	preservedByID := make(map[string]PreservedEntry, len(preserved))
	for _, entry := range preserved {
		preservedByID[entry.Kind+":"+entry.ID] = entry
	}
	installed := make([]contracts.MarketplaceInstallRecord, 0, len(request.Adapters))
	seenPins := make(map[string]bool, len(request.Adapters))
	for _, record := range envelope.Data.Installed {
		pin, requested := pinByID[record.ID]
		if !requested {
			continue
		}
		locked := stagedLock.Adapters[record.ID]
		expectedManagedBy := "release-default"
		if old, exists := preservedByID["adapter:"+record.ID]; exists {
			expectedManagedBy = old.Entry.ManagedBy
		}
		if seenPins[record.ID] || record.Kind != "adapter" || record.Package != pin.Package || record.Version != pin.Version || record.SHA256 != pin.SHA256 || record.Integrity != pin.Integrity || record.Source != (BootstrapSource{Kind: pin.Source.Kind, URL: pin.Source.URL}) || record.ManagedBy != expectedManagedBy || record.ResolvedPath == "" || locked.ResolvedPath != record.ResolvedPath || locked.SignatureStatus != record.SignatureStatus || locked.Enabled != record.Enabled {
			return nil, fmt.Errorf("Marketplace result for default adapter %q did not match its exact sealed identity", record.ID)
		}
		seenPins[record.ID] = true
		installed = append(installed, contracts.MarketplaceInstallRecord{
			ID: record.ID, Package: record.Package, Spec: record.Package + "@" + record.Version,
			Version: record.Version, SHA256: record.SHA256, Integrity: record.Integrity,
			PrimaryKind: "adapter", Source: record.Source.Kind, SourceURL: record.Source.URL,
			SignatureStatus: record.SignatureStatus,
		})
	}
	if len(seenPins) != len(request.Adapters) {
		return nil, fmt.Errorf("Marketplace result omitted one or more requested default adapters")
	}
	return installed, nil
}

func isSafePackageManagerDiagnostic(value string) bool {
	if value == "" || len(value) > 1024 {
		return false
	}
	parts := strings.Split(value, "\n")
	if len(parts) == 0 || len(parts) > 9 {
		return false
	}
	for _, part := range parts {
		if _, ok := safePackageManagerDiagnostics[part]; !ok {
			return false
		}
	}
	return true
}

type configuredRegistryKey struct {
	canonicalURL         string
	canonicalFingerprint string
	historical           [4]string
}

func extractRegistryDiagnosticDetails(raw map[string]any) map[string]any {
	if len(raw) == 0 {
		return nil
	}
	reason, ok := raw["reason"].(string)
	if !ok {
		return nil
	}
	if _, safe := safeRegistryDiagnosticReasons[reason]; !safe {
		return nil
	}
	out := map[string]any{"reason": reason}
	if pkgID, ok := raw["packageId"].(string); ok {
		if clean := sanitizeDiagnosticString(pkgID, 256); clean != "" {
			out["packageId"] = clean
		}
	}
	if ver, ok := raw["version"].(string); ok {
		if clean := sanitizeDiagnosticString(ver, 128); clean != "" {
			out["version"] = clean
		}
	}
	if expected, ok := sanitizeDiagnosticSource(raw["expectedSource"]); ok {
		out["expectedSource"] = expected
	}
	if configuredRaw, ok := raw["configuredSources"].([]any); ok {
		sources := make([]map[string]string, 0, len(configuredRaw))
		for _, item := range configuredRaw {
			if len(sources) >= 16 {
				break
			}
			if sanitized, ok := sanitizeDiagnosticSource(item); ok {
				sources = append(sources, sanitized)
			}
		}
		if len(sources) > 0 {
			out["configuredSources"] = sources
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func sanitizeDiagnosticString(value string, maxLen int) string {
	clean := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, strings.TrimSpace(value))
	if len(clean) > maxLen {
		clean = clean[:maxLen]
	}
	return clean
}

func sanitizeDiagnosticSource(raw any) (map[string]string, bool) {
	entry, ok := raw.(map[string]any)
	if !ok {
		return nil, false
	}
	kind, ok := entry["kind"].(string)
	if !ok || (kind != "registry" && kind != "npm") {
		return nil, false
	}
	rawURL, ok := entry["url"].(string)
	if !ok {
		return nil, false
	}
	redacted := contracts.RedactSourceURLForDiagnostic(rawURL)
	if redacted == "" {
		return nil, false
	}
	return map[string]string{"kind": kind, "url": redacted}, true
}

func collectConfiguredRegistryKeys(stageRoot string, sources *contracts.MarketplaceSources, env []string) []configuredRegistryKey {
	envMap := make(map[string]string, len(env))
	for _, item := range env {
		if k, v, ok := strings.Cut(item, "="); ok {
			envMap[k] = v
		}
	}
	seen := map[string]struct{}{}
	var keys []configuredRegistryKey
	add := func(rawURL, rawPEM string) {
		canonicalURL, err := contracts.CanonicalizeMarketplaceSourceURL(rawURL)
		if err != nil {
			return
		}
		canonicalPEM, err := contracts.CanonicalizeEd25519PublicKeyPEM(rawPEM)
		if err != nil {
			return
		}
		fp := contracts.Ed25519KeyFingerprint(canonicalPEM)
		dedupKey := canonicalURL + "\x00" + fp
		if _, exists := seen[dedupKey]; exists {
			return
		}
		seen[dedupKey] = struct{}{}
		keys = append(keys, configuredRegistryKey{
			canonicalURL:         canonicalURL,
			canonicalFingerprint: fp,
			historical:           contracts.Ed25519HistoricalFingerprints(canonicalPEM),
		})
	}
	if sources != nil && sources.RegistryURL != "" {
		if sources.SigningPublicKey != "" {
			add(sources.RegistryURL, sources.SigningPublicKey)
		} else if sources.SigningPublicKeyEnv != "" {
			if pemVal, ok := envMap[sources.SigningPublicKeyEnv]; ok && pemVal != "" {
				add(sources.RegistryURL, pemVal)
			}
		}
	}
	configPath := filepath.Join(stageRoot, contracts.GeneratedRuntimeConfigPath())
	if data, err := os.ReadFile(configPath); err == nil {
		var cfg struct {
			Marketplace struct {
				Sources []struct {
					Kind             string `json:"kind"`
					URL              string `json:"url"`
					SigningPublicKey string `json:"signingPublicKey"`
				} `json:"sources"`
			} `json:"marketplace"`
		}
		if json.Unmarshal(data, &cfg) == nil {
			for _, src := range cfg.Marketplace.Sources {
				if src.Kind != "registry" || src.URL == "" || src.SigningPublicKey == "" {
					continue
				}
				pemVal := src.SigningPublicKey
				if strings.HasPrefix(pemVal, "${") && strings.HasSuffix(pemVal, "}") {
					envName := strings.TrimSuffix(strings.TrimPrefix(pemVal, "${"), "}")
					pemVal = envMap[envName]
				}
				if pemVal != "" {
					add(src.URL, pemVal)
				}
			}
		}
	}
	return keys
}

func verifyStagedBootstrapState(stageRoot string, request BootstrapRequest) error {
	return verifyStagedBootstrapStateWithKeys(stageRoot, request, nil)
}

func verifyStagedBootstrapStateWithKeys(stageRoot string, request BootstrapRequest, configuredKeys []configuredRegistryKey) error {
	lock, err := readLock(stageRoot)
	if err != nil {
		return fmt.Errorf("read staged Marketplace lock: %w", err)
	}
	preservedByID := make(map[string]PreservedEntry, len(request.PreservedEntries))
	for _, preserved := range request.PreservedEntries {
		preservedByID[preserved.Kind+":"+preserved.ID] = preserved
	}
	for _, pin := range request.Adapters {
		item, ok := lock.Adapters[pin.ID]
		if !ok || item.Source != "marketplace" || item.Package != pin.Package || item.Version != pin.Version || item.ArtifactSHA256 != pin.SHA256 || item.Integrity != pin.Integrity || item.MarketplaceSource != pin.Source.Kind || item.MarketplaceSourceURL != pin.Source.URL {
			return fmt.Errorf("staged Marketplace adapter %q does not match the release pin", pin.ID)
		}
		old, preserved := preservedByID["adapter:"+pin.ID]
		if preserved && old.Entry.ManagedBy == "release-default" {
			if item.ManagedBy != "release-default" || item.Enabled != old.Entry.Enabled {
				return fmt.Errorf("update changed release-managed adapter state for %q", pin.ID)
			}
		} else if !preserved && item.ManagedBy != "release-default" {
			return fmt.Errorf("new Marketplace default adapter %q has no release ownership marker", pin.ID)
		} else if preserved && item.ManagedBy != old.Entry.ManagedBy {
			return fmt.Errorf("candidate default changed Marketplace ownership for preserved adapter %q", pin.ID)
		}
		if err := verifyMarketplacePackage(stageRoot, item, pin.Package, pin.Version); err != nil {
			return fmt.Errorf("verify staged Marketplace adapter %q: %w", pin.ID, err)
		}
	}
	for _, preserved := range request.PreservedEntries {
		if preserved.ID == "" || preserved.Kind != "plugin" && preserved.Kind != "adapter" {
			return fmt.Errorf("preserved Marketplace row has invalid identity")
		}
		if preserved.Entry.Source == "platform" {
			continue
		}
		rows := lock.Plugins
		if preserved.Kind == "adapter" {
			rows = lock.Adapters
		}
		item, ok := rows[preserved.ID]
		if !ok {
			return fmt.Errorf("staged lock omitted preserved Marketplace row %q", preserved.ID)
		}
		if preserved.Entry.Source == "marketplace" {
			if candidatePin, replaces := requestPin(request.Adapters, preserved.ID); replaces && preserved.Entry.ManagedBy == "release-default" {
				if candidatePin.Package != item.Package || item.ManagedBy != "release-default" {
					return fmt.Errorf("staged lock lost release ownership for updated adapter %q", preserved.ID)
				}
				continue
			}
			expected := preserved.Entry
			if expected.Package == "" {
				expected.Package = preserved.Package
			}
			diffs := diffPreservedMarketplaceItemWithKeys(item, expected, true, configuredKeys)
			if item.Source != "marketplace" {
				diffs = addUniqueSorted(diffs, "source")
			}
			if item.Package != preserved.Package {
				diffs = addUniqueSorted(diffs, "package")
			}
			if len(diffs) > 0 {
				return fmt.Errorf("staged lock changed preserved Marketplace row %q (fields: %s)", preserved.ID, strings.Join(diffs, ", "))
			}
			if err := verifyMarketplacePackage(stageRoot, item, preserved.Package, item.Version); err != nil {
				return fmt.Errorf("verify preserved Marketplace row %q: %w", preserved.ID, err)
			}
		} else {
			diffs := diffPreservedMarketplaceItem(item, preserved.Entry, false)
			if item.Source != "local" {
				diffs = addUniqueSorted(diffs, "source")
			}
			if len(diffs) > 0 && !(len(diffs) == 1 && diffs[0] == "link" && preservedLocalLinkRebasedToAbs(stageRoot, preserved.Entry.Link, item.Link)) {
				return fmt.Errorf("staged lock changed preserved local row %q (fields: %s)", preserved.ID, strings.Join(diffs, ", "))
			}
		}
	}
	for _, artifact := range request.SealedArtifacts {
		if artifact.Package == "" || artifact.Version == "" || !validSHA256(artifact.SHA256) {
			return fmt.Errorf("sealed platform artifact expectation is incomplete")
		}
		if err := verifyStagedPackage(stageRoot, filepath.ToSlash(filepath.Join("node_modules", filepath.FromSlash(artifact.Package))), artifact.Package, artifact.Version); err != nil {
			return fmt.Errorf("verify sealed platform artifact %q: %w", artifact.Package, err)
		}
	}
	return nil
}

func preservedLocalLinkRebasedToAbs(stageRoot, origLink, rebasedLink string) bool {
	if origLink == "" || filepath.IsAbs(origLink) || !filepath.IsAbs(rebasedLink) {
		return false
	}
	resolvedStage, err := filepath.EvalSymlinks(stageRoot)
	if err != nil {
		return false
	}
	if filepath.Base(filepath.Dir(resolvedStage)) != "versions" {
		return false
	}
	installRoot := filepath.Dir(filepath.Dir(resolvedStage))
	activeRoot, err := filepath.EvalSymlinks(filepath.Join(installRoot, "current"))
	if err != nil {
		return false
	}
	activeCandidate := filepath.Join(activeRoot, filepath.FromSlash(origLink))
	activeCandidateReal, err := filepath.EvalSymlinks(activeCandidate)
	if err != nil {
		return false
	}
	info, err := os.Stat(activeCandidateReal)
	if err != nil || !info.IsDir() {
		return false
	}
	rel, err := filepath.Rel(activeRoot, activeCandidateReal)
	if err != nil || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)) {
		return false
	}
	return filepath.Clean(rebasedLink) == filepath.Clean(activeCandidateReal)
}

func diffPreservedMarketplaceItem(actual, expected Item, ignoreResolvedPath bool) []string {
	return diffPreservedMarketplaceItemWithKeys(actual, expected, ignoreResolvedPath, nil)
}

func isVerifiedHistoricalFingerprintMigration(actual, expected Item, configuredKeys []configuredRegistryKey) bool {
	if len(configuredKeys) == 0 {
		return false
	}
	if actual.Source != "marketplace" || expected.Source != "marketplace" {
		return false
	}
	if actual.MarketplaceSource != "registry" || expected.MarketplaceSource != "registry" {
		return false
	}
	actualURL, err := contracts.CanonicalizeMarketplaceSourceURL(actual.MarketplaceSourceURL)
	if err != nil {
		return false
	}
	expectedURL, err := contracts.CanonicalizeMarketplaceSourceURL(expected.MarketplaceSourceURL)
	if err != nil || actualURL != expectedURL {
		return false
	}
	for _, key := range configuredKeys {
		if key.canonicalURL != actualURL {
			continue
		}
		if actual.MarketplaceSourceKeyFingerprint != key.canonicalFingerprint {
			continue
		}
		for _, hist := range key.historical {
			if expected.MarketplaceSourceKeyFingerprint == hist {
				return true
			}
		}
	}
	return false
}

func diffPreservedMarketplaceItemWithKeys(actual, expected Item, ignoreResolvedPath bool, configuredKeys []configuredRegistryKey) []string {
	var diffs []string
	checkString := func(name, got, want string) {
		if got != want {
			diffs = append(diffs, name)
		}
	}
	checkString("version", actual.Version, expected.Version)
	checkString("integrity", actual.Integrity, expected.Integrity)
	checkString("treeIntegrity", actual.TreeIntegrity, expected.TreeIntegrity)
	if !ignoreResolvedPath {
		checkString("resolvedPath", actual.ResolvedPath, expected.ResolvedPath)
	}
	checkString("package", actual.Package, expected.Package)
	checkString("source", actual.Source, expected.Source)
	checkString("marketplaceSource", actual.MarketplaceSource, expected.MarketplaceSource)
	checkString("signatureStatus", actual.SignatureStatus, expected.SignatureStatus)
	checkString("marketplaceSourceUrl", actual.MarketplaceSourceURL, expected.MarketplaceSourceURL)
	checkString("marketplaceSourceChannel", actual.MarketplaceSourceChannel, expected.MarketplaceSourceChannel)
	if actual.MarketplaceSourceKeyFingerprint != expected.MarketplaceSourceKeyFingerprint &&
		!isVerifiedHistoricalFingerprintMigration(actual, expected, configuredKeys) {
		diffs = append(diffs, "marketplaceSourceKeyFingerprint")
	}
	if actual.Enabled != expected.Enabled {
		diffs = append(diffs, "enabled")
	}
	checkString("link", actual.Link, expected.Link)
	checkString("artifactSha256", actual.ArtifactSHA256, expected.ArtifactSHA256)
	checkString("managedBy", actual.ManagedBy, expected.ManagedBy)

	for key, actualRaw := range actual.Extra {
		expectedRaw, exists := expected.Extra[key]
		if !exists || !jsonRawEqual(actualRaw, expectedRaw) {
			diffs = append(diffs, "extra."+key)
		}
	}
	for key := range expected.Extra {
		if _, exists := actual.Extra[key]; !exists {
			diffs = append(diffs, "extra."+key)
		}
	}
	sort.Strings(diffs)
	return diffs
}

func jsonRawEqual(actual, expected json.RawMessage) bool {
	var actualVal, expectedVal any
	if err := json.Unmarshal(actual, &actualVal); err != nil {
		return bytes.Equal(actual, expected)
	}
	if err := json.Unmarshal(expected, &expectedVal); err != nil {
		return bytes.Equal(actual, expected)
	}
	return reflect.DeepEqual(actualVal, expectedVal)
}

func addUniqueSorted(items []string, value string) []string {
	for _, existing := range items {
		if existing == value {
			return items
		}
	}
	items = append(items, value)
	sort.Strings(items)
	return items
}

func requestPin(pins []BootstrapAdapterPin, id string) (BootstrapAdapterPin, bool) {
	for _, pin := range pins {
		if pin.ID == id {
			return pin, true
		}
	}
	return BootstrapAdapterPin{}, false
}

func verifyStagedPackage(stageRoot, relativePath, expectedPackage, expectedVersion string) error {
	manifest, err := readStagedPackageManifest(stageRoot, relativePath)
	if err != nil {
		return err
	}
	if manifest.Name != expectedPackage || manifest.Version != expectedVersion {
		return fmt.Errorf("package manifest is %s@%s, expected %s@%s", manifest.Name, manifest.Version, expectedPackage, expectedVersion)
	}
	return nil
}

func verifyMarketplacePackage(stageRoot string, item Item, expectedPackage, expectedVersion string) error {
	manifest, err := marketplacePackageManifest(stageRoot, item)
	if err != nil {
		return err
	}
	if manifest.Name != expectedPackage || manifest.Version != expectedVersion {
		return fmt.Errorf("package manifest is %s@%s, expected %s@%s", manifest.Name, manifest.Version, expectedPackage, expectedVersion)
	}
	return nil
}

type stagedPackageManifest struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

func readStagedPackageManifest(stageRoot, relativePath string) (stagedPackageManifest, error) {
	clean := filepath.Clean(filepath.FromSlash(relativePath))
	if filepath.IsAbs(clean) || clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return stagedPackageManifest{}, fmt.Errorf("package path escapes staged root")
	}
	root, err := filepath.Abs(stageRoot)
	if err != nil {
		return stagedPackageManifest{}, err
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return stagedPackageManifest{}, err
	}
	packageRoot := filepath.Join(root, clean)
	resolved, err := filepath.EvalSymlinks(packageRoot)
	if err != nil {
		return stagedPackageManifest{}, err
	}
	relative, err := filepath.Rel(root, resolved)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return stagedPackageManifest{}, fmt.Errorf("package path resolves outside staged root")
	}
	data, err := os.ReadFile(filepath.Join(resolved, "package.json"))
	if err != nil {
		return stagedPackageManifest{}, err
	}
	var manifest stagedPackageManifest
	if err := json.Unmarshal(data, &manifest); err != nil {
		return stagedPackageManifest{}, err
	}
	return manifest, nil
}

func bootstrapEnvironment(pnpm BootstrapPnpm, kbHome string, sources *contracts.MarketplaceSources) []string {
	root := filepath.Dir(pnpm.CorepackHome)
	entries := []string{
		"KB_HOME=" + kbHome,
		"COREPACK_HOME=" + pnpm.CorepackHome,
		"XDG_CACHE_HOME=" + filepath.Join(root, "xdg-cache"),
		"XDG_DATA_HOME=" + filepath.Join(root, "xdg-data"),
		"XDG_STATE_HOME=" + filepath.Join(root, "xdg-state"),
		"npm_config_cache=" + pnpm.CacheDir,
		"npm_config_devdir=" + filepath.Join(root, "node-gyp"),
		"npm_config_store_dir=" + pnpm.StoreDir,
		"npm_config_offline=" + fmt.Sprintf("%t", pnpm.Offline),
		"npm_config_auto_install_peers=false",
		"npm_config_userconfig=" + os.DevNull,
		"npm_config_globalconfig=" + os.DevNull,
		"PNPM_HOME=" + pnpm.CacheDir,
		"PNPM_STORE_DIR=" + pnpm.StoreDir,
		"PATH=" + strings.Join([]string{filepath.Dir(pnpm.Node), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"}, string(os.PathListSeparator)),
	}
	allowed := map[string]struct{}{
		"HTTP_PROXY": {}, "HTTPS_PROXY": {}, "NO_PROXY": {},
		"http_proxy": {}, "https_proxy": {}, "no_proxy": {},
		"NODE_USE_ENV_PROXY": {},
	}
	if sources != nil {
		for _, name := range []string{sources.SigningPublicKeyEnv, sources.RegistryTokenEnv} {
			if pnpm.Offline && name == sources.RegistryTokenEnv {
				continue
			}
			if validBootstrapEnvironmentName(name) && name != contracts.InternalMarketplaceRegistryPublicKeyEnv {
				if strings.EqualFold(name, "NPM_TOKEN") || strings.EqualFold(name, "NODE_AUTH_TOKEN") {
					continue
				}
				allowed[name] = struct{}{}
			}
		}
	}
	reserved := map[string]struct{}{
		contracts.InternalMarketplaceRegistryPublicKeyEnv: {},
		"KB_HOME": {}, "COREPACK_HOME": {}, "XDG_CACHE_HOME": {}, "XDG_DATA_HOME": {}, "XDG_STATE_HOME": {},
		"npm_config_cache": {}, "npm_config_devdir": {}, "npm_config_store_dir": {}, "npm_config_offline": {},
		"npm_config_auto_install_peers": {}, "npm_config_userconfig": {}, "npm_config_globalconfig": {},
		"NPM_TOKEN": {}, "NODE_AUTH_TOKEN": {},
		"PNPM_HOME": {}, "PNPM_STORE_DIR": {}, "PATH": {},
	}
	if sources != nil && sources.SigningPublicKey != "" {
		if canonicalPEM, err := contracts.CanonicalizeEd25519PublicKeyPEM(sources.SigningPublicKey); err == nil {
			entries = append(entries, contracts.InternalMarketplaceRegistryPublicKeyEnv+"="+canonicalPEM)
		}
	}
	for _, item := range os.Environ() {
		name, _, ok := strings.Cut(item, "=")
		if !ok {
			continue
		}
		if _, ok := allowed[name]; !ok {
			continue
		}
		if _, ok := reserved[name]; ok {
			continue
		}
		entries = append(entries, item)
	}
	return entries
}

func collectBootstrapRedactions(sources *contracts.MarketplaceSources, env []string) []string {
	var secrets []string
	seen := map[string]struct{}{}
	add := func(value string) {
		if value == "" {
			return
		}
		if _, ok := seen[value]; !ok {
			seen[value] = struct{}{}
			secrets = append(secrets, value)
		}
	}
	if sources != nil {
		add(sources.RegistryTokenEnv)
		envMap := make(map[string]string, len(env))
		for _, item := range env {
			if k, v, ok := strings.Cut(item, "="); ok {
				envMap[k] = v
			}
		}
		if sources.RegistryTokenEnv != "" {
			add(envMap[sources.RegistryTokenEnv])
		}
		if sources.SigningPublicKey != "" {
			add(sources.SigningPublicKey)
		}
	}
	return secrets
}

func newBootstrapProgressForwarder(writer io.Writer, handler func(BootstrapProgressEvent), redactions []string) func(string) {
	return func(line string) {
		event, ok := parseBootstrapProgressLine(line, redactions)
		if !ok {
			return
		}
		if writer != nil {
			if encoded, err := json.Marshal(event); err == nil {
				_, _ = writer.Write(append(encoded, '\n'))
			}
		}
		if handler != nil {
			handler(event)
		}
	}
}

func parseBootstrapProgressLine(line string, redactions []string) (BootstrapProgressEvent, bool) {
	trimmed := strings.TrimSpace(line)
	if len(trimmed) == 0 || len(trimmed) > 4096 || trimmed[0] != '{' {
		return BootstrapProgressEvent{}, false
	}
	var event BootstrapProgressEvent
	if err := json.Unmarshal([]byte(trimmed), &event); err != nil {
		return BootstrapProgressEvent{}, false
	}
	if event.Schema != BootstrapProgressSchema {
		return BootstrapProgressEvent{}, false
	}
	if _, ok := safeProgressStages[event.Stage]; !ok {
		return BootstrapProgressEvent{}, false
	}
	if _, ok := safeProgressSourceKinds[event.SourceKind]; !ok {
		event.SourceKind = ""
	}
	if _, ok := safeProgressStatuses[event.Status]; !ok {
		return BootstrapProgressEvent{}, false
	}
	opID := sanitizeDiagnosticString(event.OpID, 128)
	for _, secret := range redactions {
		if secret != "" {
			opID = strings.ReplaceAll(opID, secret, "[REDACTED]")
		}
	}
	if opID == "" {
		return BootstrapProgressEvent{}, false
	}
	if event.Completed < 0 {
		event.Completed = 0
	}
	if event.Total < 0 {
		event.Total = 0
	}
	if event.ElapsedMs < 0 {
		event.ElapsedMs = 0
	}
	return BootstrapProgressEvent{
		Schema:     BootstrapProgressSchema,
		OpID:       opID,
		Stage:      event.Stage,
		SourceKind: event.SourceKind,
		Completed:  event.Completed,
		Total:      event.Total,
		ElapsedMs:  event.ElapsedMs,
		Status:     event.Status,
	}, true
}

func validBootstrapEnvironmentName(name string) bool {
	if name == "" || !(name[0] == '_' || name[0] >= 'A' && name[0] <= 'Z' || name[0] >= 'a' && name[0] <= 'z') {
		return false
	}
	for _, char := range name[1:] {
		if !(char == '_' || char >= 'A' && char <= 'Z' || char >= 'a' && char <= 'z' || char >= '0' && char <= '9') {
			return false
		}
	}
	return true
}

func DecodeBootstrapRequest(reader io.Reader) (BootstrapRequest, error) {
	var request BootstrapRequest
	if err := json.NewDecoder(reader).Decode(&request); err != nil {
		return BootstrapRequest{}, err
	}
	if request.Schema != BootstrapSchema || len(request.Adapters) == 0 && len(request.PreservedEntries) == 0 || !filepath.IsAbs(request.PlatformRuntimeCacheRoot) || !filepath.IsAbs(request.Pnpm.Node) || !filepath.IsAbs(request.Pnpm.Script) || !filepath.IsAbs(request.Pnpm.CorepackHome) || !filepath.IsAbs(request.Pnpm.CacheDir) || !filepath.IsAbs(request.Pnpm.StoreDir) {
		return BootstrapRequest{}, fmt.Errorf("invalid Marketplace bootstrap request")
	}
	if request.MutationLock != nil && ((request.MutationLock.Path == "") != (request.MutationLock.Token == "")) {
		return BootstrapRequest{}, fmt.Errorf("incomplete Marketplace mutation lock token")
	}
	return request, nil
}
