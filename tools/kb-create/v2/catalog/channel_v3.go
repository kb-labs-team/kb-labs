package catalog

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/kb-labs/create/v2/contracts"
)

const (
	// SchemaV3 identifies the v3 release-index schema emitted alongside frozen v2.
	SchemaV3 = "kb.create.release-index/v3"
	// ChannelPointerSchemaV3 is the numeric schema version of channel.v3.json payloads.
	ChannelPointerSchemaV3 = 3
)

// ChannelPointerV3Payload is the signed canonical payload inside channel.v3.json.
type ChannelPointerV3Payload struct {
	Schema                  int    `json:"schema"`
	Channel                 string `json:"channel"`
	Tag                     string `json:"tag"`
	CandidateID             string `json:"candidateId"`
	PlatformVersion         string `json:"platformVersion"`
	LauncherVersion         string `json:"launcherVersion"`
	Sequence                uint64 `json:"sequence"`
	ReleaseIndexSHA256      string `json:"releaseIndexSha256"`
	LauncherBootstrapSHA256 string `json:"launcherBootstrapSha256"`
	PreviousPointerCommit   string `json:"previousPointerCommit"`
}

// ChannelPointerV3Envelope wraps the raw JSON payload bytes whose exact bytes
// are covered by the detached Ed25519 base64 signature.
type ChannelPointerV3Envelope struct {
	Payload   json.RawMessage `json:"payload"`
	Signature string          `json:"signature"`
}

// LauncherBootstrapBinaryV3 describes a single platform launcher binary bound
// by launcher-bootstrap.json.
type LauncherBootstrapBinaryV3 struct {
	ID        string `json:"id"`
	Version   string `json:"version"`
	OS        string `json:"os"`
	Arch      string `json:"arch"`
	URL       string `json:"url"`
	Filename  string `json:"filename"`
	SHA256    string `json:"sha256"`
	SizeBytes int64  `json:"sizeBytes"`
}

// LauncherBootstrapV3 binds the channel pointer to exact launcher binary
// metadata and the target release-index.v3.json SHA-256 digest.
type LauncherBootstrapV3 struct {
	Schema             string                      `json:"schema,omitempty"`
	Channel            string                      `json:"channel"`
	PlatformVersion    string                      `json:"platformVersion"`
	LauncherVersion    string                      `json:"launcherVersion"`
	Sequence           uint64                      `json:"sequence"`
	ReleaseIndexSHA256 string                      `json:"releaseIndexSha256"`
	Binaries           []LauncherBootstrapBinaryV3 `json:"binaries"`
}

// V3ChainInput supplies the raw signed artifacts required to execute strict
// fail-closed v3 verification before consuming any release-index JSON.
type V3ChainInput struct {
	ChannelPointerBytes   []byte
	BootstrapBytes        []byte
	BootstrapSignature    []byte
	ReleaseIndexBytes     []byte
	ReleaseIndexSignature []byte
	ChecksumsBytes        []byte
	OS                    string
	Arch                  string
	// BinaryBytes is optional; when non-empty its exact byte size and SHA-256
	// must match the matched bootstrap binary and checksums.txt.
	BinaryBytes []byte
	// BootstrapFromPointer indicates BootstrapBytes/BootstrapSignature were fetched
	// alongside channel.v3.json from the mutable channel pointer release (e.g.
	// binaries-<channel>/), enabling forward-only rollback without mutating an
	// immutable release tag's checksums.txt.
	BootstrapFromPointer bool
	// Ledger enforces monotonic sequences and immutable version digests. When
	// IsPinnedReleaseIndexKey() is true, a non-nil Ledger is mandatory.
	Ledger *SequenceLedger
	// TrustedKey is used ONLY when no key is compile-time pinned. When
	// pinnedReleaseIndexKey is non-empty, TrustedKey and env vars are ignored.
	TrustedKey ed25519.PublicKey
}

// VerifiedV3Chain holds the authenticated output of VerifyV3Chain.
type VerifiedV3Chain struct {
	Pointer   ChannelPointerV3Payload
	Bootstrap LauncherBootstrapV3
	Binary    *LauncherBootstrapBinaryV3
	Catalog   Catalog
	Entry     SequenceEntry
	OSArch    string
}

