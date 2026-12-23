//go:build !windows

package security_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/kb-journey/internal/diag"
	"github.com/kb-labs/kb-journey/internal/primitives"
	"github.com/kb-labs/kb-journey/internal/primitives/netproxy"
)

var (
	kbErrorCodeRe = regexp.MustCompile(`^KB_[A-Z0-9_]+$`)
	loopbackV4Re  = regexp.MustCompile(`^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$`)
)

func workspaceRepoRoot(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	// suites/security -> suites -> kb-journey -> tools -> repoRoot
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", ".."))
}

func buildRealKBCreate(t *testing.T, repoRoot string) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "kb-create")
	cmd := exec.Command("go", "build", "-o", bin, ".")
	cmd.Dir = filepath.Join(repoRoot, "tools", "kb-create")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build tools/kb-create failed: %v\n%s", err, string(out))
	}
	return bin
}

func reserveFreeLoopbackPort(t *testing.T) int {
	t.Helper()
	port, err := netproxy.AllocateFreePort()
	if err != nil {
		t.Fatalf("allocate free loopback port: %v", err)
	}
	return port
}

func isolatedKBCreateEnv(t *testing.T) (env []string, platformRoot string) {
	t.Helper()
	base := t.TempDir()
	home := filepath.Join(base, "home")
	xdgData := filepath.Join(base, "xdg-data")
	xdgState := filepath.Join(base, "xdg-state")
	xdgCache := filepath.Join(base, "xdg-cache")
	platformRoot = filepath.Join(base, "platform")
	for _, dir := range []string{home, xdgData, xdgState, xdgCache, platformRoot} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + home,
		"XDG_DATA_HOME=" + xdgData,
		"XDG_STATE_HOME=" + xdgState,
		"XDG_CACHE_HOME=" + xdgCache,
		"TMPDIR=" + t.TempDir(),
		"NO_PROXY=127.0.0.1,localhost,::1",
		"no_proxy=127.0.0.1,localhost,::1",
	}
	return env, platformRoot
}

func loadVerifiedCanaryIndex(t *testing.T, repoRoot string) (indexPath, version string) {
	t.Helper()
	indexPath = filepath.Join(repoRoot, "tools", "kb-create", "v2", "cmd", "kb-create-v2", "testdata", "x251-release-index.json")
	source, err := catalog.LoadFile(indexPath)
	if err != nil {
		t.Fatalf("load verified release index %s: %v", indexPath, err)
	}
	if err := catalog.Verify(source); err != nil {
		t.Fatalf("verify release index %s: %v", indexPath, err)
	}
	version = strings.TrimSpace(source.Channels[contracts.ChannelCanary])
	if version == "" {
		t.Fatalf("release index %s missing canary channel version", indexPath)
	}
	return indexPath, version
}

func extractJSONErrorEnvelope(t *testing.T, stdout, stderr string) (okVal bool, errCode, errMsg, errHint string, raw string) {
	t.Helper()
	combined := strings.TrimSpace(stdout)
	if combined == "" {
		combined = strings.TrimSpace(stderr)
	}
	raw = stdout + "\n" + stderr
	var payload map[string]any
	if err := json.Unmarshal([]byte(combined), &payload); err != nil {
		// Fall back to scanning lines (some CLI errors emit progress before JSON).
		for _, line := range strings.Split(combined, "\n") {
			line = strings.TrimSpace(line)
			if strings.HasPrefix(line, "{") {
				if jErr := json.Unmarshal([]byte(line), &payload); jErr == nil {
					break
				}
			}
		}
	}
	if payload == nil {
		t.Fatalf("expected structured JSON error envelope, got stdout=%q stderr=%q", stdout, stderr)
	}
	if v, ok := payload["ok"].(bool); ok {
		okVal = v
	}
	if errObj, ok := payload["error"].(map[string]any); ok {
		errCode, _ = errObj["code"].(string)
		errMsg, _ = errObj["message"].(string)
		errHint, _ = errObj["hint"].(string)
	} else {
		errCode, _ = payload["code"].(string)
		errMsg, _ = payload["message"].(string)
		errHint, _ = payload["hint"].(string)
	}
	return okVal, strings.TrimSpace(errCode), strings.TrimSpace(errMsg), strings.TrimSpace(errHint), raw
}

