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
	Version                         string                     `json:"version"`
	Integrity                       string                     `json:"integrity,omitempty"`
	TreeIntegrity                   string                     `json:"treeIntegrity,omitempty"`
	ResolvedPath                    string                     `json:"resolvedPath,omitempty"`
	Package                         string                     `json:"package,omitempty"`
	Source                          string                     `json:"source"`
	MarketplaceSource               string                     `json:"marketplaceSource,omitempty"`
	SignatureStatus                 string                     `json:"signatureStatus,omitempty"`
	MarketplaceSourceURL            string                     `json:"marketplaceSourceUrl,omitempty"`
	MarketplaceSourceChannel        string                     `json:"marketplaceSourceChannel,omitempty"`
	MarketplaceSourceKeyFingerprint string                     `json:"marketplaceSourceKeyFingerprint,omitempty"`
	Enabled                         bool                       `json:"enabled"`
	Link                            string                     `json:"link,omitempty"`
	ArtifactSHA256                  string                     `json:"artifactSha256,omitempty"`
	ManagedBy                       string                     `json:"managedBy,omitempty"`
	Extra                           map[string]json.RawMessage `json:"-"`
}

// UnmarshalJSON retains fields written by newer Marketplace versions so an
// update can round-trip the authoritative lock row without lossy projection.
func (item *Item) UnmarshalJSON(data []byte) error {
	type plain Item
	var decoded plain
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	var all map[string]json.RawMessage
	if err := json.Unmarshal(data, &all); err != nil {
		return err
	}
	known := map[string]bool{"version": true, "integrity": true, "treeIntegrity": true, "resolvedPath": true, "package": true, "source": true, "marketplaceSource": true, "signatureStatus": true, "marketplaceSourceUrl": true, "marketplaceSourceChannel": true, "marketplaceSourceKeyFingerprint": true, "enabled": true, "link": true, "artifactSha256": true, "managedBy": true}
	extra := make(map[string]json.RawMessage)
	for key, value := range all {
		if !known[key] {
			extra[key] = value
		}
	}
	*item = Item(decoded)
	item.Extra = extra
	return nil
}

func (item Item) MarshalJSON() ([]byte, error) {
	type plain Item
	encoded, err := json.Marshal(plain(item))
	if err != nil {
		return nil, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &fields); err != nil {
		return nil, err
	}
	for key, value := range item.Extra {
		if _, exists := fields[key]; !exists {
			fields[key] = value
		}
	}
	return json.Marshal(fields)
}

// PreservedEntry is an immutable non-platform Marketplace lock row. The lock
// is canonical for archive identity; local entries retain their links.
type PreservedEntry struct {
	ID             string `json:"id"`
	Kind           string `json:"kind"`
	Package        string `json:"-"` // derived and revalidated from the canonical lock row/path
	Entry          Item   `json:"entry"`
	ArtifactSHA256 string `json:"-"` // canonical value is Entry.ArtifactSHA256
}

func (entry PreservedEntry) ArchiveSHA256() string {
	if entry.Entry.ArtifactSHA256 != "" {
		return entry.Entry.ArtifactSHA256
	}
	return entry.ArtifactSHA256
}

// SnapshotPreservedEntries reads the canonical active Marketplace lock.
func SnapshotPreservedEntries(platformRoot string) ([]PreservedEntry, error) {
	return snapshotPreservedEntries(platformRoot, true)
}

// SnapshotPreservedEntriesForRestore reads rows from a verified rollback
// snapshot before Marketplace archives have been rematerialized. The one-shot
// executor verifies package paths and manifests before activation.
func SnapshotPreservedEntriesForRestore(platformRoot string) ([]PreservedEntry, error) {
	return snapshotPreservedEntries(platformRoot, false)
}