func resolveV3TrustKey(override ed25519.PublicKey) (ed25519.PublicKey, error) {
	// Never allow an override or environment variable to replace a pinned key.
	if IsPinnedReleaseIndexKey() {
		return releaseIndexKey()
	}
	if len(override) > 0 {
		if len(override) != ed25519.PublicKeySize {
			return nil, fmt.Errorf("v3 verification requires a %d-byte Ed25519 public key", ed25519.PublicKeySize)
		}
		return override, nil
	}
	return releaseIndexKey()
}

func sha256HexLower(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func parseV3ChecksumEntry(checksums []byte, filename string) (string, bool) {
	for _, line := range strings.Split(string(checksums), "\n") {
		line = strings.TrimSpace(strings.TrimSuffix(line, "\r"))
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		sum := strings.ToLower(fields[0])
		name := strings.TrimPrefix(fields[len(fields)-1], "*")
		if name != filename || !isLowerSHA256Hex(sum) {
			continue
		}
		return sum, true
	}
	return "", false
}

// ParseAndVerifyChannelPointerV3 verifies the Ed25519 signature over the exact
// raw payload bytes of channel.v3.json before decoding the payload fields.
func ParseAndVerifyChannelPointerV3(raw []byte, overrideKey ed25519.PublicKey) (ChannelPointerV3Payload, error) {
	key, err := resolveV3TrustKey(overrideKey)
	if err != nil {
		return ChannelPointerV3Payload{}, err
	}
	var env ChannelPointerV3Envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return ChannelPointerV3Payload{}, fmt.Errorf("parse channel.v3.json envelope: %w", err)
	}
	if len(env.Payload) == 0 {
		return ChannelPointerV3Payload{}, fmt.Errorf("channel.v3.json is missing payload")
	}
	if strings.TrimSpace(env.Signature) == "" {
		return ChannelPointerV3Payload{}, fmt.Errorf("channel.v3.json is missing signature")
	}
	if err := verifyDetachedSignatureWithKey(key, "channel.v3.json", env.Payload, []byte(env.Signature)); err != nil {
		return ChannelPointerV3Payload{}, err
	}
	var pointer ChannelPointerV3Payload
	if err := json.Unmarshal(env.Payload, &pointer); err != nil {
		return ChannelPointerV3Payload{}, fmt.Errorf("parse verified channel.v3.json payload: %w", err)
	}
	if pointer.Schema != ChannelPointerSchemaV3 {
		return ChannelPointerV3Payload{}, fmt.Errorf("unsupported channel pointer schema %d (want %d)", pointer.Schema, ChannelPointerSchemaV3)
	}
	if strings.TrimSpace(pointer.Channel) == "" ||
		strings.TrimSpace(pointer.Tag) == "" ||
		strings.TrimSpace(pointer.PlatformVersion) == "" ||
		strings.TrimSpace(pointer.LauncherVersion) == "" {
		return ChannelPointerV3Payload{}, fmt.Errorf("channel.v3.json payload missing required channel, tag, platformVersion, or launcherVersion")
	}
	pointer.ReleaseIndexSHA256 = strings.ToLower(strings.TrimSpace(pointer.ReleaseIndexSHA256))
	pointer.LauncherBootstrapSHA256 = strings.ToLower(strings.TrimSpace(pointer.LauncherBootstrapSHA256))
	if !isLowerSHA256Hex(pointer.ReleaseIndexSHA256) {
		return ChannelPointerV3Payload{}, fmt.Errorf("channel.v3.json has invalid releaseIndexSha256 %q", pointer.ReleaseIndexSHA256)
	}
	if !isLowerSHA256Hex(pointer.LauncherBootstrapSHA256) {
		return ChannelPointerV3Payload{}, fmt.Errorf("channel.v3.json has invalid launcherBootstrapSha256 %q", pointer.LauncherBootstrapSHA256)
	}
	return pointer, nil
}

