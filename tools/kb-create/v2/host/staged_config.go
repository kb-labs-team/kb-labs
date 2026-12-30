package host

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

const (
	StagedConfigFilename   = "kb.config.staged.jsonc"
	StagedMetaFilename     = "kb.config.staged.meta.json"
	LastKnownGoodFilename  = "kb.config.last-known-good.jsonc"
	maxHealthResponseBytes = 1 << 20
)

// StagedConfigMeta matches core/config's kb.config.staged.meta.json contract.
type StagedConfigMeta struct {
	Schema           string   `json:"schema"`
	TargetConfigPath string   `json:"targetConfigPath"`
	BaseRevision     string   `json:"baseRevision"`
	StagedRevision   string   `json:"stagedRevision"`
	ChangedPaths     []string `json:"changedPaths"`
	UpdatedAt        string   `json:"updatedAt"`
	UpdatedBy        string   `json:"updatedBy,omitempty"`
}

// StagedActivation records an activated staged config so failed restarts can
// roll back only user configuration to last-known-good (ADR-0066).
type StagedActivation struct {
	Activated        bool
	TargetPath       string
	BackupPath       string
	PreviousRevision string
	TargetRevision   string
}

func configRevision(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])[:16]
}

// StagedConfigPath returns <platformRoot>/.kb/kb.config.staged.jsonc.
func StagedConfigPath(platformRoot string) string {
	return filepath.Join(platformRoot, ".kb", StagedConfigFilename)
}

// StagedMetaPath returns <platformRoot>/.kb/kb.config.staged.meta.json.
func StagedMetaPath(platformRoot string) string {
	return filepath.Join(platformRoot, ".kb", StagedMetaFilename)
}

// LastKnownGoodConfigPath returns <platformRoot>/.kb/kb.config.last-known-good.jsonc.
func LastKnownGoodConfigPath(platformRoot string) string {
	return filepath.Join(platformRoot, ".kb", LastKnownGoodFilename)
}

// ResolveContainedConfigPath ensures a relative targetConfigPath stays inside
// platformRoot without path traversal or symlink escape.
func ResolveContainedConfigPath(platformRoot, relTarget string) (string, error) {
	if strings.TrimSpace(platformRoot) == "" || strings.TrimSpace(relTarget) == "" {
		return "", fmt.Errorf("staged config target path is empty")
	}
	if filepath.IsAbs(relTarget) {
		return "", fmt.Errorf("staged config target path must be relative: %s", relTarget)
	}
	cleanRoot, err := filepath.EvalSymlinks(platformRoot)
	if err != nil {
		cleanRoot = filepath.Clean(platformRoot)
	}
	joined := filepath.Clean(filepath.Join(cleanRoot, filepath.FromSlash(relTarget)))
	rel, err := filepath.Rel(cleanRoot, joined)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("staged config target escapes platform root: %s", relTarget)
	}
	parent := filepath.Dir(joined)
	if info, statErr := os.Lstat(parent); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("staged config target parent is a symlink: %s", parent)
		}
		resolvedParent, evalErr := filepath.EvalSymlinks(parent)
		if evalErr == nil {
			parentRel, relErr := filepath.Rel(cleanRoot, resolvedParent)
			if relErr != nil || parentRel == ".." || strings.HasPrefix(parentRel, ".."+string(os.PathSeparator)) {
				return "", fmt.Errorf("staged config target parent escapes platform root: %s", parent)
			}
		}
	}
	if info, statErr := os.Lstat(joined); statErr == nil && info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("staged config target cannot be a symlink: %s", joined)
	}
	return joined, nil
}

