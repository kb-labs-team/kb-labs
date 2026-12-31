package doctor

import (
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/create/v2/receipt"
)

func check(t *testing.T, section Section, id string) Check {
	t.Helper()
	for _, item := range section.Checks {
		if item.ID == id {
			return item
		}
	}
	t.Fatalf("no check %q in %+v", id, section.Checks)
	return Check{}
}

func installation(t *testing.T, hostCommand string) (root string, state host.State) {
	t.Helper()
	root = t.TempDir()
	state = host.State{Dir: filepath.Join(t.TempDir(), "launcher")}
	plan := contracts.ResolvedInstallPlan{Schema: contracts.ResolvedPlanSchema, ServiceGraph: contracts.ServiceGraph{PlatformVersion: "2.5.0", Services: []contracts.Service{{ID: "gateway", Command: "serve", Port: 4000, HealthCheck: "/health", Required: true}}}, Host: &contracts.HostSpec{Command: hostCommand, HealthURL: "http://127.0.0.1:4000/health"}}
	if err := receipt.Write(root, contracts.InstallReceipt{ID: "r1", Plan: plan}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, ".kb"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(filepath.Join(root, contracts.GeneratedRuntimeConfigPath())), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, contracts.GeneratedRuntimeConfigPath()), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return root, state
}

func TestInstallationSectionReportsACompleteInstallationAsHealthy(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root, state := installation(t, executable)
	section := InspectInstallation(root, state)
	if !section.OK {
		t.Fatalf("section = %+v", section)
	}
	if detail := check(t, section, "receipt").Detail; !strings.Contains(detail, "2.5.0") {
		t.Fatalf("receipt detail = %q", detail)
	}
}

// case: S-005.6
func TestClientInstallationIsHealthyWithoutHostOrRuntimeConfig(t *testing.T) {
	root := t.TempDir()
	state := host.State{Dir: filepath.Join(t.TempDir(), "launcher")}
	plan := contracts.ResolvedInstallPlan{Schema: contracts.ResolvedPlanSchema,
		ServiceGraph: contracts.ServiceGraph{PlatformVersion: "2.5.0", Profile: "client"}}
	if err := receipt.Write(root, contracts.InstallReceipt{ID: "client-r1", Plan: plan}); err != nil {
		t.Fatal(err)
	}
	section := InspectInstallation(root, state)
	if !section.OK {
		t.Fatalf("client installation section = %+v", section)
	}
	if _, err := os.Stat(filepath.Join(root, contracts.GeneratedRuntimeConfigPath())); !os.IsNotExist(err) {
		t.Fatalf("client runtime config stat error = %v", err)
	}
}

// case: S-025.3
func TestInstallationSectionReportsInvalidReceiptHostSpec(t *testing.T) {
	root, state := installation(t, "kb-create-test-host")
	active, err := receipt.Read(root)
	if err != nil {
		t.Fatal(err)
	}
	active.Plan.Host.Command = ""
	if err := receipt.Write(root, active); err != nil {
		t.Fatal(err)
	}
	section := InspectInstallation(root, state)
	got := check(t, section, "host-spec")
	if got.OK || got.Code != contracts.CodeHostSpecInvalid || !strings.Contains(got.Detail, "command is required") || !strings.Contains(got.Hint, contracts.ShellCommand("kb-create", "apply", "--platform-root", root)) {
		t.Fatalf("host-spec check = %+v", got)
	}
}

func TestInstallationSectionNamesWhatIsMissing(t *testing.T) {
	root, state := installation(t, filepath.Join(t.TempDir(), "no-such-host"))
	if err := os.Remove(filepath.Join(root, contracts.GeneratedRuntimeConfigPath())); err != nil {
		t.Fatal(err)
	}
	section := InspectInstallation(root, state)
	if section.OK || check(t, section, "config").OK || check(t, section, "host-spec").OK || !check(t, section, "receipt").OK {
		t.Fatalf("section = %+v", section)
	}
	if !strings.Contains(check(t, section, "host-spec").Hint, "kb-create") {
		t.Fatalf("a failed check must say how to fix it: %+v", check(t, section, "host-spec"))
	}
}

