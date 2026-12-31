package v2cli

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func signB64Test(priv ed25519.PrivateKey, data []byte) []byte {
	return []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, data)))
}

// case: S-468.12
func TestLoadReleaseIndexWithV3CacheVerifiesSignatureBeforeParsing(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))

	dir := t.TempDir()
	path := filepath.Join(dir, "release-index.json")

	// Intentionally invalid JSON: signature check MUST run first and fail on signature.
	badBytes := []byte("{not valid json")
	if err := os.WriteFile(path, badBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path+".sig", signB64Test(priv, []byte("other")), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadReleaseIndexWithV3Cache(path, false); err == nil || !strings.Contains(err.Error(), "signature") {
		t.Fatalf("expected signature failure before JSON parse, got %v", err)
	}

	// Missing signature also fails before JSON parse.
	if err := os.Remove(path + ".sig"); err != nil {
		t.Fatal(err)
	}
	if _, err := loadReleaseIndexWithV3Cache(path, false); err == nil || !strings.Contains(err.Error(), "signature") {
		t.Fatalf("expected missing signature failure before JSON parse, got %v", err)
	}
}

// case: S-468.12
func TestRefreshV3DefersAcceptedLauncherCommitUntilBinaryVerified(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))

	base, err := catalog.LoadFile(filepath.Join("..", "..", "catalog", "testdata", "golden", "v2.124.0-release-index.json"))
	if err != nil {
		t.Fatal(err)
	}
	base.Channels = map[contracts.Channel]string{contracts.ChannelStable: "2.124.0"}
	binBytes := []byte("verified-launcher-binary-2.125.0")
	binSHA := sha256Hex(binBytes)
	binName := "kb-create-" + runtime.GOOS + "-" + runtime.GOARCH
	replaced := false
	for i := range base.Platforms[0].Binaries {
		b := &base.Platforms[0].Binaries[i]
		if b.ID == "kb-create" && b.OS == runtime.GOOS && b.Arch == runtime.GOARCH {
			b.Version = "2.125.0"
			b.URL = "https://example.invalid/v2.124.0-binaries/" + binName
			b.Filename = binName
			b.SHA256 = binSHA
			b.SizeBytes = int64(len(binBytes))
			replaced = true
			break
		}
	}
	if !replaced {
		base.Platforms[0].Binaries = append(base.Platforms[0].Binaries, catalog.Binary{
			ID:        "kb-create",
			Version:   "2.125.0",
			OS:        runtime.GOOS,
			Arch:      runtime.GOARCH,
			URL:       "https://example.invalid/v2.124.0-binaries/" + binName,
			Filename:  binName,
			SHA256:    binSHA,
			SizeBytes: int64(len(binBytes)),
		})
	}
	base.Compatibility.Labels = append(base.Compatibility.Labels, catalog.CompatibilityLabel{
		ID:          fmt.Sprintf("binary:kb-create@2.125.0:%s/%s", runtime.GOOS, runtime.GOARCH),
		Kind:        "binary",
		ArtifactID:  "kb-create",
		Version:     "2.125.0",
		Requires:    []catalog.CompatibilityRelation{{Label: "platform@2.124.0"}, {Label: "sdk@" + base.SDKs[0].Version}},
		Status:      "prepared",
		ValidatedBy: []string{"test"},
	})
	v3Cat, err := catalog.SealV3(base)
	if err != nil {
		t.Fatal(err)
	}
	indexBytes, err := json.Marshal(v3Cat)
	if err != nil {
		t.Fatal(err)
	}
	indexSHA := sha256Hex(indexBytes)
	indexSig := signB64Test(priv, indexBytes)

	bootstrap := catalog.LauncherBootstrapV3{
		Schema:             "kb.create.launcher-bootstrap/v3",
		Channel:            "stable",
		PlatformVersion:    "2.124.0",
		LauncherVersion:    "2.125.0",
		Sequence:           1,
		ReleaseIndexSHA256: indexSHA,
		Binaries: []catalog.LauncherBootstrapBinaryV3{{
			ID:        "kb-create",
			Version:   "2.125.0",
			OS:        runtime.GOOS,
			Arch:      runtime.GOARCH,
			URL:       "https://example.invalid/v2.124.0-binaries/" + binName,
			Filename:  binName,
			SHA256:    binSHA,
			SizeBytes: int64(len(binBytes)),
		}},
	}
	bootstrapBytes, err := json.Marshal(bootstrap)
	if err != nil {
		t.Fatal(err)
	}
	bootstrapSHA := sha256Hex(bootstrapBytes)
	bootstrapSig := signB64Test(priv, bootstrapBytes)

	payloadBytes, err := json.Marshal(catalog.ChannelPointerV3Payload{
		Schema:                  catalog.ChannelPointerSchemaV3,
		Channel:                 "stable",
		Tag:                     "v2.124.0-binaries",
		CandidateID:             "cand-1",
		PlatformVersion:         "2.124.0",
		LauncherVersion:         "2.125.0",
		Sequence:                1,
		ReleaseIndexSHA256:      indexSHA,
		LauncherBootstrapSHA256: bootstrapSHA,
		PreviousPointerCommit:   strings.Repeat("0", 40),
	})
	if err != nil {
		t.Fatal(err)
	}
	pointerBytes, err := json.Marshal(catalog.ChannelPointerV3Envelope{
		Payload:   payloadBytes,
		Signature: string(signB64Test(priv, payloadBytes)),
	})
	if err != nil {
		t.Fatal(err)
	}
	checksums := fmt.Sprintf("%s  launcher-bootstrap.json\n%s  release-index.v3.json\n%s  %s\n", bootstrapSHA, indexSHA, binSHA, binName)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/binaries-stable/channel.v3.json":
			_, _ = w.Write(pointerBytes)
		case "/v2.124.0-binaries/launcher-bootstrap.json":
			_, _ = w.Write(bootstrapBytes)
		case "/v2.124.0-binaries/launcher-bootstrap.json.sig":
			_, _ = w.Write(bootstrapSig)
		case "/v2.124.0-binaries/checksums.txt":
			_, _ = w.Write([]byte(checksums))
		case "/v2.124.0-binaries/release-index.v3.json":
			_, _ = w.Write(indexBytes)
		case "/v2.124.0-binaries/release-index.v3.json.sig":
			_, _ = w.Write(indexSig)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	installRoot := t.TempDir()
	indexPath := filepath.Join(t.TempDir(), "release-index.json")
	decoded, verified, err := refreshSavedReleaseIndexForRoot(indexPath, server.URL, contracts.VersionSelector{Channel: contracts.ChannelStable}, server.URL, installRoot)
	if err != nil {
		t.Fatalf("refreshSavedReleaseIndexForRoot failed: %v", err)
	}
	if verified == nil || decoded.Schema != catalog.SchemaV3 {
		t.Fatalf("expected verified v3 chain, got verified=%v schema=%q", verified, decoded.Schema)
	}

	// Before binary bytes are downloaded/verified, acceptedLaunchers MUST be empty!
	ledgerBefore, err := catalog.LoadSequenceLedger(contracts.ChannelSequencesPath(installRoot))
	if err != nil {
		t.Fatal(err)
	}
	if len(ledgerBefore.AcceptedLaunchers) != 0 {
		t.Fatalf("acceptedLaunchers recorded prematurely before binary verification: %+v", ledgerBefore.AcceptedLaunchers)
	}
	if ledgerBefore.HighestAccepted["stable"].Sequence != 1 {
		t.Fatalf("expected highestAccepted[stable].Sequence = 1, got %+v", ledgerBefore.HighestAccepted)
	}

	// After maybeSelfUpdateLauncherFromResolved verifies & updates, acceptedLaunchers IS recorded.
	prevVersion := buildVersion
	t.Cleanup(func() { buildVersion = prevVersion })
	buildVersion = "2.124.0"

	resolved := resolvedPlan{
		Catalog:           decoded,
		IndexPath:         indexPath,
		IndexData:         indexBytes,
		IndexSignature:    indexSig,
		BinarySource:      server.URL,
		VerifiedV3:        verified,
		LedgerInstallRoot: installRoot,
	}
	deps := commandDependencies{
		SelfUpdate: func(_ context.Context, opts launcherSelfUpdateOptions) (launcherUpdateResult, *diag.Diag) {
			return launcherUpdateResult{
				Updated:     true,
				FromVersion: opts.CurrentVersion,
				ToVersion:   opts.Asset.Version,
				Path:        "/tmp/kb-create",
				SHA256:      binSHA,
			}, nil
		},
	}
	res, failure := maybeSelfUpdateLauncherFromResolved(context.Background(), updateCommandInput{RetryCommand: "kb-create update"}, deps, resolved, "2.124.0")
	if failure != nil || res == nil || !res.Updated {
		t.Fatalf("maybeSelfUpdateLauncherFromResolved failed: res=%+v err=%v", res, failure)
	}
	ledgerAfter, err := catalog.LoadSequenceLedger(contracts.ChannelSequencesPath(installRoot))
	if err != nil {
		t.Fatal(err)
	}
	gotBinSHA := ledgerAfter.AcceptedLaunchers["2.125.0"].BinarySHA256[runtime.GOOS+"/"+runtime.GOARCH]
	if gotBinSHA != binSHA {
		t.Fatalf("acceptedLaunchers[2.125.0] = %q, want %q", gotBinSHA, binSHA)
	}
}

