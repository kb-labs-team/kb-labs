package contracts

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
)

const (
	// ed25519SPKIDERLength is the exact ASN.1 DER length of an Ed25519 SubjectPublicKeyInfo.
	ed25519SPKIDERLength = 44
	// ed25519SPKIPEMLength is the exact byte length of the canonical LF-terminated SPKI PEM.
	ed25519SPKIPEMLength = 113
)

var (
	sha256FingerprintRE = regexp.MustCompile(`^sha256-([a-f0-9]{64})$`)
	strictEnvVarNameRE  = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)
	ansiEscapeRE        = regexp.MustCompile(`\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])`)
	knownSecretTokenRE  = regexp.MustCompile(`(?i)\b(?:kbrt|npm|ghp|gho|ghu|ghs|ghr|glpat)-[A-Za-z0-9._-]+|\b(?:kbrt|npm)_[A-Za-z0-9._-]+`)
	pathSecretSegmentRE = regexp.MustCompile(`(?i)(?:token|auth|secret|key|password|access_token|share_token|sig|signature)=[^/]+`)
)

// ReservedRuntimeEnvVars lists runtime control variables that may never be
// selected by user-supplied Marketplace env references.
func IsReservedMarketplaceEnvVar(name string) bool {
	switch name {
	case InternalMarketplaceRegistryPublicKeyEnv,
		"KB_HOME", "COREPACK_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
		"npm_config_cache", "npm_config_devdir", "npm_config_store_dir", "npm_config_offline",
		"npm_config_auto_install_peers", "PNPM_HOME", "PNPM_STORE_DIR", "PATH":
		return true
	default:
		return false
	}
}

// IsStrictEnvVarName reports whether name matches ^[A-Z_][A-Z0-9_]*$.
func IsStrictEnvVarName(name string) bool {
	return strictEnvVarNameRE.MatchString(name)
}

// CanonicalizeEd25519PublicKeyPEM strictly validates a single Ed25519 SPKI
// public key PEM block and returns the canonical 113-byte LF-terminated PEM.
func CanonicalizeEd25519PublicKeyPEM(raw string) (string, error) {
	if raw == "" {
		return "", errors.New("Ed25519 public key PEM is empty")
	}
	for i := 0; i < len(raw); i++ {
		b := raw[i]
		if b == 0 {
			return "", errors.New("Ed25519 public key PEM contains a NUL byte")
		}
		if b > 0x7f {
			return "", errors.New("Ed25519 public key PEM must be ASCII")
		}
		if b == '\r' {
			if i+1 >= len(raw) || raw[i+1] != '\n' {
				return "", errors.New("malformed Ed25519 public key PEM line endings (stray CR)")
			}
			continue
		}
		if b < 0x20 && b != '\n' && b != '\t' {
			return "", errors.New("Ed25519 public key PEM contains a control character")
		}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("Ed25519 public key PEM is empty")
	}
	if strings.Contains(trimmed, "PRIVATE KEY") {
		return "", errors.New("private keys are not accepted where an Ed25519 public key is required")
	}
	if strings.Contains(trimmed, "CERTIFICATE") {
		return "", errors.New("certificates are not accepted where an Ed25519 public key is required")
	}
	normalized := strings.ReplaceAll(trimmed, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	if len(lines) < 3 {
		return "", errors.New("Ed25519 public key must contain a complete SPKI PUBLIC KEY PEM block")
	}
	if lines[0] != "-----BEGIN PUBLIC KEY-----" || lines[len(lines)-1] != "-----END PUBLIC KEY-----" {
		return "", errors.New("Ed25519 public key must contain exactly one SPKI PUBLIC KEY PEM block")
	}
	var bodyBuilder strings.Builder
	for _, line := range lines[1 : len(lines)-1] {
		if line == "" || strings.TrimSpace(line) == "" {
			return "", errors.New("Ed25519 public key PEM body must not contain blank lines")
		}
		if strings.ContainsAny(line, " \t") {
			return "", errors.New("Ed25519 public key PEM body must not contain whitespace")
		}
		if strings.Contains(line, "-----") {
			return "", errors.New("Ed25519 public key must contain exactly one SPKI PUBLIC KEY PEM block")
		}
		bodyBuilder.WriteString(line)
	}
	body := bodyBuilder.String()
	der, err := base64.StdEncoding.Strict().DecodeString(body)
	if err != nil {
		return "", fmt.Errorf("invalid base64 in Ed25519 SPKI public key PEM: %w", err)
	}
	if base64.StdEncoding.EncodeToString(der) != body {
		return "", errors.New("Ed25519 SPKI public key PEM base64 encoding is not canonical")
	}
	if len(der) != ed25519SPKIDERLength {
		return "", fmt.Errorf("expected %d-byte Ed25519 SPKI DER payload, got %d bytes", ed25519SPKIDERLength, len(der))
	}
	pub, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return "", fmt.Errorf("invalid Ed25519 SPKI public key: %w", err)
	}
	edPub, ok := pub.(ed25519.PublicKey)
	if !ok || len(edPub) != ed25519.PublicKeySize {
		return "", fmt.Errorf("expected an Ed25519 public key, got %T", pub)
	}
	reDER, err := x509.MarshalPKIXPublicKey(edPub)
	if err != nil {
		return "", fmt.Errorf("marshal canonical Ed25519 SPKI public key: %w", err)
	}
	canonical := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: reDER})
	if len(canonical) != ed25519SPKIPEMLength || canonical[len(canonical)-1] != '\n' || bytes.ContainsRune(canonical, '\r') {
		return "", errors.New("failed to export canonical 113-byte LF Ed25519 SPKI public key PEM")
	}
	return string(canonical), nil
}

