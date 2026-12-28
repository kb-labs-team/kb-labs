package v2cli

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/operationlock"
	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/semrange"
)

type launcherUpdateResult struct {
	Updated     bool   `json:"updated"`
	FromVersion string `json:"fromVersion"`
	ToVersion   string `json:"toVersion"`
	Path        string `json:"path,omitempty"`
	SHA256      string `json:"sha256,omitempty"`
	Reason      string `json:"reason,omitempty"`
	Error       string `json:"error,omitempty"`
}

type launcherAsset struct {
	Version   string
	URL       string
	SHA256    string
	SizeBytes int64
	Filename  string
}

type launcherSelfUpdateOptions struct {
	Executable      string
	CurrentVersion  string
	Asset           launcherAsset
	Offline         bool
	BinarySource    string
	FallbackBaseURL string
	IndexData       []byte
	IndexSignature  []byte
	Client          *http.Client
	LockTimeout     time.Duration
	SwapHook        func(stagedPath, realPath string) error
	Verify          func(realPath string) error
	ProbeVersion    func(realPath string) (string, error)
}

var (
	defaultLauncherVerifyTimeout = 5 * time.Second
	defaultLauncherLockTimeout   = 10 * time.Second
)

// resolveLauncherBinaryUpdate selects the authoritative kb-create launcher
// binary for the explicitly selected platform bundle and OS/arch. It refuses
// to guess a platform or launcher version, refuses to downgrade, and requires
// the selected launcher version to satisfy platform.MinLauncherVersion.
func resolveLauncherBinaryUpdate(source catalog.Catalog, platformVersion, currentVersion, goos, goarch string) (launcherAsset, bool) {
	if currentVersion == "" || currentVersion == "dev" {
		return launcherAsset{}, false
	}
	if goos == "" {
		goos = runtime.GOOS
	}
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	currentSemver, err := semrange.ParseVersion(currentVersion)
	if err != nil {
		return launcherAsset{}, false
	}
	if platformVersion == "" {
		return launcherAsset{}, false
	}
	var platform catalog.PlatformBundle
	foundPlatform := false
	for _, candidate := range source.Platforms {
		if candidate.Version == platformVersion {
			platform = candidate
			foundPlatform = true
			break
		}
	}
	if !foundPlatform {
		return launcherAsset{}, false
	}
	var matched *catalog.Binary
	for i := range platform.Binaries {
		b := &platform.Binaries[i]
		if b.ID == "kb-create" && b.OS == goos && b.Arch == goarch {
			matched = b
			break
		}
	}
	if matched == nil || matched.URL == "" || matched.SHA256 == "" {
		return launcherAsset{}, false
	}
	targetVersion := strings.TrimSpace(matched.Version)
	if targetVersion == "" && source.Compatibility != nil {
		suffix := ":" + goos + "/" + goarch
		for _, label := range source.Compatibility.Labels {
			if label.Kind == "binary" && label.ArtifactID == "kb-create" && strings.HasSuffix(label.ID, suffix) && label.Version != "" {
				if requiresPlatformLabel(label, platform.Version) {
					targetVersion = strings.TrimSpace(label.Version)
					break
				}
			}
		}
	}
	// Require authoritative launcher version metadata; never guess from platform.Version.
	if targetVersion == "" {
		return launcherAsset{}, false
	}
	targetSemver, err := semrange.ParseVersion(targetVersion)
	if err != nil {
		return launcherAsset{}, false
	}
	// Ensure candidate launcher satisfies the selected platform's minLauncherVersion.
	if platform.MinLauncherVersion != "" {
		minSemver, minErr := semrange.ParseVersion(platform.MinLauncherVersion)
		if minErr != nil || !semrange.AtLeast(minSemver).Satisfies(targetSemver) {
			return launcherAsset{}, false
		}
	}
	// Never downgrade an equal or already-newer launcher.
	if semrange.AtLeast(targetSemver).Satisfies(currentSemver) {
		return launcherAsset{}, false
	}
	return launcherAsset{
		Version:   targetVersion,
		URL:       matched.URL,
		SHA256:    strings.ToLower(strings.TrimSpace(matched.SHA256)),
		SizeBytes: matched.SizeBytes,
		Filename:  matched.Filename,
	}, true
}

func requiresPlatformLabel(label catalog.CompatibilityLabel, platformVersion string) bool {
	if platformVersion == "" || len(label.Requires) == 0 {
		return false
	}
	want := "platform@" + platformVersion
	for _, req := range label.Requires {
		if req.Label == want {
			return true
		}
	}
	return false
}

