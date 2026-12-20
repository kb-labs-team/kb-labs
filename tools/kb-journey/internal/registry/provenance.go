// Package registry verifies candidate provenance manifests, artifact
// inventories, release index digests, and macOS loopback derivation metadata.
package registry

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const (
	// Schema identifies the candidate provenance manifest contract.
	Schema = "kb.journey-candidate-provenance/v1"

	// ManifestRelative matches e2e/journey/candidate_provenance.py.
	ManifestRelative = ".journey/release/journey-candidate/candidate-provenance.json"

	// IndexRelative matches e2e/journey/candidate_provenance.py.
	IndexRelative = ".journey/release/journey-candidate/release-index.json"
)

var (
	sha1Re   = regexp.MustCompile(`^[0-9a-f]{40}$`)
	sha256Re = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// InventoryRow records one candidate artifact's relative path and sha256.
// Field tags match Python's json.dumps(rows, sort_keys=True, separators=(",", ":")).
type InventoryRow struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

// LoopbackDerivation records the macOS loopback candidate source verification.
type LoopbackDerivation struct {
	Platform           string `json:"platform"`
	OriginURL          string `json:"originUrl"`
	RegistryURL        string `json:"registryUrl,omitempty"`
	SourceCommit       string `json:"sourceCommit,omitempty"`
	ReleaseIndexSHA256 string `json:"releaseIndexSha256"`
	DerivedDigest      string `json:"derivedDigest,omitempty"`
}

// Manifest mirrors e2e/journey/candidate_provenance.py plus optional macOS
// loopbackDerivation metadata.
type Manifest struct {
	Schema             string              `json:"schema"`
	SourceCommit       string              `json:"sourceCommit"`
	SourceTree         string              `json:"sourceTree"`
	ReleaseIndexSHA256 string              `json:"releaseIndexSha256"`
	ReleaseDigest      string              `json:"releaseDigest"`
	Inventory          []InventoryRow      `json:"inventory"`
	InventorySHA256    string              `json:"inventorySha256"`
	LoopbackDerivation *LoopbackDerivation `json:"loopbackDerivation,omitempty"`
}

// VerifyOptions specifies expected provenance pins when verifying a manifest.
type VerifyOptions struct {
	ExpectedCommit             string
	ExpectedTree               string
	ExpectedReleaseIndexSHA256 string
	ExpectedReleaseDigest      string
	ExpectedInventorySHA256    string

	// RequireLoopbackDerivation enforces presence and validity of
	// LoopbackDerivation (used for macOS loopback candidate verification).
	RequireLoopbackDerivation bool
	ExpectedLoopbackOrigin    string
}

// InventoryDigest computes the canonical SHA-256 over inventory rows matching
// Python's json.dumps(rows, sort_keys=True, separators=(",", ":")).
func InventoryDigest(rows []InventoryRow) string {
	// Ensure exact canonical key ordering: "path" before "sha256".
	type canonicalRow struct {
		Path   string `json:"path"`
		SHA256 string `json:"sha256"`
	}
	canon := make([]canonicalRow, len(rows))
	for i, r := range rows {
		canon[i] = canonicalRow{Path: r.Path, SHA256: r.SHA256}
	}
	encoded, _ := json.Marshal(canon)
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:])
}

// CollectInventory enumerates all candidate artifacts under
// .journey/release/journey-candidate/**/* and e2e/packages/*.tgz (excluding
// the provenance manifest itself), sorted by POSIX relative path.
func CollectInventory(root string) ([]InventoryRow, error) {
	absRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, fmt.Errorf("resolve candidate root: %w", err)
	}
	seen := make(map[string]struct{})
	var rows []InventoryRow

	addFile := func(fullPath string) error {
		resolved, err := filepath.EvalSymlinks(fullPath)
		if err != nil {
			return err
		}
		info, err := os.Stat(resolved)
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(absRoot, resolved)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			return fmt.Errorf("candidate artifact escapes workspace: %s", fullPath)
		}
		relSlash := filepath.ToSlash(rel)
		if relSlash == ManifestRelative {
			return nil
		}
		if _, dup := seen[relSlash]; dup {
			return nil
		}
		seen[relSlash] = struct{}{}
		digest, err := sha256File(resolved)
		if err != nil {
			return err
		}
		rows = append(rows, InventoryRow{Path: relSlash, SHA256: digest})
		return nil
	}

	candDir := filepath.Join(absRoot, filepath.FromSlash(".journey/release/journey-candidate"))
	if info, statErr := os.Stat(candDir); statErr == nil && info.IsDir() {
		err := filepath.WalkDir(candDir, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				return nil
			}
			return addFile(path)
		})
		if err != nil {
			return nil, err
		}
	}

	pkgMatches, _ := filepath.Glob(filepath.Join(absRoot, "e2e", "packages", "*.tgz"))
	for _, match := range pkgMatches {
		if err := addFile(match); err != nil {
			return nil, err
		}
	}

	if len(rows) == 0 {
		return nil, errors.New("candidate artifact inventory is empty")
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Path < rows[j].Path })
	return rows, nil
}

