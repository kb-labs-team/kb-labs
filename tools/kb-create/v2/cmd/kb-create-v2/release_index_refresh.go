package v2cli

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

var (
	releaseIndexHTTPClient      = &http.Client{Timeout: 15 * time.Second}
	releaseIndexFallbackBaseURL string
)

func catalogHasPlatformSelector(source catalog.Catalog, selector contracts.VersionSelector) bool {
	if selector.Version != "" {
		for _, bundle := range source.Platforms {
			if bundle.Version == selector.Version {
				return true
			}
		}
		return false
	}
	channel := selector.Channel
	if channel == "" {
		channel = contracts.ChannelStable
	}
	version, ok := source.Channels[channel]
	if !ok || version == "" {
		return false
	}
	for _, bundle := range source.Platforms {
		if bundle.Version == version {
			return true
		}
	}
	return false
}

func parseChecksumEntry(checksums []byte, filename string) (string, bool) {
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
		if name != filename || len(sum) != sha256.Size*2 {
			continue
		}
		if _, err := hex.DecodeString(sum); err != nil {
			continue
		}
		return sum, true
	}
	return "", false
}

func releaseTagBaseURL(resolvedFileURL string) (string, bool) {
	parsed, err := url.Parse(strings.TrimSpace(resolvedFileURL))
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", false
	}
	idx := strings.LastIndex(parsed.Path, "/")
	if idx <= 0 {
		return "", false
	}
	parsed.Path = parsed.Path[:idx]
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return strings.TrimRight(parsed.String(), "/"), true
}

func refreshSavedReleaseIndex(indexPath, binarySource string, selector contracts.VersionSelector, fallbackBaseURL string) (catalog.Catalog, error) {
	base := strings.TrimRight(strings.TrimSpace(binarySource), "/")
	if base == "" {
		return catalog.Catalog{}, fmt.Errorf("no remote release index source configured")
	}
	client := releaseIndexHTTPClient
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}

	var tag string
	var tagBase string
	if version := strings.TrimSpace(selector.Version); version != "" {
		tag = "v" + strings.TrimPrefix(version, "v") + "-binaries"
		tagBase = base + "/" + url.PathEscape(tag)
	} else {
		channel := selector.Channel
		if channel == "" {
			channel = contracts.ChannelStable
		}
		channelURL := base + "/binaries-" + url.PathEscape(string(channel)) + "/channel.json"
		channelBytes, resolvedChannelURL, err := artifacts.FetchURLWithFallback(client, channelURL, fallbackBaseURL)
		if err != nil {
			return catalog.Catalog{}, fmt.Errorf("resolve %s channel pointer: %w", channel, err)
		}
		var pointer struct {
			Tag string `json:"tag"`
		}
		if err := json.Unmarshal(channelBytes, &pointer); err != nil {
			return catalog.Catalog{}, fmt.Errorf("parse %s channel pointer: %w", channel, err)
		}
		tag = strings.TrimSpace(pointer.Tag)
		if tag == "" || !strings.HasSuffix(tag, "-binaries") {
			return catalog.Catalog{}, fmt.Errorf("invalid %s channel tag %q", channel, tag)
		}
		// Keep fetching checksums and release-index from whichever origin served the pointer.
		pointerParent := resolvedChannelURL
		if idx := strings.LastIndex(pointerParent, "/binaries-"); idx > 0 {
			pointerParent = pointerParent[:idx]
		}
		tagBase = strings.TrimRight(pointerParent, "/") + "/" + url.PathEscape(tag)
	}

	checksumsBytes, resolvedChecksumsURL, err := artifacts.FetchURLWithFallback(client, tagBase+"/checksums.txt", fallbackBaseURL)
	if err != nil {
		return catalog.Catalog{}, fmt.Errorf("fetch checksums for %s: %w", tag, err)
	}
	expectedSum, ok := parseChecksumEntry(checksumsBytes, "release-index.json")
	if !ok {
		return catalog.Catalog{}, fmt.Errorf("checksum for release-index.json not found in %s/checksums.txt", tag)
	}
	winningTagBase := tagBase
	if resolvedBase, ok := releaseTagBaseURL(resolvedChecksumsURL); ok {
		winningTagBase = resolvedBase
	}
	indexBytes, _, err := artifacts.FetchURLWithFallback(client, winningTagBase+"/release-index.json", fallbackBaseURL)
	if err != nil {
		return catalog.Catalog{}, fmt.Errorf("fetch release-index.json for %s: %w", tag, err)
	}
	actualSum := fmt.Sprintf("%x", sha256.Sum256(indexBytes))
	if actualSum != expectedSum {
		return catalog.Catalog{}, fmt.Errorf("release-index.json checksum mismatch for %s: expected %s, got %s", tag, expectedSum, actualSum)
	}
	signature, _, err := artifacts.FetchURLWithFallback(client, winningTagBase+"/release-index.json.sig", fallbackBaseURL)
	if err != nil {
		return catalog.Catalog{}, fmt.Errorf("fetch release-index.json signature: %w", err)
	}
	if err := catalog.VerifyIndexSignature(indexBytes, signature); err != nil {
		return catalog.Catalog{}, err
	}
	decoded, err := catalog.Decode(indexBytes)
	if err != nil {
		return catalog.Catalog{}, fmt.Errorf("verify refreshed release-index.json for %s: %w", tag, err)
	}
	sigPath := indexPath + ".sig"
	prevSig, prevSigErr := os.ReadFile(sigPath)
	hadPrevSig := prevSigErr == nil
	if err := writeFileAtomically(sigPath, signature, 0o600); err != nil {
		return catalog.Catalog{}, fmt.Errorf("save release index signature: %w", err)
	}
	if err := writeFileAtomically(indexPath, indexBytes, 0o600); err != nil {
		if hadPrevSig {
			_ = writeFileAtomically(sigPath, prevSig, 0o600)
		} else {
			_ = os.Remove(sigPath)
		}
		return catalog.Catalog{}, fmt.Errorf("save refreshed release-index.json: %w", err)
	}
	return decoded, nil
}

func writeFileAtomically(target string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".release-index-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = os.Remove(tmpPath)
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		cleanup()
		return err
	}
	return nil
}
