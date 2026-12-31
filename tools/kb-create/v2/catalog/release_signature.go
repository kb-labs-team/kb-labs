package catalog

import (
	"crypto/ed25519"
	"encoding/base64"
	"fmt"
	"os"
	"strings"
)

const releaseKeyEnv = "KB_CREATE_RELEASE_INDEX_PUBLIC_KEY"

// Release builds can pin a standard-base64 raw Ed25519 public key via -ldflags -X.
// Never accept a key from the release origin, or override a build pin via the environment.
var pinnedReleaseIndexKey string

func releaseIndexKey() (ed25519.PublicKey, error) {
	encoded := pinnedReleaseIndexKey
	if encoded == "" {
		encoded = os.Getenv(releaseKeyEnv)
	}
	key, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("release-index.json requires a trusted base64 Ed25519 public key (%s)", releaseKeyEnv)
	}
	return key, nil
}

// IsPinnedReleaseIndexKey reports whether this launcher was built with a
// compile-time pinned Ed25519 release-index public key. When true, no env var
// or flag may relax signature, sequence ledger, or raw-bytes hash verification.
func IsPinnedReleaseIndexKey() bool {
	return pinnedReleaseIndexKey != ""
}

// HasTrustedReleaseIndexKey reports whether a pinned or environment-configured
// Ed25519 release-index public key is present.
func HasTrustedReleaseIndexKey() bool {
	if pinnedReleaseIndexKey != "" {
		return true
	}
	_, configured := os.LookupEnv(releaseKeyEnv)
	return configured
}

// VerifyDetachedSignature verifies a detached Ed25519 signature over the exact
// raw bytes using the trusted release-index public key.
func VerifyDetachedSignature(data, encoded []byte) error {
	key, err := releaseIndexKey()
	if err != nil {
		return err
	}
	return verifyDetachedSignatureWithKey(key, "release-index.json", data, encoded)
}

func verifyDetachedSignatureWithKey(key ed25519.PublicKey, label string, data, encoded []byte) error {
	if len(key) != ed25519.PublicKeySize {
		return fmt.Errorf("%s requires a valid Ed25519 public key", label)
	}
	sig, err := base64.StdEncoding.Strict().DecodeString(strings.TrimSpace(string(encoded)))
	if err != nil || len(sig) != ed25519.SignatureSize || !ed25519.Verify(key, data, sig) {
		return fmt.Errorf("invalid %s Ed25519 signature", label)
	}
	return nil
}

// VerifyIndexSignature verifies a detached Ed25519 signature over the exact
// file bytes, including any final newline.
func VerifyIndexSignature(data, encoded []byte) error {
	return VerifyDetachedSignature(data, encoded)
}

// LoadReleaseIndex verifies launcher inputs before decoding the catalog.
func LoadReleaseIndex(path string, explicit bool) (Catalog, error) {
	// An explicit local build input is operator-selected. Installer cache and
	// network inputs always require an independent trust root.
	if _, configured := os.LookupEnv(releaseKeyEnv); explicit && !configured && pinnedReleaseIndexKey == "" {
		return LoadFile(path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return Catalog{}, err
	}
	signature, err := os.ReadFile(path + ".sig")
	if err != nil {
		return Catalog{}, fmt.Errorf("read release index signature: %w", err)
	}
	if err := VerifyIndexSignature(data, signature); err != nil {
		return Catalog{}, err
	}
	return Decode(data)
}