// CreateManifest builds a provenance manifest for root.
func CreateManifest(root, sourceCommit, sourceTree string, loopback *LoopbackDerivation) (Manifest, error) {
	if !sha1Re.MatchString(sourceCommit) || !sha1Re.MatchString(sourceTree) {
		return Manifest{}, errors.New("source commit and tree must be full lowercase Git SHA-1 values")
	}
	indexPath := filepath.Join(root, filepath.FromSlash(IndexRelative))
	indexBytes, err := os.ReadFile(indexPath)
	if err != nil {
		return Manifest{}, fmt.Errorf("read candidate release index: %w", err)
	}
	releaseDigest, err := parseReleaseIndexDigest(indexBytes)
	if err != nil {
		return Manifest{}, err
	}
	rows, err := CollectInventory(root)
	if err != nil {
		return Manifest{}, err
	}
	indexSum := sha256.Sum256(indexBytes)
	indexSHA := hex.EncodeToString(indexSum[:])
	if loopback != nil {
		if err := ValidateLoopbackDerivation(loopback, indexSHA, ""); err != nil {
			return Manifest{}, err
		}
	}
	return Manifest{
		Schema:             Schema,
		SourceCommit:       sourceCommit,
		SourceTree:         sourceTree,
		ReleaseIndexSHA256: indexSHA,
		ReleaseDigest:      releaseDigest,
		Inventory:          rows,
		InventorySHA256:    InventoryDigest(rows),
		LoopbackDerivation: loopback,
	}, nil
}

