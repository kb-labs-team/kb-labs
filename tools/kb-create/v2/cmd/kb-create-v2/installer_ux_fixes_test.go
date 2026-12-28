package v2cli

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/shim"
)

// case: S-285.20
func TestMutuallyExclusivePlatformFlagsHintAndNoRetry(t *testing.T) {
	home := installCanaryIndex(t)
	root := filepath.Join(home, "platform")
	for _, verb := range []string{"plan", "update"} {
		t.Run(verb, func(t *testing.T) {
			args := []string{verb, "--platform-root", root, "--platform-channel", "stable", "--platform-version", "2.122.0"}
			var out, stderr bytes.Buffer
			code := clikitcommand.Execute(newRootCommand(), args, &out, &stderr)
			if code.Code() == 0 {
				t.Fatalf("%s unexpectedly succeeded", verb)
			}
			visible := out.String() + stderr.String()
			if !strings.Contains(visible, contracts.CodeInputRequired) {
				t.Fatalf("missing %s: %s", contracts.CodeInputRequired, visible)
			}
			if !strings.Contains(visible, "--platform-channel") || !strings.Contains(visible, "--platform-version") {
				t.Fatalf("hint must mention both CLI flags: %s", visible)
			}
			if strings.Contains(visible, "request JSON") {
				t.Fatalf("CLI flag error leaked internal 'request JSON' wording: %s", visible)
			}
			if strings.Contains(visible, "Retry:") {
				t.Fatalf("contradictory Retry hint echoed the invalid command: %s", visible)
			}
		})
	}
}

