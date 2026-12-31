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
	"runtime"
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

func refreshSavedReleaseIndexV3(indexPath, binarySource string, selector contracts.VersionSelector, fallbackBaseURL, installRoot string) (catalog.VerifiedV3Chain, bool, error) {
	base := strings.TrimRight(strings.TrimSpace(binarySource), "/")
	if base == "" {
		return catalog.VerifiedV3Chain{}, false, fmt.Errorf("no remote release index source configured")
	}
	channel := selector.Channel
	if channel == "" {
		channel = contracts.ChannelStable
	}
	if strings.TrimSpace(selector.Version) != "" {
		// Exact version selector has no channel pointer URL; caller may fall back
		// to frozen v2 ONLY when no compile-time key is pinned.
		return catalog.VerifiedV3Chain{}, false, fmt.Errorf("v3 channel pointer requires a channel selector, got version %q", selector.Version)
	}
	client := releaseIndexHTTPClient
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}

	channelURL := base + "/binaries-" + url.PathEscape(string(channel)) + "/channel.v3.json"
	pointerBytes, resolvedPointerURL, err := artifacts.FetchURLWithFallback(client, channelURL, fallbackBaseURL)
	if err != nil {
		return catalog.VerifiedV3Chain{}, false, fmt.Errorf("resolve %s v3 channel pointer: %w", channel, err)
	}
	// Pre-verify channel.v3.json signature before trusting tag URL derived from it.
	pointer, err := catalog.ParseAndVerifyChannelPointerV3(pointerBytes, nil)
	if err != nil {
		return catalog.VerifiedV3Chain{}, true, fmt.Errorf("verify %s channel.v3.json: %w", channel, err)
	}
	if pointer.Channel != string(channel) {
		return catalog.VerifiedV3Chain{}, true, fmt.Errorf("channel.v3.json channel mismatch: expected %q, got %q", channel, pointer.Channel)
	}
	if !strings.HasSuffix(strings.TrimSpace(pointer.Tag), "-binaries") {
		return catalog.VerifiedV3Chain{}, true, fmt.Errorf("invalid %s v3 channel tag %q", channel, pointer.Tag)
	}
	pointerParent := resolvedPointerURL
	if idx := strings.LastIndex(pointerParent, "/binaries-"); idx > 0 {
		pointerParent = pointerParent[:idx]
	}
	pointerBase := strings.TrimRight(pointerParent, "/") + "/binaries-" + url.PathEscape(string(channel))
	tagBase := strings.TrimRight(pointerParent, "/") + "/" + url.PathEscape(pointer.Tag)

	// Prefer launcher-bootstrap.json + .sig published alongside channel.v3.json in
	// binaries-<channel>/ so forward-only rollback (sequence > original tag sequence)
	// verifies cleanly without mutating the immutable <tag>/ release assets.
	bootstrapFromPointer := false
	bootstrapBytes, resolvedBootstrapURL, err := artifacts.FetchURLWithFallback(client, pointerBase+"/launcher-bootstrap.json", fallbackBaseURL)
	var bootstrapSig []byte
	winningTagBase := tagBase
	if err == nil {
		pointerSigBase := pointerBase
		if idx := strings.LastIndex(resolvedBootstrapURL, "/launcher-bootstrap.json"); idx > 0 {
			pointerSigBase = strings.TrimRight(resolvedBootstrapURL[:idx], "/")
		}
		if sig, _, sigErr := artifacts.FetchURLWithFallback(client, pointerSigBase+"/launcher-bootstrap.json.sig", fallbackBaseURL); sigErr == nil {
			bootstrapSig = sig
			bootstrapFromPointer = true
		} else {
			return catalog.VerifiedV3Chain{}, true, fmt.Errorf("fetch pointer launcher-bootstrap.json.sig for %s: %w", channel, sigErr)
		}
	} else {
		bootstrapBytes, resolvedBootstrapURL, err = artifacts.FetchURLWithFallback(client, tagBase+"/launcher-bootstrap.json", fallbackBaseURL)
		if err != nil {
			return catalog.VerifiedV3Chain{}, true, fmt.Errorf("fetch launcher-bootstrap.json for %s: %w", pointer.Tag, err)
		}
		if resolvedBase, ok := releaseTagBaseURL(resolvedBootstrapURL); ok {
			winningTagBase = resolvedBase
		}
		bootstrapSig, _, err = artifacts.FetchURLWithFallback(client, winningTagBase+"/launcher-bootstrap.json.sig", fallbackBaseURL)
		if err != nil {
			return catalog.VerifiedV3Chain{}, true, fmt.Errorf("fetch launcher-bootstrap.json.sig for %s: %w", pointer.Tag, err)
		}
	}
	checksumsBytes, _, err := artifacts.FetchURLWithFallback(client, winningTagBase+"/checksums.txt", fallbackBaseURL)
	if err != nil {
		return catalog.VerifiedV3Chain{}, true, fmt.Errorf("fetch checksums.txt for %s: %w", pointer.Tag, err)
	}
	indexBytes, _, err := artifacts.FetchURLWithFallback(client, winningTagBase+"/release-index.v3.json", fallbackBaseURL)
	if err != nil {
		return catalog.VerifiedV3Chain{}, true, fmt.Errorf("fetch release-index.v3.json for %s: %w", pointer.Tag, err)
	}
	indexSig, _, err := artifacts.FetchURLWithFallback(client, winningTagBase+"/release-index.v3.json.sig", fallbackBaseURL)
	if err != nil {
		return catalog.VerifiedV3Chain{}, true, fmt.Errorf("fetch release-index.v3.json.sig for %s: %w", pointer.Tag, err)
	}

	var ledger catalog.SequenceLedger
	if strings.TrimSpace(installRoot) != "" {
		ledger, err = catalog.LoadSequenceLedger(contracts.ChannelSequencesPath(installRoot))
		if err != nil {
			return catalog.VerifiedV3Chain{}, true, err
		}
	} else {
		if catalog.IsPinnedReleaseIndexKey() {
			return catalog.VerifiedV3Chain{}, true, fmt.Errorf("pinned release-index key requires a resolved installRoot for persistent %s", filepath.Join("state", "channel-sequences.json"))
		}
		ledger = catalog.SequenceLedger{Schema: catalog.SequenceLedgerSchema}
	}

	verified, err := catalog.VerifyV3Chain(catalog.V3ChainInput{
		ChannelPointerBytes:   pointerBytes,
		BootstrapBytes:        bootstrapBytes,
		BootstrapSignature:    bootstrapSig,
		ReleaseIndexBytes:     indexBytes,
		ReleaseIndexSignature: indexSig,
		ChecksumsBytes:        checksumsBytes,
		BootstrapFromPointer:  bootstrapFromPointer,
		OS:                    runtime.GOOS,
		Arch:                  runtime.GOARCH,
		Ledger:                &ledger,
	})
	if err != nil {
		return catalog.VerifiedV3Chain{}, true, err
	}

	if strings.TrimSpace(installRoot) != "" {
		// Record channel sequence and platform digest only; acceptedLaunchers is
		// committed ONLY after actual launcher binary bytes pass size + sha256 verification.
		if _, err := catalog.RecordSequenceLedger(installRoot, verified.Pointer.Channel, verified.Entry, "", ""); err != nil {
			return catalog.VerifiedV3Chain{}, true, err
		}
	}

	sigPath := indexPath + ".sig"
	prevSig, prevSigErr := os.ReadFile(sigPath)
	hadPrevSig := prevSigErr == nil
	if err := writeFileAtomically(sigPath, indexSig, 0o600); err != nil {
		return catalog.VerifiedV3Chain{}, true, fmt.Errorf("save release index signature: %w", err)
	}
	if err := writeFileAtomically(indexPath, indexBytes, 0o600); err != nil {
		if hadPrevSig {
			_ = writeFileAtomically(sigPath, prevSig, 0o600)
		} else {
			_ = os.Remove(sigPath)
		}
		return catalog.VerifiedV3Chain{}, true, fmt.Errorf("save refreshed release-index.v3.json: %w", err)
	}
	return verified, true, nil
}