// VerifyManifest validates the candidate provenance manifest at root against
// disk artifacts, release-index.json, expected pins, and optional macOS
// loopback derivation.
func VerifyManifest(root string, opts VerifyOptions) (Manifest, error) {
	absRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return Manifest{}, fmt.Errorf("resolve candidate root: %w", err)
	}
	manifestPath := filepath.Join(absRoot, filepath.FromSlash(ManifestRelative))
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return Manifest{}, fmt.Errorf("read provenance manifest: %w", err)
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return Manifest{}, fmt.Errorf("decode provenance manifest: %w", err)
	}
	if m.Schema != Schema {
		return Manifest{}, fmt.Errorf("unsupported provenance schema %q (expected %q)", m.Schema, Schema)
	}
	if !sha1Re.MatchString(m.SourceCommit) || !sha1Re.MatchString(m.SourceTree) {
		return Manifest{}, errors.New("manifest sourceCommit and sourceTree must be full lowercase 40-hex Git SHA-1 values")
	}
	if opts.ExpectedCommit != "" {
		if !sha1Re.MatchString(opts.ExpectedCommit) {
			return Manifest{}, errors.New("expected source commit must be a full lowercase Git SHA-1 value")
		}
		if m.SourceCommit != opts.ExpectedCommit {
			return Manifest{}, fmt.Errorf("sourceCommit mismatch: manifest=%s expected=%s", m.SourceCommit, opts.ExpectedCommit)
		}
	}
	if opts.ExpectedTree != "" {
		if !sha1Re.MatchString(opts.ExpectedTree) {
			return Manifest{}, errors.New("expected source tree must be a full lowercase Git SHA-1 value")
		}
		if m.SourceTree != opts.ExpectedTree {
			return Manifest{}, fmt.Errorf("sourceTree mismatch: manifest=%s expected=%s", m.SourceTree, opts.ExpectedTree)
		}
	}
	if !sha256Re.MatchString(m.ReleaseIndexSHA256) || !sha256Re.MatchString(m.ReleaseDigest) || !sha256Re.MatchString(m.InventorySHA256) {
		return Manifest{}, errors.New("manifest digests must be lowercase 64-hex SHA-256 values")
	}
	if len(m.Inventory) == 0 {
		return Manifest{}, errors.New("candidate provenance inventory is missing")
	}

	normalized := make([]InventoryRow, 0, len(m.Inventory))
	seen := make(map[string]struct{}, len(m.Inventory))
	for _, row := range m.Inventory {
		if row.Path == "" || !sha256Re.MatchString(row.SHA256) {
			return Manifest{}, fmt.Errorf("malformed inventory entry %q", row.Path)
		}
		if filepath.IsAbs(row.Path) || strings.HasPrefix(row.Path, "/") {
			return Manifest{}, fmt.Errorf("unsafe absolute inventory path %q", row.Path)
		}
		clean := filepath.ToSlash(filepath.Clean(filepath.FromSlash(row.Path)))
		if clean == ".." || strings.HasPrefix(clean, "../") || strings.Contains(clean, "/../") {
			return Manifest{}, fmt.Errorf("unsafe inventory path traversal %q", row.Path)
		}
		if _, dup := seen[clean]; dup {
			return Manifest{}, fmt.Errorf("duplicate inventory path %q", clean)
		}
		seen[clean] = struct{}{}

		full := filepath.Join(absRoot, filepath.FromSlash(clean))
		resolved, err := filepath.EvalSymlinks(full)
		if err != nil {
			return Manifest{}, fmt.Errorf("candidate artifact missing or unreadable: %s", row.Path)
		}
		rel, err := filepath.Rel(absRoot, resolved)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			return Manifest{}, fmt.Errorf("candidate artifact escapes root: %s", row.Path)
		}
		actualSHA, err := sha256File(resolved)
		if err != nil {
			return Manifest{}, err
		}
		if actualSHA != row.SHA256 {
			return Manifest{}, fmt.Errorf("candidate artifact digest mismatch for %s: manifest=%s actual=%s", row.Path, row.SHA256, actualSHA)
		}
		normalized = append(normalized, InventoryRow{Path: clean, SHA256: row.SHA256})
	}
	sort.Slice(normalized, func(i, j int) bool { return normalized[i].Path < normalized[j].Path })
	for i := range normalized {
		if normalized[i] != m.Inventory[i] {
			return Manifest{}, errors.New("candidate provenance inventory is not canonically sorted")
		}
	}

	actualInventory, err := CollectInventory(absRoot)
	if err != nil {
		return Manifest{}, err
	}
	if len(actualInventory) != len(normalized) {
		return Manifest{}, fmt.Errorf("candidate provenance inventory count mismatch: manifest=%d actual=%d", len(normalized), len(actualInventory))
	}
	for i := range actualInventory {
		if actualInventory[i] != normalized[i] {
			return Manifest{}, fmt.Errorf("candidate provenance inventory mismatch at %s", actualInventory[i].Path)
		}
	}

	computedInvSHA := InventoryDigest(normalized)
	if computedInvSHA != m.InventorySHA256 {
		return Manifest{}, fmt.Errorf("inventorySha256 mismatch: manifest=%s computed=%s", m.InventorySHA256, computedInvSHA)
	}
	if opts.ExpectedInventorySHA256 != "" && m.InventorySHA256 != opts.ExpectedInventorySHA256 {
		return Manifest{}, fmt.Errorf("expected inventorySha256 mismatch: manifest=%s expected=%s", m.InventorySHA256, opts.ExpectedInventorySHA256)
	}

	indexBytes, err := os.ReadFile(filepath.Join(absRoot, filepath.FromSlash(IndexRelative)))
	if err != nil {
		return Manifest{}, fmt.Errorf("read candidate release index: %w", err)
	}
	actualIndexSum := sha256.Sum256(indexBytes)
	actualIndexSHA := hex.EncodeToString(actualIndexSum[:])
	if actualIndexSHA != m.ReleaseIndexSHA256 {
		return Manifest{}, fmt.Errorf("releaseIndexSha256 mismatch: manifest=%s actual=%s", m.ReleaseIndexSHA256, actualIndexSHA)
	}
	if opts.ExpectedReleaseIndexSHA256 != "" && m.ReleaseIndexSHA256 != opts.ExpectedReleaseIndexSHA256 {
		return Manifest{}, fmt.Errorf("expected releaseIndexSha256 mismatch: manifest=%s expected=%s", m.ReleaseIndexSHA256, opts.ExpectedReleaseIndexSHA256)
	}

	actualReleaseDigest, err := parseReleaseIndexDigest(indexBytes)
	if err != nil {
		return Manifest{}, err
	}
	if actualReleaseDigest != m.ReleaseDigest {
		return Manifest{}, fmt.Errorf("releaseDigest mismatch: manifest=%s index=%s", m.ReleaseDigest, actualReleaseDigest)
	}
	if opts.ExpectedReleaseDigest != "" && m.ReleaseDigest != opts.ExpectedReleaseDigest {
		return Manifest{}, fmt.Errorf("expected releaseDigest mismatch: manifest=%s expected=%s", m.ReleaseDigest, opts.ExpectedReleaseDigest)
	}

	if opts.RequireLoopbackDerivation && m.LoopbackDerivation == nil {
		return Manifest{}, errors.New("required macOS loopbackDerivation is missing from candidate provenance manifest")
	}
	if m.LoopbackDerivation != nil {
		if err := ValidateLoopbackDerivation(m.LoopbackDerivation, m.ReleaseIndexSHA256, opts.ExpectedLoopbackOrigin); err != nil {
			return Manifest{}, err
		}
		if m.LoopbackDerivation.SourceCommit != "" && m.LoopbackDerivation.SourceCommit != m.SourceCommit {
			return Manifest{}, fmt.Errorf("loopbackDerivation sourceCommit %s does not match manifest %s", m.LoopbackDerivation.SourceCommit, m.SourceCommit)
		}
	}
	return m, nil
}