// VerifyV3Chain enforces strict fail-closed verification BEFORE parsing any
// release-index JSON:
//  1. Ed25519 signature over canonical channel.v3.json payload.
//  2. Monotonic sequence & immutable platform digest check against SequenceLedger.
//  3. Raw SHA-256 + detached .sig over launcher-bootstrap.json, then exact field equality.
//  4. Raw SHA-256 + detached .sig over release-index.v3.json BEFORE JSON parsing.
//  5. Binary sha256 + sizeBytes + checksums.txt verification.
//  6. Dedicated DecodeV3 parsing and seal verification.
func VerifyV3Chain(input V3ChainInput) (VerifiedV3Chain, error) {
	key, err := resolveV3TrustKey(input.TrustedKey)
	if err != nil {
		return VerifiedV3Chain{}, err
	}

	// Step 1: Verify Ed25519 signature over canonical channel.v3.json payload.
	pointer, err := ParseAndVerifyChannelPointerV3(input.ChannelPointerBytes, key)
	if err != nil {
		return VerifiedV3Chain{}, err
	}

	entry := SequenceEntry{
		Sequence:                pointer.Sequence,
		PlatformVersion:         pointer.PlatformVersion,
		LauncherVersion:         pointer.LauncherVersion,
		ReleaseIndexSHA256:      pointer.ReleaseIndexSHA256,
		LauncherBootstrapSHA256: pointer.LauncherBootstrapSHA256,
	}

	// Step 2: Validate sequence and immutable platform digest against ledger.
	if input.Ledger == nil {
		if IsPinnedReleaseIndexKey() {
			return VerifiedV3Chain{}, fmt.Errorf("sequence ledger is required when release-index key is pinned")
		}
	} else if err := CheckSequenceLedger(*input.Ledger, pointer.Channel, entry, "", ""); err != nil {
		return VerifiedV3Chain{}, err
	}

	// Step 3: Verify raw launcher-bootstrap.json SHA-256 and detached .sig BEFORE parsing.
	if len(input.BootstrapBytes) == 0 {
		return VerifiedV3Chain{}, fmt.Errorf("missing launcher-bootstrap.json bytes")
	}
	if len(strings.TrimSpace(string(input.BootstrapSignature))) == 0 {
		return VerifiedV3Chain{}, fmt.Errorf("missing launcher-bootstrap.json.sig signature")
	}
	actualBootstrapSHA := sha256HexLower(input.BootstrapBytes)
	if actualBootstrapSHA != pointer.LauncherBootstrapSHA256 {
		return VerifiedV3Chain{}, fmt.Errorf("launcher-bootstrap.json SHA-256 mismatch: expected %s, got %s", pointer.LauncherBootstrapSHA256, actualBootstrapSHA)
	}
	if err := verifyDetachedSignatureWithKey(key, "launcher-bootstrap.json", input.BootstrapBytes, input.BootstrapSignature); err != nil {
		return VerifiedV3Chain{}, err
	}
	var bootstrap LauncherBootstrapV3
	if err := json.Unmarshal(input.BootstrapBytes, &bootstrap); err != nil {
		return VerifiedV3Chain{}, fmt.Errorf("parse verified launcher-bootstrap.json: %w", err)
	}
	bootstrap.ReleaseIndexSHA256 = strings.ToLower(strings.TrimSpace(bootstrap.ReleaseIndexSHA256))
	if bootstrap.Channel != pointer.Channel ||
		bootstrap.PlatformVersion != pointer.PlatformVersion ||
		bootstrap.LauncherVersion != pointer.LauncherVersion ||
		bootstrap.Sequence != pointer.Sequence ||
		bootstrap.ReleaseIndexSHA256 != pointer.ReleaseIndexSHA256 {
		return VerifiedV3Chain{}, fmt.Errorf("launcher-bootstrap.json metadata does not match channel.v3.json pointer")
	}

	var matchedBinary *LauncherBootstrapBinaryV3
	var osArch string
	if input.OS != "" && input.Arch != "" {
		osArch = input.OS + "/" + input.Arch
		for i := range bootstrap.Binaries {
			candidate := &bootstrap.Binaries[i]
			if candidate.OS == input.OS && candidate.Arch == input.Arch {
				cp := *candidate
				cp.SHA256 = strings.ToLower(strings.TrimSpace(cp.SHA256))
				matchedBinary = &cp
				break
			}
		}
		if matchedBinary == nil {
			return VerifiedV3Chain{}, fmt.Errorf("launcher-bootstrap.json has no binary for %s", osArch)
		}
		if matchedBinary.Version != pointer.LauncherVersion {
			return VerifiedV3Chain{}, fmt.Errorf("launcher-bootstrap.json binary version %q does not match pointer launcherVersion %q", matchedBinary.Version, pointer.LauncherVersion)
		}
		if !isLowerSHA256Hex(matchedBinary.SHA256) || matchedBinary.SizeBytes <= 0 || strings.TrimSpace(matchedBinary.Filename) == "" {
			return VerifiedV3Chain{}, fmt.Errorf("launcher-bootstrap.json binary metadata incomplete for %s", osArch)
		}
		if input.Ledger != nil {
			if err := CheckAcceptedLauncherDigest(*input.Ledger, pointer.LauncherVersion, osArch, matchedBinary.SHA256); err != nil {
				return VerifiedV3Chain{}, err
			}
		}
	}

	// Step 4: Verify raw release-index.v3.json SHA-256 and detached .sig BEFORE parsing JSON.
	if len(input.ReleaseIndexBytes) == 0 {
		return VerifiedV3Chain{}, fmt.Errorf("missing release-index.v3.json bytes")
	}
	if len(strings.TrimSpace(string(input.ReleaseIndexSignature))) == 0 {
		return VerifiedV3Chain{}, fmt.Errorf("missing release-index.v3.json.sig signature")
	}
	actualIndexSHA := sha256HexLower(input.ReleaseIndexBytes)
	if actualIndexSHA != pointer.ReleaseIndexSHA256 {
		return VerifiedV3Chain{}, fmt.Errorf("release-index.v3.json SHA-256 mismatch: expected %s, got %s", pointer.ReleaseIndexSHA256, actualIndexSHA)
	}
	if err := verifyDetachedSignatureWithKey(key, "release-index.v3.json", input.ReleaseIndexBytes, input.ReleaseIndexSignature); err != nil {
		return VerifiedV3Chain{}, err
	}

	// Step 5: Verify checksums.txt and optional binary payload bytes (sha256 + sizeBytes).
	if len(input.ChecksumsBytes) == 0 {
		return VerifiedV3Chain{}, fmt.Errorf("missing checksums.txt")
	}
	if !input.BootstrapFromPointer {
		if sum, ok := parseV3ChecksumEntry(input.ChecksumsBytes, "launcher-bootstrap.json"); !ok || sum != pointer.LauncherBootstrapSHA256 {
			return VerifiedV3Chain{}, fmt.Errorf("checksums.txt missing or mismatched entry for launcher-bootstrap.json")
		}
	}
	if sum, ok := parseV3ChecksumEntry(input.ChecksumsBytes, "release-index.v3.json"); !ok || sum != pointer.ReleaseIndexSHA256 {
		return VerifiedV3Chain{}, fmt.Errorf("checksums.txt missing or mismatched entry for release-index.v3.json")
	}
	if matchedBinary != nil {
		if sum, ok := parseV3ChecksumEntry(input.ChecksumsBytes, matchedBinary.Filename); !ok || sum != matchedBinary.SHA256 {
			return VerifiedV3Chain{}, fmt.Errorf("checksums.txt missing or mismatched entry for launcher binary %s", matchedBinary.Filename)
		}
		if len(input.BinaryBytes) > 0 {
			if int64(len(input.BinaryBytes)) != matchedBinary.SizeBytes {
				return VerifiedV3Chain{}, fmt.Errorf("launcher binary %s size mismatch: expected %d bytes, got %d bytes", matchedBinary.Filename, matchedBinary.SizeBytes, len(input.BinaryBytes))
			}
			actualBinSHA := sha256HexLower(input.BinaryBytes)
			if actualBinSHA != matchedBinary.SHA256 {
				return VerifiedV3Chain{}, fmt.Errorf("launcher binary %s SHA-256 mismatch: expected %s, got %s", matchedBinary.Filename, matchedBinary.SHA256, actualBinSHA)
			}
		}
	}

	// Step 6: Only now decode release-index.v3.json via the dedicated v3 loader.
	decoded, err := DecodeV3(input.ReleaseIndexBytes)
	if err != nil {
		return VerifiedV3Chain{}, err
	}

	return VerifiedV3Chain{
		Pointer:   pointer,
		Bootstrap: bootstrap,
		Binary:    matchedBinary,
		Catalog:   decoded,
		Entry:     entry,
		OSArch:    osArch,
	}, nil
}