func loadReleaseIndexWithV3Cache(path string, explicit bool) (catalog.Catalog, error) {
	if explicit {
		return catalog.LoadReleaseIndex(path, true)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return catalog.LoadReleaseIndex(path, false)
	}
	if catalog.HasTrustedReleaseIndexKey() {
		sig, sigErr := os.ReadFile(path + ".sig")
		if sigErr != nil {
			return catalog.Catalog{}, fmt.Errorf("read release index signature: %w", sigErr)
		}
		// Verify detached Ed25519 signature over raw bytes strictly BEFORE parsing JSON.
		if err := catalog.VerifyDetachedSignature(data, sig); err != nil {
			return catalog.Catalog{}, err
		}
		var head struct {
			Schema string `json:"schema"`
		}
		if err := json.Unmarshal(data, &head); err == nil && head.Schema == catalog.SchemaV3 {
			return catalog.DecodeV3(data)
		}
		return catalog.Decode(data)
	}
	return catalog.LoadReleaseIndex(path, false)
}

func refreshSavedReleaseIndex(indexPath, binarySource string, selector contracts.VersionSelector, fallbackBaseURL string) (catalog.Catalog, error) {
	source, _, err := refreshSavedReleaseIndexForRoot(indexPath, binarySource, selector, fallbackBaseURL, "")
	return source, err
}