func sealedCatalogBytes(t *testing.T, version string, channel contracts.Channel) []byte {
	t.Helper()
	cat := testReleaseCatalog(t, version)
	cat.Channels = map[contracts.Channel]string{channel: version}
	cat.Platforms[0].Config = []catalog.ConfigRequirement{
		{ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{}}}`},
	}
	cat.Platforms[0].Host = testHostOnFreePort(t)
	for i := range cat.Platforms[0].Binaries {
		asset := cat.Platforms[0].Binaries[i].ID
		cat.Platforms[0].Binaries[i].URL = fmt.Sprintf("https://example.test/v%s-binaries/%s", version, asset)
	}
	cat.Platforms[0].Profiles = map[string]contracts.ServiceGraph{
		"default": {PlatformVersion: version, Services: []contracts.Service{{ID: "gateway", Command: "gateway", Port: freeLoopbackPort(t)}}},
	}
	sealed, err := sealTestCatalog(t, cat)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(sealed)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// case: S-285.22
func TestUpdateAutoRefreshesStaleOrInvalidSavedReleaseIndex(t *testing.T) {
	t.Run("corrupt cached index refreshes with verified checksum and seal", func(t *testing.T) {
		home := t.TempDir()
		xdg := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_DATA_HOME", xdg)
		indexPath := savedReleaseIndex(home)
		if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(indexPath, []byte("{corrupt"), 0o600); err != nil {
			t.Fatal(err)
		}
		fresh := sealedCatalogBytes(t, "2.122.0", contracts.ChannelStable)
		signature := signTestIndex(t, fresh)
		sum := fmt.Sprintf("%x", sha256.Sum256(fresh))
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v2.122.0-binaries/checksums.txt":
				_, _ = fmt.Fprintf(w, "%s  release-index.json\n", sum)
			case "/v2.122.0-binaries/release-index.json.sig":
				_, _ = w.Write(signature)
			case "/v2.122.0-binaries/release-index.json":
				_, _ = w.Write(fresh)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()
		t.Setenv("KB_CREATE_DOWNLOAD_BASE_URL", server.URL)

		resolved, failure := resolvePlan(planInput{
			Operation: "update",
			Direct:    directRequest{PlatformRoot: filepath.Join(home, "platform"), PlatformVersion: "2.122.0"},
		})
		if failure != nil {
			t.Fatalf("expected auto-refresh to succeed, got: %+v (%v)", failure, failure.Cause)
		}
		if resolved.Plan.ServiceGraph.PlatformVersion != "2.122.0" {
			t.Fatalf("resolved version = %q, want 2.122.0", resolved.Plan.ServiceGraph.PlatformVersion)
		}
		saved, err := os.ReadFile(indexPath)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(saved, fresh) {
			t.Fatal("cached release-index.json was not updated atomically")
		}
	})

	t.Run("missing version triggers refresh with HTTP 404 fallback", func(t *testing.T) {
		home := t.TempDir()
		xdg := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_DATA_HOME", xdg)
		indexPath := savedReleaseIndex(home)
		if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
			t.Fatal(err)
		}
		stale := sealedCatalogBytes(t, "2.121.0", contracts.ChannelStable)
		if err := os.WriteFile(indexPath, stale, 0o600); err != nil {
			t.Fatal(err)
		}
		fresh := sealedCatalogBytes(t, "2.122.0", contracts.ChannelStable)
		signature := signTestIndex(t, fresh)
		sum := fmt.Sprintf("%x", sha256.Sum256(fresh))
		fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v2.122.0-binaries/checksums.txt":
				_, _ = fmt.Fprintf(w, "%s  release-index.json\n", sum)
			case "/v2.122.0-binaries/release-index.json.sig":
				_, _ = w.Write(signature)
			case "/v2.122.0-binaries/release-index.json":
				_, _ = w.Write(fresh)
			default:
				http.NotFound(w, r)
			}
		}))
		defer fallback.Close()
		mirror := httptest.NewServer(http.NotFoundHandler())
		defer mirror.Close()

		prevFallback := releaseIndexFallbackBaseURL
		releaseIndexFallbackBaseURL = fallback.URL
		defer func() { releaseIndexFallbackBaseURL = prevFallback }()
		t.Setenv("KB_CREATE_DOWNLOAD_BASE_URL", mirror.URL)

		resolved, failure := resolvePlan(planInput{
			Operation: "update",
			Direct:    directRequest{PlatformRoot: filepath.Join(home, "platform"), PlatformVersion: "2.122.0"},
		})
		if failure != nil {
			t.Fatalf("expected missing-version refresh with fallback to succeed, got: %+v (%v)", failure, failure.Cause)
		}
		if resolved.Plan.ServiceGraph.PlatformVersion != "2.122.0" {
			t.Fatalf("resolved version = %q, want 2.122.0", resolved.Plan.ServiceGraph.PlatformVersion)
		}
	})

	t.Run("checksum mismatch fails closed and preserves cached file", func(t *testing.T) {
		home := t.TempDir()
		xdg := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_DATA_HOME", xdg)
		indexPath := savedReleaseIndex(home)
		if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(indexPath, []byte("{corrupt"), 0o600); err != nil {
			t.Fatal(err)
		}
		fresh := sealedCatalogBytes(t, "2.122.0", contracts.ChannelStable)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v2.122.0-binaries/checksums.txt":
				_, _ = fmt.Fprintln(w, "0000000000000000000000000000000000000000000000000000000000000000  release-index.json")
			case "/v2.122.0-binaries/release-index.json":
				_, _ = w.Write(fresh)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()
		t.Setenv("KB_CREATE_DOWNLOAD_BASE_URL", server.URL)

		_, failure := resolvePlan(planInput{
			Operation: "update",
			Direct:    directRequest{PlatformRoot: filepath.Join(home, "platform"), PlatformVersion: "2.122.0"},
		})
		if failure == nil || failure.Code != contracts.CodeReleaseIndexInvalid {
			t.Fatalf("expected %s on checksum mismatch, got: %#v", contracts.CodeReleaseIndexInvalid, failure)
		}
		if !strings.Contains(failure.Hint, "checksum mismatch") {
			t.Fatalf("hint omitted checksum mismatch detail: %q", failure.Hint)
		}
		data, err := os.ReadFile(indexPath)
		if err != nil || string(data) != "{corrupt" {
			t.Fatalf("failed refresh mutated cached index: %q (%v)", string(data), err)
		}
	})

	t.Run("explicit --index never auto-refreshes", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		explicit := filepath.Join(t.TempDir(), "explicit-bad.json")
		if err := os.WriteFile(explicit, []byte("{bad"), 0o600); err != nil {
			t.Fatal(err)
		}
		hits := 0
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits++
			http.NotFound(w, r)
		}))
		defer server.Close()
		t.Setenv("KB_CREATE_DOWNLOAD_BASE_URL", server.URL)

		_, failure := resolvePlan(planInput{
			Operation: "update",
			Index:     explicit,
			Direct:    directRequest{PlatformRoot: filepath.Join(home, "platform"), PlatformVersion: "2.122.0"},
		})
		if failure == nil || failure.Code != contracts.CodeReleaseIndexInvalid {
			t.Fatalf("expected %s, got: %#v", contracts.CodeReleaseIndexInvalid, failure)
		}
		if hits != 0 {
			t.Fatalf("explicit --index triggered %d network requests", hits)
		}
	})

	t.Run("bare update refreshes stale cached stable index via channel pointer", func(t *testing.T) {
		home := t.TempDir()
		xdg := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_DATA_HOME", xdg)
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))
		sign := func(data []byte) []byte {
			return []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, data)))
		}
		indexPath := savedReleaseIndex(home)
		if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
			t.Fatal(err)
		}
		stale := sealedCatalogBytes(t, "2.123.0", contracts.ChannelStable)
		if err := os.WriteFile(indexPath, stale, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(indexPath+".sig", sign(stale), 0o600); err != nil {
			t.Fatal(err)
		}

		platformRoot := filepath.Join(home, "platform")
		writeVersionedReceipt(t, platformRoot, contracts.InstallReceipt{
			ID: "installed-2-123-0",
			Plan: contracts.ResolvedInstallPlan{
				PlatformChannel: string(contracts.ChannelStable),
				Request: contracts.InstallRequest{
					Platform: contracts.VersionSelector{Channel: contracts.ChannelStable},
				},
			},
		})

		fresh := sealedCatalogBytes(t, "2.124.0", contracts.ChannelStable)
		signature := sign(fresh)
		sum := fmt.Sprintf("%x", sha256.Sum256(fresh))
		channelHits := 0
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/binaries-stable/channel.json":
				channelHits++
				_, _ = w.Write([]byte(`{"tag":"v2.124.0-binaries"}`))
			case "/v2.124.0-binaries/checksums.txt":
				_, _ = fmt.Fprintf(w, "%s  release-index.json\n", sum)
			case "/v2.124.0-binaries/release-index.json.sig":
				_, _ = w.Write(signature)
			case "/v2.124.0-binaries/release-index.json":
				_, _ = w.Write(fresh)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()
		t.Setenv("KB_CREATE_DOWNLOAD_BASE_URL", server.URL)

		resolved, failure := resolvePlan(planInput{
			Operation: "update",
			Direct:    directRequest{PlatformRoot: platformRoot},
		})
		if failure != nil {
			t.Fatalf("expected bare update refresh to succeed, got: %+v (%v)", failure, failure.Cause)
		}
		if channelHits != 1 {
			t.Fatalf("channel pointer hits = %d, want 1", channelHits)
		}
		if resolved.Plan.ServiceGraph.PlatformVersion != "2.124.0" {
			t.Fatalf("resolved version = %q, want 2.124.0", resolved.Plan.ServiceGraph.PlatformVersion)
		}
		saved, err := os.ReadFile(indexPath)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(saved, fresh) {
			t.Fatal("cached release-index.json was not updated from 2.123.0 to 2.124.0")
		}
	})

	t.Run("bare update with --offline uses stale cached index without network refresh", func(t *testing.T) {
		seedOfflineIndexAndCache := func(t *testing.T, version string, channel contracts.Channel) (string, string, []byte) {
			t.Helper()
			home := t.TempDir()
			xdg := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("XDG_DATA_HOME", xdg)
			indexPath := savedReleaseIndex(home)
			if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
				t.Fatal(err)
			}
			platformRoot := filepath.Join(home, "platform")
			binBytes := []byte("offline-binary-fixture-" + version)
			binSHA := fmt.Sprintf("%x", sha256.Sum256(binBytes))
			pkgBytes := []byte("offline-cli-bin-fixture-" + version)
			pkgSHA := fmt.Sprintf("%x", sha256.Sum256(pkgBytes))
			platformBytes := []byte("offline-platform-fixture-" + version)
			platformSHA := fmt.Sprintf("%x", sha256.Sum256(platformBytes))
			sdkBytes := []byte("offline-sdk-fixture-" + version)
			sdkSHA := fmt.Sprintf("%x", sha256.Sum256(sdkBytes))
			cat := testReleaseCatalog(t, version)
			cat.Channels = map[contracts.Channel]string{channel: version}
			cat.Platforms[0].SHA256 = platformSHA
			for i := range cat.SDKs {
				cat.SDKs[i].SHA256 = sdkSHA
			}
			cat.Platforms[0].Config = []catalog.ConfigRequirement{
				{ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{}}}`},
			}
			cat.Platforms[0].Host = testHostOnFreePort(t)
			for i := range cat.Platforms[0].Binaries {
				asset := cat.Platforms[0].Binaries[i].ID
				cat.Platforms[0].Binaries[i].URL = fmt.Sprintf("https://example.test/v%s-binaries/%s", version, asset)
				cat.Platforms[0].Binaries[i].SHA256 = binSHA
			}
			for i := range cat.Platforms[0].Members {
				cat.Platforms[0].Members[i].SHA256 = pkgSHA
			}
			cat.Platforms[0].Profiles = map[string]contracts.ServiceGraph{
				"default": {PlatformVersion: version, Services: []contracts.Service{{ID: "gateway", Command: "gateway", Port: freeLoopbackPort(t)}}},
			}
			sealed, err := sealTestCatalog(t, cat)
			if err != nil {
				t.Fatal(err)
			}
			stale, err := json.Marshal(sealed)
			if err != nil {
				t.Fatal(err)
			}
			writeSignedTestIndex(t, indexPath, stale)
			writeVersionedReceipt(t, platformRoot, contracts.InstallReceipt{
				ID: "installed-2-123-0",
				Plan: contracts.ResolvedInstallPlan{
					PlatformChannel: string(channel),
					Request: contracts.InstallRequest{
						Platform: contracts.VersionSelector{Channel: channel},
					},
				},
			})
			binCachePath := filepath.Join(platformRoot, "state", "cache", "binaries", binSHA)
			pkgCachePath := filepath.Join(platformRoot, "state", "cache", "packages", pkgSHA+".tgz")
			platformCachePath := filepath.Join(platformRoot, "state", "cache", "packages", platformSHA+".tgz")
			if err := os.MkdirAll(filepath.Dir(binCachePath), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Dir(pkgCachePath), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(binCachePath, binBytes, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(pkgCachePath, pkgBytes, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(platformCachePath, platformBytes, 0o600); err != nil {
				t.Fatal(err)
			}
			sdkCachePath := filepath.Join(platformRoot, "state", "cache", "packages", sdkSHA+".tgz")
			if err := os.WriteFile(sdkCachePath, sdkBytes, 0o600); err != nil {
				t.Fatal(err)
			}
			return platformRoot, indexPath, stale
		}

		for _, mode := range []string{"flag", "input", "config"} {
			t.Run(mode, func(t *testing.T) {
				platformRoot, indexPath, stale := seedOfflineIndexAndCache(t, "2.123.0", contracts.ChannelStable)
				hits := 0
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					hits++
					http.NotFound(w, r)
				}))
				defer server.Close()
				t.Setenv("KB_CREATE_DOWNLOAD_BASE_URL", server.URL)

				in := planInput{Operation: "update", Direct: directRequest{PlatformRoot: platformRoot}}
				switch mode {
				case "flag":
					in.Direct.Offline = true
				case "input":
					reqPath := filepath.Join(t.TempDir(), "request.json")
					reqJSON := fmt.Sprintf(`{"platformRoot":%q,"source":"offline"}`, platformRoot)
					if err := os.WriteFile(reqPath, []byte(reqJSON), 0o600); err != nil {
						t.Fatal(err)
					}
					in.RequestFile = reqPath
					in.Direct.PlatformRoot = ""
				case "config":
					cfgPath := filepath.Join(t.TempDir(), "config.json")
					cfgJSON := fmt.Sprintf(`{"platformRoot":%q,"source":"offline"}`, platformRoot)
					if err := os.WriteFile(cfgPath, []byte(cfgJSON), 0o600); err != nil {
						t.Fatal(err)
					}
					in.ConfigFile = cfgPath
					in.Direct.PlatformRoot = ""
				}

				resolved, failure := resolvePlan(in)
				if failure != nil {
					t.Fatalf("expected offline update (%s) to succeed, got: %+v (%v)", mode, failure, failure.Cause)
				}
				if hits != 0 {
					t.Fatalf("offline update (%s) triggered %d network requests", mode, hits)
				}
				if resolved.Plan.ServiceGraph.PlatformVersion != "2.123.0" {
					t.Fatalf("resolved version (%s) = %q, want 2.123.0", mode, resolved.Plan.ServiceGraph.PlatformVersion)
				}
				saved, err := os.ReadFile(indexPath)
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(saved, stale) {
					t.Fatalf("offline update (%s) modified cached release-index.json", mode)
				}
			})
		}
	})

	t.Run("update honors canary selector from --input and --config before refreshing", func(t *testing.T) {
		for _, mode := range []string{"input", "config"} {
			t.Run(mode, func(t *testing.T) {
				home := t.TempDir()
				xdg := t.TempDir()
				t.Setenv("HOME", home)
				t.Setenv("XDG_DATA_HOME", xdg)
				pub, priv, err := ed25519.GenerateKey(rand.Reader)
				if err != nil {
					t.Fatal(err)
				}
				t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))
				sign := func(data []byte) []byte {
					return []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, data)))
				}
				indexPath := savedReleaseIndex(home)
				if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
					t.Fatal(err)
				}
				stale := sealedCatalogBytes(t, "2.123.0", contracts.ChannelStable)
				if err := os.WriteFile(indexPath, stale, 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(indexPath+".sig", sign(stale), 0o600); err != nil {
					t.Fatal(err)
				}

				platformRoot := filepath.Join(home, "platform")
				writeVersionedReceipt(t, platformRoot, contracts.InstallReceipt{
					ID: "installed-stable",
					Plan: contracts.ResolvedInstallPlan{
						PlatformChannel: string(contracts.ChannelStable),
						Request: contracts.InstallRequest{
							Platform: contracts.VersionSelector{Channel: contracts.ChannelStable},
						},
					},
				})

				canary := sealedCatalogBytes(t, "2.124.0-canary.1", contracts.ChannelCanary)
				canarySig := sign(canary)
				canarySum := fmt.Sprintf("%x", sha256.Sum256(canary))
				canaryHits := 0
				stableHits := 0
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/binaries-stable/channel.json":
						stableHits++
						http.NotFound(w, r)
					case "/binaries-canary/channel.json":
						canaryHits++
						_, _ = w.Write([]byte(`{"tag":"v2.124.0-canary.1-binaries"}`))
					case "/v2.124.0-canary.1-binaries/checksums.txt":
						_, _ = fmt.Fprintf(w, "%s  release-index.json\n", canarySum)
					case "/v2.124.0-canary.1-binaries/release-index.json.sig":
						_, _ = w.Write(canarySig)
					case "/v2.124.0-canary.1-binaries/release-index.json":
						_, _ = w.Write(canary)
					default:
						http.NotFound(w, r)
					}
				}))
				defer server.Close()
				t.Setenv("KB_CREATE_DOWNLOAD_BASE_URL", server.URL)

				in := planInput{Operation: "update"}
				if mode == "input" {
					reqPath := filepath.Join(t.TempDir(), "request.json")
					reqJSON := fmt.Sprintf(`{"platformRoot":%q,"platform":{"channel":"canary"}}`, platformRoot)
					if err := os.WriteFile(reqPath, []byte(reqJSON), 0o600); err != nil {
						t.Fatal(err)
					}
					in.RequestFile = reqPath
				} else {
					cfgPath := filepath.Join(t.TempDir(), "config.json")
					cfgJSON := fmt.Sprintf(`{"platformRoot":%q,"platform":{"channel":"canary"}}`, platformRoot)
					if err := os.WriteFile(cfgPath, []byte(cfgJSON), 0o600); err != nil {
						t.Fatal(err)
					}
					in.ConfigFile = cfgPath
				}

				resolved, failure := resolvePlan(in)
				if failure != nil {
					t.Fatalf("expected canary refresh (%s) to succeed, got: %+v (%v)", mode, failure, failure.Cause)
				}
				if stableHits != 0 || canaryHits != 1 {
					t.Fatalf("channel hits (%s): stable=%d canary=%d, want 0/1", mode, stableHits, canaryHits)
				}
				if resolved.Plan.ServiceGraph.PlatformVersion != "2.124.0-canary.1" {
					t.Fatalf("resolved version (%s) = %q, want 2.124.0-canary.1", mode, resolved.Plan.ServiceGraph.PlatformVersion)
				}
			})
		}
	})

	t.Run("update with --input omitting platform preserves active canary channel on refresh", func(t *testing.T) {
		home := t.TempDir()
		xdg := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_DATA_HOME", xdg)
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))
		sign := func(data []byte) []byte {
			return []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, data)))
		}
		indexPath := savedReleaseIndex(home)
		if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
			t.Fatal(err)
		}
		stale := sealedCatalogBytes(t, "2.123.0-canary.1", contracts.ChannelCanary)
		if err := os.WriteFile(indexPath, stale, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(indexPath+".sig", sign(stale), 0o600); err != nil {
			t.Fatal(err)
		}

		platformRoot := filepath.Join(home, "platform")
		writeVersionedReceipt(t, platformRoot, contracts.InstallReceipt{
			ID: "installed-canary",
			Plan: contracts.ResolvedInstallPlan{
				PlatformChannel: string(contracts.ChannelCanary),
				Request: contracts.InstallRequest{
					Platform: contracts.VersionSelector{Channel: contracts.ChannelCanary},
				},
			},
		})

		canary := sealedCatalogBytes(t, "2.124.0-canary.1", contracts.ChannelCanary)
		canarySig := sign(canary)
		canarySum := fmt.Sprintf("%x", sha256.Sum256(canary))
		stableHits := 0
		canaryHits := 0
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/binaries-stable/channel.json":
				stableHits++
				http.NotFound(w, r)
			case "/binaries-canary/channel.json":
				canaryHits++
				_, _ = w.Write([]byte(`{"tag":"v2.124.0-canary.1-binaries"}`))
			case "/v2.124.0-canary.1-binaries/checksums.txt":
				_, _ = fmt.Fprintf(w, "%s  release-index.json\n", canarySum)
			case "/v2.124.0-canary.1-binaries/release-index.json.sig":
				_, _ = w.Write(canarySig)
			case "/v2.124.0-canary.1-binaries/release-index.json":
				_, _ = w.Write(canary)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()
		t.Setenv("KB_CREATE_DOWNLOAD_BASE_URL", server.URL)

		reqPath := filepath.Join(t.TempDir(), "request.json")
		reqJSON := fmt.Sprintf(`{"platformRoot":%q}`, platformRoot)
		if err := os.WriteFile(reqPath, []byte(reqJSON), 0o600); err != nil {
			t.Fatal(err)
		}

		resolved, failure := resolvePlan(planInput{
			Operation:   "update",
			RequestFile: reqPath,
		})
		if failure != nil {
			t.Fatalf("expected canary refresh to succeed, got: %+v (%v)", failure, failure.Cause)
		}
		if stableHits != 0 || canaryHits != 1 {
			t.Fatalf("channel hits: stable=%d canary=%d, want 0/1", stableHits, canaryHits)
		}
		if resolved.Plan.ServiceGraph.PlatformVersion != "2.124.0-canary.1" {
			t.Fatalf("resolved version = %q, want 2.124.0-canary.1", resolved.Plan.ServiceGraph.PlatformVersion)
		}
	})

	t.Run("bare update returns actionable hint when refresh fails", func(t *testing.T) {
		home := t.TempDir()
		xdg := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_DATA_HOME", xdg)
		indexPath := savedReleaseIndex(home)
		if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
			t.Fatal(err)
		}
		stale := sealedCatalogBytes(t, "2.123.0", contracts.ChannelStable)
		writeSignedTestIndex(t, indexPath, stale)

		platformRoot := filepath.Join(home, "platform")
		writeVersionedReceipt(t, platformRoot, contracts.InstallReceipt{
			ID: "installed-2-123-0",
			Plan: contracts.ResolvedInstallPlan{
				PlatformChannel: string(contracts.ChannelStable),
				Request: contracts.InstallRequest{
					Platform: contracts.VersionSelector{Channel: contracts.ChannelStable},
				},
			},
		})

		server := httptest.NewServer(http.NotFoundHandler())
		defer server.Close()
		t.Setenv("KB_CREATE_DOWNLOAD_BASE_URL", server.URL)

		_, failure := resolvePlan(planInput{
			Operation: "update",
			Direct:    directRequest{PlatformRoot: platformRoot},
		})
		if failure == nil {
			t.Fatal("expected refresh failure")
		}
		if !strings.Contains(failure.Hint, "--offline") || !strings.Contains(failure.Hint, "--index") {
			t.Fatalf("expected actionable retry hint mentioning --offline and --index, got %q", failure.Hint)
		}
	})
}

