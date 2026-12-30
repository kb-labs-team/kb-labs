package catalog

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func signB64(priv ed25519.PrivateKey, data []byte) string {
	return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, data))
}

type v3ChainFixture struct {
	pub        ed25519.PublicKey
	priv       ed25519.PrivateKey
	input      V3ChainInput
	rawPointer ChannelPointerV3Payload
}

func buildV3Fixture(t *testing.T, pub ed25519.PublicKey, priv ed25519.PrivateKey, base Catalog, channel, tag, platformVersion, launcherVersion string, seq uint64, binaryBytes []byte) v3ChainFixture {
	t.Helper()
	v3Cat, err := SealV3(base)
	if err != nil {
		t.Fatalf("SealV3: %v", err)
	}
	indexBytes, err := json.Marshal(v3Cat)
	if err != nil {
		t.Fatal(err)
	}
	indexBytes = append(indexBytes, '\n')
	indexSHA := sha256HexLower(indexBytes)
	indexSig := []byte(signB64(priv, indexBytes))

	binName := "kb-create-linux-amd64"
	binSHA := sha256HexLower(binaryBytes)
	bootstrap := LauncherBootstrapV3{
		Schema:             "kb.create.launcher-bootstrap/v3",
		Channel:            channel,
		PlatformVersion:    platformVersion,
		LauncherVersion:    launcherVersion,
		Sequence:           seq,
		ReleaseIndexSHA256: indexSHA,
		Binaries: []LauncherBootstrapBinaryV3{{
			ID:        "kb-create",
			Version:   launcherVersion,
			OS:        "linux",
			Arch:      "amd64",
			URL:       "https://example.invalid/" + tag + "/" + binName,
			Filename:  binName,
			SHA256:    binSHA,
			SizeBytes: int64(len(binaryBytes)),
		}},
	}
	bootstrapBytes, err := json.Marshal(bootstrap)
	if err != nil {
		t.Fatal(err)
	}
	bootstrapSHA := sha256HexLower(bootstrapBytes)
	bootstrapSig := []byte(signB64(priv, bootstrapBytes))

	pointer := ChannelPointerV3Payload{
		Schema:                  ChannelPointerSchemaV3,
		Channel:                 channel,
		Tag:                     tag,
		CandidateID:             "cand-" + fmt.Sprint(seq),
		PlatformVersion:         platformVersion,
		LauncherVersion:         launcherVersion,
		Sequence:                seq,
		ReleaseIndexSHA256:      indexSHA,
		LauncherBootstrapSHA256: bootstrapSHA,
		PreviousPointerCommit:   strings.Repeat("0", 40),
	}
	payloadBytes, err := json.Marshal(pointer)
	if err != nil {
		t.Fatal(err)
	}
	envelopeBytes, err := json.Marshal(ChannelPointerV3Envelope{
		Payload:   payloadBytes,
		Signature: signB64(priv, payloadBytes),
	})
	if err != nil {
		t.Fatal(err)
	}
	checksums := fmt.Sprintf("%s  launcher-bootstrap.json\n%s  release-index.v3.json\n%s  %s\n",
		bootstrapSHA, indexSHA, binSHA, binName)

	ledger := newSequenceLedger()
	return v3ChainFixture{
		pub:  pub,
		priv: priv,
		input: V3ChainInput{
			ChannelPointerBytes:   envelopeBytes,
			BootstrapBytes:        bootstrapBytes,
			BootstrapSignature:    bootstrapSig,
			ReleaseIndexBytes:     indexBytes,
			ReleaseIndexSignature: indexSig,
			ChecksumsBytes:        []byte(checksums),
			OS:                    "linux",
			Arch:                  "amd64",
			BinaryBytes:           binaryBytes,
			Ledger:                &ledger,
			TrustedKey:            pub,
		},
		rawPointer: pointer,
	}
}