func refreshSavedReleaseIndexForRoot(indexPath, binarySource string, selector contracts.VersionSelector, fallbackBaseURL, installRoot string) (catalog.Catalog, *catalog.VerifiedV3Chain, error) {
	if strings.TrimSpace(selector.Version) == "" || catalog.IsPinnedReleaseIndexKey() {
		if verified, v3Present, err := refreshSavedReleaseIndexV3(indexPath, binarySource, selector, fallbackBaseURL, installRoot); err == nil {
			v := verified
			return verified.Catalog, &v, nil
		} else if catalog.IsPinnedReleaseIndexKey() || v3Present {
			return catalog.Catalog{}, nil, err
		}
	}
	base := strings.TrimRight(strings.TrimSpace(binarySource), "/")
	if base == "" {
		return catalog.Catalog{}, nil, fmt.Errorf("no remote release index source configured")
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
			return catalog.Catalog{}, nil, fmt.Errorf("resolve %s channel pointer: %w", channel, err)
		}
		var pointer struct {
			Tag string `json:"tag"`
		}
		if err := json.Unmarshal(channelBytes, &pointer); err != nil {
			return catalog.Catalog{}, nil, fmt.Errorf("parse %s channel pointer: %w", channel, err)
		}
		tag = strings.TrimSpace(pointer.Tag)
		if tag == "" || !strings.HasSuffix(tag, "-binaries") {
			return catalog.Catalog{}, nil, fmt.Errorf("invalid %s channel tag %q", channel, tag)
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
		return catalog.Catalog{}, nil, fmt.Errorf("fetch checksums for %s: %w", tag, err)
	}
	expectedSum, ok := parseChecksumEntry(checksumsBytes, "release-index.json")
	if !ok {
		return catalog.Catalog{}, nil, fmt.Errorf("checksum for release-index.json not found in %s/checksums.txt", tag)
	}
	winningTagBase := tagBase
	if resolvedBase, ok := releaseTagBaseURL(resolvedChecksumsURL); ok {
		winningTagBase = resolvedBase
	}
	indexBytes, _, err := artifacts.FetchURLWithFallback(client, winningTagBase+"/release-index.json", fallbackBaseURL)
	if err != nil {
		return catalog.Catalog{}, nil, fmt.Errorf("fetch release-index.json for %s: %w", tag, err)
	}
	actualSum := fmt.Sprintf("%x", sha256.Sum256(indexBytes))
	if actualSum != expectedSum {
		return catalog.Catalog{}, nil, fmt.Errorf("release-index.json checksum mismatch for %s: expected %s, got %s", tag, expectedSum, actualSum)
	}
	signature, _, err := artifacts.FetchURLWithFallback(client, winningTagBase+"/release-index.json.sig", fallbackBaseURL)
	if err != nil {
		return catalog.Catalog{}, nil, fmt.Errorf("fetch release-index.json signature: %w", err)
	}
	if err := catalog.VerifyIndexSignature(indexBytes, signature); err != nil {
		return catalog.Catalog{}, nil, err
	}
	decoded, err := catalog.Decode(indexBytes)
	if err != nil {
		return catalog.Catalog{}, nil, fmt.Errorf("verify refreshed release-index.json for %s: %w", tag, err)
	}
	sigPath := indexPath + ".sig"
	prevSig, prevSigErr := os.ReadFile(sigPath)
	hadPrevSig := prevSigErr == nil
	if err := writeFileAtomically(sigPath, signature, 0o600); err != nil {
		return catalog.Catalog{}, nil, fmt.Errorf("save release index signature: %w", err)
	}
	if err := writeFileAtomically(indexPath, indexBytes, 0o600); err != nil {
		if hadPrevSig {
			_ = writeFileAtomically(sigPath, prevSig, 0o600)
		} else {
			_ = os.Remove(sigPath)
		}
		return catalog.Catalog{}, nil, fmt.Errorf("save refreshed release-index.json: %w", err)
	}
	return decoded, nil, nil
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
	if err := tmp.Sync(); err != nil {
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
	return syncReleaseIndexDir(dir)
}

func syncReleaseIndexDir(dir string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}