// case: S-285.23
func TestUpdateDropsStaleLoopbackMarketplaceURL(t *testing.T) {
	home := installCanaryIndex(t)
	index := savedReleaseIndex(home)
	t.Setenv("XDG_DATA_HOME", t.TempDir())

	const loopbackURL = "http://127.0.0.1:4873"
	const publicRegistry = "https://registry.npmjs.org"

	writeActive := func(t *testing.T, channel contracts.Channel) string {
		t.Helper()
		root := filepath.Join(t.TempDir(), "platform")
		active := contracts.ResolvedInstallPlan{
			PlatformChannel:   string(channel),
			Registry:          loopbackURL,
			MarketplaceNpmURL: loopbackURL,
			Request: contracts.InstallRequest{
				Platform: contracts.VersionSelector{Channel: channel},
				MarketplaceSources: &contracts.MarketplaceSources{
					NpmURL: loopbackURL,
				},
			},
		}
		writeVersionedReceipt(t, root, contracts.InstallReceipt{ID: "loopback-before-update", Plan: active})
		return root
	}

	t.Run("explicit non-loopback --registry drops stale loopback npmUrl", func(t *testing.T) {
		root := writeActive(t, contracts.ChannelCanary)
		resolved, failure := resolvePlan(planInput{
			Operation: "update",
			Index:     index,
			Direct:    directRequest{PlatformRoot: root, PlatformVersion: "2.121.0-canary.cec6dacc6", Registry: publicRegistry},
		})
		if failure != nil {
			t.Fatalf("resolve update: %+v (%v)", failure, failure.Cause)
		}
		if resolved.Plan.MarketplaceNpmURL != publicRegistry {
			t.Fatalf("MarketplaceNpmURL = %q, want %q", resolved.Plan.MarketplaceNpmURL, publicRegistry)
		}
		if resolved.Plan.Request.MarketplaceSources != nil && resolved.Plan.Request.MarketplaceSources.NpmURL != "" {
			t.Fatalf("stale loopback npmUrl persisted: %+v", resolved.Plan.Request.MarketplaceSources)
		}
	})

	t.Run("switching to stable drops stale loopback npmUrl and registry", func(t *testing.T) {
		stableIndex := filepath.Join(t.TempDir(), "stable.json")
		writeSignedTestIndex(t, stableIndex, sealedCatalogBytes(t, "2.122.0", contracts.ChannelStable))
		root := writeActive(t, contracts.ChannelCanary)
		resolved, failure := resolvePlan(planInput{
			Operation: "update",
			Index:     stableIndex,
			Direct:    directRequest{PlatformRoot: root, PlatformChannel: "stable"},
		})
		if failure != nil {
			t.Fatalf("resolve update: %+v (%v)", failure, failure.Cause)
		}
		if isLoopbackURL(resolved.Plan.MarketplaceNpmURL) || isLoopbackURL(resolved.Plan.Registry) {
			t.Fatalf("stale loopback URL persisted: registry=%q marketplaceNpm=%q", resolved.Plan.Registry, resolved.Plan.MarketplaceNpmURL)
		}
		if resolved.Plan.Request.MarketplaceSources != nil && isLoopbackURL(resolved.Plan.Request.MarketplaceSources.NpmURL) {
			t.Fatalf("stale loopback MarketplaceSources persisted: %+v", resolved.Plan.Request.MarketplaceSources)
		}
	})

	t.Run("staying on canary without non-loopback --registry keeps recorded URL", func(t *testing.T) {
		root := writeActive(t, contracts.ChannelCanary)
		resolved, failure := resolvePlan(planInput{
			Operation: "update",
			Index:     index,
			Direct:    directRequest{PlatformRoot: root, PlatformVersion: "2.121.0-canary.cec6dacc6"},
		})
		if failure != nil {
			t.Fatalf("resolve update: %+v (%v)", failure, failure.Cause)
		}
		if resolved.Plan.MarketplaceNpmURL != loopbackURL {
			t.Fatalf("MarketplaceNpmURL = %q, want preserved %q", resolved.Plan.MarketplaceNpmURL, loopbackURL)
		}
	})
}

