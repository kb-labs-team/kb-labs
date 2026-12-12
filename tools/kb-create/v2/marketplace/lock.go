// Package marketplace writes .kb/marketplace.lock after Apply installs exact
// artifacts. core-discovery (the plugin registry consumed by REST, gateway,
// workflow and oauth at runtime) reads that lock file to know which packages
// to scan — without it, every installed plugin/adapter is physically on disk
// but invisible to the running platform.
//
// The pre-V2 launcher wrote this file via a Node.js node_modules scanner
// (internal/scan, removed in the breaking cutover). V2 does not need to
// scan anything: contracts.Artifact already carries the exact package/kind
// resolved from the sealed release index, so the lock can be derived
// directly from the plan that was just applied.
package marketplace

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/kb-labs/create/v2/contracts"
	receiptpkg "github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/versionroot"
)

// Schema must match core-discovery's MarketplaceLock schema
// (core/discovery/src/marketplace-lock.ts) — the TS reader rejects any
// other value outright.
const Schema = "kb.marketplace/3"

type Lock struct {
	Schema   string          `json:"schema"`
	Plugins  map[string]Item `json:"plugins"`
	Adapters map[string]Item `json:"adapters,omitempty"`
}

type Item struct {
	Version                         string `json:"version"`
	Integrity                       string `json:"integrity"`
	ResolvedPath                    string `json:"resolvedPath,omitempty"`
	Package                         string `json:"package,omitempty"`
	Source                          string `json:"source"`
	MarketplaceSource               string `json:"marketplaceSource,omitempty"`
	SignatureStatus                 string `json:"signatureStatus,omitempty"`
	MarketplaceSourceURL            string `json:"marketplaceSourceUrl,omitempty"`
	MarketplaceSourceChannel        string `json:"marketplaceSourceChannel,omitempty"`
	MarketplaceSourceKeyFingerprint string `json:"marketplaceSourceKeyFingerprint,omitempty"`
	Enabled                         bool   `json:"enabled"`
}

// PreservedEntry is an immutable Marketplace lock row paired with its exact
// archive digest from the active receipt. It is sent to the staged Marketplace
// executor during update; it is never resolved by ID alone.
type PreservedEntry struct {
	ID             string `json:"id"`
	Kind           string `json:"kind"`
	Package        string `json:"package"`
	Entry          Item   `json:"entry"`
	ArtifactSHA256 string `json:"artifactSha256"`
}

