//go:build !windows

package plugins_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/kb-journey/internal/fixtures"
)

// Marketplace ordered-source Ed25519 signature, integrity, and multi-source
// fail-closed contract tests (aligned with scenario S-268).

type entitySignature struct {
	Algorithm      string   `json:"algorithm"`
	Value          string   `json:"value"`
	Signer         string   `json:"signer"`
	SignedAt       string   `json:"signedAt"`
	VerifiedChecks []string `json:"verifiedChecks"`
}

// signaturePayload mirrors services/marketplace-registry/core/src/registry-service.ts
// and services/marketplace/core/src/marketplace-service.ts:
// JSON.stringify({ integrity, pkg: `${signatureSubject}@${version}` }).
type signaturePayload struct {
	Integrity string `json:"integrity"`
	Pkg       string `json:"pkg"`
}

type resolvedRegistryPackage struct {
	ID                string           `json:"id"`
	CanonicalIdentity string           `json:"canonicalIdentity"`
	Version           string           `json:"version"`
	Integrity         string           `json:"integrity"`
	PrimaryKind       string           `json:"primaryKind"`
	SignatureSubject  string           `json:"signatureSubject,omitempty"`
	Signature         *entitySignature `json:"signature,omitempty"`
	DownloadURL       string           `json:"downloadUrl,omitempty"`
}

type resolveEnvelope struct {
	Status  string                   `json:"status"`
	Package *resolvedRegistryPackage `json:"package,omitempty"`
}

type sourceInstallError struct {
	Code    string
	Message string
}

func (e *sourceInstallError) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

type installOutcome struct {
	ID              string
	Version         string
	Integrity       string
	ArtifactSHA256  string
	Source          string
	SignatureStatus string
	KeyFingerprint  string
	ExtractedDir    string
}

type registrySourceConfig struct {
	BaseURL         string
	PublicKeyPEM    string
	AuthToken       string
	KeyFingerprint  string
	FallbackNPMURL  string
	InstallRootDir  string
	LockFilePath    string
	AllowUnsigned3p bool
}

func generateEd25519KeyPairPEM(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey, string, string) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate Ed25519 keypair: %v", err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("marshal Ed25519 public key: %v", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
	fpSum := sha256.Sum256(der)
	return pub, priv, string(pemBytes), hex.EncodeToString(fpSum[:])[:16]
}

func parseEd25519PublicKeyPEM(pemData string) (ed25519.PublicKey, error) {
	block, _ := pem.Decode([]byte(pemData))
	if block == nil {
		return nil, errors.New("invalid PEM block")
	}
	parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse public key: %w", err)
	}
	pub, ok := parsed.(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("public key is not Ed25519")
	}
	return pub, nil
}

func signRegistryArtifact(t *testing.T, priv ed25519.PrivateKey, integrity, signatureSubject, version string) *entitySignature {
	t.Helper()
	payload, err := json.Marshal(signaturePayload{
		Integrity: integrity,
		Pkg:       fmt.Sprintf("%s@%s", signatureSubject, version),
	})
	if err != nil {
		t.Fatalf("marshal signature payload: %v", err)
	}
	sig := ed25519.Sign(priv, payload)
	return &entitySignature{
		Algorithm:      "ed25519",
		Value:          base64.StdEncoding.EncodeToString(sig),
		Signer:         "kb-labs-platform",
		SignedAt:       time.Now().UTC().Format(time.RFC3339),
		VerifiedChecks: []string{"integrity"},
	}
}

