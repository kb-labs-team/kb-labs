package catalog

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

// case: S-468.12, S-469.4
func TestVerifyV3ChainConsumesRealJSPromoteChannelPointerArtifacts(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is required for cross-language JS/Go v3 interop test")
	}
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	repoRoot := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", ".."))
	promoteModule := filepath.Join(repoRoot, "tools", "release", "promote-channel-pointer.mjs")

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	privDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.StdEncoding.EncodeToString(pub)
	privB64 := base64.StdEncoding.EncodeToString(privDER)

	// Build and seal a real v3 release index from the real golden v2.124.0 catalog.
	goldenRaw, err := os.ReadFile(filepath.Join(repoRoot, "tools", "kb-create", "v2", "catalog", "testdata", "golden", "v2.124.0-release-index.json"))
	if err != nil {
		t.Fatal(err)
	}
	baseCat, err := Decode(goldenRaw)
	if err != nil {
		t.Fatalf("Decode golden v2: %v", err)
	}
	v3Cat, err := SealV3(baseCat)
	if err != nil {
		t.Fatalf("SealV3: %v", err)
	}
	indexBytes, err := json.Marshal(v3Cat)
	if err != nil {
		t.Fatal(err)
	}
	indexSum := sha256.Sum256(indexBytes)
	indexSHA := hex.EncodeToString(indexSum[:])
	indexSig := []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, indexBytes)))

	binBytes := []byte("real-interop-launcher-binary")
	binSum := sha256.Sum256(binBytes)
	binSHA := hex.EncodeToString(binSum[:])
	binFilename := "kb-create-darwin-arm64"
	checksumsBytes := []byte(fmt.Sprintf("%s  %s\n", binSHA, binFilename))

	outDir := t.TempDir()
	// Execute the real JS buildSignedV3PointerArtifacts producer.
	script := fmt.Sprintf(`
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const mod = await import(pathToFileURL(%q).href);
const out = mod.buildSignedV3PointerArtifacts({
  channel: 'stable',
  tag: 'v2.124.0-binaries',
  candidateId: 'cand-interop-1',
  platformVersion: '2.124.0',
  launcherVersion: '2.124.0',
  sequence: 1,
  releaseIndexSha256: %q,
  previousPointerCommit: '0000000000000000000000000000000000000000',
  binaries: [{
    os: 'darwin',
    arch: 'arm64',
    launcherVersion: '2.124.0',
    sizeBytes: %d,
    filename: %q,
    sha256: %q,
  }],
  signingKey: process.env.RELEASE_INDEX_SIGNING_KEY,
  expectedPublicKey: process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY,
});
writeFileSync(%q, out.channelV3Bytes);
writeFileSync(%q, out.launcherBootstrapBytes);
writeFileSync(%q, out.launcherBootstrapSig);
`, promoteModule, indexSHA, len(binBytes), binFilename, binSHA,
		filepath.Join(outDir, "channel.v3.json"),
		filepath.Join(outDir, "launcher-bootstrap.json"),
		filepath.Join(outDir, "launcher-bootstrap.json.sig"),
	)
	cmd := exec.Command("node", "--input-type=module", "-e", script)
	cmd.Env = append(os.Environ(), "RELEASE_INDEX_SIGNING_KEY="+privB64, "KB_CREATE_RELEASE_INDEX_PUBLIC_KEY="+pubB64)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("JS producer failed: %v\n%s", err, string(out))
	}

	channelBytes, err := os.ReadFile(filepath.Join(outDir, "channel.v3.json"))
	if err != nil {
		t.Fatal(err)
	}
	bootstrapBytes, err := os.ReadFile(filepath.Join(outDir, "launcher-bootstrap.json"))
	if err != nil {
		t.Fatal(err)
	}
	bootstrapSig, err := os.ReadFile(filepath.Join(outDir, "launcher-bootstrap.json.sig"))
	if err != nil {
		t.Fatal(err)
	}
	bootstrapSum := sha256.Sum256(bootstrapBytes)
	checksumsBytes = []byte(fmt.Sprintf("%s  %s\n%s  launcher-bootstrap.json\n%s  release-index.v3.json\n", binSHA, binFilename, hex.EncodeToString(bootstrapSum[:]), indexSHA))

	ledger := &SequenceLedger{}
	verified, err := VerifyV3Chain(V3ChainInput{
		ChannelPointerBytes:   channelBytes,
		BootstrapBytes:        bootstrapBytes,
		BootstrapSignature:    bootstrapSig,
		ReleaseIndexBytes:     indexBytes,
		ReleaseIndexSignature: indexSig,
		ChecksumsBytes:        checksumsBytes,
		OS:                    "darwin",
		Arch:                  "arm64",
		BinaryBytes:           binBytes,
		Ledger:                ledger,
		TrustedKey:            pub,
	})
	if err != nil {
		t.Fatalf("Go VerifyV3Chain rejected JS-produced artifacts: %v", err)
	}
	if verified.Pointer.Sequence != 1 || verified.Pointer.PlatformVersion != "2.124.0" || verified.Binary == nil || verified.Binary.SHA256 != binSHA {
		t.Fatalf("unexpected verified v3 chain output: %+v", verified)
	}
}