func selfUpdateLauncher(ctx context.Context, opts launcherSelfUpdateOptions) (launcherUpdateResult, *diag.Diag) {
	if ctx == nil {
		ctx = context.Background()
	}
	if opts.Offline {
		return launcherUpdateResult{
			Updated:     false,
			FromVersion: opts.CurrentVersion,
			ToVersion:   opts.Asset.Version,
			Reason:      "offline",
		}, nil
	}
	if opts.Executable == "" {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"The running kb-create executable path could not be determined for self-update.",
			"Download the updated kb-create launcher manually and retry `"+contracts.ShellCommand("kb-create", "update")+"`.", nil)
	}
	expectedSHA := strings.ToLower(strings.TrimSpace(opts.Asset.SHA256))
	if len(expectedSHA) != sha256.Size*2 {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid,
			"The release index launcher entry is missing a valid SHA-256 digest.",
			"Use a verified release index and retry `"+contracts.ShellCommand("kb-create", "update")+"`.",
			fmt.Errorf("invalid launcher sha256 %q", opts.Asset.SHA256))
	}
	if _, err := hex.DecodeString(expectedSHA); err != nil {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid,
			"The release index launcher entry has a malformed SHA-256 digest.",
			"Use a verified release index and retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}
	targetSemver, err := semrange.ParseVersion(opts.Asset.Version)
	if err != nil {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid,
			"The release index launcher entry has an invalid semantic version.",
			"Use a verified release index and retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}
	if catalog.HasTrustedReleaseIndexKey() || len(opts.IndexSignature) > 0 {
		if len(opts.IndexSignature) == 0 || len(opts.IndexData) == 0 {
			return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid,
				"Launcher self-update requires a verified Ed25519 release-index signature.",
				"Ensure release-index.json.sig is present beside the release index and retry `"+contracts.ShellCommand("kb-create", "update")+"`.",
				fmt.Errorf("missing release-index.json.sig for launcher self-update"))
		}
		if err := catalog.VerifyIndexSignature(opts.IndexData, opts.IndexSignature); err != nil {
			return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid,
				"Launcher self-update refused because the release-index signature is invalid.",
				"Download a signed release index from the trusted KB Labs release origin and retry.", err)
		}
	}
	realPath, err := filepath.EvalSymlinks(opts.Executable)
	if err != nil {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"The kb-create executable target could not be resolved for self-update.",
			"Check the executable path and permissions, or replace the launcher binary manually.", err)
	}
	realPath = filepath.Clean(realPath)
	installDir := filepath.Dir(realPath)
	if err := probeDirWritable(installDir); err != nil {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"Cannot self-update the launcher because its directory is not writable: "+installDir,
			"Fix directory permissions or replace the launcher binary manually, then retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}

	downloadURL := opts.Asset.URL
	if opts.BinarySource != "" && opts.Asset.Filename != "" {
		if parsed, ok := releaseTagBaseURL(opts.Asset.URL); ok {
			if idx := strings.LastIndex(parsed, "/"); idx > 0 {
				tag := parsed[idx+1:]
				downloadURL = strings.TrimRight(opts.BinarySource, "/") + "/" + tag + "/" + opts.Asset.Filename
			}
		}
	}
	client := opts.Client
	if client == nil {
		client = releaseIndexHTTPClient
	}
	item := contracts.Artifact{
		ID:          "kb-create",
		Kind:        "binary",
		Version:     opts.Asset.Version,
		SHA256:      expectedSHA,
		SizeBytes:   opts.Asset.SizeBytes,
		URL:         downloadURL,
		ResolvedURL: downloadURL,
		Target:      "kb-create",
	}
	data, _, err := artifacts.FetchBinaryWithFallback(client, item, downloadURL, opts.FallbackBaseURL)
	if err != nil {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeApplyFailed,
			"Failed to download launcher "+opts.Asset.Version+" from "+downloadURL+".",
			"Check network access or binary source settings and retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}
	if opts.Asset.SizeBytes > 0 && int64(len(data)) != opts.Asset.SizeBytes {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeApplyFailed,
			fmt.Sprintf("Downloaded kb-create %s size mismatch: expected %d bytes, got %d bytes.", opts.Asset.Version, opts.Asset.SizeBytes, len(data)),
			"Retry `"+contracts.ShellCommand("kb-create", "update")+"` or download the launcher binary manually.",
			fmt.Errorf("size mismatch: expected %d, got %d", opts.Asset.SizeBytes, len(data)))
	}
	actualSum := fmt.Sprintf("%x", sha256.Sum256(data))
	if actualSum != expectedSHA {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeApplyFailed,
			fmt.Sprintf("Downloaded kb-create %s checksum mismatch: expected %s, got %s.", opts.Asset.Version, expectedSHA, actualSum),
			"Refusing to replace the launcher binary; retry `"+contracts.ShellCommand("kb-create", "update")+"` from a trusted mirror.",
			fmt.Errorf("checksum mismatch: expected %s, got %s", expectedSHA, actualSum))
	}

	// Acquire an executable-scoped advisory lock and re-check the installed
	// executable's actual version before replacing it so concurrent updates
	// can never downgrade a newer launcher.
	lockTimeout := opts.LockTimeout
	if lockTimeout <= 0 {
		lockTimeout = defaultLauncherLockTimeout
	}
	releaseLock, err := acquireSelfUpdateLock(ctx, installDir, realPath, lockTimeout)
	if err != nil {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationInProgress,
			"Another launcher self-update is already in progress for this executable.",
			"Wait for the concurrent update to finish, then retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}
	defer releaseLock()

	probe := opts.ProbeVersion
	if probe == nil {
		probe = probeLauncherVersion
	}
	installedVersion, probeErr := probe(realPath)
	if probeErr != nil {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"Cannot verify the currently installed launcher version before self-update.",
			"Ensure the existing launcher reports a valid semantic version or replace it manually, then retry `"+contracts.ShellCommand("kb-create", "update")+"`.", probeErr)
	}
	if installedVersion == "dev" {
		return launcherUpdateResult{
			Updated:     false,
			FromVersion: installedVersion,
			ToVersion:   opts.Asset.Version,
			Path:        realPath,
			Reason:      "dev-build",
		}, nil
	}
	installedSemver, parseErr := semrange.ParseVersion(installedVersion)
	if parseErr != nil {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"Cannot parse the currently installed launcher version before self-update.",
			"Ensure the existing launcher reports a valid semantic version or replace it manually, then retry `"+contracts.ShellCommand("kb-create", "update")+"`.", parseErr)
	}
	if semrange.AtLeast(targetSemver).Satisfies(installedSemver) {
		return launcherUpdateResult{
			Updated:     false,
			FromVersion: installedVersion,
			ToVersion:   opts.Asset.Version,
			Path:        realPath,
			Reason:      "already-up-to-date",
		}, nil
	}

	stagedFile, err := os.CreateTemp(installDir, ".kb-create-update-*.tmp")
	if err != nil {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			fmt.Sprintf("Cannot create self-update staging file in %s.", installDir),
			"Check permissions and free disk space, then retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}
	stagedPath := stagedFile.Name()
	cleanupStage := func() { _ = os.Remove(stagedPath) }
	if err := stagedFile.Chmod(0o755); err != nil {
		_ = stagedFile.Close()
		cleanupStage()
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"Cannot set executable permissions on staged kb-create binary.",
			"Check directory permissions and retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}
	if _, err := stagedFile.Write(data); err != nil {
		_ = stagedFile.Close()
		cleanupStage()
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"Failed to write staged kb-create binary.",
			"Check free disk space and retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}
	if err := stagedFile.Sync(); err != nil {
		_ = stagedFile.Close()
		cleanupStage()
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"Failed to sync staged kb-create binary.",
			"Check filesystem health and retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}
	if err := stagedFile.Close(); err != nil {
		cleanupStage()
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"Failed to close staged kb-create binary.",
			"Check filesystem health and retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}

	backupPath, err := copyExecutableBackup(realPath, installDir)
	if err != nil {
		cleanupStage()
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"Failed to back up the existing kb-create binary before self-update.",
			"Check permissions and free disk space, then retry `"+contracts.ShellCommand("kb-create", "update")+"`.", err)
	}
	cleanupBackup := func() { _ = os.Remove(backupPath) }

	var swapErr error
	if opts.SwapHook != nil {
		swapErr = opts.SwapHook(stagedPath, realPath)
	} else {
		swapErr = os.Rename(stagedPath, realPath)
	}
	if swapErr != nil {
		cleanupStage()
		cleanupBackup()
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"Failed to swap the updated kb-create binary into place; the existing binary was left intact.",
			"Check executable permissions and retry `"+contracts.ShellCommand("kb-create", "update")+"`.", swapErr)
	}

	// Post-swap verification is mandatory: default probes the swapped binary's
	// --version with a bounded timeout and WaitDelay, rolling back the backup on failure.
	verifyFn := opts.Verify
	if verifyFn == nil {
		expectedVersion := opts.Asset.Version
		verifyFn = func(path string) error {
			reported, err := probeLauncherVersion(path)
			if err != nil {
				return fmt.Errorf("post-swap version check failed: %w", err)
			}
			if reported != expectedVersion {
				return fmt.Errorf("post-swap binary reported version %q, expected %q", reported, expectedVersion)
			}
			return nil
		}
	}
	if verifyErr := verifyFn(realPath); verifyErr != nil {
		restoreErr := os.Rename(backupPath, realPath)
		cleanupStage()
		if restoreErr != nil {
			failure := contracts.NewDiag(contracts.CodeRollbackFailed,
				fmt.Sprintf("Updated launcher binary failed verification and restoring the previous binary also failed; backup preserved at %s.", backupPath),
				"Run `"+contracts.ShellCommand("mv", "--", backupPath, realPath)+"` to restore the previous binary manually.",
				errors.Join(verifyErr, restoreErr))
			failure.Meta = map[string]any{"snapshot": backupPath}
			return launcherUpdateResult{}, failure
		}
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"Updated kb-create binary failed verification; the previous binary was restored.",
			"Retry `"+contracts.ShellCommand("kb-create", "update")+"` or download the launcher binary manually.", verifyErr)
	}

	cleanupBackup()
	return launcherUpdateResult{
		Updated:     true,
		FromVersion: opts.CurrentVersion,
		ToVersion:   opts.Asset.Version,
		Path:        realPath,
		SHA256:      actualSum,
	}, nil
}

func probeLauncherVersion(path string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), defaultLauncherVerifyTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "--version")
	cmd.WaitDelay = 500 * time.Millisecond
	output, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return parseLauncherVersionOutput(string(output))
}