// Ed25519KeyFingerprint returns the sha256-<hex> fingerprint of a canonical PEM.
func Ed25519KeyFingerprint(canonicalPEM string) string {
	sum := sha256.Sum256([]byte(canonicalPEM))
	return "sha256-" + hex.EncodeToString(sum[:])
}

// Ed25519HistoricalFingerprints returns the 4 historical line-ending SHA-256
// fingerprints for a canonical LF-terminated Ed25519 SPKI PEM:
// [LF+\n, LF, CRLF+\r\n, CRLF].
func Ed25519HistoricalFingerprints(canonicalPEM string) [4]string {
	lfWithNL := canonicalPEM
	if !strings.HasSuffix(lfWithNL, "\n") {
		lfWithNL += "\n"
	}
	lfWithNL = strings.ReplaceAll(lfWithNL, "\r\n", "\n")
	lfNoNL := strings.TrimSuffix(lfWithNL, "\n")
	crlfWithNL := strings.ReplaceAll(lfWithNL, "\n", "\r\n")
	crlfNoNL := strings.ReplaceAll(lfNoNL, "\n", "\r\n")
	return [4]string{
		Ed25519KeyFingerprint(lfWithNL),
		Ed25519KeyFingerprint(lfNoNL),
		Ed25519KeyFingerprint(crlfWithNL),
		Ed25519KeyFingerprint(crlfNoNL),
	}
}

// Ed25519FingerprintMatches strictly validates rawPEM and reports whether
// expectedFingerprint matches the canonical fingerprint or any of the 4
// historical line-ending variants of that exact canonical Ed25519 key.
func Ed25519FingerprintMatches(rawPEM, expectedFingerprint string) (string, bool, error) {
	canonicalPEM, err := CanonicalizeEd25519PublicKeyPEM(rawPEM)
	if err != nil {
		return "", false, err
	}
	canonicalFP := Ed25519KeyFingerprint(canonicalPEM)
	if !sha256FingerprintRE.MatchString(expectedFingerprint) {
		return canonicalFP, false, nil
	}
	expectedBytes := []byte(expectedFingerprint)
	for _, candidate := range Ed25519HistoricalFingerprints(canonicalPEM) {
		if subtle.ConstantTimeCompare([]byte(candidate), expectedBytes) == 1 {
			return canonicalFP, true, nil
		}
	}
	return canonicalFP, false, nil
}

// CanonicalizeMarketplaceSourceURL validates and canonicalizes an HTTP(S)
// Marketplace source base URL identically to the TypeScript verifier:
//   - rejects percent-encoded slashes, backslashes, or dots (%2f, %5c, %2e)
//   - rejects literal backslashes, embedded credentials, query, fragment, and control chars
//   - normalizes scheme, hostname, default port (80/443), and base path via EscapedPath()
func CanonicalizeMarketplaceSourceURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("Marketplace source URL is empty")
	}
	for i := 0; i < len(trimmed); i++ {
		b := trimmed[i]
		if b <= 0x1f || b == 0x7f || b == '\\' {
			return "", errors.New("Marketplace source URL contains an invalid character")
		}
	}
	lower := strings.ToLower(trimmed)
	if strings.Contains(lower, "%2f") || strings.Contains(lower, "%5c") || strings.Contains(lower, "%2e") {
		return "", errors.New("Marketplace source URL must not contain percent-encoded slashes, backslashes, or dots")
	}
	if strings.ContainsAny(trimmed, "?#") {
		return "", errors.New("Marketplace source URL must not contain query parameters or fragments")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid Marketplace source URL: %w", err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", errors.New("Marketplace source URL must use http or https")
	}
	if parsed.User != nil {
		return "", errors.New("Marketplace source URL must not contain embedded credentials")
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "" || parsed.Host == "" {
		return "", errors.New("Marketplace source URL must include a host")
	}
	port := parsed.Port()
	if port != "" {
		num, err := strconv.Atoi(port)
		if err != nil || num < 1 || num > 65535 {
			return "", errors.New("Marketplace source URL port must be between 1 and 65535")
		}
	} else if scheme == "https" {
		port = "443"
	} else {
		port = "80"
	}
	basePath := path.Clean("/" + parsed.EscapedPath())
	if basePath == "/" {
		basePath = ""
	}
	return scheme + "://" + net.JoinHostPort(host, port) + basePath, nil
}

// RedactSourceURLForDiagnostic strips credentials, query, fragment, control
// characters, and known token/secret patterns from a URL before placing it in
// diagnostics or error messages.
func RedactSourceURLForDiagnostic(raw string) string {
	cleaned := ansiEscapeRE.ReplaceAllString(raw, "")
	cleaned = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, cleaned)
	cleaned = strings.TrimSpace(cleaned)
	if cleaned == "" {
		return ""
	}
	parsed, err := url.Parse(cleaned)
	if err != nil {
		return "<invalid-url>"
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "<redacted-url>"
	}
	parsed.User = nil
	parsed.RawQuery = ""
	parsed.Fragment = ""
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return "<invalid-url>"
	}
	port := parsed.Port()
	authority := host
	if strings.Contains(host, ":") {
		authority = "[" + host + "]"
	}
	if port != "" && !((scheme == "https" && port == "443") || (scheme == "http" && port == "80")) {
		authority += ":" + port
	}
	escaped := parsed.EscapedPath()
	normPath := path.Clean("/" + escaped)
	if normPath == "/" {
		normPath = ""
	}
	normPath = knownSecretTokenRE.ReplaceAllString(normPath, "[REDACTED]")
	normPath = pathSecretSegmentRE.ReplaceAllString(normPath, "[REDACTED]")
	return scheme + "://" + authority + normPath
}