// ValidateLoopbackDerivation verifies that a macOS loopback candidate
// derivation binds strictly to a loopback HTTP(S) origin with an explicit port
// and matches the expected release index digest.
func ValidateLoopbackDerivation(d *LoopbackDerivation, expectedIndexSHA, expectedOrigin string) error {
	if d == nil {
		return errors.New("loopbackDerivation is nil")
	}
	if strings.ToLower(d.Platform) != "darwin" && strings.ToLower(d.Platform) != "macos" {
		return fmt.Errorf("loopbackDerivation platform %q must be darwin/macos", d.Platform)
	}
	if err := validateLoopbackURL(d.OriginURL, "originUrl"); err != nil {
		return err
	}
	if d.RegistryURL != "" {
		if err := validateLoopbackURL(d.RegistryURL, "registryUrl"); err != nil {
			return err
		}
	}
	if expectedOrigin != "" && strings.TrimRight(d.OriginURL, "/") != strings.TrimRight(expectedOrigin, "/") {
		return fmt.Errorf("loopbackDerivation originUrl %q does not match expected %q", d.OriginURL, expectedOrigin)
	}
	if !sha256Re.MatchString(d.ReleaseIndexSHA256) {
		return errors.New("loopbackDerivation releaseIndexSha256 must be a lowercase 64-hex SHA-256 digest")
	}
	if expectedIndexSHA != "" && d.ReleaseIndexSHA256 != expectedIndexSHA {
		return fmt.Errorf("loopbackDerivation releaseIndexSha256 %s does not match %s", d.ReleaseIndexSHA256, expectedIndexSHA)
	}
	if d.DerivedDigest != "" && !sha256Re.MatchString(d.DerivedDigest) {
		return errors.New("loopbackDerivation derivedDigest must be a lowercase 64-hex SHA-256 digest")
	}
	return nil
}

func validateLoopbackURL(raw, field string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.Port() == "" {
		return fmt.Errorf("loopbackDerivation %s %q must be an http(s) URL with explicit port", field, raw)
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "localhost" {
		return nil
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("loopbackDerivation %s host %q must be loopback", field, u.Hostname())
	}
	return nil
}

func parseReleaseIndexDigest(indexBytes []byte) (string, error) {
	var index struct {
		Digest string `json:"digest"`
	}
	if err := json.Unmarshal(indexBytes, &index); err != nil {
		return "", fmt.Errorf("decode candidate release index: %w", err)
	}
	if !sha256Re.MatchString(index.Digest) {
		return "", errors.New("sealed candidate release index has no valid lowercase 64-hex digest")
	}
	return index.Digest, nil
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