func parseLauncherVersionOutput(raw string) (string, error) {
	line := strings.TrimSpace(raw)
	if idx := strings.IndexAny(line, "\r\n"); idx >= 0 {
		line = strings.TrimSpace(line[:idx])
	}
	if line == "" {
		return "", fmt.Errorf("empty version output")
	}
	fields := strings.Fields(line)
	var token string
	if len(fields) >= 2 && fields[0] == "kb-create" {
		token = fields[1]
	} else if len(fields) == 1 {
		token = fields[0]
	} else {
		return "", fmt.Errorf("could not parse version from %q", line)
	}
	token = strings.TrimPrefix(token, "v")
	if token == "dev" {
		return "dev", nil
	}
	if _, err := semrange.ParseVersion(token); err != nil {
		return "", fmt.Errorf("invalid launcher semantic version %q: %w", token, err)
	}
	return token, nil
}

func acquireSelfUpdateLock(ctx context.Context, installDir, realPath string, timeout time.Duration) (func(), error) {
	sum := sha256.Sum256([]byte(realPath))
	lockPath := filepath.Join(installDir, ".kb-create-self-update-"+hex.EncodeToString(sum[:6])+".lock")
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	for {
		lease, err := operationlock.Acquire(lockPath, "self-update")
		if err == nil {
			// Keep the lockfile inode in place; exclusivity comes from the kernel
			// advisory lock, which is released automatically on exit or SIGKILL.
			return lease.Release, nil
		}
		if !errors.Is(err, operationlock.ErrInProgress) {
			return nil, err
		}
		timer := time.NewTimer(25 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-deadline.C:
			timer.Stop()
			return nil, fmt.Errorf("timed out waiting for self-update lock %s", lockPath)
		case <-timer.C:
		}
	}
}

func probeDirWritable(dir string) error {
	probe, err := os.CreateTemp(dir, ".kb-create-write-probe-*")
	if err != nil {
		return err
	}
	name := probe.Name()
	_ = probe.Close()
	_ = os.Remove(name)
	return nil
}

func copyExecutableBackup(src, dir string) (string, error) {
	info, err := os.Stat(src)
	if err != nil {
		return "", err
	}
	in, err := os.Open(src)
	if err != nil {
		return "", err
	}
	defer in.Close()
	backup, err := os.CreateTemp(dir, ".kb-create-backup-*.tmp")
	if err != nil {
		return "", err
	}
	backupPath := backup.Name()
	cleanup := func() { _ = os.Remove(backupPath) }
	if err := backup.Chmod(info.Mode().Perm()); err != nil {
		_ = backup.Close()
		cleanup()
		return "", err
	}
	if _, err := io.Copy(backup, in); err != nil {
		_ = backup.Close()
		cleanup()
		return "", err
	}
	if err := backup.Sync(); err != nil {
		_ = backup.Close()
		cleanup()
		return "", err
	}
	if err := backup.Close(); err != nil {
		cleanup()
		return "", err
	}
	return backupPath, nil
}