// case: PC-003.2, S-025.12
func TestDoctorMissingReceiptOmitsRawOSErrorAndShimFallbackResolvesOwner(t *testing.T) {
	t.Run("doctor missing receipt hides raw open error", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		args := []string{"doctor", "--platform-root", filepath.Join(t.TempDir(), "absent-root"), "--json"}
		if code := clikitcommand.Execute(newRootCommand(), args, &stdout, &stderr); code.Code() != 1 {
			t.Fatalf("exit = %d, want 1", code.Code())
		}
		visible := stdout.String() + stderr.String()
		if !strings.Contains(visible, contracts.CodeReceiptUnavailable) {
			t.Fatalf("missing %s: %s", contracts.CodeReceiptUnavailable, visible)
		}
		if strings.Contains(visible, "no such file or directory") || strings.Contains(visible, "receipt.json:") {
			t.Fatalf("raw OS receipt error leaked: %s", visible)
		}
	})

	t.Run("empty gateway index falls back to validated shim owner", func(t *testing.T) {
		isolateLauncherEnv(t)
		root := filepath.Join(t.TempDir(), "owned-platform")
		writeVersionedReceipt(t, root, contracts.InstallReceipt{
			ID: "shim-owner-receipt",
			Plan: contracts.ResolvedInstallPlan{
				ServiceGraph: contracts.ServiceGraph{PlatformVersion: "2.122.0"},
			},
		})
		layoutRoot, err := activePlatformRoot(root)
		if err != nil {
			t.Fatal(err)
		}
		binDir := t.TempDir()
		launcher := filepath.Join(binDir, "kb-create")
		if err := os.WriteFile(launcher, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		cliEntry := filepath.Join(layoutRoot, "node_modules", "@kb-labs", "cli-bin", "dist", "bin.js")
		if err := os.MkdirAll(filepath.Dir(cliEntry), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(cliEntry, []byte(""), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := shim.Ensure(launcher, layoutRoot); err != nil {
			t.Fatal(err)
		}
		got, failure := resolvePlatformRoot("", launcher)
		if failure != nil {
			t.Fatalf("unexpected failure: %v", failure)
		}
		wantCanonical, err := filepath.EvalSymlinks(root)
		if err != nil {
			wantCanonical = root
		}
		gotCanonical, err := filepath.EvalSymlinks(got)
		if err != nil {
			gotCanonical = got
		}
		if gotCanonical != wantCanonical {
			t.Fatalf("got %q, want shim owner %q", got, root)
		}
	})
}