// SnapshotPreservedEntries reads and validates the active lock and receipt as
// one snapshot. V1 updates fail closed when a Marketplace row cannot be tied
// to an exact receipt archive digest.
func SnapshotPreservedEntries(platformRoot string) ([]PreservedEntry, error) {
	lock, err := readLock(platformRoot)
	if os.IsNotExist(err) {
		activeReceipt, receiptErr := receiptpkg.Read(platformRoot)
		if receiptErr != nil {
			return nil, fmt.Errorf("read active receipt for Marketplace snapshot: %w", receiptErr)
		}
		if len(activeReceipt.MarketplaceInstalls) != 0 {
			return nil, fmt.Errorf("active Marketplace receipt entries have no corresponding Marketplace lock")
		}
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read active Marketplace lock: %w", err)
	}
	receipt, err := receiptpkg.Read(platformRoot)
	if err != nil {
		return nil, fmt.Errorf("read active receipt for Marketplace snapshot: %w", err)
	}
	records := make(map[string]contracts.MarketplaceInstallRecord, len(receipt.MarketplaceInstalls))
	for _, record := range receipt.MarketplaceInstalls {
		if record.ID == "" {
			return nil, fmt.Errorf("active Marketplace receipt contains an entry without an ID")
		}
		if _, duplicate := records[record.ID]; duplicate {
			return nil, fmt.Errorf("active Marketplace receipt contains duplicate entry %q", record.ID)
		}
		records[record.ID] = record
	}
	var preserved []PreservedEntry
	appendEntry := func(kind, id string, item Item) error {
		if item.Source != "marketplace" {
			return nil
		}
		record, ok := records[id]
		if !ok || record.Package == "" || !validSHA256(record.SHA256) || record.Integrity == "" || record.Version == "" || record.Source == "" || record.SourceURL == "" {
			return fmt.Errorf("active Marketplace %s %q lacks an exact V1 receipt pin", kind, id)
		}
		if item.Package != "" && item.Package != record.Package || item.Version != record.Version || item.Integrity != record.Integrity || item.MarketplaceSource != record.Source || item.MarketplaceSourceURL != record.SourceURL || item.SignatureStatus != record.SignatureStatus {
			return fmt.Errorf("active Marketplace %s %q lock and receipt provenance disagree", kind, id)
		}
		if kind == "adapter" && record.PrimaryKind != "adapter" {
			return fmt.Errorf("active Marketplace adapter %q receipt has an incompatible kind", id)
		}
		if item.Version == "" || item.Integrity == "" || item.SignatureStatus == "" || !validMarketplaceSourceURL(item.MarketplaceSourceURL) {
			return fmt.Errorf("active Marketplace %s %q lock entry is incomplete", kind, id)
		}
		preserved = append(preserved, PreservedEntry{ID: id, Kind: kind, Package: record.Package, Entry: item, ArtifactSHA256: record.SHA256})
		delete(records, id)
		return nil
	}
	pluginIDs := make([]string, 0, len(lock.Plugins))
	for id := range lock.Plugins {
		pluginIDs = append(pluginIDs, id)
	}
	sort.Strings(pluginIDs)
	for _, id := range pluginIDs {
		if err := appendEntry("plugin", id, lock.Plugins[id]); err != nil {
			return nil, err
		}
	}
	adapterIDs := make([]string, 0, len(lock.Adapters))
	for id := range lock.Adapters {
		adapterIDs = append(adapterIDs, id)
	}
	sort.Strings(adapterIDs)
	for _, id := range adapterIDs {
		if err := appendEntry("adapter", id, lock.Adapters[id]); err != nil {
			return nil, err
		}
	}
	if len(records) != 0 {
		return nil, fmt.Errorf("active Marketplace receipt contains entries absent from the Marketplace lock")
	}
	return preserved, nil
}