func TestInstallationSectionWithoutAReceiptIsAFindingNotAnError(t *testing.T) {
	section := InspectInstallation(t.TempDir(), host.State{Dir: t.TempDir()})
	if section.OK || check(t, section, "receipt").OK || !check(t, section, "host-state").OK {
		t.Fatalf("section = %+v", section)
	}
}

func TestInstallationSectionRejectsAReceiptWithoutAHost(t *testing.T) {
	root := t.TempDir()
	if err := receipt.Write(root, contracts.InstallReceipt{ID: "old", Plan: contracts.ResolvedInstallPlan{Schema: contracts.ResolvedPlanSchema}}); err != nil {
		t.Fatal(err)
	}
	section := InspectInstallation(root, host.State{Dir: t.TempDir()})
	if got := check(t, section, "host-spec"); got.OK || !strings.Contains(got.Detail, "no host") {
		t.Fatalf("host-spec = %+v", got)
	}
}

func TestPlatformSectionReportsAStoppedOrUnhealthyHost(t *testing.T) {
	stopped := InspectPlatform(context.Background(), host.Status{State: host.StateStopped}, nil, nil)
	if stopped.OK || !strings.Contains(check(t, stopped, "host-process").Hint, "kb-create start") {
		t.Fatalf("stopped = %+v", stopped)
	}
	adapterCheck := check(t, stopped, "adapters")
	if adapterCheck.OK || !strings.Contains(adapterCheck.Detail, "cannot be checked") || !strings.Contains(adapterCheck.Hint, "kb-create start") {
		t.Fatalf("stopped adapter status = %+v", adapterCheck)
	}
	unhealthy := InspectPlatform(context.Background(), host.Status{State: host.StateUnhealthy, PID: 7}, nil, nil)
	if unhealthy.OK || !strings.Contains(check(t, unhealthy, "host-process").Hint, "kb-create restart") {
		t.Fatalf("unhealthy = %+v", unhealthy)
	}
}

func gatewayDouble(t *testing.T, health, auth string) host.Status {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(health))
		case "/health/adapters":
			_, _ = w.Write([]byte(`{"ok":true,"data":[{"slot":"storage","mode":"real","implementation":"@kb-labs/adapters-fs","configuredPackage":"@kb-labs/adapters-fs","recordedAt":"2026-10-06T00:00:00.000Z"},{"slot":"cache","mode":"inmemory","implementation":"StateBroker","reason":"not-configured","recordedAt":"2026-10-06T00:00:00.000Z"}]}`))
		case "/health/auth":
			if auth == "" {
				http.NotFound(w, r)
				return
			}
			_, _ = w.Write([]byte(auth))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	return host.Status{State: host.StateRunning, PID: 9, Healthy: true, HealthURL: server.URL + "/health"}
}

