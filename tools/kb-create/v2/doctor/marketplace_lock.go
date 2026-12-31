package doctor

import (
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/marketplace"
)

const (
	LoopbackClassificationReachable          = "reachable"
	LoopbackClassificationValidCachedArchive = "valid-cached-archive"
	LoopbackClassificationMissingArchive     = "missing-archive"
	LoopbackClassificationIntegrityMismatch  = "integrity-mismatch"

	loopbackProbeTimeout = 1500 * time.Millisecond
)

// MarketplaceLockLoopbackEntry is a read-only classification of a
// marketplace.lock entry whose marketplaceSourceUrl targets loopback.
type MarketplaceLockLoopbackEntry struct {
	PackageID      string `json:"packageId"`
	Kind           string `json:"kind"`
	Version        string `json:"version"`
	SourceURL      string `json:"sourceUrl"`
	Reachable      bool   `json:"reachable"`
	Classification string `json:"classification"`
	CachePath      string `json:"cachePath,omitempty"`
	Detail         string `json:"detail"`
}

// InspectMarketplaceLockLoopback reads platformRoot/.kb/marketplace.lock and
// classifies every entry whose marketplaceSourceUrl points to a loopback host
// (localhost, 127.0.0.0/8, ::1). Probing uses a credential-free HTTP client
// that sends no Authorization headers, cookies, env tokens, or proxy traffic
// and never follows redirects. Neither marketplace.lock nor the archive cache
// is ever modified.
func InspectMarketplaceLockLoopback(platformRoot, cacheRoot string) ([]MarketplaceLockLoopbackEntry, error) {
	lockPath := filepath.Join(platformRoot, ".kb", "marketplace.lock")
	data, err := os.ReadFile(lockPath)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read marketplace lock: %w", err)
	}
	var lock marketplace.Lock
	if err := json.Unmarshal(data, &lock); err != nil {
		return nil, fmt.Errorf("decode marketplace lock: %w", err)
	}

	type candidate struct {
		kind string
		id   string
		item marketplace.Item
	}
	var candidates []candidate
	for _, group := range []struct {
		kind  string
		items map[string]marketplace.Item
	}{
		{kind: "plugin", items: lock.Plugins},
		{kind: "adapter", items: lock.Adapters},
	} {
		ids := make([]string, 0, len(group.items))
		for id := range group.items {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		for _, id := range ids {
			item := group.items[id]
			if !isLoopbackSourceURL(item.MarketplaceSourceURL) {
				continue
			}
			candidates = append(candidates, candidate{kind: group.kind, id: id, item: item})
		}
	}
	if len(candidates) == 0 {
		return nil, nil
	}

	client := newCredentialFreeLoopbackClient()
	entries := make([]MarketplaceLockLoopbackEntry, 0, len(candidates))
	for _, c := range candidates {
		packageID := c.id
		if packageID == "" {
			packageID = c.item.Package
		}
		redactedURL := contracts.RedactSourceURLForDiagnostic(c.item.MarketplaceSourceURL)
		entry := MarketplaceLockLoopbackEntry{
			PackageID: packageID,
			Kind:      c.kind,
			Version:   c.item.Version,
			SourceURL: redactedURL,
		}
		reachable, probeErr := probeLoopbackURL(client, c.item.MarketplaceSourceURL)
		entry.Reachable = reachable
		if reachable {
			entry.Classification = LoopbackClassificationReachable
			entry.Detail = fmt.Sprintf("Loopback marketplace source %s is reachable.", redactedURL)
			entries = append(entries, entry)
			continue
		}
		classification, cachePath, detail := classifyCachedArchive(cacheRoot, c.item, redactedURL, probeErr)
		entry.Classification = classification
		entry.CachePath = cachePath
		entry.Detail = detail
		entries = append(entries, entry)
	}
	return entries, nil
}

func isLoopbackSourceURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
	if host == "" {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// newCredentialFreeLoopbackClient builds an isolated HTTP client with no proxy
// env resolution, no cookie jar, no keep-alives, and no redirect following.
func newCredentialFreeLoopbackClient() *http.Client {
	transport := &http.Transport{
		Proxy:             nil,
		DisableKeepAlives: true,
		DialContext: (&net.Dialer{
			Timeout:   loopbackProbeTimeout,
			KeepAlive: -1,
		}).DialContext,
		TLSHandshakeTimeout: loopbackProbeTimeout,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   loopbackProbeTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func probeLoopbackURL(client *http.Client, rawURL string) (bool, error) {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false, err
	}
	// Strip any embedded userinfo, query, or fragment before sending even to loopback.
	clean := &url.URL{
		Scheme: strings.ToLower(parsed.Scheme),
		Host:   parsed.Host,
		Path:   parsed.Path,
	}
	if clean.Path == "" {
		clean.Path = "/"
	}
	ctx, cancel := context.WithTimeout(context.Background(), loopbackProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, clean.String(), nil)
	if err != nil {
		return false, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return false, err
	}
	_ = resp.Body.Close()
	return true, nil
}

func classifyCachedArchive(cacheRoot string, item marketplace.Item, redactedURL string, probeErr error) (classification, cachePath, detail string) {
	expectedSHA := strings.ToLower(strings.TrimSpace(item.ArtifactSHA256))
	if !isValidSHA256Hex(expectedSHA) {
		return LoopbackClassificationMissingArchive, "", fmt.Sprintf("Loopback source %s is unreachable (%v) and lock entry has no valid artifactSha256.", redactedURL, probeErr)
	}
	if strings.TrimSpace(cacheRoot) == "" {
		return LoopbackClassificationMissingArchive, "", fmt.Sprintf("Loopback source %s is unreachable (%v) and no runtime cache root is configured.", redactedURL, probeErr)
	}
	cachePath = filepath.Join(cacheRoot, "marketplace", "packages", expectedSHA+".tgz")
	info, statErr := os.Stat(cachePath)
	if os.IsNotExist(statErr) {
		return LoopbackClassificationMissingArchive, cachePath, fmt.Sprintf("Loopback source %s is unreachable and cached archive %s is missing.", redactedURL, cachePath)
	}
	if statErr != nil {
		return LoopbackClassificationIntegrityMismatch, cachePath, fmt.Sprintf("Loopback source %s is unreachable and cached archive %s could not be read: %v.", redactedURL, cachePath, statErr)
	}
	if !info.Mode().IsRegular() {
		return LoopbackClassificationIntegrityMismatch, cachePath, fmt.Sprintf("Loopback source %s is unreachable and cached archive %s is not a regular file.", redactedURL, cachePath)
	}

	integrity := strings.TrimSpace(item.Integrity)
	digests, err := hashArchive(cachePath, integrity)
	if err != nil {
		return LoopbackClassificationIntegrityMismatch, cachePath, fmt.Sprintf("Loopback source %s is unreachable and cached archive %s could not be hashed: %v.", redactedURL, cachePath, err)
	}
	if digests.sha256Hex != expectedSHA {
		return LoopbackClassificationIntegrityMismatch, cachePath, fmt.Sprintf("Loopback source %s is unreachable and cached archive %s SHA-256 mismatch (expected %s, got %s).", redactedURL, cachePath, expectedSHA, digests.sha256Hex)
	}
	if integrity != "" {
		if reason := verifySRI(integrity, digests); reason != "" {
			return LoopbackClassificationIntegrityMismatch, cachePath, fmt.Sprintf("Loopback source %s is unreachable and cached archive %s %s.", redactedURL, cachePath, reason)
		}
	}
	return LoopbackClassificationValidCachedArchive, cachePath, fmt.Sprintf("Loopback source %s is unreachable, but cached archive %s passed integrity verification.", redactedURL, cachePath)
}

type archiveDigests struct {
	sha256Hex string
	byAlg     map[string]string
}

type sriToken struct {
	algorithm string
	digest    string
}

func sriStrength(algorithm string) int {
	switch algorithm {
	case "sha1":
		return 1
	case "sha256":
		return 2
	case "sha384":
		return 3
	case "sha512":
		return 4
	default:
		return 0
	}
}

func parseSRITokens(integrity string) []sriToken {
	fields := strings.Fields(integrity)
	tokens := make([]sriToken, 0, len(fields))
	for _, field := range fields {
		sep := strings.IndexByte(field, '-')
		if sep <= 0 {
			tokens = append(tokens, sriToken{algorithm: "", digest: field})
			continue
		}
		tokens = append(tokens, sriToken{algorithm: field[:sep], digest: field[sep+1:]})
	}
	return tokens
}

// verifySRI matches services/marketplace/npm/src/registry-source.ts:verifyArchivePins:
// split on whitespace, pick the strongest supported algorithm (sha512 > sha384 > sha256),
// reject SHA-1-only or unknown-only pins (strongest < 2), and succeed if any token at
// the strongest algorithm matches the archive digest.
func verifySRI(integrity string, digests archiveDigests) string {
	tokens := parseSRITokens(integrity)
	strongest := 0
	for _, token := range tokens {
		if strength := sriStrength(token.algorithm); strength > strongest {
			strongest = strength
		}
	}
	if strongest < 2 {
		return "uses unsupported or SHA-1-only integrity format (sha256, sha384, or sha512 is required)"
	}
	for _, token := range tokens {
		if sriStrength(token.algorithm) == strongest {
			if actual, ok := digests.byAlg[token.algorithm]; ok && actual == token.digest {
				return ""
			}
		}
	}
	return "integrity mismatch"
}

func hashArchive(path, integrity string) (archiveDigests, error) {
	file, err := os.Open(path)
	if err != nil {
		return archiveDigests{}, err
	}
	defer file.Close()

	h256 := sha256.New()
	need384 := false
	need512 := false
	if integrity != "" {
		for _, token := range parseSRITokens(integrity) {
			switch token.algorithm {
			case "sha384":
				need384 = true
			case "sha512":
				need512 = true
			}
		}
	}
	writers := []io.Writer{h256}
	var h384, h512 = sha512.New384(), sha512.New()
	if need384 {
		writers = append(writers, h384)
	}
	if need512 {
		writers = append(writers, h512)
	}
	if _, err := io.Copy(io.MultiWriter(writers...), file); err != nil {
		return archiveDigests{}, err
	}
	sum256 := h256.Sum(nil)
	byAlg := map[string]string{
		"sha256": base64.StdEncoding.EncodeToString(sum256),
	}
	if need384 {
		byAlg["sha384"] = base64.StdEncoding.EncodeToString(h384.Sum(nil))
	}
	if need512 {
		byAlg["sha512"] = base64.StdEncoding.EncodeToString(h512.Sum(nil))
	}
	return archiveDigests{
		sha256Hex: hex.EncodeToString(sum256),
		byAlg:     byAlg,
	}, nil
}

func isValidSHA256Hex(value string) bool {
	if len(value) != 64 {
		return false
	}
	for _, ch := range value {
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			return false
		}
	}
	return true
}