func validSHA256(value string) bool {
	if len(value) != 64 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

// WriteLock regenerates .kb/marketplace.lock at platformRoot from the exact
// artifacts a resolved plan installed. Only "plugin" and "adapter" kinds are
// discoverable registry entities; "platform" and "binary" artifacts are
// skipped, matching what the pre-cutover scanner reported.
//
// The platform lock is machine-local: it records its platform-relative path.
// Integrity matches core-discovery's package.json hash contract, not the
// artifact tarball digest in the resolved plan.
func WriteLock(platformRoot, existingRoot string, artifacts []contracts.Artifact, now time.Time) error {
	if existingRoot == "" {
		existingRoot = platformRoot
	}
	existing, err := readLock(existingRoot)
	if err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("read existing marketplace lock at %s: %w", existingRoot, err)
	}

	lock := Lock{Schema: Schema, Plugins: make(map[string]Item), Adapters: make(map[string]Item)}
	if existing != nil {
		for id, item := range existing.Plugins {
			if item.Source != "platform" {
				lock.Plugins[id] = item
			}
		}
		for id, item := range existing.Adapters {
			if item.Source != "platform" {
				lock.Adapters[id] = item
			}
		}
	}
	_ = now // retained for call-site compatibility; lock declarations have no timestamp.
	for _, a := range artifacts {
		kind := a.Kind
		if a.Registry != "" {
			kind = a.Registry
		}
		if kind != "plugin" && kind != "adapter" {
			continue
		}
		integrity, err := packageIntegrity(platformRoot, a.Package)
		if err != nil {
			return fmt.Errorf("read installed package metadata for %s: %w", a.Package, err)
		}
		enabled := true
		if existing != nil {
			prior, ok := existing.Plugins[a.ID]
			if kind == "adapter" {
				prior, ok = existing.Adapters[a.ID]
			}
			if ok {
				enabled = prior.Enabled
			}
		}
		item := Item{
			Version:      a.Version,
			Integrity:    integrity,
			ResolvedPath: "node_modules/" + a.Package,
			Source:       "platform",
			Enabled:      enabled,
		}
		if kind == "adapter" {
			lock.Adapters[a.ID] = item
		} else {
			item.Package = a.Package
			lock.Plugins[a.ID] = item
		}
	}

	if len(lock.Plugins) == 0 && len(lock.Adapters) == 0 {
		return nil
	}
	if len(lock.Adapters) == 0 {
		lock.Adapters = nil
	}

	kbDir := filepath.Join(platformRoot, ".kb")
	if err := os.MkdirAll(kbDir, 0o750); err != nil {
		return err
	}
	data, err := json.MarshalIndent(lock, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	target := filepath.Join(kbDir, "marketplace.lock")
	return versionroot.AtomicWriteFile(target, data, 0o600)
}

// PreserveInstalledComponents adds active platform adapter identities to a
// new update request. Marketplace plugins remain owned by Marketplace and are
// carried forward in the Marketplace lock rather than resolved by the release
// index.
func PreserveInstalledComponents(platformRoot string, request *contracts.InstallRequest) (bool, error) {
	if request == nil {
		return false, fmt.Errorf("update request is required")
	}
	lock, err := readLock(platformRoot)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read active marketplace lock: %w", err)
	}
	changed := false
	adapters := make(map[string]struct{}, len(request.Adapters))
	for _, component := range request.Adapters {
		adapters[component.ID] = struct{}{}
	}
	adapterIDs := make([]string, 0, len(lock.Adapters))
	for id := range lock.Adapters {
		adapterIDs = append(adapterIDs, id)
	}
	sort.Strings(adapterIDs)
	for _, id := range adapterIDs {
		if lock.Adapters[id].Source == "marketplace" {
			continue
		}
		if _, exists := adapters[id]; exists {
			continue
		}
		request.Adapters = append(request.Adapters, contracts.ComponentRequest{ID: id})
		adapters[id] = struct{}{}
		changed = true
	}
	return changed, nil
}

func packageIntegrity(platformRoot, packageName string) (string, error) {
	if packageName == "" {
		return "", fmt.Errorf("package name is required")
	}
	packageJSON, err := os.ReadFile(filepath.Join(platformRoot, "node_modules", filepath.FromSlash(packageName), "package.json"))
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(packageJSON)
	return "sha256-" + base64.StdEncoding.EncodeToString(digest[:]), nil
}

func readLock(platformRoot string) (*Lock, error) {
	// #nosec G304 -- platformRoot is caller-controlled, not user input
	data, err := os.ReadFile(filepath.Join(platformRoot, ".kb", "marketplace.lock"))
	if err != nil {
		return nil, err
	}
	var lock Lock
	if err := json.Unmarshal(data, &lock); err != nil {
		return nil, err
	}
	if lock.Schema != Schema {
		return nil, fmt.Errorf("invalid marketplace lock schema %q", lock.Schema)
	}
	for id, entry := range lock.Plugins {
		if err := validateLockItem("plugin", id, entry); err != nil {
			return nil, err
		}
	}
	for id, entry := range lock.Adapters {
		if err := validateLockItem("adapter", id, entry); err != nil {
			return nil, err
		}
	}
	return &lock, nil
}