func TestAdapterChecksDistinguishUnreadableResponseFromUnreachableHost(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health/adapters" {
			_, _ = w.Write([]byte(`[{"slot":"storage","mode":"real"}]`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"data":{"upstreams":{}}}`))
	}))
	status := host.Status{State: host.StateRunning, PID: 9, Healthy: true, HealthURL: server.URL + "/health"}
	section := InspectPlatform(context.Background(), status, server.Client(), nil)
	server.Close()

	unreadable := check(t, section, "adapters")
	if unreadable.OK || unreadable.Detail != "The running host returned an unreadable adapter status response." || strings.Contains(unreadable.Hint, "restart") {
		t.Fatalf("unreadable response check = %+v", unreadable)
	}

	unreachable := InspectPlatform(context.Background(), status, nil, nil)
	// The closed server is still not reachable; the connection failure has a
	// restart hint, unlike an HTTP 200 response that violates the UX contract.
	unreachableCheck := check(t, unreachable, "adapters")
	if unreachableCheck.OK || !strings.Contains(unreachableCheck.Detail, "host is unreachable") || !strings.Contains(unreachableCheck.Hint, "kb-create restart") {
		t.Fatalf("unreachable response check = %+v", unreachableCheck)
	}
}

// case: S-054.2
func TestPlatformSectionReportsPerSlotAdapterModeAndImplementation(t *testing.T) {
	status := gatewayDouble(t, `{"ok":true,"data":{"upstreams":{}}}`, "")
	section := InspectPlatform(context.Background(), status, nil, nil)
	encoded, err := json.Marshal(section)
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		Checks []map[string]any `json:"checks"`
	}
	if err := json.Unmarshal(encoded, &result); err != nil {
		t.Fatal(err)
	}
	for _, want := range []map[string]string{
		{"slot": "storage", "mode": "real", "implementation": "@kb-labs/adapters-fs"},
		{"slot": "cache", "mode": "inmemory", "implementation": "StateBroker"},
	} {
		found := false
		for _, got := range result.Checks {
			if got["slot"] == want["slot"] && got["mode"] == want["mode"] && got["implementation"] == want["implementation"] {
				found = true
			}
		}
		if !found {
			t.Fatalf("checks do not report adapter status %+v: %s", want, encoded)
		}
	}
}

// case: S-211.6
func TestPlatformSectionReportsDegradedAdapterWithRecoveryCommand(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health/adapters" {
			_, _ = w.Write([]byte(`{"ok":true,"data":[{"slot":"llm","mode":"degraded","implementation":"@kb-labs/adapters-vibeproxy","configuredPackage":"@kb-labs/adapters-vibeproxy","reason":"load-failed","correlationId":"load-123","action":{"id":"install-adapter","label":"Install @kb-labs/adapters-vibeproxy","command":"kb marketplace install @kb-labs/adapters-vibeproxy --scope platform"},"recordedAt":"2026-10-06T00:00:00.000Z"}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"data":{"upstreams":{}}}`))
	}))
	defer server.Close()
	status := host.Status{State: host.StateRunning, PID: 9, Healthy: true, HealthURL: server.URL + "/health"}
	section := InspectPlatform(context.Background(), status, server.Client(), nil)
	got := check(t, section, "adapter:llm")
	if got.OK || got.Mode != "degraded" || !strings.Contains(got.Detail, "load-failed") || !strings.Contains(got.Detail, "load-123") || got.Hint != "kb marketplace install @kb-labs/adapters-vibeproxy --scope platform" {
		t.Fatalf("degraded adapter check = %+v", got)
	}
}

// case: S-054.10
func TestPlatformSectionRejectsInMemoryFallbackWhenPersistentProviderIsBound(t *testing.T) {
	status := gatewayDouble(t, `{"ok":true,"data":{"upstreams":{}}}`, "")
	section := InspectPlatform(context.Background(), status, nil, []contracts.ProviderBinding{{
		Capability: "cache", Package: "@kb-labs/adapters-state-broker",
	}})
	got := check(t, section, "adapter:cache")
	if got.OK || got.Mode != "inmemory" || !strings.Contains(got.Hint, "kb adapter bind cache @kb-labs/adapters-state-broker") {
		t.Fatalf("persistent cache fallback finding = %+v", got)
	}
}

func TestPlatformSectionReadsUpstreamsAdaptersAndSignInReadiness(t *testing.T) {
	status := gatewayDouble(t,
		`{"ok":true,"data":{"upstreams":{"marketplace":{"status":"up"},"state":{"status":"down"}},"adapters":{"cache":{"available":true},"llm":{"available":false}}}}`,
		`{"ok":true,"data":{"ok":false,"issues":[{"code":"no_active_admin","severity":"error","message":"nobody can log in","hint":"kb-create doctor --recover"}]}}`)
	section := InspectPlatform(context.Background(), status, nil, nil)
	if section.OK {
		t.Fatalf("section = %+v", section)
	}
	for id, wantOK := range map[string]bool{"host-process": true, "upstream:marketplace": true, "upstream:state": false, "adapter:cache": true, "adapter:llm": false, "auth:no_active_admin": false} {
		if got := check(t, section, id); got.OK != wantOK {
			t.Fatalf("%s = %+v, want ok=%v", id, got, wantOK)
		}
	}
	if hint := check(t, section, "auth:no_active_admin").Hint; hint != "kb-create doctor --recover" {
		t.Fatalf("the sign-in hint must reach the operator unchanged: %q", hint)
	}
}

func TestPlatformSectionIsHealthyWhenEverythingReportsUp(t *testing.T) {
	status := gatewayDouble(t, `{"ok":true,"data":{"upstreams":{"state":{"status":"up"}},"projectRuntimes":{"active":0,"limit":4}}}`, `{"ok":true,"data":{"ok":true,"issues":[]}}`)
	if section := InspectPlatform(context.Background(), status, nil, nil); !section.OK {
		t.Fatalf("section = %+v", section)
	} else if check(t, section, "project-runtimes").Detail != "Project runtimes start on demand; 0 of 4 active." {
		t.Fatalf("project runtime status = %+v", check(t, section, "project-runtimes"))
	}
}

// case: S-222.9
func TestPlatformSectionDoesNotFlagUsableSSOAdminWithoutBootstrapConfig(t *testing.T) {
	status := gatewayDouble(t,
		`{"ok":true,"data":{"upstreams":{"state":{"status":"up"}}}}`,
		`{"ok":true,"data":{"ok":true,"authEnabled":true,"activeAdmins":1,"bootstrap":"not-configured","issues":[]}}`)
	section := InspectPlatform(context.Background(), status, nil, nil)
	if !check(t, section, "auth").OK {
		t.Fatalf("usable SSO-only admin should not be reported broken: %+v", section)
	}
}

func TestPlatformSectionDoesNotRequireAdminWhenAuthIsDisabled(t *testing.T) {
	status := gatewayDouble(t, `{"ok":true,"data":{"upstreams":{"marketplace":{"status":"up"}}}}`,
		`{"ok":true,"data":{"ok":true,"authEnabled":false,"issues":[{"code":"no_active_admin","severity":"error","message":"nobody can log in"},{"code":"jwt_secret_default","severity":"error","message":"shared secret"}]}}`)
	section := InspectPlatform(context.Background(), status, nil, nil)
	for _, item := range section.Checks {
		if item.ID == "auth:no_active_admin" {
			t.Fatalf("local mode must not report missing admin: %+v", item)
		}
	}
	if got := check(t, section, "auth:jwt_secret_default"); got.OK {
		t.Fatalf("local mode must still report the shared default secret: %+v", got)
	}
}

func TestPlatformSectionRejectsAHealthBodyWithoutTheUxEnvelope(t *testing.T) {
	status := gatewayDouble(t, `ok`, "")
	section := InspectPlatform(context.Background(), status, nil, nil)
	if section.OK || check(t, section, "health").OK {
		t.Fatalf("section = %+v", section)
	}
}

func TestGetJSONDecodesGatewayFailureEnvelope(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"ok":false,"error":{"code":"KB_AUTH_GATEWAY_UNREACHABLE","area":"auth","stage":"run","severity":"error","retryable":true,"message":"Gateway is unavailable.","hint":"Run kb-create doctor.","correlationId":"corr-doctor"}}`))
	}))
	defer server.Close()
	var payload map[string]any
	status, err := getJSON(context.Background(), server.Client(), server.URL, &payload)
	var diagnostic *diag.Diag
	if status != http.StatusServiceUnavailable || !errors.As(err, &diagnostic) || diagnostic.Code != "KB_AUTH_GATEWAY_UNREACHABLE" {
		t.Fatalf("getJSON failure = status %d, err %#v; want decoded Gateway failure diagnostic", status, err)
	}
}