// case: S-468.12, S-469.6
func TestRefreshV3VerifiesForwardRollbackBootstrapFromPointer(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))

	base, err := catalog.LoadFile(filepath.Join("..", "..", "catalog", "testdata", "golden", "v2.124.0-release-index.json"))
	if err != nil {
		t.Fatal(err)
	}
	base.Channels = map[contracts.Channel]string{contracts.ChannelStable: "2.124.0"}
	v3Cat, err := catalog.SealV3(base)
	if err != nil {
		t.Fatal(err)
	}
	indexBytes, err := json.Marshal(v3Cat)
	if err != nil {
		t.Fatal(err)
	}
	indexSHA := sha256Hex(indexBytes)
	indexSig := signB64Test(priv, indexBytes)

	binName := "kb-create-" + runtime.GOOS + "-" + runtime.GOARCH
	binSHA := strings.Repeat("a", 64)
	for _, b := range base.Platforms[0].Binaries {
		if b.ID == "kb-create" && b.OS == runtime.GOOS && b.Arch == runtime.GOARCH {
			binName = b.Filename
			binSHA = b.SHA256
			break
		}
	}

	// Immutable tag checksums.txt still records the ORIGINAL seq-1 bootstrap hash.
	oldBootstrapSHA := strings.Repeat("0", 64)
	checksums := fmt.Sprintf("%s  launcher-bootstrap.json\n%s  release-index.v3.json\n%s  %s\n", oldBootstrapSHA, indexSHA, binSHA, binName)

	// Pointer release binaries-stable/ serves the forward-only rollback seq-3 bootstrap + sig.
	rollbackBootstrap := catalog.LauncherBootstrapV3{
		Schema:             "kb.create.launcher-bootstrap/v3",
		Channel:            "stable",
		PlatformVersion:    "2.124.0",
		LauncherVersion:    "2.124.0",
		Sequence:           3,
		ReleaseIndexSHA256: indexSHA,
		Binaries: []catalog.LauncherBootstrapBinaryV3{{
			ID:        "kb-create",
			Version:   "2.124.0",
			OS:        runtime.GOOS,
			Arch:      runtime.GOARCH,
			URL:       "https://example.invalid/v2.124.0-binaries/" + binName,
			Filename:  binName,
			SHA256:    binSHA,
			SizeBytes: 1024,
		}},
	}
	rollbackBootstrapBytes, err := json.Marshal(rollbackBootstrap)
	if err != nil {
		t.Fatal(err)
	}
	rollbackBootstrapSHA := sha256Hex(rollbackBootstrapBytes)
	rollbackBootstrapSig := signB64Test(priv, rollbackBootstrapBytes)

	payloadBytes, err := json.Marshal(catalog.ChannelPointerV3Payload{
		Schema:                  catalog.ChannelPointerSchemaV3,
		Channel:                 "stable",
		Tag:                     "v2.124.0-binaries",
		CandidateID:             "cand-rollback",
		PlatformVersion:         "2.124.0",
		LauncherVersion:         "2.124.0",
		Sequence:                3,
		ReleaseIndexSHA256:      indexSHA,
		LauncherBootstrapSHA256: rollbackBootstrapSHA,
		PreviousPointerCommit:   strings.Repeat("b", 40),
	})
	if err != nil {
		t.Fatal(err)
	}
	pointerBytes, err := json.Marshal(catalog.ChannelPointerV3Envelope{
		Payload:   payloadBytes,
		Signature: string(signB64Test(priv, payloadBytes)),
	})
	if err != nil {
		t.Fatal(err)
	}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/binaries-stable/channel.v3.json":
			_, _ = w.Write(pointerBytes)
		case "/binaries-stable/launcher-bootstrap.json":
			_, _ = w.Write(rollbackBootstrapBytes)
		case "/binaries-stable/launcher-bootstrap.json.sig":
			_, _ = w.Write(rollbackBootstrapSig)
		case "/v2.124.0-binaries/checksums.txt":
			_, _ = w.Write([]byte(checksums))
		case "/v2.124.0-binaries/release-index.v3.json":
			_, _ = w.Write(indexBytes)
		case "/v2.124.0-binaries/release-index.v3.json.sig":
			_, _ = w.Write(indexSig)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	installRoot := t.TempDir()
	indexPath := filepath.Join(t.TempDir(), "release-index.json")
	decoded, verified, err := refreshSavedReleaseIndexForRoot(indexPath, server.URL, contracts.VersionSelector{Channel: contracts.ChannelStable}, server.URL, installRoot)
	if err != nil {
		t.Fatalf("forward rollback refresh failed: %v", err)
	}
	if verified == nil || verified.Pointer.Sequence != 3 || decoded.Schema != catalog.SchemaV3 {
		t.Fatalf("unexpected rollback result: verified=%+v schema=%q", verified, decoded.Schema)
	}
}