// case: S-468.12
func TestVerifyV3ChainAndFailClosedRules(t *testing.T) {
	base, err := LoadFile(filepath.Join("testdata", "golden", "v2.125.0-canary.de6f11378-release-index.json"))
	if err != nil {
		t.Fatal(err)
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	makeValid := func(seq uint64) v3ChainFixture {
		return buildV3Fixture(t, pub, priv, base, "canary", "v2.125.0-canary.de6f11378-binaries", "2.125.0-canary.de6f11378", "2.125.0", seq, []byte("launcher-binary-payload-v1"))
	}

	t.Run("valid v3 chain succeeds", func(t *testing.T) {
		fix := makeValid(1)
		verified, err := VerifyV3Chain(fix.input)
		if err != nil {
			t.Fatalf("VerifyV3Chain failed: %v", err)
		}
		if verified.Catalog.Schema != SchemaV3 {
			t.Fatalf("catalog schema = %q, want %q", verified.Catalog.Schema, SchemaV3)
		}
		if verified.Pointer.Sequence != 1 || verified.Binary == nil || verified.Binary.Version != "2.125.0" {
			t.Fatalf("unexpected verified chain: %+v", verified)
		}
	})

	t.Run("tampered pointer signature rejected", func(t *testing.T) {
		fix := makeValid(1)
		fix.input.ChannelPointerBytes = []byte(strings.Replace(string(fix.input.ChannelPointerBytes), `"sequence":1`, `"sequence":2`, 1))
		if _, err := VerifyV3Chain(fix.input); err == nil || !strings.Contains(err.Error(), "signature") {
			t.Fatalf("expected signature rejection, got %v", err)
		}
	})

	t.Run("missing bootstrap sig rejected", func(t *testing.T) {
		fix := makeValid(1)
		fix.input.BootstrapSignature = nil
		if _, err := VerifyV3Chain(fix.input); err == nil || !strings.Contains(err.Error(), "launcher-bootstrap.json.sig") {
			t.Fatalf("expected missing bootstrap sig rejection, got %v", err)
		}
	})

	t.Run("missing release index sig rejected", func(t *testing.T) {
		fix := makeValid(1)
		fix.input.ReleaseIndexSignature = nil
		if _, err := VerifyV3Chain(fix.input); err == nil || !strings.Contains(err.Error(), "release-index.v3.json.sig") {
			t.Fatalf("expected missing index sig rejection, got %v", err)
		}
	})

	t.Run("hash mismatch rejected before JSON parsing", func(t *testing.T) {
		fix := makeValid(1)
		// Replace release-index.v3.json with intentionally invalid JSON.
		// VerifyV3Chain MUST fail on SHA-256 mismatch, NOT on JSON parsing.
		fix.input.ReleaseIndexBytes = []byte("{not valid json at all")
		if _, err := VerifyV3Chain(fix.input); err == nil || !strings.Contains(err.Error(), "SHA-256 mismatch") {
			t.Fatalf("expected SHA-256 mismatch before JSON parse, got %v", err)
		}
	})

	t.Run("sequence replay rejected", func(t *testing.T) {
		fix := makeValid(5)
		fix.input.Ledger.HighestAccepted["canary"] = SequenceEntry{
			Sequence:                6,
			PlatformVersion:         "2.126.0",
			LauncherVersion:         "2.126.0",
			ReleaseIndexSHA256:      strings.Repeat("1", 64),
			LauncherBootstrapSHA256: strings.Repeat("2", 64),
		}
		if _, err := VerifyV3Chain(fix.input); err == nil || !strings.Contains(err.Error(), "replay") {
			t.Fatalf("expected sequence replay rejection, got %v", err)
		}
	})

	t.Run("equal-version platform mutation rejected", func(t *testing.T) {
		fix := makeValid(7)
		fix.input.Ledger.AcceptedPlatforms["2.125.0-canary.de6f11378"] = strings.Repeat("9", 64)
		if _, err := VerifyV3Chain(fix.input); err == nil || !strings.Contains(err.Error(), "platform version") {
			t.Fatalf("expected platform mutation rejection, got %v", err)
		}
	})

	t.Run("equal-version launcher mutation rejected", func(t *testing.T) {
		fix := makeValid(7)
		fix.input.Ledger.AcceptedLaunchers["2.125.0"] = AcceptedLauncher{
			BinarySHA256: map[string]string{"linux/amd64": strings.Repeat("8", 64)},
		}
		if _, err := VerifyV3Chain(fix.input); err == nil || !strings.Contains(err.Error(), "launcher version") {
			t.Fatalf("expected launcher mutation rejection, got %v", err)
		}
	})

	t.Run("pinned key ignores env and override", func(t *testing.T) {
		otherPub, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		prevPinned := pinnedReleaseIndexKey
		t.Cleanup(func() { pinnedReleaseIndexKey = prevPinned })
		pinnedReleaseIndexKey = base64.StdEncoding.EncodeToString(otherPub)
		t.Setenv(releaseKeyEnv, base64.StdEncoding.EncodeToString(pub))

		fix := makeValid(1)
		fix.input.TrustedKey = pub // Must be ignored when pinned!
		if !IsPinnedReleaseIndexKey() {
			t.Fatal("IsPinnedReleaseIndexKey() = false, want true")
		}
		if _, err := VerifyV3Chain(fix.input); err == nil || !strings.Contains(err.Error(), "signature") {
			t.Fatalf("pinned key should have rejected mismatched signature, got %v", err)
		}

		// When pinned, nil ledger must fail closed.
		pinnedReleaseIndexKey = base64.StdEncoding.EncodeToString(pub)
		fixNil := makeValid(1)
		fixNil.input.Ledger = nil
		if _, err := VerifyV3Chain(fixNil.input); err == nil || !strings.Contains(err.Error(), "ledger") {
			t.Fatalf("pinned key must require sequence ledger, got %v", err)
		}
	})

	t.Run("canary to bridge to v3 platform upgrade with unchanged launcher", func(t *testing.T) {
		installRoot := t.TempDir()
		ledgerPath := contractsLedgerPathForTest(installRoot)
		lockPath := filepath.Join(installRoot, "installer", "channel-sequences.lock")

		// Step 1: 2.125.0-canary.de6f11378 (seq 1, launcher 2.125.0)
		bridgeBin := []byte("bridge-launcher-2.126.0")
		canaryFix := buildV3Fixture(t, pub, priv, base, "canary", "v2.125.0-canary.de6f11378-binaries", "2.125.0-canary.de6f11378", "2.125.0", 1, []byte("old-launcher-2.125.0"))
		ledger1, err := LoadSequenceLedger(ledgerPath)
		if err != nil {
			t.Fatal(err)
		}
		canaryFix.input.Ledger = &ledger1
		v1, err := VerifyV3Chain(canaryFix.input)
		if err != nil {
			t.Fatalf("canary verify failed: %v", err)
		}
		if _, err := RecordSequenceLedgerAt(ledgerPath, lockPath, v1.Pointer.Channel, v1.Entry, v1.OSArch, v1.Binary.SHA256); err != nil {
			t.Fatalf("canary record failed: %v", err)
		}

		// Step 2: Bridge upgrade (seq 2, platform 2.126.0, launcher 2.126.0)
		v2124, err := LoadFile(filepath.Join("testdata", "golden", "v2.124.0-release-index.json"))
		if err != nil {
			t.Fatal(err)
		}
		bridgeFix := buildV3Fixture(t, pub, priv, v2124, "canary", "v2.126.0-binaries", "2.126.0", "2.126.0", 2, bridgeBin)
		ledger2, err := LoadSequenceLedger(ledgerPath)
		if err != nil {
			t.Fatal(err)
		}
		bridgeFix.input.Ledger = &ledger2
		v2, err := VerifyV3Chain(bridgeFix.input)
		if err != nil {
			t.Fatalf("bridge verify failed: %v", err)
		}
		if _, err := RecordSequenceLedgerAt(ledgerPath, lockPath, v2.Pointer.Channel, v2.Entry, v2.OSArch, v2.Binary.SHA256); err != nil {
			t.Fatalf("bridge record failed: %v", err)
		}

		// Step 3: Subsequent platform upgrade (seq 3, platform 2.127.0, UNCHANGED launcher 2.126.0)
		v2123, err := LoadFile(filepath.Join("testdata", "golden", "v2.123.0-release-index.json"))
		if err != nil {
			t.Fatal(err)
		}
		unchangedFix := buildV3Fixture(t, pub, priv, v2123, "canary", "v2.127.0-binaries", "2.127.0", "2.126.0", 3, bridgeBin)
		ledger3, err := LoadSequenceLedger(ledgerPath)
		if err != nil {
			t.Fatal(err)
		}
		unchangedFix.input.Ledger = &ledger3
		v3, err := VerifyV3Chain(unchangedFix.input)
		if err != nil {
			t.Fatalf("unchanged-launcher platform upgrade verify failed: %v", err)
		}
		finalLedger, err := RecordSequenceLedgerAt(ledgerPath, lockPath, v3.Pointer.Channel, v3.Entry, v3.OSArch, v3.Binary.SHA256)
		if err != nil {
			t.Fatalf("unchanged-launcher record failed: %v", err)
		}
		if finalLedger.HighestAccepted["canary"].Sequence != 3 {
			t.Fatalf("final sequence = %d, want 3", finalLedger.HighestAccepted["canary"].Sequence)
		}
	})
}

func contractsLedgerPathForTest(installRoot string) string {
	path := filepath.Join(installRoot, "state", "channel-sequences.json")
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	return path
}