// case: S-203.1
func TestPlatformSectionRejectsRawHealthJSON(t *testing.T) {
	status := gatewayDouble(t, `{"upstreams":{"state":{"status":"up"}}}`, "")
	section := InspectPlatform(context.Background(), status, nil, nil)
	if section.OK || check(t, section, "health").OK {
		t.Fatalf("raw health JSON must not be treated as a successful response: %+v", section)
	}
}

// case: S-203.1
func TestPlatformSectionRejectsRawAuthReadinessJSON(t *testing.T) {
	status := gatewayDouble(t, `{"ok":true,"data":{"upstreams":{}}}`, `{"ok":true,"authEnabled":true,"issues":[]}`)
	section := InspectPlatform(context.Background(), status, nil, nil)
	if section.OK || check(t, section, "auth").OK {
		t.Fatalf("raw auth readiness JSON must fail its check: %+v", section)
	}
}

func TestSectionIsHealthyOnlyWhenEveryCheckIs(t *testing.T) {
	if !NewSection(nil).OK || !NewSection([]Check{{OK: true}}).OK {
		t.Fatal("empty and passing sections are healthy")
	}
	if NewSection([]Check{{OK: true}, {OK: false}}).OK {
		t.Fatal("one failing check fails the section")
	}
}

// case: S-392.3
func TestInstallationSectionReportsReadOnlyStateDir(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("running as root ignores chmod 0555")
	}
	parent := t.TempDir()
	if err := os.Chmod(parent, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(parent, 0o755) })
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root, _ := installation(t, executable)
	state := host.State{Dir: filepath.Join(parent, "launcher-state")}
	section := InspectInstallation(root, state)
	got := check(t, section, "host-state")
	if got.OK || got.Code != contracts.CodeHostStateDirUnwritable || got.Hint == "" {
		t.Fatalf("read-only host-state check = %+v", got)
	}
}