// SealV3 normalizes and seals a release-index.v3.json catalog without modifying
// the frozen v2 Seal path.
func SealV3(source Catalog) (Catalog, error) {
	source.Schema = SchemaV3
	source.Digest = ""
	if err := validateV3Body(source); err != nil {
		return Catalog{}, err
	}
	sum, err := digest(source)
	if err != nil {
		return Catalog{}, err
	}
	source.Digest = sum
	return source, nil
}

func validateV3Body(source Catalog) error {
	if source.Schema != SchemaV3 {
		err := contracts.NewDiag(contracts.CodeIndexSchemaUnsupported,
			"The v3 release index uses an unsupported schema.",
			"Update the launcher (kb-create update, or download the current launcher) and retry.", nil)
		err.Meta = map[string]any{"actual": source.Schema, "supported": SchemaV3}
		return err
	}
	// Validate body invariants using the frozen validator on a shallow copy so
	// v2 SupportedSchemas and digest() stay completely untouched.
	body := source
	body.Schema = Schema
	return Validate(body)
}

func verifyV3(source Catalog) error {
	if source.Digest == "" {
		return &indexGateError{gate: "digest", expected: "non-empty SHA-256 digest", actual: "missing", err: fmt.Errorf("release index digest is required")}
	}
	expected := source.Digest
	source.Digest = ""
	if err := validateV3Body(source); err != nil {
		return err
	}
	actual, err := digest(source)
	if err != nil {
		return err
	}
	if !strings.EqualFold(expected, actual) {
		return &indexGateError{gate: "digest", expected: expected, actual: actual,
			err: contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "The release index digest does not match its content.", indexInvalidHint,
				fmt.Errorf("release index digest mismatch"))}
	}
	return nil
}