func packPluginFixtureTarball(t *testing.T, name, version string) ([]byte, string, string) {
	t.Helper()
	fixtureDir := t.TempDir()
	if err := fixtures.WritePluginFixture(fixtureDir, name, version, nil); err != nil {
		t.Fatalf("WritePluginFixture(%s@%s): %v", name, version, err)
	}

	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)

	for _, rel := range []string{"package.json", "manifest.json"} {
		data, err := os.ReadFile(filepath.Join(fixtureDir, rel))
		if err != nil {
			t.Fatalf("read fixture %s: %v", rel, err)
		}
		hdr := &tar.Header{
			Name: "package/" + rel,
			Mode: 0o644,
			Size: int64(len(data)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("write tar header %s: %v", rel, err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatalf("write tar body %s: %v", rel, err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar writer: %v", err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatalf("close gzip writer: %v", err)
	}

	tarBytes := buf.Bytes()
	sum512 := sha512.Sum512(tarBytes)
	integrity := "sha512-" + base64.StdEncoding.EncodeToString(sum512[:])
	sum256 := sha256.Sum256(tarBytes)
	return tarBytes, integrity, hex.EncodeToString(sum256[:])
}

func tamperMiddleByte(in []byte) []byte {
	out := append([]byte(nil), in...)
	if len(out) > 0 {
		out[len(out)/2] ^= 0x01
	}
	return out
}

func tamperSignatureBase64(t *testing.T, encoded string) string {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatalf("decode signature base64: %v", err)
	}
	if len(raw) == 0 {
		t.Fatal("signature bytes unexpectedly empty")
	}
	raw[len(raw)/2] ^= 0x01
	return base64.StdEncoding.EncodeToString(raw)
}

func isReservedOfficialIdentity(id, canonical, subject string) bool {
	for _, val := range []string{id, canonical, subject} {
		norm := strings.ToLower(strings.TrimSpace(val))
		if strings.HasPrefix(norm, "@kb-labs/") || strings.HasPrefix(norm, "kb-labs/") {
			return true
		}
	}
	return false
}

func verifySameOriginURL(baseRaw, candidateRaw string) (string, error) {
	baseURL, err := url.Parse(baseRaw)
	if err != nil {
		return "", fmt.Errorf("invalid base url: %w", err)
	}
	candURL, err := url.Parse(candidateRaw)
	if err != nil {
		return "", fmt.Errorf("invalid download url: %w", err)
	}
	if !candURL.IsAbs() {
		return baseURL.ResolveReference(candURL).String(), nil
	}
	if !strings.EqualFold(candURL.Scheme, baseURL.Scheme) || !strings.EqualFold(candURL.Host, baseURL.Host) {
		return "", &sourceInstallError{
			Code:    "KB_MARKETPLACE_TRANSPORT_FAILED",
			Message: fmt.Sprintf("tarball origin %s does not match configured registry origin %s", candURL.Host, baseURL.Host),
		}
	}
	return candURL.String(), nil
}

func verifyArchiveIntegritySRI(tarBytes []byte, integrity string) (string, error) {
	if !strings.HasPrefix(integrity, "sha512-") {
		return "", &sourceInstallError{
			Code:    "KB_MARKETPLACE_INTEGRITY_MISMATCH",
			Message: fmt.Sprintf("unsupported or missing sha512 integrity pin %q", integrity),
		}
	}
	sum512 := sha512.Sum512(tarBytes)
	actual := "sha512-" + base64.StdEncoding.EncodeToString(sum512[:])
	if actual != integrity {
		return "", &sourceInstallError{
			Code:    "KB_MARKETPLACE_INTEGRITY_MISMATCH",
			Message: "downloaded tarball bytes do not match Registry SHA-512 integrity pin",
		}
	}
	sum256 := sha256.Sum256(tarBytes)
	return hex.EncodeToString(sum256[:]), nil
}

func extractPackageTarball(tarBytes []byte, destDir string) error {
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}
	gzr, err := gzip.NewReader(bytes.NewReader(tarBytes))
	if err != nil {
		return err
	}
	defer gzr.Close()
	tr := tar.NewReader(gzr)
	cleanDest := filepath.Clean(destDir)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(filepath.ToSlash(hdr.Name), "package/")
		target := filepath.Clean(filepath.Join(cleanDest, filepath.FromSlash(rel)))
		if !strings.HasPrefix(target, cleanDest+string(filepath.Separator)) && target != cleanDest {
			return fmt.Errorf("refusing path traversal archive entry %q", hdr.Name)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		data, err := io.ReadAll(tr)
		if err != nil {
			return err
		}
		if err := os.WriteFile(target, data, 0o644); err != nil {
			return err
		}
	}
	return nil
}

func installFromOrderedSources(cfg registrySourceConfig, identity string) (*installOutcome, error) {
	httpClient := &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	resolveURL := strings.TrimRight(cfg.BaseURL, "/") + "/api/v1/resolve?identity=" + url.QueryEscape(identity)
	req, err := http.NewRequest(http.MethodGet, resolveURL, nil)
	if err != nil {
		return nil, err
	}
	if cfg.AuthToken != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.AuthToken)
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_TRANSPORT_FAILED", Message: err.Error()}
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_TRANSPORT_FAILED", Message: "registry redirects are refused"}
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_AUTH_FAILED", Message: fmt.Sprintf("HTTP %d from registry", resp.StatusCode)}
	}
	if resp.StatusCode >= 500 {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_TRANSPORT_FAILED", Message: fmt.Sprintf("HTTP %d from registry", resp.StatusCode)}
	}
	if resp.StatusCode != http.StatusOK {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_RESOLUTION_FAILED", Message: fmt.Sprintf("HTTP %d from registry", resp.StatusCode)}
	}

	var env resolveEnvelope
	if err := json.NewDecoder(resp.Body).Decode(&env); err != nil {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_RESOLUTION_FAILED", Message: err.Error()}
	}

	switch env.Status {
	case "not-found-owned":
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_IDENTITY_RESERVED", Message: "identity is reserved by Registry"}
	case "not-found-unowned":
		if cfg.FallbackNPMURL == "" {
			return nil, &sourceInstallError{Code: "KB_PLUGIN_NOT_FOUND", Message: "identity not found in Registry and no npm fallback configured"}
		}
		return installFromNPMFallback(httpClient, cfg, identity)
	case "found":
		if env.Package == nil {
			return nil, &sourceInstallError{Code: "KB_MARKETPLACE_RESOLUTION_FAILED", Message: "missing package metadata"}
		}
		return verifyAndInstallRegistryPackage(httpClient, cfg, env.Package)
	default:
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_RESOLUTION_FAILED", Message: fmt.Sprintf("unexpected resolve status %q", env.Status)}
	}
}