func validateLockItem(kind, id string, item Item) error {
	hasProvenance := item.MarketplaceSourceURL != "" || item.MarketplaceSourceChannel != "" || item.MarketplaceSourceKeyFingerprint != ""
	switch item.Source {
	case "platform":
		if hasProvenance {
			return fmt.Errorf("invalid marketplace lock %s %q: platform entries cannot contain Marketplace provenance", kind, id)
		}
		if kind == "plugin" && item.Package == "" {
			return fmt.Errorf("invalid marketplace lock %s %q: platform entries require a package", kind, id)
		}
	case "marketplace":
		if item.MarketplaceSource != "registry" && item.MarketplaceSource != "npm" {
			return fmt.Errorf("invalid marketplace lock %s %q: Marketplace entries require their resolved source", kind, id)
		}
		if item.SignatureStatus != "verified" && item.SignatureStatus != "unsigned" {
			return fmt.Errorf("invalid marketplace lock %s %q: Marketplace entries require signature status", kind, id)
		}
		if hasProvenance {
			if !validMarketplaceSourceURL(item.MarketplaceSourceURL) {
				return fmt.Errorf("invalid marketplace lock %s %q: invalid Marketplace source URL", kind, id)
			}
			if item.MarketplaceSourceChannel != "ordered" && item.MarketplaceSourceChannel != "catalog" {
				return fmt.Errorf("invalid marketplace lock %s %q: invalid Marketplace source channel", kind, id)
			}
			if item.MarketplaceSource == "registry" && !validMarketplaceKeyFingerprint(item.MarketplaceSourceKeyFingerprint) {
				return fmt.Errorf("invalid marketplace lock %s %q: invalid Marketplace signing-key fingerprint", kind, id)
			}
			if item.MarketplaceSourceKeyFingerprint != "" && !validMarketplaceKeyFingerprint(item.MarketplaceSourceKeyFingerprint) {
				return fmt.Errorf("invalid marketplace lock %s %q: invalid Marketplace signing-key fingerprint", kind, id)
			}
		}
	case "local":
		if hasProvenance {
			return fmt.Errorf("invalid marketplace lock %s %q: local entries cannot contain Marketplace provenance", kind, id)
		}
		if item.ResolvedPath == "" {
			return fmt.Errorf("invalid marketplace lock %s %q: local entries require a resolved path", kind, id)
		}
	default:
		return fmt.Errorf("invalid marketplace lock %s %q: unknown source %q", kind, id, item.Source)
	}
	return nil
}

func validMarketplaceSourceURL(raw string) bool {
	parsed, err := url.Parse(raw)
	return err == nil && (parsed.Scheme == "https" || parsed.Scheme == "http") && parsed.Hostname() != "" && parsed.User == nil && parsed.Opaque == "" && parsed.RawQuery == "" && parsed.Fragment == ""
}

func validMarketplaceKeyFingerprint(value string) bool {
	const prefix = "sha256-"
	if !strings.HasPrefix(value, prefix) || len(value) != len(prefix)+64 {
		return false
	}
	for _, char := range value[len(prefix):] {
		if !(char >= '0' && char <= '9') && !(char >= 'a' && char <= 'f') {
			return false
		}
	}
	return true
}

// MarketplacePins returns exact identities owned by the installed Marketplace lock.
func MarketplacePins(platformRoot string) (map[string]bool, error) {
	pins := make(map[string]bool)
	lock, err := readLock(platformRoot)
	if os.IsNotExist(err) {
		return pins, nil
	}
	if err != nil {
		return nil, err
	}
	for _, entries := range []map[string]Item{lock.Plugins, lock.Adapters} {
		for _, entry := range entries {
			if entry.Source != "marketplace" {
				continue
			}
			name := entry.Package
			if name == "" {
				path := filepath.Clean(entry.ResolvedPath)
				if filepath.IsAbs(path) || path == ".." || strings.HasPrefix(path, ".."+string(filepath.Separator)) {
					return nil, fmt.Errorf("invalid Marketplace package path %q", entry.ResolvedPath)
				}
				data, err := os.ReadFile(filepath.Join(platformRoot, path, "package.json"))
				if err != nil {
					return nil, err
				}
				var manifest struct {
					Name    string `json:"name"`
					Version string `json:"version"`
				}
				if err := json.Unmarshal(data, &manifest); err != nil {
					return nil, err
				}
				if manifest.Name == "" || manifest.Version != entry.Version {
					return nil, fmt.Errorf("Marketplace adapter identity does not match lock")
				}
				name = manifest.Name
			}
			if name == "" || entry.Version == "" {
				return nil, fmt.Errorf("Marketplace lock package and version are required")
			}
			pins[name+"@"+entry.Version] = true
		}
	}
	return pins, nil
}