// HasStagedConfig checks whether a staged candidate config and metadata exist.
func HasStagedConfig(platformRoot string) (bool, StagedConfigMeta, error) {
	stagedFile := StagedConfigPath(platformRoot)
	metaFile := StagedMetaPath(platformRoot)
	if _, err := os.Stat(stagedFile); errors.Is(err, os.ErrNotExist) {
		return false, StagedConfigMeta{}, nil
	} else if err != nil {
		return false, StagedConfigMeta{}, err
	}
	metaBytes, err := os.ReadFile(metaFile)
	if errors.Is(err, os.ErrNotExist) {
		return false, StagedConfigMeta{}, nil
	}
	if err != nil {
		return false, StagedConfigMeta{}, err
	}
	var meta StagedConfigMeta
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		return false, StagedConfigMeta{}, fmt.Errorf("parse staged config metadata: %w", err)
	}
	if meta.Schema != "kb.config.staged/1" || meta.TargetConfigPath == "" {
		return false, StagedConfigMeta{}, fmt.Errorf("invalid staged config metadata schema or target")
	}
	return true, meta, nil
}

// ActivateStagedConfig atomically backs up the live config as last-known-good,
// promotes the staged candidate into targetConfigPath, and clears staged files.
func ActivateStagedConfig(platformRoot string) (StagedActivation, error) {
	exists, meta, err := HasStagedConfig(platformRoot)
	if err != nil {
		return StagedActivation{}, err
	}
	if !exists {
		return StagedActivation{}, nil
	}
	targetPath, err := ResolveContainedConfigPath(platformRoot, meta.TargetConfigPath)
	if err != nil {
		return StagedActivation{}, err
	}
	stagedBytes, err := os.ReadFile(StagedConfigPath(platformRoot))
	if err != nil {
		return StagedActivation{}, fmt.Errorf("read staged config: %w", err)
	}
	liveBytes, err := os.ReadFile(targetPath)
	targetMode := os.FileMode(0o644)
	if errors.Is(err, os.ErrNotExist) {
		liveBytes = nil
	} else if err != nil {
		return StagedActivation{}, fmt.Errorf("read live config: %w", err)
	} else if info, statErr := os.Stat(targetPath); statErr == nil {
		targetMode = info.Mode().Perm()
	}

	backupPath := LastKnownGoodConfigPath(platformRoot)
	if err := os.MkdirAll(filepath.Dir(backupPath), 0o700); err != nil {
		return StagedActivation{}, err
	}
	// Preserve confirmed last-known-good config before replacing target.
	if err := WriteRecordFile(backupPath, liveBytes); err != nil {
		return StagedActivation{}, fmt.Errorf("write last-known-good config backup: %w", err)
	}
	if err := writeConfigAtomic(targetPath, stagedBytes, targetMode); err != nil {
		return StagedActivation{}, fmt.Errorf("activate staged config: %w", err)
	}
	_ = os.Remove(StagedConfigPath(platformRoot))
	_ = os.Remove(StagedMetaPath(platformRoot))

	prevRev := ""
	if liveBytes != nil {
		prevRev = configRevision(liveBytes)
	}
	targetRev := meta.StagedRevision
	if targetRev == "" {
		targetRev = configRevision(stagedBytes)
	}
	return StagedActivation{
		Activated:        true,
		TargetPath:       targetPath,
		BackupPath:       backupPath,
		PreviousRevision: prevRev,
		TargetRevision:   targetRev,
	}, nil
}

// ConfirmActiveConfig updates last-known-good after the new host passes health
// and /ready verification.
func ConfirmActiveConfig(platformRoot string, activation StagedActivation) error {
	if !activation.Activated {
		return nil
	}
	data, err := os.ReadFile(activation.TargetPath)
	if err != nil {
		return fmt.Errorf("read confirmed active config: %w", err)
	}
	return WriteRecordFile(LastKnownGoodConfigPath(platformRoot), data)
}

// RestoreLastKnownGoodConfig restores the backed-up last-known-good config file.
func RestoreLastKnownGoodConfig(platformRoot string, activation StagedActivation) error {
	backupPath := activation.BackupPath
	if backupPath == "" {
		backupPath = LastKnownGoodConfigPath(platformRoot)
	}
	data, err := os.ReadFile(backupPath)
	if err != nil {
		return fmt.Errorf("read last-known-good config: %w", err)
	}
	mode := os.FileMode(0o644)
	if info, statErr := os.Stat(activation.TargetPath); statErr == nil {
		mode = info.Mode().Perm()
	}
	if err := writeConfigAtomic(activation.TargetPath, data, mode); err != nil {
		return fmt.Errorf("restore last-known-good config: %w", err)
	}
	return nil
}