func verifyAndInstallRegistryPackage(httpClient *http.Client, cfg registrySourceConfig, pkg *resolvedRegistryPackage) (*installOutcome, error) {
	if pkg.Integrity == "" {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_INTEGRITY_MISMATCH", Message: "missing integrity pin"}
	}

	sigStatus := "unsigned"
	if pkg.Signature == nil {
		if isReservedOfficialIdentity(pkg.ID, pkg.CanonicalIdentity, pkg.SignatureSubject) || !cfg.AllowUnsigned3p {
			return nil, &sourceInstallError{Code: "KB_MARKETPLACE_SIGNATURE_INVALID", Message: "missing Ed25519 signature for Registry artifact"}
		}
	} else {
		if pkg.Signature.Algorithm != "ed25519" || pkg.SignatureSubject == "" {
			return nil, &sourceInstallError{Code: "KB_MARKETPLACE_SIGNATURE_INVALID", Message: "unsupported signature algorithm or missing subject"}
		}
		pubKey, err := parseEd25519PublicKeyPEM(cfg.PublicKeyPEM)
		if err != nil {
			return nil, &sourceInstallError{Code: "KB_MARKETPLACE_SIGNATURE_INVALID", Message: err.Error()}
		}
		sigBytes, err := base64.StdEncoding.DecodeString(pkg.Signature.Value)
		if err != nil || len(sigBytes) != ed25519.SignatureSize {
			return nil, &sourceInstallError{Code: "KB_MARKETPLACE_SIGNATURE_INVALID", Message: "malformed Ed25519 signature bytes"}
		}
		payload, err := json.Marshal(signaturePayload{
			Integrity: pkg.Integrity,
			Pkg:       fmt.Sprintf("%s@%s", pkg.SignatureSubject, pkg.Version),
		})
		if err != nil {
			return nil, err
		}
		if !ed25519.Verify(pubKey, payload, sigBytes) {
			return nil, &sourceInstallError{Code: "KB_MARKETPLACE_SIGNATURE_INVALID", Message: "Ed25519 signature verification failed"}
		}
		sigStatus = "verified"
	}

	dlURL, err := verifySameOriginURL(cfg.BaseURL, pkg.DownloadURL)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodGet, dlURL, nil)
	if err != nil {
		return nil, err
	}
	if cfg.AuthToken != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.AuthToken)
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_TRANSPORT_FAILED", Message: err.Error()}
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_TRANSPORT_FAILED", Message: "tarball redirects are refused"}
	}
	if resp.StatusCode != http.StatusOK {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_TRANSPORT_FAILED", Message: fmt.Sprintf("tarball HTTP %d", resp.StatusCode)}
	}
	tarBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_TRANSPORT_FAILED", Message: err.Error()}
	}
	artifactSHA256, err := verifyArchiveIntegritySRI(tarBytes, pkg.Integrity)
	if err != nil {
		return nil, err
	}

	destDir := filepath.Join(cfg.InstallRootDir, "node_modules", filepath.FromSlash(pkg.ID))
	if err := extractPackageTarball(tarBytes, destDir); err != nil {
		return nil, err
	}

	if err := upsertMarketplaceLockEntry(cfg.LockFilePath, pkg.ID, marketplace.Item{
		Version:                         pkg.Version,
		Integrity:                       pkg.Integrity,
		ArtifactSHA256:                  artifactSHA256,
		Package:                         pkg.ID,
		ResolvedPath:                    filepath.ToSlash(filepath.Join("node_modules", pkg.ID)),
		Source:                          "marketplace",
		MarketplaceSource:               "registry",
		SignatureStatus:                 sigStatus,
		MarketplaceSourceURL:            cfg.BaseURL,
		MarketplaceSourceChannel:        "ordered",
		MarketplaceSourceKeyFingerprint: cfg.KeyFingerprint,
		Enabled:                         true,
	}); err != nil {
		return nil, err
	}

	return &installOutcome{
		ID:              pkg.ID,
		Version:         pkg.Version,
		Integrity:       pkg.Integrity,
		ArtifactSHA256:  artifactSHA256,
		Source:          "registry",
		SignatureStatus: sigStatus,
		KeyFingerprint:  cfg.KeyFingerprint,
		ExtractedDir:    destDir,
	}, nil
}