func assertNoPanic(t *testing.T, stdout, stderr string) {
	t.Helper()
	combined := stdout + "\n" + stderr
	for _, marker := range []string{"panic:", "goroutine ", "runtime error:"} {
		if strings.Contains(combined, marker) {
			t.Fatalf("kb-create output contained panic marker %q:\n%s", marker, combined)
		}
	}
}

func assertPlatformRootClean(t *testing.T, platformRoot string) {
	t.Helper()
	for _, forbidden := range []string{
		filepath.Join(platformRoot, "current"),
		filepath.Join(platformRoot, "receipt.json"),
		filepath.Join(platformRoot, "install-receipt.json"),
	} {
		if _, err := os.Lstat(forbidden); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected no active state file %q after failed install, err=%v", forbidden, err)
		}
	}
	stages, err := filepath.Glob(filepath.Join(platformRoot, "versions", ".stage-*"))
	if err != nil {
		t.Fatalf("glob stage dirs: %v", err)
	}
	if len(stages) != 0 {
		t.Fatalf("expected zero leftover staged directories, found %v", stages)
	}
}

// TestRealKBCreateUpstreamHTTPFaults verifies S-391.3 against the real compiled
// kb-create binary pointed at loopback httptest servers returning 502 Bad
// Gateway, 404 Not Found, and abrupt TCP connection resets, plus --offline mode.
func TestRealKBCreateUpstreamHTTPFaults(t *testing.T) {
	repoRoot := workspaceRepoRoot(t)
	kbCreateBin := buildRealKBCreate(t, repoRoot)

	cases := []struct {
		name         string
		handler      func(hits *atomic.Int64) http.Handler
		offline      bool
		wantCode     string
		wantMsgMatch string
	}{
		{
			name:         "502_bad_gateway",
			wantCode:     contracts.CodeApplyFailed,
			wantMsgMatch: "502",
			handler: func(hits *atomic.Int64) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					hits.Add(1)
					http.Error(w, "upstream bad gateway", http.StatusBadGateway)
				})
			},
		},
		{
			name:         "404_not_found",
			wantCode:     contracts.CodeApplyFailed,
			wantMsgMatch: "404",
			handler: func(hits *atomic.Int64) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					hits.Add(1)
					http.Error(w, "artifact missing", http.StatusNotFound)
				})
			},
		},
		{
			name:         "connection_reset",
			wantCode:     contracts.CodeApplyFailed,
			wantMsgMatch: "EOF",
			handler: func(hits *atomic.Int64) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					hits.Add(1)
					hj, ok := w.(http.Hijacker)
					if !ok {
						http.Error(w, "hijack unsupported", http.StatusBadGateway)
						return
					}
					conn, _, err := hj.Hijack()
					if err != nil {
						return
					}
					_ = conn.Close()
				})
			},
		},
		{
			name:         "offline_uncached_no_outbound_traffic",
			offline:      true,
			wantCode:     contracts.CodeOfflineArtifactMissing,
			wantMsgMatch: "unavailable from the local cache",
			handler: func(hits *atomic.Int64) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					hits.Add(1)
					http.Error(w, "should not be reached in offline mode", http.StatusInternalServerError)
				})
			},
		},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			var hits atomic.Int64
			srv := httptest.NewServer(tc.handler(&hits))
			defer srv.Close()

			env, platformRoot := isolatedKBCreateEnv(t)
			gwPort := reserveFreeLoopbackPort(t)
			gatewayURL := fmt.Sprintf("http://127.0.0.1:%d", gwPort)
			indexPath, platformVersion := loadVerifiedCanaryIndex(t, repoRoot)

			args := []string{
				"apply",
				"--index", indexPath,
				"--platform-root", platformRoot,
				"--platform-version", platformVersion,
				"--gateway-url", gatewayURL,
				"--registry", srv.URL,
				"--binary-source", srv.URL,
				"--components", "",
				"--json",
			}
			if tc.offline {
				args = append(args, "--offline")
			}

			ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
			defer cancel()

			cmd := exec.CommandContext(ctx, kbCreateBin, args...)
			cmd.Env = env
			var stdout, stderr bytes.Buffer
			cmd.Stdout = &stdout
			cmd.Stderr = &stderr
			runErr := cmd.Run()

			if runErr == nil {
				t.Fatalf("expected non-zero exit for %s, got exit 0\nstdout=%s\nstderr=%s", tc.name, stdout.String(), stderr.String())
			}
			var exitErr *exec.ExitError
			if !errors.As(runErr, &exitErr) || exitErr.ExitCode() == 0 {
				t.Fatalf("expected process exit error for %s, got %v", tc.name, runErr)
			}

			assertNoPanic(t, stdout.String(), stderr.String())

			okVal, errCode, errMsg, errHint, raw := extractJSONErrorEnvelope(t, stdout.String(), stderr.String())
			if okVal {
				t.Fatalf("expected ok=false for %s, got ok=true: %s", tc.name, raw)
			}
			if !kbErrorCodeRe.MatchString(errCode) {
				t.Fatalf("expected structured KB_* error code for %s, got %q (raw=%s)", tc.name, errCode, raw)
			}
			if errMsg == "" || errHint == "" {
				t.Fatalf("expected non-empty error message and hint for %s, got code=%q message=%q hint=%q", tc.name, errCode, errMsg, errHint)
			}

			if errCode != tc.wantCode {
				t.Fatalf("expected error code %q for %s, got %q (raw=%s)", tc.wantCode, tc.name, errCode, raw)
			}
			if tc.wantMsgMatch != "" && !strings.Contains(errMsg, tc.wantMsgMatch) {
				t.Fatalf("expected error message containing %q for %s, got %q", tc.wantMsgMatch, tc.name, errMsg)
			}
			if tc.offline {
				if hits.Load() != 0 {
					t.Fatalf("expected 0 outbound HTTP hits in --offline mode, got %d", hits.Load())
				}
			} else if hits.Load() == 0 {
				t.Fatalf("expected fault server to be contacted for %s, got 0 hits (code=%s msg=%q)", tc.name, errCode, errMsg)
			}
			t.Logf("%s: code=%s hits=%d message=%q", tc.name, errCode, hits.Load(), errMsg)

			assertPlatformRootClean(t, platformRoot)
		})
	}
}

