//go:build !windows

package installer_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/kb-journey/internal/fixtures"
)

var (
	compiledKBCreateOnce sync.Once
	compiledKBCreatePath string
	compiledKBCreateErr  error
	compiledKBCreateDir  string
)

func requireRealKBCreateBinary(t *testing.T) string {
	t.Helper()
	if envBin := strings.TrimSpace(os.Getenv("KB_CREATE_BIN")); envBin != "" {
		if abs, err := filepath.Abs(envBin); err == nil {
			if info, statErr := os.Stat(abs); statErr == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
				return abs
			}
		}
	}
	compiledKBCreateOnce.Do(func() {
		repoRoot, err := findRepoRoot()
		if err != nil {
			compiledKBCreateErr = err
			return
		}
		dir, err := os.MkdirTemp("", "kb-create-chaos-bin-*")
		if err != nil {
			compiledKBCreateErr = err
			return
		}
		compiledKBCreateDir = dir
		out := filepath.Join(dir, "kb-create")
		cmd := exec.Command("go", "build", "-o", out, ".")
		cmd.Dir = filepath.Join(repoRoot, "tools", "kb-create")
		if output, err := cmd.CombinedOutput(); err != nil {
			compiledKBCreateErr = fmt.Errorf("build real kb-create binary: %w\n%s", err, output)
			return
		}
		compiledKBCreatePath = out
	})
	if compiledKBCreateErr != nil {
		t.Fatalf("compile real kb-create binary: %v", compiledKBCreateErr)
	}
	return compiledKBCreatePath
}

func findRepoRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "tools", "kb-create", "go.mod")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("could not locate repository root containing tools/kb-create/go.mod")
		}
		dir = parent
	}
}

func newChaosEnv(t *testing.T) isolatedInstallerEnv {
	t.Helper()
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	xdgData := filepath.Join(base, "xdg-data")
	kbHome := filepath.Join(base, "kb-home")
	platRoot := filepath.Join(base, "platform")
	for _, dir := range []string{homeDir, xdgData, kbHome, platRoot} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	envMap := map[string]string{
		"HOME":             homeDir,
		"XDG_DATA_HOME":    xdgData,
		"KB_HOME":          kbHome,
		"KB_PLATFORM_ROOT": platRoot,
		"PATH":             os.Getenv("PATH"),
	}
	envSlice := make([]string, 0, len(envMap))
	for k, v := range envMap {
		envSlice = append(envSlice, k+"="+v)
	}
	return isolatedInstallerEnv{
		homeDir:      homeDir,
		xdgDataDir:   xdgData,
		kbHome:       kbHome,
		platformRoot: platRoot,
		gatewayURL:   "http://127.0.0.1:4100",
		envMap:       envMap,
		envSlice:     envSlice,
	}
}

func runRawKBCreateJSON(t *testing.T, bin string, iso isolatedInstallerEnv, args ...string) (map[string]any, int, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = iso.homeDir
	cmd.Env = iso.envSlice
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	code := 0
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			t.Fatalf("exec kb-create %v failed: %v\nstdout=%s\nstderr=%s", args, err, stdout.String(), stderr.String())
		}
	}
	raw := strings.TrimSpace(stdout.String())
	if raw == "" {
		raw = strings.TrimSpace(stderr.String())
	}
	var payload map[string]any
	if decErr := json.Unmarshal([]byte(stdout.String()), &payload); decErr != nil {
		t.Fatalf("kb-create %v did not emit valid JSON (exit=%d): %v\nstdout=%s\nstderr=%s",
			args, code, decErr, stdout.String(), stderr.String())
	}
	return payload, code, raw
}

func writeOwnershipRecord(t *testing.T, platRoot string) {
	t.Helper()
	data := `{"schema":"kb.create.installation-owner/v1","installationId":"00112233445566778899aabbccddeeff"}` + "\n"
	if err := os.WriteFile(filepath.Join(platRoot, "ownership.json"), []byte(data), 0o600); err != nil {
		t.Fatalf("write ownership.json: %v", err)
	}
}