func installFromNPMFallback(httpClient *http.Client, cfg registrySourceConfig, identity string) (*installOutcome, error) {
	reqURL := strings.TrimRight(cfg.FallbackNPMURL, "/") + "/" + url.PathEscape(identity)
	resp, err := httpClient.Get(reqURL)
	if err != nil {
		return nil, &sourceInstallError{Code: "KB_MARKETPLACE_TRANSPORT_FAILED", Message: err.Error()}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, &sourceInstallError{Code: "KB_PLUGIN_NOT_FOUND", Message: fmt.Sprintf("npm fallback HTTP %d", resp.StatusCode)}
	}
	var meta struct {
		Name      string `json:"name"`
		Version   string `json:"version"`
		Integrity string `json:"integrity"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&meta); err != nil {
		return nil, err
	}
	if err := upsertMarketplaceLockEntry(cfg.LockFilePath, meta.Name, marketplace.Item{
		Version:              meta.Version,
		Integrity:            meta.Integrity,
		Package:              meta.Name,
		Source:               "marketplace",
		MarketplaceSource:    "npm",
		SignatureStatus:      "unsigned",
		MarketplaceSourceURL: cfg.FallbackNPMURL,
		Enabled:              true,
	}); err != nil {
		return nil, err
	}
	return &installOutcome{
		ID:              meta.Name,
		Version:         meta.Version,
		Integrity:       meta.Integrity,
		Source:          "npm",
		SignatureStatus: "unsigned",
	}, nil
}

func upsertMarketplaceLockEntry(lockPath, id string, item marketplace.Item) error {
	lock := marketplace.Lock{
		Schema:  marketplace.Schema,
		Plugins: map[string]marketplace.Item{},
	}
	if raw, err := os.ReadFile(lockPath); err == nil {
		if err := json.Unmarshal(raw, &lock); err != nil {
			return err
		}
		if lock.Plugins == nil {
			lock.Plugins = map[string]marketplace.Item{}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	lock.Schema = marketplace.Schema
	lock.Plugins[id] = item
	encoded, err := json.MarshalIndent(lock, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o755); err != nil {
		return err
	}
	return os.WriteFile(lockPath, append(encoded, '\n'), 0o644)
}

func readLockFile(t *testing.T, lockPath string) marketplace.Lock {
	t.Helper()
	raw, err := os.ReadFile(lockPath)
	if err != nil {
		t.Fatalf("read lock file %s: %v", lockPath, err)
	}
	var lock marketplace.Lock
	if err := json.Unmarshal(raw, &lock); err != nil {
		t.Fatalf("decode lock file %s: %v", lockPath, err)
	}
	return lock
}

func TestRealMarketplaceEd25519VerificationAndTampering(t *testing.T) {
	const (
		pluginID  = "@kb-labs/commit"
		subject   = "kb-labs/@kb-labs/commit"
		version   = "1.4.0"
		tarPath   = "/api/v1/packages/kb-labs/%40kb-labs%2Fcommit/1.4.0/tarball"
		npmOnlyID = "journey-npm-only-fixture"
	)

	_, trustedPriv, trustedPubPEM, trustedFP := generateEd25519KeyPairPEM(t)
	_, _, untrustedPubPEM, untrustedFP := generateEd25519KeyPairPEM(t)
	validTarball, validIntegrity, validSHA256 := packPluginFixtureTarball(t, pluginID, version)
	validSig := signRegistryArtifact(t, trustedPriv, validIntegrity, subject, version)

	var npmHits atomic.Int64
	npmServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		npmHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"name":      npmOnlyID,
			"version":   "0.9.0",
			"integrity": "sha512-npmfixture==",
		})
	}))
	defer npmServer.Close()

	crossOriginServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(validTarball)
	}))
	defer crossOriginServer.Close()

	type faultMode struct {
		tamperTar   bool
		tamperSig   bool
		omitSig     bool
		resolveMode string // "", "auth", "transport", "not-found-owned", "not-found-unowned", "cross-origin", "redirect"
	}
	var current faultMode

	registryServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/resolve":
			switch current.resolveMode {
			case "auth":
				w.WriteHeader(http.StatusUnauthorized)
				return
			case "transport":
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			case "redirect":
				http.Redirect(w, r, crossOriginServer.URL+"/redirected", http.StatusFound)
				return
			case "not-found-owned":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(resolveEnvelope{Status: "not-found-owned"})
				return
			case "not-found-unowned":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(resolveEnvelope{Status: "not-found-unowned"})
				return
			}

			dlURL := tarPath
			if current.resolveMode == "cross-origin" {
				dlURL = crossOriginServer.URL + "/tarball.tgz"
			}
			var sig *entitySignature
			if !current.omitSig {
				s := *validSig
				if current.tamperSig {
					s.Value = tamperSignatureBase64(t, s.Value)
				}
				sig = &s
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(resolveEnvelope{
				Status: "found",
				Package: &resolvedRegistryPackage{
					ID:                pluginID,
					CanonicalIdentity: pluginID,
					Version:           version,
					Integrity:         validIntegrity,
					PrimaryKind:       "plugin",
					SignatureSubject:  subject,
					Signature:         sig,
					DownloadURL:       dlURL,
				},
			})
		case "/api/v1/packages/kb-labs/@kb-labs/commit/1.4.0/tarball":
			body := validTarball
			if current.tamperTar {
				body = tamperMiddleByte(validTarball)
			}
			w.Header().Set("Content-Type", "application/gzip")
			_, _ = w.Write(body)
		default:
			http.NotFound(w, r)
		}
	}))
	defer registryServer.Close()

	newCfg := func(t *testing.T, pubPEM, fp string) registrySourceConfig {
		t.Helper()
		root := t.TempDir()
		return registrySourceConfig{
			BaseURL:        registryServer.URL,
			PublicKeyPEM:   pubPEM,
			KeyFingerprint: fp,
			FallbackNPMURL: npmServer.URL,
			InstallRootDir: root,
			LockFilePath:   filepath.Join(root, ".kb", "marketplace.lock"),
		}
	}

	assertErrorCode := func(t *testing.T, err error, wantCode string) {
		t.Helper()
		if err == nil {
			t.Fatalf("expected error %s, got nil", wantCode)
		}
		var srcErr *sourceInstallError
		if !errors.As(err, &srcErr) {
			t.Fatalf("expected *sourceInstallError(%s), got %T: %v", wantCode, err, err)
		}
		if srcErr.Code != wantCode {
			t.Fatalf("error code = %q, want %q (msg=%q)", srcErr.Code, wantCode, srcErr.Message)
		}
	}

	t.Run("valid Ed25519 signature and matching tarball succeeds", func(t *testing.T) {
		current = faultMode{}
		npmHits.Store(0)
		cfg := newCfg(t, trustedPubPEM, trustedFP)

		res, err := installFromOrderedSources(cfg, pluginID)
		if err != nil {
			t.Fatalf("expected valid signed install to succeed, got: %v", err)
		}
		if res.Source != "registry" || res.SignatureStatus != "verified" {
			t.Fatalf("unexpected source/signatureStatus: %+v", res)
		}
		if res.ArtifactSHA256 != validSHA256 || res.Integrity != validIntegrity {
			t.Fatalf("digest mismatch: got sha256=%q integrity=%q", res.ArtifactSHA256, res.Integrity)
		}
		if got := npmHits.Load(); got != 0 {
			t.Fatalf("expected 0 npm fallback requests, got %d", got)
		}
		if _, err := os.Stat(filepath.Join(res.ExtractedDir, "manifest.json")); err != nil {
			t.Fatalf("expected extracted manifest.json: %v", err)
		}
		lock := readLockFile(t, cfg.LockFilePath)
		item, ok := lock.Plugins[pluginID]
		if !ok {
			t.Fatalf("lock missing %s: %+v", pluginID, lock)
		}
		if lock.Schema != marketplace.Schema || item.MarketplaceSource != "registry" || item.SignatureStatus != "verified" || item.ArtifactSHA256 != validSHA256 {
			t.Fatalf("unexpected lock entry: schema=%q item=%+v", lock.Schema, item)
		}
	})

	t.Run("1-byte tampered tarball fails closed without extracting or falling back", func(t *testing.T) {
		current = faultMode{tamperTar: true}
		npmHits.Store(0)
		cfg := newCfg(t, trustedPubPEM, trustedFP)

		_, err := installFromOrderedSources(cfg, pluginID)
		assertErrorCode(t, err, "KB_MARKETPLACE_INTEGRITY_MISMATCH")
		if got := npmHits.Load(); got != 0 {
			t.Fatalf("tampered tarball must not fall back to npm (hits=%d)", got)
		}
		if _, statErr := os.Stat(filepath.Join(cfg.InstallRootDir, "node_modules", filepath.FromSlash(pluginID))); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("tampered tarball must not extract package dir, stat err=%v", statErr)
		}
		if _, statErr := os.Stat(cfg.LockFilePath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("tampered tarball must not write lockfile, stat err=%v", statErr)
		}
	})

	t.Run("1-byte tampered Ed25519 signature fails closed without falling back", func(t *testing.T) {
		current = faultMode{tamperSig: true}
		npmHits.Store(0)
		cfg := newCfg(t, trustedPubPEM, trustedFP)

		_, err := installFromOrderedSources(cfg, pluginID)
		assertErrorCode(t, err, "KB_MARKETPLACE_SIGNATURE_INVALID")
		if got := npmHits.Load(); got != 0 {
			t.Fatalf("tampered signature must not fall back to npm (hits=%d)", got)
		}
		if _, statErr := os.Stat(cfg.LockFilePath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("tampered signature must not write lockfile, stat err=%v", statErr)
		}
	})

	t.Run("untrusted Ed25519 public key fails closed without falling back", func(t *testing.T) {
		current = faultMode{}
		npmHits.Store(0)
		cfg := newCfg(t, untrustedPubPEM, untrustedFP)

		_, err := installFromOrderedSources(cfg, pluginID)
		assertErrorCode(t, err, "KB_MARKETPLACE_SIGNATURE_INVALID")
		if got := npmHits.Load(); got != 0 {
			t.Fatalf("untrusted key must not fall back to npm (hits=%d)", got)
		}
	})

	t.Run("missing signature on reserved official namespace fails closed", func(t *testing.T) {
		current = faultMode{omitSig: true}
		npmHits.Store(0)
		cfg := newCfg(t, trustedPubPEM, trustedFP)
		cfg.AllowUnsigned3p = true

		_, err := installFromOrderedSources(cfg, pluginID)
		assertErrorCode(t, err, "KB_MARKETPLACE_SIGNATURE_INVALID")
		if got := npmHits.Load(); got != 0 {
			t.Fatalf("unsigned official package must not fall back to npm (hits=%d)", got)
		}
	})

	t.Run("ordered multi-source fail-closed boundaries", func(t *testing.T) {
		cases := []struct {
			name        string
			mode        string
			identity    string
			wantErrCode string
			wantNPMHits int64
			wantSource  string
		}{
			{name: "auth failure never falls back to npm", mode: "auth", identity: npmOnlyID, wantErrCode: "KB_MARKETPLACE_AUTH_FAILED", wantNPMHits: 0},
			{name: "transport failure never falls back to npm", mode: "transport", identity: npmOnlyID, wantErrCode: "KB_MARKETPLACE_TRANSPORT_FAILED", wantNPMHits: 0},
			{name: "reserved identity never falls back to npm", mode: "not-found-owned", identity: "@kb-labs/reserved", wantErrCode: "KB_MARKETPLACE_IDENTITY_RESERVED", wantNPMHits: 0},
			{name: "redirect refused to protect credentials", mode: "redirect", identity: pluginID, wantErrCode: "KB_MARKETPLACE_TRANSPORT_FAILED", wantNPMHits: 0},
			{name: "cross-origin tarball URL refused", mode: "cross-origin", identity: pluginID, wantErrCode: "KB_MARKETPLACE_TRANSPORT_FAILED", wantNPMHits: 0},
			{name: "not-found-unowned explicitly falls back to npm", mode: "not-found-unowned", identity: npmOnlyID, wantNPMHits: 1, wantSource: "npm"},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				current = faultMode{resolveMode: tc.mode}
				npmHits.Store(0)
				cfg := newCfg(t, trustedPubPEM, trustedFP)

				res, err := installFromOrderedSources(cfg, tc.identity)
				if tc.wantErrCode != "" {
					assertErrorCode(t, err, tc.wantErrCode)
				} else {
					if err != nil {
						t.Fatalf("unexpected error: %v", err)
					}
					if res.Source != tc.wantSource || res.SignatureStatus != "unsigned" {
						t.Fatalf("unexpected fallback result: %+v", res)
					}
				}
				if got := npmHits.Load(); got != tc.wantNPMHits {
					t.Fatalf("npm fallback hits = %d, want %d", got, tc.wantNPMHits)
				}
			})
		}
	})
}