func isLoopbackIPString(raw string) bool {
	ip := net.ParseIP(strings.TrimSpace(raw))
	if ip == nil {
		return false
	}
	return ip.IsLoopback()
}

func isLoopbackHostHeader(hostHeader string) bool {
	h := strings.TrimSpace(strings.ToLower(hostHeader))
	if h == "" {
		return false
	}
	if strings.HasPrefix(h, "[") {
		end := strings.IndexByte(h, ']')
		if end <= 1 {
			return false
		}
		h = h[1:end]
	} else if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	return h == "localhost" || loopbackV4Re.MatchString(h) || h == "::1"
}

// matchesLocalOperatorBoundary mirrors services/gateway/app/src/auth/health-route.ts:
// loopback TCP peer, zero forwarding headers, and loopback Host header.
func matchesLocalOperatorBoundary(r *http.Request) bool {
	peerHost, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		peerHost = r.RemoteAddr
	}
	if !isLoopbackIPString(peerHost) {
		return false
	}
	for _, hdr := range []string{"X-Forwarded-For", "X-Real-Ip", "Forwarded", "X-Forwarded-Host", "X-Forwarded-Proto"} {
		if r.Header.Get(hdr) != "" {
			return false
		}
	}
	return isLoopbackHostHeader(r.Host)
}

