package artifacts

import (
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/kb-labs/create/v2/contracts"
)

const (
	BinarySourceEnv            = "KB_CREATE_DOWNLOAD_BASE_URL"
	DefaultGitHubBinaryBaseURL = "https://github.com/kb-labs-team/kb-labs/releases/download"
)

type httpStatusError struct {
	StatusCode int
}

func (e *httpStatusError) Error() string {
	return fmt.Sprintf("HTTP status %d", e.StatusCode)
}

// IsNotFoundError reports whether err was caused by an HTTP 404 response.
func IsNotFoundError(err error) bool {
	var status *httpStatusError
	return errors.As(err, &status) && status.StatusCode == http.StatusNotFound
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// BinaryFallbackURL returns the GitHub Releases (or caller-provided fallback)
// URL for a versioned binary release asset when target points at a different
// non-loopback host. Loopback targets only fall back when fallbackBaseURL is
// explicitly supplied, keeping offline tests isolated from the public network.
func BinaryFallbackURL(target, fallbackBaseURL string) (string, bool) {
	parsed, err := url.Parse(strings.TrimSpace(target))
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", false
	}
	host := parsed.Hostname()
	if strings.EqualFold(host, "github.com") || strings.EqualFold(host, "www.github.com") {
		return "", false
	}
	base := strings.TrimRight(strings.TrimSpace(fallbackBaseURL), "/")
	if base == "" {
		if isLoopbackHost(host) {
			return "", false
		}
		base = DefaultGitHubBinaryBaseURL
	}
	parts := strings.Split(strings.Trim(parsed.Path, "/"), "/")
	if len(parts) < 2 {
		return "", false
	}
	tag, asset := parts[len(parts)-2], parts[len(parts)-1]
	if tag == "" || asset == "" {
		return "", false
	}
	if !strings.HasSuffix(tag, "-binaries") && !strings.HasPrefix(tag, "binaries-") {
		return "", false
	}
	fallbackURL := base + "/" + url.PathEscape(tag) + "/" + url.PathEscape(asset)
	if fallbackURL == target {
		return "", false
	}
	return fallbackURL, true
}

// NormalizeSourceURL rejects credentials and versioned binary tag suffixes
// before a source can be persisted.
func NormalizeSourceURL(source string) (string, error) {
	if source == "" {
		return "", nil
	}
	u, err := url.Parse(source)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("source must be an absolute HTTP(S) base URL without credentials, query or fragment")
	}
	trimmed := strings.TrimRight(u.Path, "/")
	if trimmed != "" {
		parts := strings.Split(strings.TrimPrefix(trimmed, "/"), "/")
		last := parts[len(parts)-1]
		if strings.HasSuffix(last, "-binaries") || strings.HasPrefix(last, "binaries-") {
			return "", fmt.Errorf("source must be a base URL without the versioned tag segment %q (for example, %s://%s)", last, u.Scheme, u.Host)
		}
	}
	return strings.TrimRight(u.String(), "/"), nil
}

// downloadFailure renders a single source-aware diagnostic for every artifact.
func downloadFailure(item contracts.Artifact, target string, cause error) error {
	sourceHint := "the release index tarball URL"
	if item.ResolvedFrom == "registry" {
		sourceHint = "--registry or npm_config_registry"
	} else if item.ResolvedFrom == "candidate-registry" {
		sourceHint = "the candidate package registry"
	}
	if item.IsBinary() {
		sourceHint = "--binary-source or " + BinarySourceEnv
	}
	return contracts.NewDiag(contracts.CodeApplyFailed, fmt.Sprintf("download artifact %s from %s (%s) failed: %s", item.ID, sourceHint, target, cause.Error()), "Check "+sourceHint+" and retry the invocation.", cause)
}

// FetchBinaryWithFallback downloads a binary release artifact from target and,
// on HTTP 404 from a non-GitHub mirror, automatically retries against GitHub
// Releases (or fallbackBaseURL when provided). Callers remain responsible for
// strict SHA-256 verification of the returned bytes.
func FetchBinaryWithFallback(client *http.Client, item contracts.Artifact, target, fallbackBaseURL string) ([]byte, string, error) {
	data, err := fetchArtifact(client, item, target)
	if err == nil {
		return data, target, nil
	}
	if IsNotFoundError(err) {
		if fallbackURL, ok := BinaryFallbackURL(target, fallbackBaseURL); ok {
			fallbackData, fallbackErr := fetchArtifact(client, item, fallbackURL)
			if fallbackErr == nil {
				return fallbackData, fallbackURL, nil
			}
			return nil, fallbackURL, fallbackErr
		}
	}
	return nil, target, err
}

// FetchURLWithFallback downloads a release-index metadata asset (channel.json,
// checksums.txt, or release-index.json) with HTTP 404 fallback to GitHub
// Releases (or fallbackBaseURL when provided).
func FetchURLWithFallback(client *http.Client, target, fallbackBaseURL string) ([]byte, string, error) {
	return FetchBinaryWithFallback(client, contracts.Artifact{ID: "release-index", Kind: "binary"}, target, fallbackBaseURL)
}

// fetchArtifact is the single network download and diagnostic boundary for sealed artifacts.
func fetchArtifact(client *http.Client, item contracts.Artifact, target string) ([]byte, error) {
	if client == nil {
		client = http.DefaultClient
	}
	var response *http.Response
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		response, err = client.Get(target)
		if err == nil {
			break
		}
		var networkError net.Error
		if !errors.As(err, &networkError) || !networkError.Timeout() || attempt == 2 {
			return nil, downloadFailure(item, target, err)
		}
		time.Sleep(time.Duration(1<<attempt) * 100 * time.Millisecond)
	}
	data, readErr := io.ReadAll(response.Body)
	closeErr := response.Body.Close()
	if readErr != nil || closeErr != nil {
		return nil, downloadFailure(item, target, errors.Join(readErr, closeErr))
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, downloadFailure(item, target, &httpStatusError{StatusCode: response.StatusCode})
	}
	return data, nil
}