// case: S-392.3
func TestInstallationSectionHandlesSpacesAndUnicodePaths(t *testing.T) {
	base := filepath.Join(t.TempDir(), "my проект")
	if err := os.MkdirAll(base, 0o750); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(base, "platform root")
	state := host.State{Dir: filepath.Join(base, "launcher state")}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	plan := contracts.ResolvedInstallPlan{
		Schema:       contracts.ResolvedPlanSchema,
		ServiceGraph: contracts.ServiceGraph{PlatformVersion: "2.5.0", Services: []contracts.Service{{ID: "gateway", Command: "serve", Port: 4000, HealthCheck: "/health", Required: true}}},
		Host:         &contracts.HostSpec{Command: executable, HealthURL: "http://127.0.0.1:4000/health"},
	}
	if err := receipt.Write(root, contracts.InstallReceipt{ID: "r1", Plan: plan}); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(root, contracts.GeneratedRuntimeConfigPath())
	if err := os.MkdirAll(filepath.Dir(cfgPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	section := InspectInstallation(root, state)
	if !section.OK {
		t.Fatalf("unicode/spaces installation section = %+v", section)
	}
}

func closedLoopbackPort(t *testing.T, network, addr string) string {
	t.Helper()
	ln, err := net.Listen(network, addr)
	if err != nil {
		t.Skipf("unable to bind %s %s: %v", network, addr, err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("%d", port)
}

func sha256AndSRI(data []byte) (string, string) {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), "sha256-" + base64.StdEncoding.EncodeToString(sum[:])
}

// case: S-468.9
func TestInspectMarketplaceLockLoopbackClassificationsAndReadOnly(t *testing.T) {
	platformRoot := t.TempDir()
	cacheRoot := t.TempDir()
	packagesDir := filepath.Join(cacheRoot, "marketplace", "packages")
	if err := os.MkdirAll(packagesDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(platformRoot, ".kb"), 0o700); err != nil {
		t.Fatal(err)
	}

	validBytes := []byte("valid-tarball-payload")
	validSHA, validSRI := sha256AndSRI(validBytes)
	validArchivePath := filepath.Join(packagesDir, validSHA+".tgz")
	if err := os.WriteFile(validArchivePath, validBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	missingBytes := []byte("missing-tarball-payload")
	missingSHA, missingSRI := sha256AndSRI(missingBytes)

	corruptOriginal := []byte("expected-tarball-payload")
	corruptSHA, corruptSRI := sha256AndSRI(corruptOriginal)
	corruptArchivePath := filepath.Join(packagesDir, corruptSHA+".tgz")
	corruptContents := []byte("corrupted-bytes-on-disk")
	if err := os.WriteFile(corruptArchivePath, corruptContents, 0o600); err != nil {
		t.Fatal(err)
	}

	v4Port := closedLoopbackPort(t, "tcp4", "127.0.0.1:0")
	v6Port := closedLoopbackPort(t, "tcp6", "[::1]:0")

	lock := marketplace.Lock{
		Schema: marketplace.Schema,
		Plugins: map[string]marketplace.Item{
			"@kb/valid-loopback": {
				Version:              "1.0.0",
				Source:               "marketplace",
				MarketplaceSource:    "registry",
				MarketplaceSourceURL: "http://127.0.0.1:" + v4Port + "/registry",
				ArtifactSHA256:       validSHA,
				Integrity:            validSRI,
				SignatureStatus:      "verified",
				Enabled:              true,
			},
			"@kb/missing-loopback": {
				Version:              "1.1.0",
				Source:               "marketplace",
				MarketplaceSource:    "registry",
				MarketplaceSourceURL: "http://localhost:" + v4Port + "/registry",
				ArtifactSHA256:       missingSHA,
				Integrity:            missingSRI,
				SignatureStatus:      "verified",
				Enabled:              true,
			},
			"@kb/non-loopback": {
				Version:              "2.0.0",
				Source:               "marketplace",
				MarketplaceSource:    "registry",
				MarketplaceSourceURL: "https://registry.example.test/api",
				SignatureStatus:      "verified",
				Enabled:              true,
			},
		},
		Adapters: map[string]marketplace.Item{
			"@kb/corrupt-loopback": {
				Version:              "1.2.0",
				Source:               "marketplace",
				MarketplaceSource:    "registry",
				MarketplaceSourceURL: "http://[::1]:" + v6Port + "/registry?token=loopback-query-sentinel",
				ArtifactSHA256:       corruptSHA,
				Integrity:            corruptSRI,
				SignatureStatus:      "verified",
				Enabled:              true,
			},
		},
	}
	lockPath := filepath.Join(platformRoot, ".kb", "marketplace.lock")
	lockBytes, err := json.MarshalIndent(lock, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lockPath, lockBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := InspectMarketplaceLockLoopback(platformRoot, cacheRoot)
	if err != nil {
		t.Fatalf("InspectMarketplaceLockLoopback error = %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("expected 3 loopback entries (excluding non-loopback), got %d: %#v", len(got), got)
	}
	byID := make(map[string]MarketplaceLockLoopbackEntry, len(got))
	for _, entry := range got {
		byID[entry.PackageID] = entry
		if entry.Reachable {
			t.Fatalf("expected unreachable loopback entry: %#v", entry)
		}
		if strings.Contains(entry.SourceURL, "loopback-query-sentinel") {
			t.Fatalf("sourceUrl was not redacted: %#v", entry)
		}
	}
	if e := byID["@kb/valid-loopback"]; e.Classification != LoopbackClassificationValidCachedArchive || e.CachePath != validArchivePath {
		t.Fatalf("valid-loopback = %#v", e)
	}
	if e := byID["@kb/missing-loopback"]; e.Classification != LoopbackClassificationMissingArchive || e.CachePath != filepath.Join(packagesDir, missingSHA+".tgz") {
		t.Fatalf("missing-loopback = %#v", e)
	}
	if e := byID["@kb/corrupt-loopback"]; e.Classification != LoopbackClassificationIntegrityMismatch || e.CachePath != corruptArchivePath {
		t.Fatalf("corrupt-loopback = %#v", e)
	}

	// Verify marketplace.lock and cached archives are completely unchanged.
	if after, err := os.ReadFile(lockPath); err != nil || string(after) != string(lockBytes) {
		t.Fatalf("marketplace.lock mutated: err=%v", err)
	}
	if after, err := os.ReadFile(validArchivePath); err != nil || string(after) != string(validBytes) {
		t.Fatalf("valid archive mutated: err=%v", err)
	}
	if after, err := os.ReadFile(corruptArchivePath); err != nil || string(after) != string(corruptContents) {
		t.Fatalf("corrupt archive mutated: err=%v", err)
	}
}

// case: S-468.9
func TestInspectMarketplaceLockLoopbackSendsZeroCredentials(t *testing.T) {
	const (
		npmSentinel   = "npm-secret-sentinel-s468-9"
		nodeSentinel  = "node-auth-sentinel-s468-9"
		tokenSentinel = "test-marker-s468-9"
		querySentinel = "query-token-sentinel-s468-9"
		userSentinel  = "basic-pass-sentinel-s468-9"
	)
	t.Setenv("NPM_TOKEN", npmSentinel)
	t.Setenv("NODE_AUTH_TOKEN", nodeSentinel)
	t.Setenv("KB_MARKETPLACE_TOKEN", tokenSentinel)
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")

	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		for _, header := range []string{"Authorization", "Proxy-Authorization", "Cookie"} {
			if value := r.Header.Get(header); value != "" {
				t.Errorf("loopback probe sent forbidden header %s=%q", header, value)
			}
		}
		if r.URL.RawQuery != "" {
			t.Errorf("loopback probe sent raw query %q", r.URL.RawQuery)
		}
		if raw := r.RequestURI; strings.Contains(raw, npmSentinel) || strings.Contains(raw, nodeSentinel) ||
			strings.Contains(raw, tokenSentinel) || strings.Contains(raw, querySentinel) || strings.Contains(raw, userSentinel) {
			t.Errorf("loopback probe leaked credential sentinel in request URI: %q", raw)
		}
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer server.Close()

	sourceWithCreds := strings.Replace(server.URL, "http://", "http://user:"+userSentinel+"@", 1) + "/registry?token=" + querySentinel
	platformRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(platformRoot, ".kb"), 0o700); err != nil {
		t.Fatal(err)
	}
	lock := marketplace.Lock{
		Schema: marketplace.Schema,
		Plugins: map[string]marketplace.Item{
			"@kb/live-loopback": {
				Version:              "1.0.0",
				Source:               "marketplace",
				MarketplaceSource:    "registry",
				MarketplaceSourceURL: sourceWithCreds,
				SignatureStatus:      "verified",
				Enabled:              true,
			},
		},
	}
	data, err := json.Marshal(lock)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(platformRoot, ".kb", "marketplace.lock"), data, 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := InspectMarketplaceLockLoopback(platformRoot, t.TempDir())
	if err != nil {
		t.Fatalf("InspectMarketplaceLockLoopback error = %v", err)
	}
	if requests != 1 || len(got) != 1 || !got[0].Reachable || got[0].Classification != LoopbackClassificationReachable {
		t.Fatalf("unexpected live loopback result: requests=%d entries=%#v", requests, got)
	}
	for _, secret := range []string{npmSentinel, nodeSentinel, tokenSentinel, querySentinel, userSentinel} {
		if strings.Contains(got[0].SourceURL, secret) || strings.Contains(got[0].Detail, secret) {
			t.Fatalf("loopback output leaked secret sentinel %q: %#v", secret, got[0])
		}
	}
}

// case: S-468.9
func TestInspectMarketplaceLockLoopbackSRIGoldenVectors(t *testing.T) {
	payload := []byte("golden-sri-tarball-payload")
	sum256 := sha256.Sum256(payload)
	sum384 := sha512.Sum384(payload)
	sum512 := sha512.Sum512(payload)
	sha256Hex := hex.EncodeToString(sum256[:])
	sri256 := "sha256-" + base64.StdEncoding.EncodeToString(sum256[:])
	sri384 := "sha384-" + base64.StdEncoding.EncodeToString(sum384[:])
	sri512 := "sha512-" + base64.StdEncoding.EncodeToString(sum512[:])
	bad256 := "sha256-" + base64.StdEncoding.EncodeToString(make([]byte, sha256.Size))
	bad384 := "sha384-" + base64.StdEncoding.EncodeToString(make([]byte, sha512.Size384))
	bad512 := "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, sha512.Size))

	cacheRoot := t.TempDir()
	packagesDir := filepath.Join(cacheRoot, "marketplace", "packages")
	if err := os.MkdirAll(packagesDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(packagesDir, sha256Hex+".tgz"), payload, 0o600); err != nil {
		t.Fatal(err)
	}
	closedPort := closedLoopbackPort(t, "tcp4", "127.0.0.1:0")

	cases := []struct {
		name      string
		integrity string
		want      string
	}{
		{name: "sha256-valid", integrity: sri256, want: LoopbackClassificationValidCachedArchive},
		{name: "sha256-mismatch", integrity: bad256, want: LoopbackClassificationIntegrityMismatch},
		{name: "sha384-valid", integrity: sri384, want: LoopbackClassificationValidCachedArchive},
		{name: "sha384-mismatch", integrity: bad384, want: LoopbackClassificationIntegrityMismatch},
		{name: "sha512-valid", integrity: sri512, want: LoopbackClassificationValidCachedArchive},
		{name: "sha512-mismatch", integrity: bad512, want: LoopbackClassificationIntegrityMismatch},
		{name: "multi-token-strongest-sha512-valid-ignores-weak-mismatch", integrity: bad256 + " " + bad384 + " " + sri512, want: LoopbackClassificationValidCachedArchive},
		{name: "multi-token-strongest-sha512-mismatch-fails-despite-valid-weak", integrity: sri256 + " " + sri384 + " " + bad512, want: LoopbackClassificationIntegrityMismatch},
		{name: "multi-token-sha384-valid-ignores-sha256-mismatch-and-unknown", integrity: bad256 + "\t" + sri384 + " sha999-futureDigest", want: LoopbackClassificationValidCachedArchive},
		{name: "multi-token-multiple-sha512-one-matches", integrity: bad512 + " " + sri512, want: LoopbackClassificationValidCachedArchive},
		{name: "unknown-only-fails-closed", integrity: "sha999-futureDigest", want: LoopbackClassificationIntegrityMismatch},
		{name: "sha1-only-fails-closed", integrity: "sha1-aaaaaaaaaaaaaaaaaaaaaaaaaaa=", want: LoopbackClassificationIntegrityMismatch},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			platformRoot := t.TempDir()
			if err := os.MkdirAll(filepath.Join(platformRoot, ".kb"), 0o700); err != nil {
				t.Fatal(err)
			}
			lock := marketplace.Lock{
				Schema: marketplace.Schema,
				Plugins: map[string]marketplace.Item{
					"@kb/sri-test": {
						Version:              "1.0.0",
						Source:               "marketplace",
						MarketplaceSource:    "registry",
						MarketplaceSourceURL: "http://127.0.0.1:" + closedPort + "/reg",
						ArtifactSHA256:       sha256Hex,
						Integrity:            tc.integrity,
						SignatureStatus:      "verified",
						Enabled:              true,
					},
				},
			}
			data, err := json.Marshal(lock)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(platformRoot, ".kb", "marketplace.lock"), data, 0o600); err != nil {
				t.Fatal(err)
			}
			got, err := InspectMarketplaceLockLoopback(platformRoot, cacheRoot)
			if err != nil {
				t.Fatalf("InspectMarketplaceLockLoopback error = %v", err)
			}
			if len(got) != 1 || got[0].Classification != tc.want {
				t.Fatalf("integrity %q: got %#v, want classification %q", tc.integrity, got, tc.want)
			}
		})
	}
}