// TestRealLoopbackReverseProxyHeaderPerimeter verifies S-391.4 and S-380 header
// forwarding boundaries over real loopback TCP sockets via netproxy.
func TestRealLoopbackReverseProxyHeaderPerimeter(t *testing.T) {
	upstreamSecret := "edge-bearer-" + strings.Repeat("a1b2", 6)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health/auth":
			if !matchesLocalOperatorBoundary(r) {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true,"scope":"local-operator"}`)
		case "/edge/inspect":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"host":            r.Host,
				"xForwardedFor":   r.Header.Get("X-Forwarded-For"),
				"xForwardedHost":  r.Header.Get("X-Forwarded-Host"),
				"xForwardedProto": r.Header.Get("X-Forwarded-Proto"),
				"xRealIp":         r.Header.Get("X-Real-IP"),
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	upURL, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	proxy := netproxy.New(netproxy.Options{
		Upstream:     upURL,
		ExtraSecrets: []string{upstreamSecret},
	})
	proxyURL, err := proxy.StartLocal()
	if err != nil {
		t.Fatalf("start local netproxy: %v", err)
	}
	defer func() { _ = proxy.Close() }()

	client := &http.Client{Timeout: 5 * time.Second}

	t.Run("direct_loopback_accepted", func(t *testing.T) {
		resp, err := client.Get(upstream.URL + "/health/auth")
		if err != nil {
			t.Fatalf("direct GET: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 on direct loopback /health/auth, got %d", resp.StatusCode)
		}
	})

	t.Run("proxied_request_rejected_on_operator_route", func(t *testing.T) {
		resp, err := client.Get(proxyURL + "/health/auth")
		if err != nil {
			t.Fatalf("proxied GET: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 for proxied /health/auth even from loopback TCP peer, got %d", resp.StatusCode)
		}
	})

	t.Run("spoofed_forwarding_and_host_headers_rejected", func(t *testing.T) {
		cases := []struct {
			name    string
			host    string
			headers map[string]string
		}{
			{name: "spoofed_xff", headers: map[string]string{"X-Forwarded-For": "127.0.0.1"}},
			{name: "spoofed_xfp", headers: map[string]string{"X-Forwarded-Proto": "https"}},
			{name: "spoofed_xfh", headers: map[string]string{"X-Forwarded-Host": "kb.example.test:8443"}},
			{name: "spoofed_x_real_ip", headers: map[string]string{"X-Real-IP": "127.0.0.1"}},
			{name: "spoofed_forwarded", headers: map[string]string{"Forwarded": "for=127.0.0.1"}},
			{name: "spoofed_non_loopback_host", host: "evil.example.test"},
			{name: "spoofed_prefix_loopback_host", host: "127.0.0.1.evil.example"},
		}
		for _, tc := range cases {
			tc := tc
			t.Run(tc.name, func(t *testing.T) {
				req, err := http.NewRequest(http.MethodGet, upstream.URL+"/health/auth", nil)
				if err != nil {
					t.Fatal(err)
				}
				if tc.host != "" {
					req.Host = tc.host
				}
				for k, v := range tc.headers {
					req.Header.Set(k, v)
				}
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("request failed: %v", err)
				}
				defer func() { _ = resp.Body.Close() }()
				if resp.StatusCode != http.StatusNotFound {
					t.Fatalf("expected 404 for %s, got %d", tc.name, resp.StatusCode)
				}
			})
		}
	})

	t.Run("reverse_proxy_forwards_origin_metadata_and_redacts_auth_capture", func(t *testing.T) {
		proxy.ClearCaptures()
		req, err := http.NewRequest(http.MethodGet, proxyURL+"/edge/inspect", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Forwarded-Host", "kb.example.test:8443")
		req.Header.Set("X-Forwarded-Proto", "https")
		req.Header.Set("Authorization", "Bearer "+upstreamSecret)

		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("proxy edge GET: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 from /edge/inspect, got %d", resp.StatusCode)
		}
		var echoed map[string]string
		if err := json.NewDecoder(resp.Body).Decode(&echoed); err != nil {
			t.Fatalf("decode echoed headers: %v", err)
		}
		if echoed["xForwardedHost"] != "kb.example.test:8443" {
			t.Fatalf("expected X-Forwarded-Host preserved, got %q", echoed["xForwardedHost"])
		}
		if echoed["xForwardedProto"] != "https" {
			t.Fatalf("expected X-Forwarded-Proto preserved, got %q", echoed["xForwardedProto"])
		}
		if echoed["xForwardedFor"] == "" {
			t.Fatalf("expected reverse proxy to populate X-Forwarded-For, got empty")
		}

		// Redacted capture snapshot must never expose Authorization secret bytes.
		caps := proxy.Captures()
		if len(caps) != 1 {
			t.Fatalf("expected 1 capture, got %d", len(caps))
		}
		if strings.Contains(caps[0].RequestHeaders.Get("Authorization"), upstreamSecret) {
			t.Fatalf("netproxy Captures() leaked Authorization secret")
		}
		// AssertNoSecret must detect raw secret in memory without echoing it.
		if err := proxy.AssertNoSecret(upstreamSecret); err == nil {
			t.Fatalf("expected AssertNoSecret to flag raw Authorization secret")
		} else if strings.Contains(err.Error(), upstreamSecret) {
			t.Fatalf("AssertNoSecret error echoed secret value: %v", err)
		}
	})

	t.Run("netproxy_fault_and_drop_recovery", func(t *testing.T) {
		proxy.AddFault(netproxy.FaultRule{
			Name:      "inject-502-once",
			PathExact: "/edge/inspect",
			Status:    http.StatusBadGateway,
			Body:      `{"error":"bad gateway"}`,
			Once:      true,
		})
		resp502, err := client.Get(proxyURL + "/edge/inspect")
		if err != nil {
			t.Fatalf("502 GET: %v", err)
		}
		_ = resp502.Body.Close()
		if resp502.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502 fault injection, got %d", resp502.StatusCode)
		}

		proxy.AddFault(netproxy.FaultRule{
			Name:      "drop-once",
			PathExact: "/edge/inspect",
			Drop:      true,
			Once:      true,
		})
		if respDrop, err := client.Get(proxyURL + "/edge/inspect"); err == nil {
			_ = respDrop.Body.Close()
			t.Fatalf("expected dropped TCP connection error, got HTTP %d", respDrop.StatusCode)
		}

		// Next request succeeds once both single-shot faults are exhausted.
		respOK, err := client.Get(proxyURL + "/edge/inspect")
		if err != nil {
			t.Fatalf("recovery GET failed: %v", err)
		}
		_ = respOK.Body.Close()
		if respOK.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 after fault recovery, got %d", respOK.StatusCode)
		}
	})
}

func makeSyntheticJWT() string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	payload := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sec-test","role":"admin","exp":1900000000}`))
	sig := base64.RawURLEncoding.EncodeToString([]byte("synthetic-signature-bytes-0123456789"))
	return hdr + "." + payload + "." + sig
}