func writeConfigAtomic(targetPath string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(targetPath), ".kb-config-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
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
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// ProbeHealthMeta queries healthURL with ?fresh=1 and extracts bootId and
// activeConfigRevision from the JSON response.
// HealthDetails contains identity, config revision, and observed running version from /health?fresh=1.
type HealthDetails struct {
	BootID               string
	ActiveConfigRevision string
	RunningVersion       string
}

func ProbeHealthMeta(ctx context.Context, client *http.Client, healthURL string) (string, string, error) {
	details, err := ProbeHealthDetails(ctx, client, healthURL)
	if err != nil {
		return "", "", err
	}
	return details.BootID, details.ActiveConfigRevision, nil
}

func ProbeHealthDetails(ctx context.Context, client *http.Client, healthURL string) (HealthDetails, error) {
	parsed, err := url.Parse(healthURL)
	if err != nil {
		return HealthDetails{}, err
	}
	q := parsed.Query()
	q.Set("fresh", "1")
	parsed.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
	if err != nil {
		return HealthDetails{}, err
	}
	if client == nil {
		client = newLoopbackHTTPClient(defaultHealthTimeout)
	}
	resp, err := client.Do(req)
	if err != nil {
		return HealthDetails{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return HealthDetails{}, fmt.Errorf("health endpoint returned status %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxHealthResponseBytes))
	if err != nil {
		return HealthDetails{}, err
	}
	var payload struct {
		BootID               string `json:"bootId"`
		ActiveConfigRevision string `json:"activeConfigRevision"`
		PlatformVersion      string `json:"platformVersion"`
		Version              any    `json:"version"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		// Minimal test health endpoints may return plain text "ok".
		return HealthDetails{}, nil
	}
	runningVersion := strings.TrimSpace(payload.PlatformVersion)
	if runningVersion == "" {
		switch v := payload.Version.(type) {
		case string:
			trimmed := strings.TrimSpace(v)
			// Gateway /health historically returns "version": "1.0" as the health
			// schema version; never mistake it for the installed platform release.
			if trimmed != "" && trimmed != "1.0" {
				runningVersion = trimmed
			}
		case map[string]any:
			if kb, ok := v["kbLabs"].(string); ok {
				runningVersion = strings.TrimSpace(kb)
			} else if p, ok := v["platform"].(string); ok {
				runningVersion = strings.TrimSpace(p)
			}
		}
	}
	return HealthDetails{
		BootID:               strings.TrimSpace(payload.BootID),
		ActiveConfigRevision: strings.TrimSpace(payload.ActiveConfigRevision),
		RunningVersion:       runningVersion,
	}, nil
}

// ProbeReady checks the gateway /ready endpoint derived from healthURL.
// Returns nil on 2xx or 404 (for minimal hosts without /ready); fails on 5xx/errors.
func ProbeReady(ctx context.Context, client *http.Client, healthURL string) error {
	parsed, err := url.Parse(healthURL)
	if err != nil {
		return err
	}
	if strings.HasSuffix(parsed.Path, "/health") {
		parsed.Path = strings.TrimSuffix(parsed.Path, "/health") + "/ready"
	} else {
		parsed.Path = "/ready"
	}
	parsed.RawQuery = ""
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
	if err != nil {
		return err
	}
	if client == nil {
		client = newLoopbackHTTPClient(defaultHealthTimeout)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	if resp.StatusCode == http.StatusNotFound {
		return nil
	}
	return fmt.Errorf("ready endpoint returned status %d", resp.StatusCode)
}

// SanitizeRestartFailure scrubs secret-like values from diagnostic text before
// writing durable restart operation state.
func SanitizeRestartFailure(err error, secrets []string) string {
	if err == nil {
		return ""
	}
	return redactHostOutput(err.Error(), secrets)
}

const defaultHealthTimeout = 2_000_000_000 // 2s in nanoseconds