// CheckSchemaAny accepts the frozen v2 schema and the explicit v3 schema for
// verified planning/execution boundaries while leaving CheckSchema strictly v2.
func CheckSchemaAny(schema string) error {
	if schema == Schema || schema == SchemaV3 {
		return nil
	}
	err := contracts.NewDiag(contracts.CodeIndexSchemaUnsupported,
		"The release index uses a schema this launcher does not support.",
		"Update the launcher (kb-create update, or download the current launcher) and retry.", nil)
	err.Meta = map[string]any{"actual": schema, "supported": strings.Join([]string{Schema, SchemaV3}, ",")}
	return err
}

// VerifyAny verifies a release index using the exact v2 or v3 seal rules.
// Unknown schemas are rejected with CodeIndexSchemaUnsupported via Verify.
func VerifyAny(source Catalog) error {
	if source.Schema == SchemaV3 {
		return verifyV3(source)
	}
	return Verify(source)
}

// DecodeV3 parses and verifies a dedicated kb.create.release-index/v3 document.
// The frozen v2 Decode/LoadFile path intentionally continues to reject v3.
func DecodeV3(data []byte) (Catalog, error) {
	const path = "<memory-v3>"
	schema, err := peekSchema(data)
	if err != nil {
		return Catalog{}, wrapIndexError(path, "parse", "valid release-index.v3 JSON", err.Error(), err)
	}
	if schema != SchemaV3 {
		actualSchema := schema
		if actualSchema == "" {
			actualSchema = "<missing>"
		}
		unsupported := contracts.NewDiag(contracts.CodeIndexSchemaUnsupported,
			"The release index uses a schema this v3 loader does not support.",
			"Update the launcher (kb-create update, or download the current launcher) and retry.", nil)
		unsupported.Meta = map[string]any{"actual": actualSchema, "supported": SchemaV3}
		return Catalog{}, wrapIndexError(path, "schema version", SchemaV3, actualSchema, unsupported)
	}
	var result Catalog
	if err := json.Unmarshal(data, &result); err != nil {
		return Catalog{}, wrapIndexError(path, "parse", "release-index.v3 JSON matching the schema", err.Error(), err)
	}
	if err := verifyV3(result); err != nil {
		var failure *indexGateError
		if errors.As(err, &failure) {
			return Catalog{}, wrapIndexError(path, failure.gate, failure.expected, failure.actual, failure.err)
		}
		return Catalog{}, wrapIndexError(path, "validation rule", "valid v3 release index", err.Error(), err)
	}
	if result.Compatibility == nil {
		err := fmt.Errorf("compatibility matrix is required")
		return Catalog{}, wrapIndexError(path, "validation rule", "compatibility matrix", "missing", err)
	}
	return result, nil
}