func EnsureMarketplaceLock(platformRoot string) error {
	if _, err := readLock(platformRoot); err == nil {
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	kbDir := filepath.Join(platformRoot, ".kb")
	if err := os.MkdirAll(kbDir, 0o750); err != nil {
		return err
	}
	data, err := json.Marshal(Lock{Schema: Schema, Plugins: map[string]Item{}})
	if err != nil {
		return err
	}
	return versionroot.AtomicWriteFile(filepath.Join(kbDir, "marketplace.lock"), append(data, '\n'), 0o600)
}

func localLinkExists(root, kind, id string, item Item, warn bool) bool {
	localPath := item.Link
	if localPath == "" {
		localPath = item.ResolvedPath
	}
	if localPath == "" {
		return true
	}
	candidate := localPath
	if !filepath.IsAbs(candidate) {
		candidate = filepath.Join(root, filepath.FromSlash(localPath))
	}
	if info, statErr := os.Stat(candidate); statErr == nil && info.IsDir() {
		return true
	}
	// When root is a staged version directory inside <installRoot>/versions/<name>,
	// check the active root targeted by <installRoot>/current as well.
	if !filepath.IsAbs(localPath) && filepath.Base(filepath.Dir(root)) == "versions" {
		installRoot := filepath.Dir(filepath.Dir(root))
		if activeRoot, err := filepath.EvalSymlinks(filepath.Join(installRoot, "current")); err == nil {
			activeCandidate := filepath.Join(activeRoot, filepath.FromSlash(localPath))
			if info, statErr := os.Stat(activeCandidate); statErr == nil && info.IsDir() {
				return true
			}
		}
	}
	if warn {
		fmt.Fprintf(os.Stderr, "warning: skipping preserved local Marketplace %s %q because linked directory %q is missing or inaccessible\n", kind, id, candidate)
	}
	return false
}

func snapshotPreservedEntries(platformRoot string, requireInstalled bool) ([]PreservedEntry, error) {
	lock, err := readLock(platformRoot)
	if os.IsNotExist(err) {
		activeReceipt, receiptErr := receiptpkg.Read(platformRoot)
		if receiptErr != nil && !os.IsNotExist(receiptErr) {
			return nil, fmt.Errorf("read active receipt while Marketplace lock is absent: %w", receiptErr)
		}
		if receiptErr == nil && len(activeReceipt.MarketplaceInstalls) != 0 {
			return nil, fmt.Errorf("active Marketplace receipt entries have no canonical Marketplace lock")
		}
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read active Marketplace lock: %w", err)
	}
	var preserved []PreservedEntry
	appendEntry := func(kind, id string, item Item) error {
		if item.Source == "platform" {
			return nil
		}
		if item.Source == "local" && requireInstalled && !localLinkExists(platformRoot, kind, id, item, true) {
			return nil
		}
		if item.ManagedBy != "" && item.ManagedBy != "release-default" {
			return fmt.Errorf("active Marketplace %s %q has an unsupported ownership marker", kind, id)
		}
		if item.ManagedBy != "" && (item.Source != "marketplace" || kind != "adapter") {
			return fmt.Errorf("active Marketplace %s %q has an invalid release-default ownership marker", kind, id)
		}
		packageName := item.Package
		if item.Source == "marketplace" {
			if !validSHA256(item.ArtifactSHA256) {
				return fmt.Errorf("legacy active Marketplace %s %q lock row has no verified archive SHA-256; it cannot be preserved safely. Keep this root intact and migrate entries into a fresh root after verifying each source archive against its installed package tree", kind, id)
			}
			if requireInstalled {
				manifest, manifestErr := marketplacePackageManifest(platformRoot, item)
				if manifestErr != nil {
					return fmt.Errorf("active Marketplace %s %q package path is invalid: %w", kind, id, manifestErr)
				}
				if packageName == "" {
					packageName = manifest.Name
				}
				if packageName != manifest.Name || item.Version != manifest.Version {
					return fmt.Errorf("active Marketplace %s %q lock identity does not match its installed package", kind, id)
				}
			} else if packageName == "" || item.ResolvedPath != "" && !safeRelativePackagePath(item.ResolvedPath) {
				return fmt.Errorf("rollback Marketplace %s %q lock row lacks an exact package identity or safe path", kind, id)
			}
			if packageName == "" || item.Integrity == "" || item.SignatureStatus == "" || !validMarketplaceSourceURL(item.MarketplaceSourceURL) {
				return fmt.Errorf("active Marketplace %s %q lock entry is incomplete", kind, id)
			}
		}
		if item.Package == "" {
			item.Package = packageName
		}
		preserved = append(preserved, PreservedEntry{ID: id, Kind: kind, Package: packageName, Entry: item, ArtifactSHA256: item.ArtifactSHA256})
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
	return preserved, nil
}

func safeRelativePackagePath(raw string) bool {
	clean := filepath.Clean(filepath.FromSlash(raw))
	return !filepath.IsAbs(clean) && clean != "." && clean != ".." && !strings.HasPrefix(clean, ".."+string(filepath.Separator))
}

func validSHA256(value string) bool {
	if len(value) != 64 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func marketplacePackageManifest(platformRoot string, item Item) (stagedPackageManifest, error) {
	if item.Version == "" || !validSHA256(item.ArtifactSHA256) {
		return stagedPackageManifest{}, fmt.Errorf("Marketplace lock row has no exact package archive identity")
	}
	if item.ResolvedPath != "" {
		manifest, err := readStagedPackageManifest(platformRoot, item.ResolvedPath)
		if err != nil {
			return stagedPackageManifest{}, err
		}
		if item.Package != "" && item.Package != manifest.Name || manifest.Version != item.Version {
			return stagedPackageManifest{}, fmt.Errorf("installed package identity does not match the Marketplace lock row")
		}
		return manifest, nil
	}
	if item.Package == "" {
		return stagedPackageManifest{}, fmt.Errorf("Marketplace lock row has no exact package name")
	}
	layout, err := versionroot.ForPlatformPath(platformRoot)
	if err != nil {
		return stagedPackageManifest{}, err
	}
	kbHome := contracts.KBHomeDirectory(layout.Root)
	if override := strings.TrimSpace(os.Getenv(contracts.KBHomeEnv)); override != "" {
		kbHome = override
	}
	entryKey := strings.ReplaceAll(item.Package, "/", "+") + "@" + item.Version
	entryDir := filepath.Join(kbHome, "store", "entries", entryKey)
	entryBytes, err := os.ReadFile(filepath.Join(entryDir, "entry.json"))
	if err != nil {
		return stagedPackageManifest{}, fmt.Errorf("read exact Marketplace extension-store entry: %w", err)
	}
	var entry struct {
		Schema         string `json:"schema"`
		Name           string `json:"name"`
		Version        string `json:"version"`
		Integrity      string `json:"integrity"`
		ArtifactSHA256 string `json:"artifactSha256"`
	}
	if err := json.Unmarshal(entryBytes, &entry); err != nil {
		return stagedPackageManifest{}, fmt.Errorf("decode Marketplace extension-store entry: %w", err)
	}
	if entry.Schema != "kb.store-entry/1" || entry.Name != item.Package || entry.Version != item.Version || entry.Integrity != item.Integrity || entry.ArtifactSHA256 != item.ArtifactSHA256 {
		return stagedPackageManifest{}, fmt.Errorf("Marketplace extension-store entry does not match the lock's exact archive identity")
	}
	return verifyMarketplacePackageAt(entryDir, filepath.Join("node_modules", filepath.FromSlash(item.Package)), item.Package, item.Version)
}

func verifyMarketplacePackageAt(root, relativePath, name, version string) (stagedPackageManifest, error) {
	manifest, err := readStagedPackageManifest(root, relativePath)
	if err != nil {
		return stagedPackageManifest{}, err
	}
	if manifest.Name != name || manifest.Version != version {
		return stagedPackageManifest{}, fmt.Errorf("installed package is %s@%s, expected %s@%s", manifest.Name, manifest.Version, name, version)
	}
	return manifest, nil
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
	// The staged one-shot executor owns freshly materialized Marketplace rows.
	// Never replace them with outgoing active rows during update finalization.
	existing, err := readLock(platformRoot)
	if os.IsNotExist(err) {
		existing = nil
	}
	stagedLockAvailable := existing != nil
	if err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("read existing marketplace lock: %w", err)
	}
	prior, priorErr := readLock(existingRoot)
	if priorErr != nil && !os.IsNotExist(priorErr) {
		return fmt.Errorf("read prior marketplace lock at %s: %w", existingRoot, priorErr)
	}
	if existing == nil {
		existing = prior
	}

	lock := Lock{Schema: Schema, Plugins: make(map[string]Item), Adapters: make(map[string]Item)}
	if existing != nil {
		for id, item := range existing.Plugins {
			if item.Source == "local" && !stagedLockAvailable && !localLinkExists(existingRoot, "plugin", id, item, false) {
				continue
			}
			if item.Source != "platform" && (stagedLockAvailable || item.ManagedBy != "release-default") {
				lock.Plugins[id] = item
			}
		}
		for id, item := range existing.Adapters {
			if item.Source == "local" && !stagedLockAvailable && !localLinkExists(existingRoot, "adapter", id, item, false) {
				continue
			}
			if item.Source != "platform" && (stagedLockAvailable || item.ManagedBy != "release-default") {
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
			priorItem, ok := existing.Plugins[a.ID]
			if kind == "adapter" {
				priorItem, ok = existing.Adapters[a.ID]
			}
			if ok {
				enabled = priorItem.Enabled
			} else if prior != nil {
				priorItem, ok = prior.Plugins[a.ID]
				if kind == "adapter" {
					priorItem, ok = prior.Adapters[a.ID]
				}
				if ok {
					enabled = priorItem.Enabled
				}
			}
		} else if prior != nil {
			priorItem, ok := prior.Plugins[a.ID]
			if kind == "adapter" {
				priorItem, ok = prior.Adapters[a.ID]
			}
			if ok {
				enabled = priorItem.Enabled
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
		if lock.Adapters[id].Source == "marketplace" || lock.Adapters[id].Source == "local" {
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
	pkgRoot := filepath.Join(platformRoot, "node_modules", filepath.FromSlash(packageName))
	return packageTreeIntegrity(pkgRoot)
}

type treeEntry struct {
	relPath string
	kind    string
	absPath string
}

func isWithinRoot(rootReal, resolvedTarget string) bool {
	rel, err := filepath.Rel(rootReal, resolvedTarget)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// packageTreeIntegrity computes the exact same whole-package tree SHA-256 SRI
// digest as core-discovery's computePackageIntegrity:
//   - Requires package.json to exist as a regular file.
//   - Walks pkgRoot recursively excluding node_modules and .git.
//   - Rejects symlinks whose resolved target escapes pkgRoot.
//   - Feeds "file:<relPath>\x00<sha256hex>\n" and "symlink:<relPath>\x00<target>\n"
//     sorted by POSIX relPath into SHA-256, returning "sha256-<base64>".
func packageTreeIntegrity(pkgRoot string) (string, error) {
	pkgJSONInfo, err := os.Lstat(filepath.Join(pkgRoot, "package.json"))
	if err != nil {
		return "", err
	}
	if !pkgJSONInfo.Mode().IsRegular() {
		return "", fmt.Errorf("package root %q is missing a regular package.json file", pkgRoot)
	}
	rootReal, err := filepath.EvalSymlinks(pkgRoot)
	if err != nil {
		return "", err
	}
	var entries []treeEntry
	var walk func(dir, relPrefix string) error
	walk = func(dir, relPrefix string) error {
		items, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		sort.Slice(items, func(i, j int) bool { return items[i].Name() < items[j].Name() })
		for _, item := range items {
			name := item.Name()
			if name == "node_modules" || name == ".git" {
				continue
			}
			absPath := filepath.Join(dir, name)
			relPath := name
			if relPrefix != "" {
				relPath = relPrefix + "/" + name
			}
			info, err := os.Lstat(absPath)
			if err != nil {
				return err
			}
			switch {
			case info.Mode()&os.ModeSymlink != 0:
				target, err := os.Readlink(absPath)
				if err != nil {
					return err
				}
				resolvedTarget := target
				if !filepath.IsAbs(resolvedTarget) {
					baseDir := rootReal
					if relPrefix != "" {
						baseDir = filepath.Join(rootReal, filepath.FromSlash(relPrefix))
					}
					resolvedTarget = filepath.Join(baseDir, target)
				}
				resolvedTarget = filepath.Clean(resolvedTarget)
				if !isWithinRoot(rootReal, resolvedTarget) {
					return fmt.Errorf("package symlink %q escapes package root: %s", relPath, target)
				}
				entries = append(entries, treeEntry{relPath: relPath, kind: "symlink", absPath: absPath})
			case info.IsDir():
				if err := walk(absPath, relPath); err != nil {
					return err
				}
			case info.Mode().IsRegular():
				entries = append(entries, treeEntry{relPath: relPath, kind: "file", absPath: absPath})
			}
		}
		return nil
	}
	if err := walk(pkgRoot, ""); err != nil {
		return "", err
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].relPath < entries[j].relPath })
	outer := sha256.New()
	for _, entry := range entries {
		if entry.kind == "symlink" {
			target, err := os.Readlink(entry.absPath)
			if err != nil {
				return "", err
			}
			fmt.Fprintf(outer, "symlink:%s\x00%s\n", entry.relPath, target)
		} else {
			data, err := os.ReadFile(entry.absPath)
			if err != nil {
				return "", err
			}
			fileDigest := sha256.Sum256(data)
			fmt.Fprintf(outer, "file:%s\x00%s\n", entry.relPath, hex.EncodeToString(fileDigest[:]))
		}
	}
	return "sha256-" + base64.StdEncoding.EncodeToString(outer.Sum(nil)), nil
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
			if item.MarketplaceSource == "registry" && item.MarketplaceSourceChannel != "ordered" && item.MarketplaceSourceChannel != "catalog" {
				return fmt.Errorf("invalid marketplace lock %s %q: invalid Marketplace source channel", kind, id)
			}
			if item.MarketplaceSource == "registry" && !validMarketplaceKeyFingerprint(item.MarketplaceSourceKeyFingerprint) {
				return fmt.Errorf("invalid marketplace lock %s %q: invalid Marketplace signing-key fingerprint", kind, id)
			}
			if item.MarketplaceSourceKeyFingerprint != "" && !validMarketplaceKeyFingerprint(item.MarketplaceSourceKeyFingerprint) {
				return fmt.Errorf("invalid marketplace lock %s %q: invalid Marketplace signing-key fingerprint", kind, id)
			}
		}
		if item.MarketplaceSource == "npm" && item.MarketplaceSourceChannel != "" {
			return fmt.Errorf("invalid marketplace lock %s %q: npm entries cannot contain a Registry channel", kind, id)
		}
	case "local":
		if hasProvenance {
			return fmt.Errorf("invalid marketplace lock %s %q: local entries cannot contain Marketplace provenance", kind, id)
		}
		if item.ResolvedPath == "" && item.Link == "" {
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

// ValidateReleaseDefaultOwnership proves that a lock marker refers to a pin
// sealed by the currently active platform plan. The marker alone is never
// accepted as ownership proof.
func ValidateReleaseDefaultOwnership(entries []PreservedEntry, activePins []contracts.MarketplacePackagePin) error {
	for _, entry := range entries {
		if entry.Entry.ManagedBy != "release-default" {
			continue
		}
		matched := false
		for _, pin := range activePins {
			if entry.Kind == "adapter" && entry.ID == pin.ID && entry.Package == pin.Package && entry.Entry.Version == pin.Version && entry.ArtifactSHA256 == pin.SHA256 && entry.Entry.Integrity == pin.Integrity && entry.Entry.MarketplaceSource == pin.Source.Kind && entry.Entry.MarketplaceSourceURL == pin.Source.URL {
				matched = true
				break
			}
		}
		if !matched {
			return fmt.Errorf("release-default marker for Marketplace adapter %q is not backed by the active platform pin", entry.ID)
		}
	}
	return nil
}

func ValidateMarketplacePinSubset(selected, verified []contracts.MarketplacePackagePin) error {
	for _, candidate := range selected {
		found := false
		for _, pin := range verified {
			if candidate.ID == pin.ID && candidate.Package == pin.Package && candidate.Version == pin.Version && candidate.PlatformVersion == pin.PlatformVersion && candidate.SHA256 == pin.SHA256 && candidate.Integrity == pin.Integrity && candidate.Source == pin.Source {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("Marketplace pin %q is not an exact member of the verified platform release", candidate.ID)
		}
	}
	return nil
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