// TestRealChaosCorruptReceipt verifies that the real kb-create binary fails
// closed with structured JSON diagnostics (never panicking or reporting healthy)
// when current/.kb/v2/receipt.json is corrupted.
// case: S-025.1
func TestRealChaosCorruptReceipt(t *testing.T) {
	bin := requireRealKBCreateBinary(t)
	iso := newChaosEnv(t)

	receiptDir := filepath.Join(iso.platformRoot, "current", ".kb", "v2")
	if err := os.MkdirAll(receiptDir, 0o700); err != nil {
		t.Fatalf("mkdir receipt dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(receiptDir, "receipt.json"), []byte("{broken-json"), 0o600); err != nil {
		t.Fatalf("write corrupt receipt: %v", err)
	}

	docPayload, docCode, docRaw := runRawKBCreateJSON(t, bin, iso, "doctor", "--platform-root", iso.platformRoot, "--json")
	if docCode == 0 || docPayload["ok"] != false {
		t.Fatalf("doctor must fail closed on corrupt receipt (exit=%d): %s", docCode, docRaw)
	}
	errObj, _ := docPayload["error"].(map[string]any)
	if errObj == nil || errObj["code"] == "" {
		t.Fatalf("doctor must return structured error envelope on corrupt receipt: %s", docRaw)
	}

	statusPayload, statusCode, statusRaw := runRawKBCreateJSON(t, bin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if statusCode == 0 || statusPayload["ok"] != false {
		t.Fatalf("status must fail closed on corrupt receipt (exit=%d): %s", statusCode, statusRaw)
	}
}

// TestRealChaosCorruptStateAndAbandonedStage verifies that corrupted
// state/kb.config.jsonc, corrupted .kb/marketplace.lock, and a dangling
// .stage-interrupted-* directory never panic or silently delete active state.
// case: S-392.2
func TestRealChaosCorruptStateAndAbandonedStage(t *testing.T) {
	bin := requireRealKBCreateBinary(t)
	iso := newChaosEnv(t)

	writeOwnershipRecord(t, iso.platformRoot)
	versionDir := filepath.Join(iso.platformRoot, "versions", "v-active")
	stageDir := filepath.Join(iso.platformRoot, ".stage-interrupted-001")
	for _, dir := range []string{
		filepath.Join(versionDir, ".kb", "v2"),
		filepath.Join(iso.platformRoot, "state"),
		stageDir,
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	if err := os.Symlink(versionDir, filepath.Join(iso.platformRoot, "current")); err != nil {
		t.Fatalf("symlink current: %v", err)
	}
	if err := os.WriteFile(filepath.Join(versionDir, ".kb", "v2", "receipt.json"), []byte("{corrupt"), 0o600); err != nil {
		t.Fatalf("write corrupt receipt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(iso.platformRoot, "state", "kb.config.jsonc"), []byte("{not-valid-jsonc"), 0o600); err != nil {
		t.Fatalf("write corrupt kb.config.jsonc: %v", err)
	}
	if err := os.WriteFile(filepath.Join(versionDir, ".kb", "marketplace.lock"), []byte("not-json\n"), 0o600); err != nil {
		t.Fatalf("write corrupt marketplace.lock: %v", err)
	}
	if err := os.WriteFile(filepath.Join(stageDir, "partial.txt"), []byte("interrupted"), 0o600); err != nil {
		t.Fatalf("write stage marker: %v", err)
	}

	docPayload, docCode, docRaw := runRawKBCreateJSON(t, bin, iso, "doctor", "--platform-root", iso.platformRoot, "--json")
	if docCode == 0 || docPayload["ok"] != false {
		t.Fatalf("doctor must report failure on corrupt config/lock/receipt (exit=%d): %s", docCode, docRaw)
	}
	// Verify current symlink still points to versionDir (never destroyed by read-only doctor).
	target, err := os.Readlink(filepath.Join(iso.platformRoot, "current"))
	if err != nil || target != versionDir {
		t.Fatalf("current symlink altered by doctor: target=%q err=%v", target, err)
	}
}

func buildMinimalPackageTarball(t *testing.T, name, version string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	pkgJSON, err := json.Marshal(map[string]any{
		"name":    name,
		"version": version,
		"main":    "dist/index.js",
	})
	if err != nil {
		t.Fatalf("marshal package.json for %s: %v", name, err)
	}
	files := []struct {
		path string
		body []byte
	}{
		{path: "package/package.json", body: pkgJSON},
		{path: "package/dist/index.js", body: []byte("export const ok = true;\n")},
	}
	for _, f := range files {
		hdr := &tar.Header{
			Name: f.path,
			Mode: 0o644,
			Size: int64(len(f.body)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("write tar header %s: %v", f.path, err)
		}
		if _, err := tw.Write(f.body); err != nil {
			t.Fatalf("write tar body %s: %v", f.path, err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	if err := gw.Close(); err != nil {
		t.Fatalf("close gzip: %v", err)
	}
	return buf.Bytes()
}

func writeValidPlanReleaseIndex(t *testing.T, dir, version string) string {
	t.Helper()
	platformLabel := "platform@" + version
	sdkLabel := "sdk@" + version

	pkgDir := t.TempDir()
	platformArchive := buildMinimalPackageTarball(t, "@kb-labs/platform", version)
	sdkArchive := buildMinimalPackageTarball(t, "@kb-labs/sdk", version)
	if err := os.WriteFile(filepath.Join(pkgDir, "platform.tgz"), platformArchive, 0o600); err != nil {
		t.Fatalf("write platform tarball: %v", err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "sdk.tgz"), sdkArchive, 0o600); err != nil {
		t.Fatalf("write sdk tarball: %v", err)
	}
	platSum := sha256.Sum256(platformArchive)
	platSHA := hex.EncodeToString(platSum[:])
	sdkSum := sha256.Sum256(sdkArchive)
	sdkSHA := hex.EncodeToString(sdkSum[:])
	binSum := sha256.Sum256([]byte("kb-create-binary@" + version))
	binSHA := hex.EncodeToString(binSum[:])

	sealedProv, err := artifacts.SealPackageProvenance(pkgDir, []artifacts.PackageManifestInput{
		{Package: "@kb-labs/platform", Version: version, Tarball: "platform.tgz"},
		{Package: "@kb-labs/sdk", Version: version, Tarball: "sdk.tgz"},
	}, "kb-journey-phase1")
	if err != nil {
		t.Fatalf("SealPackageProvenance: %v", err)
	}
	provenance := make([]catalog.ArtifactProvenance, 0, len(sealedProv))
	for _, item := range sealedProv {
		provenance = append(provenance, catalog.ArtifactProvenance{
			Package: item.Package,
			Version: item.Version,
			ArtifactProvenance: contracts.ArtifactProvenance{
				SourceRevision: item.SourceRevision,
				Integrity:      item.Integrity,
				DistSHA256:     item.DistSHA256,
				ContentScope:   item.ContentScope,
				PackageSHA256:  item.PackageSHA256,
			},
		})
	}

	source := catalog.Catalog{
		Schema: catalog.Schema,
		Channels: map[contracts.Channel]string{
			contracts.ChannelStable: version,
		},
		Compatibility: &catalog.CompatibilityMatrix{
			Schema: catalog.CompatibilitySchema,
			Labels: []catalog.CompatibilityLabel{
				{
					ID:          platformLabel,
					Kind:        "platform",
					ArtifactID:  "platform",
					Version:     version,
					Requires:    []catalog.CompatibilityRelation{{Label: sdkLabel}},
					Status:      "prepared",
					ValidatedBy: []string{"kb-journey-phase1"},
				},
				{
					ID:          sdkLabel,
					Kind:        "sdk",
					ArtifactID:  "sdk",
					Version:     version,
					Status:      "prepared",
					ValidatedBy: []string{"kb-journey-phase1"},
				},
				{
					ID:          fmt.Sprintf("binary:kb-create@%s:%s/%s", version, runtime.GOOS, runtime.GOARCH),
					Kind:        "binary",
					ArtifactID:  "kb-create",
					Version:     version,
					Requires:    []catalog.CompatibilityRelation{{Label: platformLabel}, {Label: sdkLabel}},
					Status:      "prepared",
					ValidatedBy: []string{"kb-journey-phase1"},
				},
			},
		},
		Platforms: []catalog.PlatformBundle{
			{
				ID:       "platform",
				Version:  version,
				Package:  "@kb-labs/platform",
				Tarball:  "https://registry.example.invalid/platform-" + version + ".tgz",
				SHA256:   platSHA,
				SDKRange: version,
				Host: &contracts.HostSpec{
					Command:   "node",
					Args:      []string{"./dist/host.js"},
					HealthURL: "http://127.0.0.1:4100/health",
				},
				Profiles: map[string]contracts.ServiceGraph{
					"default": {
						PlatformVersion: version,
						Profile:         "default",
						Services: []contracts.Service{
							{ID: "gateway", Command: "gateway", Port: 4100, Required: true, DependsOn: []string{"rest"}},
							{ID: "rest", Command: "rest", Port: 4101, Required: true},
							{ID: "marketplace", Command: "marketplace", Required: true},
							{ID: "marketplace-registry", Command: "marketplace-registry", Required: true, DependsOn: []string{"state-daemon"}},
							{ID: "state-daemon", Command: "state-daemon", Required: true},
							{ID: "workflow", Command: "workflow"},
							{ID: "mcp-daemon", Command: "mcp-daemon"},
							{ID: "studio", Command: "studio", DependsOn: []string{"gateway"}},
						},
					},
				},
				Config: []contracts.ConfigRequirement{
					{ID: "gateway.access.mode", Path: "/gateway/access/mode", Default: "\"local\""},
					{ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{"gateway":{"url":"http://127.0.0.1:4100"},"rest":{"url":"http://127.0.0.1:5050"},"workflow":{"url":"http://127.0.0.1:7778"},"marketplace":{"url":"http://127.0.0.1:5070"},"studio":{"url":"http://127.0.0.1:3000"},"mcp-daemon":{"url":"http://127.0.0.1:7779"}}}}`},
				},
				ServiceSelection: &catalog.ServiceSelectionMetadata{
					BaselineServices: []string{"gateway", "marketplace", "marketplace-registry", "rest", "state-daemon"},
					OptionalComponents: map[string][]string{
						"workflow": {"workflow"},
						"mcp":      {"mcp-daemon"},
						"studio":   {"studio"},
					},
				},
				Binaries: []catalog.Binary{
					{
						ID:       "kb-create",
						OS:       runtime.GOOS,
						Arch:     runtime.GOARCH,
						URL:      "https://registry.example.invalid/kb-create-" + version,
						SHA256:   binSHA,
						Filename: "kb-create",
					},
				},
			},
		},
		SDKs: []catalog.Component{
			{
				ID:      "sdk",
				Version: version,
				Package: "@kb-labs/sdk",
				Tarball: "https://registry.example.invalid/sdk-" + version + ".tgz",
				SHA256:  sdkSHA,
			},
		},
		Provenance: provenance,
	}

	sealed, err := catalog.Seal(source)
	if err != nil {
		t.Fatalf("seal release index fixture: %v", err)
	}
	data, err := json.MarshalIndent(sealed, "", "  ")
	if err != nil {
		t.Fatalf("marshal sealed release index: %v", err)
	}
	outPath := filepath.Join(dir, "release-index.json")
	if err := os.WriteFile(outPath, append(data, '\n'), 0o644); err != nil {
		t.Fatalf("write release index: %v", err)
	}
	return outPath
}

// TestRealChaosOccupiedGatewayPort verifies that planning against an already
// bound TCP port never disrupts or terminates the foreign listener and leaves
// ambient user state untouched.
// case: S-392.3
func TestRealChaosOccupiedGatewayPort(t *testing.T) {
	bin := requireRealKBCreateBinary(t)
	repoRoot, err := findRepoRoot()
	if err != nil {
		t.Fatalf("findRepoRoot: %v", err)
	}
	contracts, err := fixtures.LoadContracts(repoRoot)
	if err != nil {
		t.Fatalf("LoadContracts: %v", err)
	}
	indexPath := writeValidPlanReleaseIndex(t, t.TempDir(), contracts.PlatformVersion)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen occupied port: %v", err)
	}
	defer func() { _ = ln.Close() }()
	port := ln.Addr().(*net.TCPAddr).Port
	gatewayURL := fmt.Sprintf("http://127.0.0.1:%d", port)

	ambientBefore := captureAmbientSnapshots(t)
	iso := newChaosEnv(t)
	iso.gatewayURL = gatewayURL

	payload, code, raw := runRawKBCreateJSON(t, bin, iso,
		"plan",
		"--index", indexPath,
		"--platform-root", iso.platformRoot,
		"--gateway-url", gatewayURL,
		"--json",
	)
	if code != 0 && payload["ok"] != false {
		t.Fatalf("unexpected non-structured response from plan on occupied port (exit=%d): %s", code, raw)
	}

	// Foreign listener must remain healthy and accept a fresh TCP connection.
	accepted := make(chan struct{}, 1)
	go func() {
		conn, accErr := ln.Accept()
		if accErr == nil {
			_ = conn.Close()
			accepted <- struct{}{}
		}
	}()
	conn, dialErr := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 2*time.Second)
	if dialErr != nil {
		t.Fatalf("foreign listener on port %d disrupted after kb-create plan: %v", port, dialErr)
	}
	_ = conn.Close()
	select {
	case <-accepted:
	case <-time.After(2 * time.Second):
		t.Fatalf("foreign listener on port %d did not accept connection after kb-create plan", port)
	}

	assertAmbientSnapshotsUnchanged(t, ambientBefore)
}

// TestRealComponentAndProfileMatrix verifies that the real kb-create binary
// resolves valid installation plans across component/profile combinations
// without touching ambient ~/.kb or ~/.local/share/kb-create directories.
// case: S-348.1
func TestRealComponentAndProfileMatrix(t *testing.T) {
	bin := requireRealKBCreateBinary(t)
	repoRoot, err := findRepoRoot()
	if err != nil {
		t.Fatalf("findRepoRoot: %v", err)
	}
	contracts, err := fixtures.LoadContracts(repoRoot)
	if err != nil {
		t.Fatalf("LoadContracts: %v", err)
	}
	indexPath := writeValidPlanReleaseIndex(t, t.TempDir(), contracts.PlatformVersion)

	ambientBefore := captureAmbientSnapshots(t)

	matrix := []struct {
		name         string
		args         []string
		wantIncluded []string
		wantExcluded []string
	}{
		{
			name:         "minimal-empty-components",
			args:         []string{"--components", ""},
			wantIncluded: []string{"gateway", "rest", "state-daemon"},
			wantExcluded: []string{"workflow", "mcp-daemon", "studio"},
		},
		{
			name:         "workflow-only",
			args:         []string{"--components", "workflow"},
			wantIncluded: []string{"gateway", "workflow"},
			wantExcluded: []string{"mcp-daemon", "studio"},
		},
		{
			name:         "default-explore-scenario",
			args:         []string{"--service-profile", "default", "--scenario", "explore"},
			wantIncluded: []string{"gateway", "rest"},
		},
		{
			name:         "full-workflow-mcp-studio",
			args:         []string{"--components", "workflow,mcp,studio"},
			wantIncluded: []string{"gateway", "workflow", "mcp-daemon", "studio"},
		},
	}

	for _, tc := range matrix {
		t.Run(tc.name, func(t *testing.T) {
			iso := newChaosEnv(t)
			args := append([]string{
				"plan",
				"--index", indexPath,
				"--platform-root", iso.platformRoot,
				"--gateway-url", iso.gatewayURL,
				"--json",
			}, tc.args...)
			payload, code, raw := runRawKBCreateJSON(t, bin, iso, args...)
			if code != 0 || payload["ok"] != true {
				t.Fatalf("plan %s failed (exit=%d): %s", tc.name, code, raw)
			}
			serviceIDs := extractPlannedServiceIDs(payload)
			for _, id := range tc.wantIncluded {
				if !serviceIDs[id] {
					t.Errorf("plan %s missing expected service %q (got=%v, raw=%s)", tc.name, id, serviceIDs, raw)
				}
			}
			for _, id := range tc.wantExcluded {
				if serviceIDs[id] {
					t.Errorf("plan %s unexpectedly included service %q (got=%v)", tc.name, id, serviceIDs)
				}
			}
		})
	}

	assertAmbientSnapshotsUnchanged(t, ambientBefore)
}

func extractPlannedServiceIDs(payload map[string]any) map[string]bool {
	ids := make(map[string]bool)
	planObj, _ := payload["plan"].(map[string]any)
	if planObj == nil {
		if data, ok := payload["data"].(map[string]any); ok {
			planObj, _ = data["plan"].(map[string]any)
			if planObj == nil {
				planObj = data
			}
		}
	}
	if planObj == nil {
		return ids
	}
	graph, _ := planObj["serviceGraph"].(map[string]any)
	if graph == nil {
		return ids
	}
	services, _ := graph["services"].([]any)
	for _, entry := range services {
		if svc, ok := entry.(map[string]any); ok {
			if id, ok := svc["id"].(string); ok && id != "" {
				ids[id] = true
			}
		}
	}
	return ids
}