// TestRealSecretRedactionPerimeter verifies S-386 and S-390 redaction across
// diag.RedactText, diag.RedactArgv, diag.WriteBundle, and diag.CopyArtifact.
func TestRealSecretRedactionPerimeter(t *testing.T) {
	jwtVal := makeSyntheticJWT()
	skLive := "sk-live-" + "SyntheticKey0123456789abcdef"
	skProj := "sk-proj-" + "SyntheticProjKey0123456789ab"
	skAnt := "sk-ant-" + "SyntheticAntKey0123456789abc"
	pwFlagVal := "SuperSecretPass!" + "98765"
	apiTokenVal := "kbl_pat_" + "SyntheticAPIToken9876543210"
	pemHeader := "-----BEGIN " + "RSA PRIVATE KEY-----"
	pemFooter := "-----END " + "RSA PRIVATE KEY-----"
	pemBody := "MIIEpAIBAAKCAQEA" + strings.Repeat("AbCdEf01", 8)
	pemBlock := pemHeader + "\n" + pemBody + "\n" + pemFooter

	env := map[string]string{
		"KB_API_TOKEN": apiTokenVal,
	}
	secretsToCheck := []string{
		jwtVal,
		skLive,
		skProj,
		skAnt,
		pwFlagVal,
		apiTokenVal,
		pemHeader,
		pemBody,
	}

	assertZeroLeaks := func(label, text string) {
		t.Helper()
		for _, secret := range secretsToCheck {
			if strings.Contains(text, secret) {
				t.Fatalf("%s leaked secret material (%d bytes matched)", label, len(secret))
			}
		}
	}

	// Standalone redaction without passing secrets in env must catch Bearer JWT,
	// sk-* keys, --password flags, and PEM blocks/headers.
	rawSample := strings.Join([]string{
		"Authorization: Bearer " + jwtVal,
		"openai=" + skLive,
		"projectKey " + skProj,
		"anthropic " + skAnt,
		"cli --password " + pwFlagVal,
		"pem=" + pemBlock,
		"headerOnly=" + pemHeader,
	}, "\n")
	standaloneRedacted := diag.RedactText(rawSample, nil)
	for _, secret := range []string{jwtVal, skLive, skProj, skAnt, pwFlagVal, pemHeader, pemBody} {
		if strings.Contains(standaloneRedacted, secret) {
			t.Fatalf("standalone diag.RedactText leaked secret material (%d bytes matched)", len(secret))
		}
	}
	if !strings.Contains(standaloneRedacted, diag.Redacted) {
		t.Fatalf("expected %s marker in redacted output", diag.Redacted)
	}

	// Env-aware redaction must also scrub bare KB_API_TOKEN value occurrences.
	withEnvRedacted := diag.RedactText(rawSample+"\nbare "+apiTokenVal, env)
	assertZeroLeaks("env-aware diag.RedactText", withEnvRedacted)

	// Argv redaction.
	redArgv := diag.RedactArgv([]string{"kb", "login", "--password", pwFlagVal, "--token=" + apiTokenVal, "Bearer " + jwtVal}, env)
	assertZeroLeaks("diag.RedactArgv", strings.Join(redArgv, " "))

	// Full failure bundle write + rotated logs + config + invocations.
	tmp := t.TempDir()
	hostState := filepath.Join(tmp, "host-state")
	if err := os.MkdirAll(hostState, 0o750); err != nil {
		t.Fatal(err)
	}
	t0 := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	ts := strconv.FormatInt(t0.Add(time.Second).UnixMilli(), 10)

	rotLog := `{"level":40,"time":` + ts + `,"msg":"auth Bearer ` + jwtVal + ` key ` + skLive + `"}` + "\n"
	activeLog := `{"level":50,"time":` + ts + `,"msg":"token ` + apiTokenVal + ` proj ` + skProj + ` ant ` + skAnt + `"}` + "\n"
	residueLog := "stderr --password " + pwFlagVal + "\n" + pemBlock + "\n"
	cfgContent := fmt.Sprintf("{\n  \"token\": %q,\n  \"key\": %q,\n  \"pem\": %q\n}\n", apiTokenVal, skLive, pemHeader)

	if err := os.WriteFile(filepath.Join(hostState, "host.jsonl.1"), []byte(rotLog), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostState, "host.jsonl"), []byte(activeLog), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostState, "host.log"), []byte(residueLog), 0o600); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(tmp, "kb.config.jsonc")
	if err := os.WriteFile(cfgPath, []byte(cfgContent), 0o600); err != nil {
		t.Fatal(err)
	}

	reportDir := filepath.Join(tmp, "reports")
	bundleDir, summary, err := diag.WriteBundle(diag.BundleInput{
		ReportDir:    reportDir,
		RunID:        "sec-run-01",
		StepName:     "secret-redaction-perimeter",
		Status:       "FAIL",
		ErrorMessage: "failed with Bearer " + jwtVal + " --password " + pwFlagVal + " " + skLive + " " + apiTokenVal + " " + pemHeader,
		StartedAt:    t0,
		FinishedAt:   t0.Add(5 * time.Second),
		WindowSkew:   2 * time.Second,
		HostStateDir: hostState,
		ConfigPath:   cfgPath,
		Env:          env,
		Invocations: []diag.InvocationRecord{{
			Command:    "kb",
			Argv:       []string{"kb", "login", "--password", pwFlagVal, "--token", apiTokenVal},
			StartedAt:  t0,
			FinishedAt: t0.Add(time.Second),
			ExitCode:   1,
			Stdout:     "key=" + skAnt,
			Stderr:     "Bearer " + jwtVal + " " + pemBlock,
			Error:      "leaked? " + skProj,
		}},
	})
	if err != nil {
		t.Fatalf("diag.WriteBundle failed: %v", err)
	}
	assertZeroLeaks("summary.Error", summary.Error)

	// Copy text diagnostic artifacts and verify redaction.
	for _, artifact := range []struct {
		name string
		body string
	}{
		{"error-context.md", "context " + skLive + " Bearer " + jwtVal + "\n" + pemBlock},
		{"trace-summary.json", `{"apiKey":"` + skProj + `","token":"` + apiTokenVal + `"}`},
		{"extra.log", "cmd --password=" + pwFlagVal + " " + skAnt},
	} {
		src := filepath.Join(tmp, artifact.name)
		if err := os.WriteFile(src, []byte(artifact.body), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := diag.CopyArtifact(bundleDir, artifact.name, src, env); err != nil {
			t.Fatalf("diag.CopyArtifact(%s): %v", artifact.name, err)
		}
	}

	// Verify CopyArtifact refuses path traversal destination names.
	safeSrc := filepath.Join(tmp, "safe.txt")
	if err := os.WriteFile(safeSrc, []byte("ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := diag.CopyArtifact(bundleDir, "../escape.txt", safeSrc, env); err == nil {
		t.Fatalf("expected CopyArtifact to reject escaping destName")
	}

	// Scan every file written inside bundleDir for leaked bytes.
	entries, err := os.ReadDir(bundleDir)
	if err != nil {
		t.Fatalf("read bundle dir: %v", err)
	}
	if len(entries) < 8 {
		t.Fatalf("expected >=8 bundle artifacts, got %d", len(entries))
	}
	for _, entry := range entries {
		data, err := os.ReadFile(filepath.Join(bundleDir, entry.Name()))
		if err != nil {
			t.Fatalf("read %s: %v", entry.Name(), err)
		}
		assertZeroLeaks("bundle/"+entry.Name(), string(data))
	}
}

// TestRealPathTraversalAndSymlinkContainment verifies S-384 containment rules
// enforced by primitives.ResolveSafePathWithAllowed.
func TestRealPathTraversalAndSymlinkContainment(t *testing.T) {
	wsRoot := t.TempDir()
	allowedRoot := t.TempDir()
	outsideRoot := t.TempDir()

	// Create valid subdirectory and intra-workspace symlink.
	subDir := filepath.Join(wsRoot, "sub", "dir")
	if err := os.MkdirAll(subDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "ok.txt"), []byte("safe"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(subDir, filepath.Join(wsRoot, "good-link")); err != nil {
		t.Fatal(err)
	}

	// Create direct and nested/chained symlink escapes pointing outside wsRoot.
	outsideLink := filepath.Join(wsRoot, "escape-link")
	if err := os.Symlink(outsideRoot, outsideLink); err != nil {
		t.Fatal(err)
	}
	nestedDir := filepath.Join(wsRoot, "nested")
	if err := os.MkdirAll(nestedDir, 0o750); err != nil {
		t.Fatal(err)
	}
	hop1 := filepath.Join(nestedDir, "hop-to-escape")
	if err := os.Symlink(outsideLink, hop1); err != nil {
		t.Fatal(err)
	}
	allowedEscapeLink := filepath.Join(allowedRoot, "allowed-escape")
	if err := os.Symlink(outsideRoot, allowedEscapeLink); err != nil {
		t.Fatal(err)
	}

	// Valid paths must succeed and stay within their matched root.
	allowedCases := []struct {
		name   string
		path   string
		suffix string
	}{
		{name: "relative_nested", path: "sub/dir/ok.txt", suffix: "/sub/dir/ok.txt"},
		{name: "relative_dot_prefix", path: "./sub/dir/ok.txt", suffix: "/sub/dir/ok.txt"},
		{name: "relative_new_file", path: "sub/dir/future.txt", suffix: "/sub/dir/future.txt"},
		{name: "intra_workspace_symlink", path: "good-link/ok.txt", suffix: "/sub/dir/ok.txt"},
		{name: "absolute_in_allowed_root", path: filepath.Join(allowedRoot, "logs", "host.log"), suffix: "/logs/host.log"},
	}
	for _, tc := range allowedCases {
		tc := tc
		t.Run("allow_"+tc.name, func(t *testing.T) {
			got, err := primitives.ResolveSafePathWithAllowed(wsRoot, []string{allowedRoot}, tc.path)
			if err != nil {
				t.Fatalf("expected %q to be allowed, got error: %v", tc.path, err)
			}
			if !strings.HasSuffix(filepath.ToSlash(got), tc.suffix) {
				t.Fatalf("resolved path %q missing expected suffix %q", got, tc.suffix)
			}
		})
	}

	// Malicious paths must fail closed with ErrPathTraversal.
	rejectedCases := []struct {
		name string
		path string
	}{
		{name: "dotdot_simple", path: "../escape.txt"},
		{name: "dotdot_nested", path: "sub/../../escape.txt"},
		{name: "dotdot_deep", path: "../../../../etc/passwd"},
		{name: "absolute_etc_passwd", path: "/etc/passwd"},
		{name: "absolute_outside_root", path: filepath.Join(outsideRoot, "secret.txt")},
		{name: "absolute_dotdot_from_allowed", path: filepath.Join(allowedRoot, "..", filepath.Base(outsideRoot), "secret.txt")},
		{name: "direct_symlink_escape_existing_dir", path: "escape-link"},
		{name: "direct_symlink_escape_new_file", path: "escape-link/new-secret.txt"},
		{name: "nested_symlink_chain_escape", path: "nested/hop-to-escape/deep/new.txt"},
		{name: "allowed_root_symlink_escape", path: filepath.Join(allowedEscapeLink, "secret.txt")},
		{name: "null_byte_relative", path: "sub/dir/ok\x00.txt"},
		{name: "null_byte_traversal", path: "../etc/passwd\x00.txt"},
		{name: "null_byte_absolute_allowed", path: filepath.Join(allowedRoot, "file\x00.log")},
	}
	for _, tc := range rejectedCases {
		tc := tc
		t.Run("reject_"+tc.name, func(t *testing.T) {
			got, err := primitives.ResolveSafePathWithAllowed(wsRoot, []string{allowedRoot}, tc.path)
			if !errors.Is(err, primitives.ErrPathTraversal) {
				t.Fatalf("expected ErrPathTraversal for %q, got path=%q err=%v", tc.path, got, err)
			}
		})
	}
}
