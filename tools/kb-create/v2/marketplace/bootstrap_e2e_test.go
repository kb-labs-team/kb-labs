package marketplace_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/render"
	"github.com/kb-labs/create/v2/resolve"
	"github.com/kb-labs/create/v2/versionroot"
	"gopkg.in/yaml.v3"
)

type journeyArchive struct {
	name, version, filename, sha256, integrity string
	bytes                                      []byte
	manifest                                   map[string]any
}

type journeyRegistry struct {
	server   *httptest.Server
	packages map[string]map[string]*journeyArchive
	fallback string
	client   *http.Client
}

const journeyLifecycleStageTimeout = 12 * time.Minute

func runJourneyLifecycleStage(t *testing.T, diagnosticsDir, name string, budget time.Duration, run func(context.Context) error) error {
	t.Helper()
	started := time.Now()
	writeJourneyLifecycleDiagnostic(diagnosticsDir, map[string]any{
		"stage": name, "status": "start", "budgetSeconds": int(budget.Seconds()),
		"startedAt": started.UTC().Format(time.RFC3339),
	})
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()
	err := run(ctx)
	result := map[string]any{
		"stage": name, "status": "complete", "elapsedSeconds": int(time.Since(started).Seconds()),
	}
	if err != nil {
		result["status"] = "failed"
		result["errorType"] = fmt.Sprintf("%T", err)
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			result["timeout"] = true
		}
	}
	writeJourneyLifecycleDiagnostic(diagnosticsDir, result)
	return err
}

func writeJourneyLifecycleDiagnostic(diagnosticsDir string, record map[string]any) {
	// CI diagnostics are best-effort and must not change the lifecycle result.
	if diagnosticsDir == "" {
		return
	}
	if err := os.MkdirAll(diagnosticsDir, 0o700); err != nil {
		return
	}
	encoded, err := json.Marshal(record)
	if err != nil {
		return
	}
	file, err := os.OpenFile(filepath.Join(diagnosticsDir, "lifecycle-stages.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		return
	}
	_, _ = file.Write(append(encoded, '\n'))
	_ = file.Close()
}

func TestJourneyLifecycleStageRecordsBoundedTimeout(t *testing.T) {
	diagnosticsDir := t.TempDir()
	err := runJourneyLifecycleStage(t, diagnosticsDir, "fixture-timeout", 20*time.Millisecond, func(ctx context.Context) error {
		<-ctx.Done()
		return ctx.Err()
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("stage error = %v, want deadline exceeded", err)
	}
	data, err := os.ReadFile(filepath.Join(diagnosticsDir, "lifecycle-stages.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	lines := bytes.Split(bytes.TrimSpace(data), []byte{'\n'})
	if len(lines) != 2 {
		t.Fatalf("diagnostic records = %d, want start and finish", len(lines))
	}
	var finished struct {
		Status    string `json:"status"`
		Timeout   bool   `json:"timeout"`
		Elapsed   int    `json:"elapsedSeconds"`
		ErrorType string `json:"errorType"`
	}
	if err := json.Unmarshal(lines[1], &finished); err != nil {
		t.Fatal(err)
	}
	if finished.Status != "failed" || !finished.Timeout || finished.ErrorType == "" {
		t.Fatalf("stage failure diagnostic = %#v", finished)
	}
}

// TestMarketplaceBootstrapUsesPreparedCandidateLifecycle runs only in the
// Journey prepare job. The candidate-runtime-root command has already
// installed the real sealed platform package graph into contentRoot; this
// test then exercises the compiled Marketplace app from that stage, actual
// candidate adapter tarballs, version-root activation, update and offline
// rollback without linking to the checkout or copying node_modules.
// case: S-375.7
func TestMarketplaceBootstrapUsesPreparedCandidateLifecycle(t *testing.T) {
	candidateDir := requiredJourneyEnv(t, "KB_MARKETPLACE_CANDIDATE_DIR")
	packagesDir := requiredJourneyEnv(t, "KB_MARKETPLACE_PACKAGES_DIR")
	installRoot := requiredJourneyEnv(t, "KB_MARKETPLACE_LIFECYCLE_ROOT")
	contentRoot := requiredJourneyEnv(t, "KB_MARKETPLACE_LIFECYCLE_CONTENT_ROOT")
	sharedRegistryURL := requiredJourneyEnv(t, "KB_MARKETPLACE_SHARED_REGISTRY_URL")
	diagnosticsDir := os.Getenv("KB_MARKETPLACE_LIFECYCLE_DIAGNOSTICS_DIR")

	initialIndex := filepath.Join(candidateDir, "release-index.json")
	updateIndex := filepath.Join(candidateDir, "release-index-update-healthy-host.json")
	updatePackages := filepath.Join(candidateDir, "healthy-host-packages")
	initialCatalog, err := catalog.LoadFile(initialIndex)
	if err != nil {
		t.Fatalf("load prepared candidate index: %v", err)
	}
	updateCatalog, err := catalog.LoadFile(updateIndex)
	if err != nil {
		t.Fatalf("load prepared healthy-host update index: %v", err)
	}
	if len(initialCatalog.MarketplaceDefaults) == 0 {
		t.Fatal("prepared candidate index has no Marketplace defaults")
	}
	if len(updateCatalog.MarketplaceDefaults) == 0 {
		t.Fatal("prepared update index has no Marketplace defaults")
	}

	registry := newJourneyRegistry(t, sharedRegistryURL, packagesDir, updatePackages)
	defer registry.server.Close()
	verifyJourneyDefaults(t, initialCatalog, registry)
	verifyJourneyDefaults(t, updateCatalog, registry)
	layout, err := versionroot.New(installRoot)
	if err != nil {
		t.Fatal(err)
	}
	sharedCache, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		t.Fatal(err)
	}
	stage := filepath.Clean(contentRoot)
	if _, err := os.Stat(filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")); err != nil {
		t.Fatalf("candidate stage does not contain its Marketplace app artifact: %v", err)
	}

	initialReceipt, err := receipt.Read(stage)
	if err != nil {
		t.Fatalf("read candidate stage receipt: %v", err)
	}
	installationID, err := versionroot.InstallationIDForPath(stage)
	if err != nil {
		t.Fatalf("resolve prepared lifecycle install identity: %v", err)
	}
	if initialReceipt.InstallationID != "" && initialReceipt.InstallationID != installationID {
		t.Fatalf("candidate stage receipt identity %q does not match lifecycle root %q", initialReceipt.InstallationID, installationID)
	}
	// candidate-runtime-root creates the real initial ownership record but its
	// receipt is only used for import checks. Bind that receipt to the install
	// identity before exercising versionroot activation in this lifecycle test.
	initialReceipt.InstallationID = installationID
	initialVersion := initialReceipt.Plan.ServiceGraph.PlatformVersion
	if initialCatalog.Channels[contracts.ChannelStable] != initialVersion {
		t.Fatalf("candidate stage platform=%s, release index stable=%s", initialVersion, initialCatalog.Channels[contracts.ChannelStable])
	}
	assertPlanDefaultsMatchCatalog(t, initialCatalog, initialReceipt.Plan.MarketplaceDefaults)
	assertMarketplaceRuntimeClosure(t, initialReceipt.Plan.MarketplaceDefaults)
	initialPins := localizeJourneyPins(initialReceipt.Plan.MarketplaceDefaults, registry.server.URL)
	sealedInitial := bootstrapArtifacts(initialReceipt.Plan.Artifacts)
	if len(sealedInitial) == 0 {
		t.Fatal("candidate stage receipt contains no sealed package artifacts")
	}
	initialReceipt.Plan.Request.MarketplaceSources = &contracts.MarketplaceSources{NpmURL: registry.server.URL}
	if _, err := render.Write(initialReceipt.Plan); err != nil {
		t.Fatalf("render initial candidate config before Marketplace bootstrap: %v", err)
	}

	lease, err := marketplace.AcquireMutationLease(context.Background(), installRoot)
	if err != nil {
		t.Fatalf("acquire initial Marketplace mutation lease: %v", err)
	}
	defer func() {
		if err := lease.Release(); err != nil {
			t.Errorf("release Marketplace mutation lease: %v", err)
		}
	}()
	bootstrap, diagnosticWorkDir := journeyDiagnosticBootstrapper(t, layout, registry.server.URL, sharedRegistryURL)
	bootstrap.MutationLock = lease.Token()
	var initialInstalls []contracts.MarketplaceInstallRecord
	err = runJourneyLifecycleStage(t, diagnosticWorkDir, "initial-install-bootstrap", journeyLifecycleStageTimeout, func(ctx context.Context) error {
		var runErr error
		initialInstalls, runErr = bootstrap.Bootstrap(ctx, stage, initialPins, nil, sealedInitial, initialReceipt.Plan.PlatformRuntimeArtifacts)
		return runErr
	})
	if err != nil {
		if diagnosticsDir != "" {
			preserveMarketplaceBootstrapInputs(t, diagnosticsDir, diagnosticWorkDir, initialIndex, updateIndex, packagesDir)
		}
		t.Fatalf("Go→Node bootstrap against prepared candidate: %v; safe lifecycle diagnostics: %s", err, journeyBootstrapFailureDetails(diagnosticWorkDir))
	}
	initialReceipt.MarketplaceInstalls = initialInstalls
	if err := receipt.Write(stage, initialReceipt); err != nil {
		t.Fatalf("write initial Marketplace provenance receipt: %v", err)
	}
	assertMarketplaceProvisioning(t, stage, initialPins, initialReceipt.Plan.PlatformRuntimeArtifacts, initialReceipt.Plan.PlatformRuntimeProviders, sharedCache)
	assertSQLitePrebuiltRuntimeLoads(t, stage)
	if _, err := layout.ActivateInitial(stage, initialVersion, initialReceipt.Plan.PlanHash); err != nil {
		t.Fatalf("commit prepared StageInitial: %v", err)
	}
	activeV1, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	assertMarketplaceProvisioning(t, activeV1, initialPins, initialReceipt.Plan.PlatformRuntimeArtifacts, initialReceipt.Plan.PlatformRuntimeProviders, sharedCache)
	preservedV1, err := marketplace.SnapshotPreservedEntries(activeV1)
	if err != nil {
		t.Fatalf("snapshot initial Marketplace lock: %v", err)
	}

	updateStage, err := layout.Stage()
	if err != nil {
		t.Fatalf("stage healthy-host update: %v", err)
	}
	assertStageHasNoSharedCacheProjection(t, updateStage)
	updateRequest := initialReceipt.Plan.Request
	updateVersion := updateCatalog.Channels[contracts.ChannelStable]
	updateRequest.Platform = contracts.VersionSelector{Version: updateVersion}
	if sdkVersion := catalog.PlatformSDKVersion(updateCatalog, updateVersion); sdkVersion != "" {
		updateRequest.SDK = contracts.VersionSelector{Version: sdkVersion}
	}
	updateRequest.MarketplaceSources = &contracts.MarketplaceSources{NpmURL: registry.server.URL}
	updateRequest.PlatformRoot = updateStage
	updateRequest.Source = contracts.SourceRegistry
	updatePlan, err := resolve.PlanWith(updateRequest, updateCatalog, resolve.Options{
		Registry: registry.server.URL, MarketplaceNpmURL: registry.server.URL,
		Operation: resolve.OperationUpdate, OS: runtime.GOOS, Arch: runtime.GOARCH,
	})
	if err != nil {
		t.Fatalf("resolve prepared healthy-host update: %v", err)
	}
	if len(updatePlan.MarketplaceDefaults) == 0 {
		t.Fatal("healthy-host update plan lost Marketplace defaults")
	}
	assertPlanDefaultsMatchCatalog(t, updateCatalog, updatePlan.MarketplaceDefaults)
	assertMarketplaceDefaultsAdvanced(t, initialCatalog.MarketplaceDefaults, updatePlan.MarketplaceDefaults)
	updatePins := localizeJourneyPins(updatePlan.MarketplaceDefaults, registry.server.URL)
	if err := runJourneyLifecycleStage(t, diagnosticWorkDir, "healthy-update-package-install", journeyLifecycleStageTimeout, func(ctx context.Context) error {
		return installJourneyPlan(ctx, t, layout, updateStage, updatePlan, updateCatalog, initialCatalog, registry, sharedRegistryURL, updatePackages)
	}); err != nil {
		t.Fatalf("install exact healthy-host candidate artifacts: %v; safe lifecycle diagnostics: %s", err, journeyBootstrapFailureDetails(diagnosticWorkDir))
	}
	if _, err := render.Write(updatePlan); err != nil {
		t.Fatalf("render healthy-host candidate config before Marketplace bootstrap: %v", err)
	}
	sealedUpdate := bootstrapArtifacts(updatePlan.Artifacts)
	var updateInstalls []contracts.MarketplaceInstallRecord
	err = runJourneyLifecycleStage(t, diagnosticWorkDir, "healthy-update-bootstrap", journeyLifecycleStageTimeout, func(ctx context.Context) error {
		var runErr error
		updateInstalls, runErr = bootstrap.Bootstrap(ctx, updateStage, updatePins, preservedV1, sealedUpdate, updatePlan.PlatformRuntimeArtifacts)
		return runErr
	})
	if err != nil {
		t.Fatalf("Go→Node bootstrap during candidate update: %v; safe lifecycle diagnostics: %s", err, journeyBootstrapFailureDetails(diagnosticWorkDir))
	}
	updateReceipt := initialReceipt
	updateReceipt.ID = "marketplace-lifecycle-healthy-host"
	updateReceipt.CreatedAt = time.Now().UTC()
	updateReceipt.Plan = updatePlan
	updateReceipt.MarketplaceInstalls = updateInstalls
	if err := receipt.Write(updateStage, updateReceipt); err != nil {
		t.Fatalf("write healthy-host update receipt: %v", err)
	}
	assertMarketplaceProvisioning(t, updateStage, updatePins, updatePlan.PlatformRuntimeArtifacts, updatePlan.PlatformRuntimeProviders, sharedCache)
	assertSQLitePrebuiltRuntimeLoads(t, updateStage)
	if _, err := layout.ActivateUpdate(updateStage, updatePlan.ServiceGraph.PlatformVersion, updatePlan.PlanHash, activeV1, versionroot.UpdateMetadata{SnapshotID: "marketplace-lifecycle-update"}); err != nil {
		t.Fatalf("activate prepared healthy-host update: %v", err)
	}
	activeV2, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	assertMarketplaceProvisioning(t, activeV2, updatePins, updatePlan.PlatformRuntimeArtifacts, updatePlan.PlatformRuntimeProviders, sharedCache)
	assertSQLitePrebuiltRuntimeLoads(t, activeV2)

	rollbackStage, err := layout.Stage()
	if err != nil {
		t.Fatalf("stage offline rollback: %v", err)
	}
	assertStageHasNoSharedCacheProjection(t, rollbackStage)
	rollbackPlan := initialReceipt.Plan
	rollbackPlan.Request.PlatformRoot = rollbackStage
	assertPlanDefaultsMatchCatalog(t, initialCatalog, rollbackPlan.MarketplaceDefaults)
	assertMarketplaceRuntimeClosure(t, rollbackPlan.MarketplaceDefaults)
	rollbackPins := localizeJourneyPins(initialReceipt.Plan.MarketplaceDefaults, registry.server.URL)
	assertMarketplaceDefaultsMatch(t, initialPins, rollbackPins)
	for _, name := range []string{"package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".kb/marketplace.lock", contracts.GeneratedRuntimeConfigPath()} {
		if err := copyJourneyFile(filepath.Join(activeV1, name), filepath.Join(rollbackStage, name)); err != nil {
			t.Fatalf("restore historical package-manager snapshot file %s: %v", name, err)
		}
	}
	registry.server.Close()
	bootstrap.Offline = true
	if err := runJourneyLifecycleStage(t, diagnosticWorkDir, "offline-rollback-package-restore", journeyLifecycleStageTimeout, func(ctx context.Context) error {
		return restoreJourneyPlan(ctx, t, layout, rollbackStage, rollbackPlan, initialCatalog, sharedRegistryURL)
	}); err != nil {
		t.Fatalf("restore historical frozen platform package graph offline: %v; safe lifecycle diagnostics: %s", err, journeyBootstrapFailureDetails(diagnosticWorkDir))
	}
	rollbackReceipt := initialReceipt
	rollbackReceipt.Plan.Request.PlatformRoot = rollbackStage
	var rollbackInstalls []contracts.MarketplaceInstallRecord
	err = runJourneyLifecycleStage(t, diagnosticWorkDir, "offline-rollback-bootstrap", journeyLifecycleStageTimeout, func(ctx context.Context) error {
		var runErr error
		rollbackInstalls, runErr = bootstrap.Bootstrap(ctx, rollbackStage, rollbackPins, preservedV1, sealedInitial, initialReceipt.Plan.PlatformRuntimeArtifacts)
		return runErr
	})
	if err != nil {
		t.Fatalf("Go→Node offline rollback bootstrap with registry stopped: %v; safe lifecycle diagnostics: %s", err, journeyBootstrapFailureDetails(diagnosticWorkDir))
	}
	rollbackReceipt.MarketplaceInstalls = rollbackInstalls
	if err := receipt.Write(rollbackStage, rollbackReceipt); err != nil {
		t.Fatalf("write rollback target receipt: %v", err)
	}
	assertMarketplaceProvisioning(t, rollbackStage, rollbackPins, initialReceipt.Plan.PlatformRuntimeArtifacts, initialReceipt.Plan.PlatformRuntimeProviders, sharedCache)
	activation, err := layout.ActivateRollback(rollbackStage, activeV2, versionroot.UpdateMetadata{SnapshotID: "marketplace-lifecycle-rollback"})
	if err != nil {
		t.Fatalf("activate offline rollback: %v", err)
	}
	if err := activation.Commit(); err != nil {
		t.Fatalf("commit offline rollback: %v", err)
	}
	finalRoot, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	assertMarketplaceProvisioning(t, finalRoot, rollbackPins, initialReceipt.Plan.PlatformRuntimeArtifacts, initialReceipt.Plan.PlatformRuntimeProviders, sharedCache)
	assertSQLitePrebuiltRuntimeLoads(t, finalRoot)
}

func journeyDiagnosticBootstrapper(t *testing.T, layout versionroot.Layout, candidateRegistryURL, sharedRegistryURL string) (marketplace.MachineBootstrapper, string) {
	t.Helper()
	corepackHome := filepath.Join(layout.PackageManagerStateDir(), "corepack")
	nodePath, pnpmScript, err := toolchain.PnpmExecutableAt(corepackHome)
	if err != nil {
		t.Fatalf("resolve pinned pnpm for lifecycle diagnostics: %v", err)
	}
	diagnosticsDir := strings.TrimSpace(os.Getenv("KB_MARKETPLACE_LIFECYCLE_DIAGNOSTICS_DIR"))
	if diagnosticsDir == "" {
		diagnosticsDir = t.TempDir()
	}
	_ = os.MkdirAll(diagnosticsDir, 0o700)
	noBuildToolsPath := journeyPathWithoutNativeBuildTools(t, nodePath)
	wrapperPath := filepath.Join(t.TempDir(), "pnpm-diagnostic-wrapper.cjs")
	if err := os.WriteFile(wrapperPath, []byte(journeyDiagnosticPnpmWrapperSource()), 0o600); err != nil {
		t.Fatalf("write test-only pnpm diagnostic wrapper: %v", err)
	}
	return marketplace.MachineBootstrapper{
		NodePath: nodePath, PnpmScript: wrapperPath,
		Runner: func(ctx context.Context, invocation toolchain.Invocation) (toolchain.Result, error) {
			input, readErr := readJourneyInvocationInput(invocation.Stdin)
			if readErr != nil {
				return toolchain.Result{}, readErr
			}
			if invocation.Stdin != nil {
				invocation.Stdin = bytes.NewReader(input)
				var request marketplace.BootstrapRequest
				if err := json.Unmarshal(input, &request); err == nil {
					if request.MutationLock != nil {
						request.MutationLock.Token = "[REDACTED]"
					}
					if safeRequest, err := json.MarshalIndent(request, "", "  "); err == nil {
						_ = os.WriteFile(filepath.Join(diagnosticsDir, "bootstrap-request.redacted.json"), safeRequest, 0o600)
					}
				}
			}
			invocation.Env = append(invocation.Env,
				// Keep shell and system utilities available to pnpm while making
				// host native-build tools fail immediately if any lifecycle invokes them.
				"PATH="+noBuildToolsPath,
				"KB_MARKETPLACE_DIAGNOSTICS_REAL_PNPM="+pnpmScript,
				"KB_MARKETPLACE_PNPM_DIAGNOSTICS_FILE="+filepath.Join(diagnosticsDir, "pnpm-diagnostics.jsonl"),
				"KB_MARKETPLACE_DIAGNOSTICS_CANDIDATE_REGISTRY="+candidateRegistryURL,
				"KB_MARKETPLACE_DIAGNOSTICS_SHARED_REGISTRY="+sharedRegistryURL,
			)
			return toolchain.Run(ctx, invocation)
		},
	}, diagnosticsDir
}

func journeyBootstrapFailureDetails(diagnosticsDir string) string {
	var details []string
	for _, name := range []string{"lifecycle-stages.jsonl", "pnpm-diagnostics.jsonl"} {
		data, err := os.ReadFile(filepath.Join(diagnosticsDir, name))
		if err != nil || len(bytes.TrimSpace(data)) == 0 {
			continue
		}
		details = append(details, name+": "+strings.TrimSpace(string(data)))
	}
	if len(details) == 0 {
		return "no diagnostic records were written"
	}
	return strings.Join(details, " | ")
}

func readJourneyInvocationInput(reader io.Reader) ([]byte, error) {
	if reader == nil {
		return nil, nil
	}
	return io.ReadAll(reader)
}

func TestJourneyDiagnosticInvocationInputAcceptsNilStdin(t *testing.T) {
	input, err := readJourneyInvocationInput(nil)
	if err != nil {
		t.Fatalf("nil stdin should be accepted: %v", err)
	}
	if input != nil {
		t.Fatalf("nil stdin produced input bytes: %q", input)
	}
}

func journeyPathWithoutNativeBuildTools(t *testing.T, nodePath string) string {
	t.Helper()
	blockedBin := t.TempDir()
	blockedTools := []string{"node-gyp", "make", "gmake", "python", "python2", "python3", "cc", "gcc", "clang", "c++", "g++", "cmake", "ninja", "xcodebuild"}
	for _, name := range blockedTools {
		path := filepath.Join(blockedBin, name)
		script := "#!/bin/sh\nprintf '%s\\n' 'Journey blocked native build tool: " + name + "' >&2\nexit 127\n"
		if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
			t.Fatalf("write disabled native build tool %s: %v", name, err)
		}
	}
	pathEntries := []string{blockedBin, filepath.Dir(nodePath)}
	if inherited := os.Getenv("PATH"); inherited != "" {
		pathEntries = append(pathEntries, inherited)
	}
	return strings.Join(pathEntries, string(os.PathListSeparator))
}

func journeyDiagnosticPnpmWrapperSource() string {
	return `const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const script = process.env.KB_MARKETPLACE_DIAGNOSTICS_REAL_PNPM;
if (!script) { process.stderr.write('test pnpm wrapper is missing its pinned script path\n'); process.exit(125); }
const args = process.argv.slice(2);
const operation = args[0] || 'unknown';
const startedAt = Date.now();
const diagnosticsPath = process.env.KB_MARKETPLACE_PNPM_DIAGNOSTICS_FILE;
const appendDiagnostic = (record) => {
  if (!diagnosticsPath) return;
  try {
    fs.appendFileSync(diagnosticsPath, JSON.stringify(record) + '\n', { mode: 0o600 });
    fs.chmodSync(diagnosticsPath, 0o600);
  } catch {
    // Keep diagnostic I/O from replacing the pnpm operation's exit status.
  }
};
appendDiagnostic({ operation, state: 'start', startedAt: new Date(startedAt).toISOString() });
const result = spawnSync(process.execPath, [script, ...args], { cwd: process.cwd(), env: process.env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const stdout = typeof result.stdout === 'string' ? result.stdout : '';
const stderr = typeof result.stderr === 'string' ? result.stderr : '';
process.stdout.write(stdout);
process.stderr.write(stderr);
const output = stdout + '\n' + stderr;
const normalizedOutput = output.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '\n');
const inferredCode = (line) => /\berrno\s*[:=]\s*-2\b/i.test(line) ? 'ENOENT' : '';
const codes = [...new Set(normalizedOutput.split('\n').flatMap(line => [
  ...(line.match(/\b(?:ERR_[A-Z0-9_]+|E[A-Z]{2,}|SIG[A-Z0-9_]+)\b/g) || []),
  ...(inferredCode(line) ? [inferredCode(line)] : []),
]))];
const classifications = [];
if (/certificate|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE/i.test(normalizedOutput)) classifications.push('tls-certificate');
if (/\bHTTP\s+401\b|\b401\s+Unauthorized\b/i.test(normalizedOutput)) classifications.push('http-auth');
if (/\bHTTP\s+403\b|\b403\s+Forbidden\b/i.test(normalizedOutput)) classifications.push('http-forbidden');
if (/\bHTTP\s+404\b|\b404\s+Not Found\b/i.test(normalizedOutput)) classifications.push('http-not-found');
const stepForLine = (line, previous) => {
  if (/minimumReleaseAge|supply.chain polic|lockfile.*polic/i.test(line)) return 'policy-check';
  if (/metadata|packument|meta.fetch/i.test(line)) return 'metadata-fetch';
  if (/tarball|integrity/i.test(line)) return 'tarball-fetch';
  if (/postinstall|preinstall|lifecycle script|running .*script/i.test(line)) return 'package-script';
  if (/symlink|linking|node_modules|modules directory/i.test(line)) return 'link';
  if (/download|fetch/i.test(line)) return 'download';
  if (/progress:.*resolved/i.test(line)) return /downloaded\s+[1-9]/i.test(line) ? 'download' : 'resolution';
  if (/^\s*packages:/i.test(line)) return 'link';
  return previous;
};
const failureContexts = [];
let lastStep = 'pnpm-operation';
for (const line of normalizedOutput.split('\n')) {
  if (/\[WARN\].*missing the ["']time["'] field.*skipping the minimumReleaseAge check/i.test(line)) continue;
  lastStep = stepForLine(line, lastStep);
  const lineCodes = [...new Set([...(line.match(/\b(?:ERR_[A-Z0-9_]+|E[A-Z]{2,}|SIG[A-Z0-9_]+)\b/g) || []), ...(inferredCode(line) ? [inferredCode(line)] : [])])];
  const isFailureLine = lineCodes.length > 0 || /\b(?:fatal|failed|failure|cannot|could not|unable to)\b/i.test(line);
  if (!isFailureLine || /\[WARN\]/i.test(line)) continue;
  for (const code of lineCodes.length ? lineCodes : ['']) {
    let kind = 'package-manager';
    if (/^(?:ENOENT|ENOTDIR|EISDIR|ENAMETOOLONG)$/.test(code)) kind = 'filesystem-path';
    else if (/^(?:EACCES|EPERM|EROFS)$/.test(code)) kind = 'filesystem-permission';
    else if (/^(?:ENOSPC|EMFILE|ENFILE)$/.test(code)) kind = 'filesystem-capacity';
    else if (/^(?:ECONN|EAI_|ENET|ENOTFOUND|ETIMEDOUT)/.test(code)) kind = 'network';
    else if (/^(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND)$/.test(code)) kind = 'module-resolution';
    else if (/MINIMUM_RELEASE_AGE|NO_MATURE_MATCHING_VERSION/.test(code)) kind = 'release-policy';
    else if (/META_FETCH/.test(code)) kind = 'metadata-fetch';
    else if (/TARBALL|INTEGRITY/.test(code)) kind = 'tarball-verification';
    const syscallMatch = /\bsyscall\s*[:=]\s*["']?([a-z]+)|,\s*(open|lstat|stat|mkdir|readdir|scandir|opendir|chdir|unlink|rmdir|rename|access|readlink|symlink|copyfile|writefile|spawn|execve)\s+["']/i.exec(line);
    const syscall = syscallMatch ? (syscallMatch[1] || syscallMatch[2]).toLowerCase() : '';
    const missingPathMatch = /\b(?:path|filename)\s*[:=]\s*["']([^"']+)["']|\b(?:open|lstat|stat|mkdir|readdir|scandir|opendir|chdir|unlink|rmdir|rename|access|readlink|symlink|copyfile|writefile|spawn|execve)\s+["']([^"']+)["']/i.exec(line);
    const rawMissingPath = missingPathMatch ? (missingPathMatch[1] || missingPathMatch[2]) : '';
    let basename = rawMissingPath && !rawMissingPath.includes('://') ? path.basename(rawMissingPath.split(/[?#]/, 1)[0]) : '';
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(basename) || /token|secret|credential|auth|password|key/i.test(basename)) basename = '';
    const missingPathType = /^(?:readdir|scandir|opendir|chdir|mkdir|rmdir)$/.test(syscall) ? 'directory'
      : /^(?:open|read|write|copyfile)$/.test(syscall) ? 'file'
        : /^(?:symlink|readlink)$/.test(syscall) ? 'link'
          : /^(?:spawn|execve)$/.test(syscall) ? 'executable' : 'unknown';
    failureContexts.push({ step: lastStep, kind, ...(code ? { code } : {}), ...(syscall ? { syscall } : {}), ...(basename ? { missingPath: { basename, type: missingPathType } } : {}) });
    if (failureContexts.length >= 8) break;
  }
  if (failureContexts.length >= 8) break;
}
if (result.status !== 0 && failureContexts.length === 0) failureContexts.push({ step: lastStep, kind: 'unclassified-exit' });
const endpointRole = (host, port) => {
  const normalizedHost = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  const normalizedPort = String(port || '');
  const authority = (value) => {
    try { const parsed = new URL(value); return [parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase(), parsed.port || (parsed.protocol === 'https:' ? '443' : '80')].join(':'); }
    catch { return ''; }
  };
  const observed = [normalizedHost, normalizedPort].join(':');
  if (observed && observed === authority(process.env.KB_MARKETPLACE_DIAGNOSTICS_CANDIDATE_REGISTRY)) return 'candidate-registry';
  if (observed && observed === authority(process.env.KB_MARKETPLACE_DIAGNOSTICS_SHARED_REGISTRY)) return 'shared-registry';
  if (['127.0.0.1', '::1', 'localhost'].includes(normalizedHost)) return 'other-loopback';
  return normalizedHost ? 'other-host' : 'unresolved';
};
const networkTargets = [];
if (codes.some(code => /^ECONN|^EAI_|^ENET|^ENOTFOUND|^ETIMEDOUT$/.test(code))) {
  const targetLines = normalizedOutput.split('\n').filter(line => /ECONNREFUSED|ECONNRESET|EAI_AGAIN|ENETUNREACH|ENOTFOUND|ETIMEDOUT/i.test(line));
  for (const line of targetLines) {
    const observed = new Set();
    for (const match of line.matchAll(/https?:\/\/([^\s/'"<>?#]+)(?:[^\s'"<>]*)/gi)) {
      try { const parsed = new URL(match[0].replace(/[),;]+$/, '')); observed.add(endpointRole(parsed.hostname, parsed.port || (parsed.protocol === 'https:' ? '443' : '80'))); } catch {}
    }
    for (const match of line.matchAll(/(?:ECONNREFUSED|ECONNRESET|EHOSTUNREACH)\s+(?:connect\s+)?(?:\[([^\]]+)\]|([^:\s]+)):(\d+)/gi)) observed.add(endpointRole(match[1] || match[2], match[3]));
    for (const endpoint of observed) networkTargets.push({ stage: codes.includes('ERR_PNPM_META_FETCH_FAIL') ? 'metadata' : 'network', endpoint });
  }
  if (networkTargets.length === 0) networkTargets.push({ stage: codes.includes('ERR_PNPM_META_FETCH_FAIL') ? 'metadata' : 'network', endpoint: 'unresolved' });
}
const releaseAgeFailures = [];
const packageVersionPattern = '(@?[a-z0-9._-]+(?:\\/[a-z0-9._-]+)?@\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?)';
const releaseAgePattern = new RegExp('(?:^|\\s)' + packageVersionPattern + ' was published at (\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z), within the minimumReleaseAge cutoff \\((\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z)\\)', 'g');
for (const match of normalizedOutput.matchAll(releaseAgePattern)) {
  const spec = match[1];
  const versionAt = spec.lastIndexOf('@');
  const packageName = spec.slice(0, versionAt);
  const version = spec.slice(versionAt + 1);
  if (!/^(?:@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)$/.test(packageName)) continue;
  if (Number.isNaN(Date.parse(match[2])) || Number.isNaN(Date.parse(match[3]))) continue;
  releaseAgeFailures.push({ package: packageName, version, kind: 'too-new', publishedAt: match[2], cutoff: match[3] });
  if (releaseAgeFailures.length >= 10) break;
}
const uncheckableReleaseAgePattern = new RegExp('(?:^|\\s)' + packageVersionPattern + ' could not be checked against minimumReleaseAge \\(([^)\\r\\n]{1,160})\\)', 'g');
for (const match of normalizedOutput.matchAll(uncheckableReleaseAgePattern)) {
  const spec = match[1];
  const versionAt = spec.lastIndexOf('@');
  const packageName = spec.slice(0, versionAt);
  const version = spec.slice(versionAt + 1);
  if (!/^(?:@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)$/.test(packageName)) continue;
  const detail = match[2];
  const reason = /not found|\b404\b/i.test(detail) ? 'registry-not-found' : /version not present in registry manifest/i.test(detail) ? 'missing-registry-time' : 'uncheckable';
  releaseAgeFailures.push({ package: packageName, version, kind: 'uncheckable', reason });
  if (releaseAgeFailures.length >= 10) break;
}
const knownReleaseAgePins = new Set(releaseAgeFailures.map(failure => failure.package + '@' + failure.version));
const outputLines = normalizedOutput.split('\n');
for (let index = 0; index < outputLines.length && releaseAgeFailures.length < 10; index++) {
  if (!/minimumReleaseAge|release.age|NO_MATURE_MATCHING_VERSION/i.test(outputLines[index])) continue;
  if (/\[WARN\].*missing the ["']time["'] field.*skipping the minimumReleaseAge check/i.test(outputLines[index])) continue;
  const context = outputLines.slice(Math.max(0, index - 2), Math.min(outputLines.length, index + 3)).join('\n');
  for (const match of context.matchAll(new RegExp(packageVersionPattern, 'g'))) {
    const spec = match[1];
    const versionAt = spec.lastIndexOf('@');
    const packageName = spec.slice(0, versionAt);
    const version = spec.slice(versionAt + 1);
    const key = packageName + '@' + version;
    if (!/^(?:@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)$/.test(packageName) || knownReleaseAgePins.has(key)) continue;
    const packageLineIndex = outputLines.findIndex(line => line.includes(spec));
    const packageContext = packageLineIndex < 0 ? context : outputLines.slice(Math.max(0, packageLineIndex - 1), Math.min(outputLines.length, packageLineIndex + 2)).join('\n');
    const publishedAt = /was published at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)/.exec(packageContext)?.[1];
    const cutoff = /minimumReleaseAge cutoff \((\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)\)/.exec(packageContext)?.[1];
    const kind = /could not be checked|missing the ["']time["'] field/i.test(packageContext) ? 'uncheckable' : publishedAt && cutoff ? 'too-new' : 'policy-violation';
    const reason = /not found|\b404\b/i.test(packageContext) ? 'registry-not-found' : /missing the ["']time["'] field|version not present in registry manifest/i.test(packageContext) ? 'registry-time-unavailable' : 'uncheckable';
    releaseAgeFailures.push({ package: packageName, version, kind, ...(kind === 'uncheckable' ? { reason } : {}), ...(publishedAt ? { publishedAt } : {}), ...(cutoff ? { cutoff } : {}) });
    knownReleaseAgePins.add(key);
    if (releaseAgeFailures.length >= 10) break;
  }
}
const hasReleaseAgeCode = codes.some(code => /MINIMUM_RELEASE_AGE|NO_MATURE_MATCHING_VERSION/.test(code));
const releaseAgeDetailsUnavailable = hasReleaseAgeCode && releaseAgeFailures.length === 0;
const diagnostic = { operation, state: 'complete', elapsedMs: Date.now() - startedAt, exitCode: result.status, signal: result.signal || undefined, errorCode: result.error && result.error.code || undefined, lastStep, codes, classifications, ...(failureContexts.length ? { failureContexts } : {}), ...(networkTargets.length ? { networkTargets } : {}), ...(releaseAgeFailures.length ? { releaseAgeFailures } : {}), ...(releaseAgeDetailsUnavailable ? { releaseAgeDetailsUnavailable: true } : {}) };
appendDiagnostic(diagnostic);
process.exit(result.status === null ? 1 : result.status);
`
}

func lastJourneyDiagnosticRecord(t *testing.T, data []byte) []byte {
	t.Helper()
	lines := bytes.Split(bytes.TrimSpace(data), []byte{'\n'})
	if len(lines) < 2 {
		t.Fatalf("expected start and completion diagnostic records, got %d", len(lines))
	}
	var start struct {
		State string `json:"state"`
	}
	if err := json.Unmarshal(lines[0], &start); err != nil || start.State != "start" {
		t.Fatalf("first diagnostic record should mark operation start: %s (%v)", lines[0], err)
	}
	return lines[len(lines)-1]
}

func TestJourneyDiagnosticPnpmWrapperStoresOnlySafeFailureDetails(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is unavailable")
	}
	root := t.TempDir()
	wrapperPath := filepath.Join(root, "wrapper.cjs")
	childPath := filepath.Join(root, "pnpm.cjs")
	diagnosticsPath := filepath.Join(root, "diagnostics.jsonl")
	if err := os.WriteFile(wrapperPath, []byte(journeyDiagnosticPnpmWrapperSource()), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(childPath, []byte(`process.stderr.write('\u001b[31mERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION\u001b[0m\n  @fixture/fresh@1.0.0 was published at 2026-12-13T10:15:01.549Z, within the minimumReleaseAge cutoff (2026-12-06T10:15:01.503Z)\n@fixture/missing-time@1.0.0 could not be checked against minimumReleaseAge (version not present in registry manifest) credential=sentinel-secret\n@fixture/not-found@2.0.0 could not be checked against minimumReleaseAge (Not Found - 404)\nERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION while checking a multi-line failure\n  @fixture/multiline@3.2.1\n'); process.exit(7);`), 0o600); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(nodePath, wrapperPath, "add", "@fixture/adapter@1.0.0")
	command.Env = append(os.Environ(),
		"KB_MARKETPLACE_DIAGNOSTICS_REAL_PNPM="+childPath,
		"KB_MARKETPLACE_PNPM_DIAGNOSTICS_FILE="+diagnosticsPath,
	)
	commandOutput, runErr := command.CombinedOutput()
	if runErr == nil {
		t.Fatal("diagnostic wrapper converted a failing pnpm process into success")
	} else if exitError, ok := runErr.(*exec.ExitError); !ok || exitError.ExitCode() != 7 {
		diagnosticBytes, _ := os.ReadFile(diagnosticsPath)
		var syntaxLines []string
		for _, line := range strings.Split(string(commandOutput), "\n") {
			if strings.Contains(line, "SyntaxError") || strings.Contains(line, "Invalid regular expression") || strings.Contains(line, "Invalid or unexpected token") {
				syntaxLines = append(syntaxLines, line)
			}
		}
		t.Fatalf("diagnostic wrapper changed pnpm exit status: %v (safe record: %s; parser diagnostics: %q)", runErr, bytes.TrimSpace(diagnosticBytes), syntaxLines)
	}
	data, err := os.ReadFile(diagnosticsPath)
	if err != nil {
		t.Fatalf("read test-only pnpm diagnostic record: %v", err)
	}
	var diagnostic struct {
		Operation          string   `json:"operation"`
		ExitCode           int      `json:"exitCode"`
		Codes              []string `json:"codes"`
		ReleaseAgeFailures []struct {
			Package     string `json:"package"`
			Version     string `json:"version"`
			Kind        string `json:"kind"`
			Reason      string `json:"reason"`
			PublishedAt string `json:"publishedAt"`
			Cutoff      string `json:"cutoff"`
		} `json:"releaseAgeFailures"`
	}
	if err := json.Unmarshal(lastJourneyDiagnosticRecord(t, data), &diagnostic); err != nil {
		t.Fatalf("decode safe diagnostic record: %v", err)
	}
	if diagnostic.Operation != "add" || diagnostic.ExitCode != 7 || !reflect.DeepEqual(diagnostic.Codes, []string{"ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION"}) {
		t.Fatalf("safe pnpm diagnostic = %#v", diagnostic)
	}
	if len(diagnostic.ReleaseAgeFailures) != 4 || diagnostic.ReleaseAgeFailures[0].Package != "@fixture/fresh" || diagnostic.ReleaseAgeFailures[0].Version != "1.0.0" || diagnostic.ReleaseAgeFailures[0].Kind != "too-new" || diagnostic.ReleaseAgeFailures[0].PublishedAt != "2026-12-13T10:15:01.549Z" || diagnostic.ReleaseAgeFailures[0].Cutoff != "2026-12-06T10:15:01.503Z" || diagnostic.ReleaseAgeFailures[1].Package != "@fixture/missing-time" || diagnostic.ReleaseAgeFailures[1].Version != "1.0.0" || diagnostic.ReleaseAgeFailures[1].Kind != "uncheckable" || diagnostic.ReleaseAgeFailures[1].Reason != "missing-registry-time" || diagnostic.ReleaseAgeFailures[2].Package != "@fixture/not-found" || diagnostic.ReleaseAgeFailures[2].Version != "2.0.0" || diagnostic.ReleaseAgeFailures[2].Kind != "uncheckable" || diagnostic.ReleaseAgeFailures[2].Reason != "registry-not-found" || diagnostic.ReleaseAgeFailures[3].Package != "@fixture/multiline" || diagnostic.ReleaseAgeFailures[3].Version != "3.2.1" || diagnostic.ReleaseAgeFailures[3].Kind != "policy-violation" {
		t.Fatalf("safe release-age details = %#v", diagnostic.ReleaseAgeFailures)
	}
	if bytes.Contains(data, []byte("sentinel-secret")) || bytes.Contains(data, []byte("credential=")) {
		t.Fatal("test-only diagnostic artifact retained raw pnpm output or a sentinel secret")
	}
}

func TestJourneyDiagnosticPnpmWrapperKeepsChildExitWhenDiagnosticsFail(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is unavailable")
	}
	root := t.TempDir()
	wrapperPath := filepath.Join(root, "wrapper.cjs")
	childPath := filepath.Join(root, "pnpm.cjs")
	if err := os.WriteFile(wrapperPath, []byte(journeyDiagnosticPnpmWrapperSource()), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(childPath, []byte("process.exit(7);\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(nodePath, wrapperPath, "add", "@fixture/adapter@1.0.0")
	command.Env = append(os.Environ(),
		"KB_MARKETPLACE_DIAGNOSTICS_REAL_PNPM="+childPath,
		"KB_MARKETPLACE_PNPM_DIAGNOSTICS_FILE="+filepath.Join(root, "missing", "diagnostics.jsonl"),
	)
	if err := command.Run(); err == nil {
		t.Fatal("diagnostic write failure changed child exit 7 to success")
	} else if exitError, ok := err.(*exec.ExitError); !ok || exitError.ExitCode() != 7 {
		t.Fatalf("diagnostic write failure masked child exit 7: %v", err)
	}
}

func TestJourneyDiagnosticPnpmWrapperClassifiesRefusedRegistryWithoutSavingAddress(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is unavailable")
	}
	root := t.TempDir()
	wrapperPath := filepath.Join(root, "wrapper.cjs")
	childPath := filepath.Join(root, "pnpm.cjs")
	diagnosticsPath := filepath.Join(root, "diagnostics.jsonl")
	if err := os.WriteFile(wrapperPath, []byte(journeyDiagnosticPnpmWrapperSource()), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(childPath, []byte(`process.stderr.write('ERR_PNPM_META_FETCH_FAIL GET http://127.0.0.1:49123/@fixture%2Fprivate?token=sentinel-secret: connect ECONNREFUSED 127.0.0.1:49123\nGET http://127.0.0.1:40111/@fixture%2Fstale: connect ECONNREFUSED 127.0.0.1:40111\n'); process.exit(1);`), 0o600); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(nodePath, wrapperPath, "add", "@fixture/adapter@1.0.0")
	command.Env = append(os.Environ(),
		"KB_MARKETPLACE_DIAGNOSTICS_REAL_PNPM="+childPath,
		"KB_MARKETPLACE_PNPM_DIAGNOSTICS_FILE="+diagnosticsPath,
		"KB_MARKETPLACE_DIAGNOSTICS_CANDIDATE_REGISTRY=http://127.0.0.1:48123",
		"KB_MARKETPLACE_DIAGNOSTICS_SHARED_REGISTRY=http://127.0.0.1:49123",
	)
	if err := command.Run(); err == nil {
		t.Fatal("diagnostic wrapper converted a failing pnpm process into success")
	}
	data, err := os.ReadFile(diagnosticsPath)
	if err != nil {
		t.Fatalf("read test-only pnpm diagnostic record: %v", err)
	}
	var diagnostic struct {
		Codes          []string `json:"codes"`
		NetworkTargets []struct {
			Stage    string `json:"stage"`
			Endpoint string `json:"endpoint"`
		} `json:"networkTargets"`
	}
	if err := json.Unmarshal(lastJourneyDiagnosticRecord(t, data), &diagnostic); err != nil {
		t.Fatalf("decode safe network diagnostic: %v", err)
	}
	if !reflect.DeepEqual(diagnostic.Codes, []string{"ERR_PNPM_META_FETCH_FAIL", "ECONNREFUSED"}) {
		t.Fatalf("network error codes = %#v", diagnostic.Codes)
	}
	if len(diagnostic.NetworkTargets) != 2 || diagnostic.NetworkTargets[0].Stage != "metadata" || diagnostic.NetworkTargets[0].Endpoint != "shared-registry" || diagnostic.NetworkTargets[1].Endpoint != "other-loopback" {
		t.Fatalf("network targets = %#v", diagnostic.NetworkTargets)
	}
	if bytes.Contains(data, []byte("127.0.0.1")) || bytes.Contains(data, []byte("49123")) || bytes.Contains(data, []byte("40111")) || bytes.Contains(data, []byte("sentinel-secret")) || bytes.Contains(data, []byte("fixture/private")) || bytes.Contains(data, []byte("fixture/stale")) {
		t.Fatal("safe network diagnostic retained an address, request path, or credential sentinel")
	}
}

func TestJourneyDiagnosticPnpmWrapperClassifiesFilesystemExitAndDoesNotPromotePolicyWarnings(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is unavailable")
	}
	root := t.TempDir()
	wrapperPath := filepath.Join(root, "wrapper.cjs")
	childPath := filepath.Join(root, "pnpm.cjs")
	diagnosticsPath := filepath.Join(root, "diagnostics.jsonl")
	if err := os.WriteFile(wrapperPath, []byte(journeyDiagnosticPnpmWrapperSource()), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(childPath, []byte(`process.stderr.write('Progress: resolved 2, reused 2, downloaded 0, added 0\nLinking dependencies\n[WARN] The metadata of glob@13.0.7 is missing the "time" field; skipping the minimumReleaseAge check for this package.\n[WARN] The metadata of prom-client@15.1.3 is missing the "time" field; skipping the minimumReleaseAge check for this package.\nError: filesystem operation failed (errno=-2, syscall="open", path="/tmp/sentinel/clean-payload.dat?token=secret")\n'); process.exit(254);`), 0o600); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(nodePath, wrapperPath, "add", "@fixture/adapter@1.0.0")
	command.Env = append(os.Environ(),
		"KB_MARKETPLACE_DIAGNOSTICS_REAL_PNPM="+childPath,
		"KB_MARKETPLACE_PNPM_DIAGNOSTICS_FILE="+diagnosticsPath,
	)
	if err := command.Run(); err == nil {
		t.Fatal("diagnostic wrapper converted a failing pnpm process into success")
	}
	data, err := os.ReadFile(diagnosticsPath)
	if err != nil {
		t.Fatalf("read test-only pnpm diagnostic record: %v", err)
	}
	var diagnostic struct {
		ExitCode           int      `json:"exitCode"`
		Codes              []string `json:"codes"`
		ReleaseAgeFailures []any    `json:"releaseAgeFailures"`
		FailureContexts    []struct {
			Step        string `json:"step"`
			Kind        string `json:"kind"`
			Code        string `json:"code"`
			Syscall     string `json:"syscall"`
			MissingPath struct {
				Basename string `json:"basename"`
				Type     string `json:"type"`
			} `json:"missingPath"`
		} `json:"failureContexts"`
	}
	if err := json.Unmarshal(lastJourneyDiagnosticRecord(t, data), &diagnostic); err != nil {
		t.Fatalf("decode safe filesystem diagnostic: %v", err)
	}
	if diagnostic.ExitCode != 254 || !reflect.DeepEqual(diagnostic.Codes, []string{"ENOENT"}) {
		t.Fatalf("filesystem diagnostic exit/codes = %d/%#v", diagnostic.ExitCode, diagnostic.Codes)
	}
	if len(diagnostic.ReleaseAgeFailures) != 0 {
		t.Fatalf("non-failing release-age metadata warnings were recorded as failures: %#v", diagnostic.ReleaseAgeFailures)
	}
	if len(diagnostic.FailureContexts) != 1 || diagnostic.FailureContexts[0].Step != "link" || diagnostic.FailureContexts[0].Kind != "filesystem-path" || diagnostic.FailureContexts[0].Code != "ENOENT" || diagnostic.FailureContexts[0].Syscall != "open" || diagnostic.FailureContexts[0].MissingPath.Basename != "clean-payload.dat" || diagnostic.FailureContexts[0].MissingPath.Type != "file" {
		t.Fatalf("filesystem failure context = %#v", diagnostic.FailureContexts)
	}
	for _, forbidden := range []string{"/tmp/", "sentinel", "secret", "glob", "prom-client"} {
		if bytes.Contains(data, []byte(forbidden)) {
			t.Fatalf("safe diagnostic retained raw path/secret or warning text %q", forbidden)
		}
	}
	if !bytes.Contains(data, []byte("clean-payload.dat")) {
		t.Fatal("safe diagnostic omitted the non-sensitive missing-path basename")
	}
}

func TestMarketplaceBootstrapReplayBundleCopiesOnlyNamedInputsAndSafeDiagnostics(t *testing.T) {
	root := t.TempDir()
	initialIndex := filepath.Join(root, "release-index.json")
	updateIndex := filepath.Join(root, "release-index-update-healthy-host.json")
	packagesDir := filepath.Join(root, "candidate-packages")
	workDir := filepath.Join(root, "diagnostic-work")
	outputDir := filepath.Join(root, "producer-output", "marketplace-bootstrap-replay")
	for filename, contents := range map[string]string{
		initialIndex: `{"schema":"kb.create.release-index/v2"}`,
		updateIndex:  `{"schema":"kb.create.release-index/v2","candidate":"update"}`,
	} {
		if err := os.WriteFile(filename, []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(packagesDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(packagesDir, "candidate-adapter.tgz"), []byte("candidate archive bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "bootstrap-request.redacted.json"), []byte(`{"mutationLock":{"token":"[REDACTED]"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "pnpm-diagnostics.jsonl"), []byte(`{"operation":"add","exitCode":1,"codes":["ERR_PNPM_TEST_TRANSIENT_FAILURE"]}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	preserveMarketplaceBootstrapInputs(t, outputDir, workDir, initialIndex, updateIndex, packagesDir)
	for _, relative := range []string{
		"inputs/release-index.json", "inputs/release-index-update-healthy-host.json",
		"inputs/packages/candidate-adapter.tgz", "inputs/replay-inputs.json",
		"bootstrap-request.redacted.json", "pnpm-diagnostics.jsonl",
	} {
		if _, err := os.Stat(filepath.Join(outputDir, relative)); err != nil {
			t.Fatalf("replay bundle is missing %s: %v", relative, err)
		}
	}
	for _, relative := range []string{"bootstrap-request.redacted.json", "pnpm-diagnostics.jsonl"} {
		contents, err := os.ReadFile(filepath.Join(outputDir, relative))
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(contents, []byte("secret")) || bytes.Contains(contents, []byte("token-value")) {
			t.Fatalf("replay diagnostics %s contain a secret value", relative)
		}
	}
}

func preserveMarketplaceBootstrapInputs(t *testing.T, diagnosticsDir, diagnosticWorkDir, initialIndex, updateIndex, packagesDir string) {
	t.Helper()
	inputsDir := filepath.Join(diagnosticsDir, "inputs")
	if err := os.MkdirAll(filepath.Join(inputsDir, "packages"), 0o700); err != nil {
		t.Errorf("create Marketplace bootstrap replay inputs: %v", err)
		return
	}
	for _, source := range []string{initialIndex, updateIndex} {
		if err := copyJourneyFile(source, filepath.Join(inputsDir, filepath.Base(source))); err != nil {
			t.Errorf("preserve candidate index %s for Marketplace bootstrap replay: %v", filepath.Base(source), err)
			return
		}
	}
	for _, name := range []string{"bootstrap-request.redacted.json", "pnpm-diagnostics.jsonl"} {
		source := filepath.Join(diagnosticWorkDir, name)
		target := filepath.Join(diagnosticsDir, name)
		if filepath.Clean(source) == filepath.Clean(target) {
			continue
		}
		if err := copyJourneyFile(source, target); err != nil && !os.IsNotExist(err) {
			t.Errorf("preserve safe Marketplace bootstrap diagnostic %s: %v", name, err)
		}
	}
	entries, err := os.ReadDir(packagesDir)
	if err != nil {
		t.Errorf("read candidate package inputs for Marketplace bootstrap replay: %v", err)
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".tgz" {
			continue
		}
		if err := copyJourneyFile(filepath.Join(packagesDir, entry.Name()), filepath.Join(inputsDir, "packages", entry.Name())); err != nil {
			t.Errorf("preserve candidate package %s for Marketplace bootstrap replay: %v", entry.Name(), err)
			return
		}
	}
	manifest, err := json.MarshalIndent(map[string]any{
		"schema": "kb.marketplace.lifecycle-replay-inputs/v1",
		"files":  []string{"release-index.json", "release-index-update-healthy-host.json", "packages/*.tgz"},
		"replay": "Rebuild a candidate runtime root with candidate-runtime-root, then rerun TestMarketplaceBootstrapUsesPreparedCandidateLifecycle using these indexes and package tarballs.",
	}, "", "  ")
	if err != nil {
		t.Errorf("encode Marketplace bootstrap replay input manifest: %v", err)
		return
	}
	if err := os.WriteFile(filepath.Join(inputsDir, "replay-inputs.json"), manifest, 0o600); err != nil {
		t.Errorf("write Marketplace bootstrap replay input manifest: %v", err)
	}
}

func assertStageHasNoSharedCacheProjection(t *testing.T, stage string) {
	t.Helper()
	cacheProjection := filepath.Join(stage, ".kb", "v2", "cache")
	if _, err := os.Lstat(cacheProjection); !os.IsNotExist(err) {
		t.Fatalf("update stage unexpectedly has a shared cache projection at %s: %v", cacheProjection, err)
	}
	layout, err := versionroot.ForPlatformPath(stage)
	if err != nil {
		t.Fatalf("resolve update stage layout: %v", err)
	}
	sharedCache, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		t.Fatalf("resolve update shared cache root: %v", err)
	}
	if filepath.Clean(sharedCache) == filepath.Clean(cacheProjection) {
		t.Fatalf("trusted shared cache root unexpectedly resolves into stage: %s", sharedCache)
	}
}

func installJourneyPlan(ctx context.Context, t *testing.T, layout versionroot.Layout, root string, plan contracts.ResolvedInstallPlan, releaseIndex catalog.Catalog, previous catalog.Catalog, registry *journeyRegistry, sharedRegistryURL, archiveDirectory string) error {
	t.Helper()
	verified, err := catalog.VerifyCatalog(releaseIndex)
	if err != nil {
		return err
	}
	var previousVerified *catalog.Verified
	if previous.Schema != "" {
		value, err := catalog.VerifyCatalog(previous)
		if err != nil {
			return err
		}
		previousVerified = &value
	}
	for index := range plan.Artifacts {
		artifact := &plan.Artifacts[index]
		if artifact.Package == "" || artifact.Kind == "binary" {
			continue
		}
		item := registry.packages[artifact.Package][artifact.Version]
		if item == nil {
			return fmt.Errorf("candidate package %s@%s is absent from prepared tarballs", artifact.Package, artifact.Version)
		}
		artifact.Tarball = registry.archiveURL(item)
		artifact.ResolvedURL = artifact.Tarball
		artifact.ResolvedFrom = "candidate-registry"
	}
	for index := range plan.PlatformRuntimeArtifacts {
		artifact := &plan.PlatformRuntimeArtifacts[index]
		item := registry.packages[artifact.Package][artifact.Version]
		if item == nil || item.sha256 != artifact.SHA256 || item.integrity != artifact.Provenance.Integrity {
			return fmt.Errorf("candidate runtime package %s@%s is absent from exact prepared tarballs", artifact.Package, artifact.Version)
		}
		artifact.Tarball = registry.archiveURL(item)
		artifact.ResolvedURL = artifact.Tarball
		artifact.ResolvedFrom = "candidate-registry"
	}
	cacheRoot, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		return err
	}
	installer, err := artifacts.NewPnpm(artifacts.PnpmConfig{
		Root: root, CacheRoot: cacheRoot, PackageManagerRoot: layout.PackageManagerStateDir(),
		Registry: registry.server.URL, DefaultRegistry: sharedRegistryURL, ReleaseCatalog: verified,
		PreviousReleaseCatalog: previousVerified, Runner: newJourneyPnpmRunner(ctx, t, layout, root), Log: io.Discard,
	})
	if err != nil {
		return err
	}
	return installer.InstallWithRuntime(plan.Artifacts, plan.PlatformRuntimeArtifacts, plan.PlatformRuntimeProviders)
}

func restoreJourneyPlan(ctx context.Context, t *testing.T, layout versionroot.Layout, root string, plan contracts.ResolvedInstallPlan, releaseIndex catalog.Catalog, sharedRegistryURL string) error {
	t.Helper()
	verified, err := catalog.VerifyCatalog(releaseIndex)
	if err != nil {
		return err
	}
	cacheRoot, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		return err
	}
	installer, err := artifacts.NewPnpm(artifacts.PnpmConfig{
		Root: root, CacheRoot: cacheRoot, PackageManagerRoot: layout.PackageManagerStateDir(),
		DefaultRegistry: sharedRegistryURL, ReleaseCatalog: verified, Offline: true,
		Runner: newJourneyPnpmRunner(ctx, t, layout, root), Log: io.Discard,
	})
	if err != nil {
		return err
	}
	return installer.RestoreWithRuntime(plan.Artifacts, plan.PlatformRuntimeArtifacts, plan.PlatformRuntimeProviders)
}

type journeyPnpmRunner struct {
	nodePath         string
	script           string
	root             string
	env              []string
	stageContext     context.Context
	operationTimeout time.Duration
}

func (runner journeyPnpmRunner) Run(ctx context.Context, output io.Writer, name string, args ...string) error {
	if name != "pnpm" {
		return fmt.Errorf("Journey package-manager runner only supports pinned pnpm, got %q", name)
	}
	commandArgs := append([]string{runner.script}, args...)
	stageContext := runner.stageContext
	if stageContext == nil {
		stageContext = ctx
	}
	operationTimeout := runner.operationTimeout
	if operationTimeout <= 0 {
		operationTimeout = journeyLifecycleStageTimeout
	}
	operationCtx, cancel := context.WithTimeout(stageContext, operationTimeout)
	defer cancel()
	result, err := toolchain.Run(operationCtx, toolchain.Invocation{
		Tool: "Journey pnpm", Executable: runner.nodePath, Args: commandArgs,
		Dir: runner.root, Env: runner.env, Operation: toolchain.OperationPackageManager,
		SafeCaptureOutput: true, MaxCapturedOutputBytes: 64 * 1024,
	})
	if output != nil {
		_, _ = io.WriteString(output, result.Stdout)
		_, _ = io.WriteString(output, result.Stderr)
	}
	return err
}

func newJourneyPnpmRunner(stageContext context.Context, t *testing.T, layout versionroot.Layout, root string) artifacts.Runner {
	t.Helper()
	corepackHome := filepath.Join(layout.PackageManagerStateDir(), "corepack")
	nodePath, script, err := toolchain.PnpmExecutableAt(corepackHome)
	if err != nil {
		t.Fatalf("resolve pinned pnpm for clean-host install: %v", err)
	}
	packageManagerRoot := layout.PackageManagerStateDir()
	cacheDir := contracts.PackageManagerPnpmCacheDirectory(packageManagerRoot)
	storeDir := contracts.PackageManagerPnpmStoreDirectory(packageManagerRoot)
	overrides := []string{
		"COREPACK_HOME=" + corepackHome,
		"XDG_CACHE_HOME=" + filepath.Join(packageManagerRoot, "xdg-cache"),
		"XDG_DATA_HOME=" + filepath.Join(packageManagerRoot, "xdg-data"),
		"XDG_STATE_HOME=" + filepath.Join(packageManagerRoot, "xdg-state"),
		"npm_config_cache=" + cacheDir,
		"npm_config_devdir=" + filepath.Join(packageManagerRoot, "node-gyp"),
		"npm_config_store_dir=" + storeDir,
		"PNPM_HOME=" + cacheDir,
		"PNPM_STORE_DIR=" + storeDir,
		"PATH=" + journeyPathWithoutNativeBuildTools(t, nodePath),
	}
	env := make([]string, 0, len(os.Environ())+len(overrides))
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if !strings.EqualFold(name, "PATH") {
			env = append(env, entry)
		}
	}
	env = append(env, overrides...)
	return journeyPnpmRunner{nodePath: nodePath, script: script, root: root, env: env,
		stageContext: stageContext, operationTimeout: journeyLifecycleStageTimeout}
}

func TestJourneyPnpmRunnerHonorsStageDeadlineAndStopsChildren(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is unavailable")
	}
	root := t.TempDir()
	marker := filepath.Join(root, "child-survived-timeout")
	markerJSON, err := json.Marshal(marker)
	if err != nil {
		t.Fatal(err)
	}
	childScript, err := json.Marshal("setTimeout(() => require('node:fs').writeFileSync(" + string(markerJSON) + ", 'late'), 400)")
	if err != nil {
		t.Fatal(err)
	}
	parentScript := "const { spawn } = require('node:child_process');\n" +
		"spawn(process.execPath, ['-e', " + string(childScript) + "], { stdio: 'ignore' });\n" +
		"setInterval(() => {}, 1000);\n"
	scriptPath := filepath.Join(root, "pnpm.cjs")
	if err := os.WriteFile(scriptPath, []byte(parentScript), 0o600); err != nil {
		t.Fatal(err)
	}
	stageContext, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	runner := journeyPnpmRunner{
		nodePath: nodePath, script: scriptPath, root: root,
		stageContext: stageContext, operationTimeout: 2 * time.Second,
	}
	started := time.Now()
	err = runner.Run(context.Background(), io.Discard, "pnpm", "install")
	var timeoutError *toolchain.TimeoutError
	if !errors.As(err, &timeoutError) || timeoutError.Bound != toolchain.BoundCaller {
		t.Fatalf("runner error = %v, want caller stage timeout", err)
	}
	if elapsed := time.Since(started); elapsed >= time.Second {
		t.Fatalf("runner ignored 100ms stage deadline: elapsed %s", elapsed)
	}
	time.Sleep(500 * time.Millisecond)
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("descendant process survived cancelled pnpm operation: stat error %v", err)
	}
}

func verifyJourneyDefaults(t *testing.T, releaseIndex catalog.Catalog, registry *journeyRegistry) {
	t.Helper()
	if len(releaseIndex.MarketplaceDefaults) == 0 {
		t.Fatal("prepared release index has no Marketplace defaults")
	}
	for _, pin := range releaseIndex.MarketplaceDefaults {
		if pin.Source.Kind != "npm" {
			t.Fatalf("candidate default source kind %q is unsupported by the fixture npm registry", pin.Source.Kind)
		}
		archive := registry.packages[pin.Package][pin.Version]
		if archive == nil {
			t.Fatalf("prepared candidate is missing Marketplace default tarball %s@%s", pin.Package, pin.Version)
		}
		assertJourneyPinBytes(t, pin, archive, registry)
	}
}

func assertJourneyPinBytes(t *testing.T, pin contracts.MarketplacePackagePin, archive *journeyArchive, registry *journeyRegistry) {
	t.Helper()
	if archive.sha256 != pin.SHA256 || archive.integrity != pin.Integrity {
		t.Fatalf("prepared Marketplace bytes for %s@%s do not match exact candidate SHA/SRI", pin.Package, pin.Version)
	}
	for _, dependency := range pin.RuntimeDependencies {
		if dependency.Owner != "marketplace" {
			continue
		}
		if dependency.Source == nil || dependency.Source.Kind != "npm" {
			t.Fatalf("candidate Marketplace dependency %s@%s does not use the fixture npm source", dependency.Package, dependency.Version)
		}
		item := registry.packages[dependency.Package][dependency.Version]
		if item == nil || item.sha256 != dependency.SHA256 || item.integrity != dependency.Integrity {
			t.Fatalf("prepared Marketplace runtime dependency %s@%s does not match exact candidate SHA/SRI", dependency.Package, dependency.Version)
		}
	}
}

func localizeJourneyPin(pin contracts.MarketplacePackagePin, sourceURL string) contracts.MarketplacePackagePin {
	pin.Source.URL = sourceURL
	pin.RuntimeDependencies = append([]contracts.RuntimeDependency(nil), pin.RuntimeDependencies...)
	for index := range pin.RuntimeDependencies {
		if pin.RuntimeDependencies[index].Source != nil {
			source := *pin.RuntimeDependencies[index].Source
			pin.RuntimeDependencies[index].Source = &source
			if pin.RuntimeDependencies[index].Owner == "marketplace" {
				pin.RuntimeDependencies[index].Source.URL = sourceURL
			}
		}
	}
	return pin
}

func localizeJourneyPins(pins []contracts.MarketplacePackagePin, sourceURL string) []contracts.MarketplacePackagePin {
	localized := make([]contracts.MarketplacePackagePin, len(pins))
	for index, pin := range pins {
		localized[index] = localizeJourneyPin(pin, sourceURL)
	}
	return localized
}

func assertSQLitePrebuiltRuntimeLoads(t *testing.T, root string) {
	t.Helper()
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("Node.js is required to exercise the installed SQLite default: %v", err)
	}
	workspaceBytes, err := os.ReadFile(filepath.Join(root, "pnpm-workspace.yaml"))
	if err != nil {
		t.Fatalf("read installed pnpm build policy: %v", err)
	}
	var workspace struct {
		AllowBuilds map[string]*bool `yaml:"allowBuilds"`
	}
	if err := yaml.Unmarshal(workspaceBytes, &workspace); err != nil {
		t.Fatalf("parse installed pnpm build policy: %v", err)
	}
	const loadSQLite = `import { createRequire } from 'node:module';
import fs from 'node:fs';
const adapterVersion = (name) => {
	const adapterRequire = createRequire(import.meta.resolve(name));
  const manifestPath = adapterRequire.resolve('better-sqlite3/package.json');
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version;
};
const documentModule = await import('@kb-labs/adapters-sqlite');
const documentDatabase = documentModule.createSqliteDocumentDatabase({filename: ':memory:', ttlSweepIntervalMs: 0});
await documentDatabase.ensureCollection('bootstrap_smoke');
const inserted = await documentDatabase.insertOne('bootstrap_smoke', {probe: 'document'});
const document = await documentDatabase.findById('bootstrap_smoke', inserted.id);
documentDatabase.close();
const analyticsModule = await import('@kb-labs/adapters-analytics-sqlite');
const analytics = new analyticsModule.SQLiteAnalytics({dbPath: ':memory:', context: {source: {product: 'journey', version: '1'}, runId: 'bootstrap-smoke'}});
await analytics.track('bootstrap.smoke', {probe: 'analytics'});
const {events, total} = await analytics.getEvents();
analytics.close();
process.stdout.write(JSON.stringify({
  document: document?.probe,
  analyticsTotal: total,
  analyticsEvent: events[0]?.type,
  versions: {
    document: adapterVersion('@kb-labs/adapters-sqlite'),
    analytics: adapterVersion('@kb-labs/adapters-analytics-sqlite'),
  },
}));
`
	command := exec.Command(nodePath, "--input-type=module", "-e", loadSQLite)
	command.Dir = root
	// Give Node only its own executable directory. This keeps node-gyp, make,
	// Python, and other host build tools out of the exercised installation.
	command.Env = append(os.Environ(), "PATH="+filepath.Dir(nodePath))
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("load installed SQLite prebuilt with no build tools in PATH: %v: %s", err, output)
	}
	var result struct {
		Document       string            `json:"document"`
		AnalyticsTotal int               `json:"analyticsTotal"`
		AnalyticsEvent string            `json:"analyticsEvent"`
		Versions       map[string]string `json:"versions"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("decode SQLite runtime result %q: %v", output, err)
	}
	if result.Document != "document" || result.AnalyticsTotal != 1 || result.AnalyticsEvent != "bootstrap.smoke" {
		t.Fatalf("SQLite adapters did not complete document and analytics writes: %#v", result)
	}
	if len(result.Versions) != 2 {
		t.Fatalf("SQLite adapter smoke did not report both package versions: %#v", result.Versions)
	}
	for adapter, version := range result.Versions {
		if !prebuiltNativeBuildVersions["better-sqlite3"][version] {
			t.Fatalf("%s loaded better-sqlite3@%s without a matching build policy", adapter, version)
		}
		policy, exists := workspace.AllowBuilds["better-sqlite3@"+version]
		if !exists || policy == nil || *policy {
			t.Fatalf("pnpm exact allowBuilds policy for better-sqlite3@%s must be explicitly present and false; got present=%t value=%v", version, exists, policy)
		}
	}
}

var prebuiltNativeBuildVersions = map[string]map[string]bool{
	"better-sqlite3": {"13.0.3": true},
}

func assertMarketplaceProvisioning(t *testing.T, root string, pins []contracts.MarketplacePackagePin, runtimeArtifacts []contracts.Artifact, runtimeProviders []string, cacheRoot string) {
	t.Helper()
	lockBytes, err := os.ReadFile(filepath.Join(root, ".kb", "marketplace.lock"))
	if err != nil {
		t.Fatalf("read Marketplace lock under %s: %v", root, err)
	}
	var lock marketplace.Lock
	if err := json.Unmarshal(lockBytes, &lock); err != nil {
		t.Fatalf("decode Marketplace lock under %s: %v", root, err)
	}
	if lock.Schema != marketplace.Schema {
		t.Fatalf("Marketplace lock schema=%q, want %q", lock.Schema, marketplace.Schema)
	}
	receiptValue, err := receipt.Read(root)
	if err != nil {
		t.Fatalf("read Marketplace provenance receipt under %s: %v", root, err)
	}
	if len(receiptValue.MarketplaceInstalls) != len(pins) {
		t.Fatalf("Marketplace receipt has %d provenance records, want %d defaults", len(receiptValue.MarketplaceInstalls), len(pins))
	}
	records := make(map[string]contracts.MarketplaceInstallRecord, len(receiptValue.MarketplaceInstalls))
	for _, record := range receiptValue.MarketplaceInstalls {
		if _, duplicate := records[record.ID]; duplicate {
			t.Fatalf("duplicate Marketplace provenance record %q", record.ID)
		}
		records[record.ID] = record
	}
	for _, pin := range pins {
		item, ok := lock.Adapters[pin.ID]
		if !ok || item.Source != "marketplace" || item.Package != pin.Package || item.Version != pin.Version ||
			item.ArtifactSHA256 != pin.SHA256 || item.Integrity != pin.Integrity || item.MarketplaceSource != pin.Source.Kind ||
			item.MarketplaceSourceURL != pin.Source.URL || item.ManagedBy != "release-default" || !item.Enabled ||
			item.ResolvedPath == "" || item.SignatureStatus == "" {
			t.Fatalf("Marketplace lock row for default %q does not match exact pin/provenance: %#v", pin.ID, item)
		}
		record, ok := records[pin.ID]
		if !ok || record.Package != pin.Package || record.Version != pin.Version || record.SHA256 != pin.SHA256 ||
			record.Integrity != pin.Integrity || record.PrimaryKind != "adapter" || record.Source != pin.Source.Kind ||
			record.SourceURL != pin.Source.URL || record.SignatureStatus != item.SignatureStatus {
			t.Fatalf("receipt provenance for default %q does not match exact pin/lock: %#v", pin.ID, record)
		}
	}
	workspaceBytes, err := os.ReadFile(filepath.Join(root, "pnpm-workspace.yaml"))
	if err != nil {
		t.Fatalf("read sealed runtime overrides under %s: %v", root, err)
	}
	var workspace struct {
		Overrides map[string]string `yaml:"overrides"`
	}
	if err := yaml.Unmarshal(workspaceBytes, &workspace); err != nil {
		t.Fatalf("decode sealed runtime overrides under %s: %v", root, err)
	}
	for _, artifact := range runtimeArtifacts {
		archivePath := filepath.Join(cacheRoot, "packages", artifact.SHA256+".tgz")
		archive, err := os.ReadFile(archivePath)
		if err != nil {
			t.Fatalf("read exact platform runtime archive %s@%s: %v", artifact.Package, artifact.Version, err)
		}
		sha := sha256.Sum256(archive)
		sriDigest := sha512.Sum512(archive)
		integrity := "sha512-" + base64.StdEncoding.EncodeToString(sriDigest[:])
		if hex.EncodeToString(sha[:]) != artifact.SHA256 || integrity != artifact.Provenance.Integrity {
			t.Fatalf("platform runtime archive %s@%s differs from exact SHA/SRI pin", artifact.Package, artifact.Version)
		}
		expectedOverride := "file:" + filepath.ToSlash(filepath.Join(cacheRoot, "packages", artifact.SHA256+".tgz"))
		if workspace.Overrides[artifact.Package] != expectedOverride {
			t.Fatalf("platform runtime override for %s = %q, want %q", artifact.Package, workspace.Overrides[artifact.Package], expectedOverride)
		}
	}
	if len(runtimeProviders) > 0 {
		packageBytes, err := os.ReadFile(filepath.Join(root, "package.json"))
		if err != nil {
			t.Fatalf("read platform peer provider manifest under %s: %v", root, err)
		}
		var packageJSON struct {
			Dependencies map[string]string `json:"dependencies"`
		}
		if err := json.Unmarshal(packageBytes, &packageJSON); err != nil {
			t.Fatalf("decode platform peer provider manifest under %s: %v", root, err)
		}
		runtimeByPackage := make(map[string]contracts.Artifact, len(runtimeArtifacts))
		for _, artifact := range runtimeArtifacts {
			runtimeByPackage[artifact.Package] = artifact
		}
		for _, packageName := range runtimeProviders {
			artifact, ok := runtimeByPackage[packageName]
			if !ok {
				t.Fatalf("platform required peer %s is not present in the exact sealed runtime closure", packageName)
			}
			expectedProvider := "file:" + filepath.ToSlash(filepath.Join(cacheRoot, "packages", artifact.SHA256+".tgz"))
			if packageJSON.Dependencies[packageName] != expectedProvider {
				t.Fatalf("platform required peer %s provider = %q, want exact sealed archive %q", packageName, packageJSON.Dependencies[packageName], expectedProvider)
			}
		}
	}
}

func bootstrapArtifacts(artifacts []contracts.Artifact) []contracts.Artifact {
	result := make([]contracts.Artifact, 0, len(artifacts))
	for _, artifact := range artifacts {
		if artifact.Package == "" || artifact.SHA256 == "" || artifact.Kind == "binary" ||
			artifact.Kind == "plugin" || artifact.Kind == "adapter" ||
			artifact.Registry == "plugin" || artifact.Registry == "adapter" {
			continue
		}
		result = append(result, artifact)
	}
	return result
}

func assertPlanDefaultsMatchCatalog(t *testing.T, releaseIndex catalog.Catalog, planPins []contracts.MarketplacePackagePin) {
	t.Helper()
	catalogPins := releaseIndex.MarketplaceDefaults
	if len(planPins) != len(catalogPins) {
		t.Fatalf("resolved plan contains %d Marketplace defaults, release index contains %d", len(planPins), len(catalogPins))
	}
	byID := make(map[string]contracts.MarketplacePackagePin, len(planPins))
	for _, pin := range planPins {
		if _, duplicate := byID[pin.ID]; duplicate {
			t.Fatalf("resolved plan contains duplicate Marketplace default %q", pin.ID)
		}
		byID[pin.ID] = pin
	}
	for _, expected := range catalogPins {
		got, ok := byID[expected.ID]
		if !ok || got.Package != expected.Package || got.Version != expected.Version ||
			got.PlatformVersion != expected.PlatformVersion || got.SHA256 != expected.SHA256 ||
			got.Integrity != expected.Integrity || got.Source != expected.Source {
			t.Fatalf("resolved Marketplace default %q does not match release-index identity: got=%#v want=%#v", expected.ID, got, expected)
		}
		var adapter *catalog.Adapter
		for index := range releaseIndex.Adapters {
			candidate := &releaseIndex.Adapters[index]
			if candidate.ID == expected.ID && candidate.Package == expected.Package && candidate.Version == expected.Version && candidate.SHA256 == expected.SHA256 {
				adapter = candidate
				break
			}
		}
		if adapter == nil {
			t.Fatalf("release index has no matching adapter metadata for Marketplace default %q", expected.ID)
		}
		if !reflect.DeepEqual(got.RuntimeDependencies, adapter.RuntimeDependencies) {
			t.Fatalf("resolved Marketplace default %q runtime edges differ from adapter metadata: got=%#v want=%#v", expected.ID, got.RuntimeDependencies, adapter.RuntimeDependencies)
		}
	}
}

func assertMarketplaceRuntimeClosure(t *testing.T, pins []contracts.MarketplacePackagePin) {
	t.Helper()
	if len(pins) == 0 {
		t.Fatal("Marketplace pins are empty; expected sealed runtime dependency closure")
	}
	edgeCount := 0
	for _, pin := range pins {
		edgeCount += len(pin.RuntimeDependencies)
	}
	if edgeCount == 0 {
		t.Fatal("Marketplace defaults contain no runtime dependency edges")
	}
}

func assertMarketplaceDefaultsAdvanced(t *testing.T, basePins, updatePins []contracts.MarketplacePackagePin) {
	t.Helper()
	if len(basePins) != len(updatePins) {
		t.Fatalf("update has %d Marketplace defaults, base has %d", len(updatePins), len(basePins))
	}
	baseByID := make(map[string]contracts.MarketplacePackagePin, len(basePins))
	for _, pin := range basePins {
		baseByID[pin.ID] = pin
	}
	for _, pin := range updatePins {
		base, ok := baseByID[pin.ID]
		if !ok || pin.Package != base.Package {
			t.Fatalf("updated Marketplace default %q does not match its base package: update=%#v base=%#v", pin.ID, pin, base)
		}
		if pin.Version == base.Version || pin.SHA256 == base.SHA256 {
			t.Fatalf("updated Marketplace default %q did not resolve to a newly built candidate artifact: update=%#v base=%#v", pin.ID, pin, base)
		}
	}
}

func assertMarketplaceDefaultsMatch(t *testing.T, want, got []contracts.MarketplacePackagePin) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("Marketplace defaults have %d entries, want %d", len(got), len(want))
	}
	byID := make(map[string]contracts.MarketplacePackagePin, len(got))
	for _, pin := range got {
		byID[pin.ID] = pin
	}
	for _, expected := range want {
		actual, ok := byID[expected.ID]
		if !ok || actual.Package != expected.Package || actual.Version != expected.Version ||
			actual.PlatformVersion != expected.PlatformVersion || actual.SHA256 != expected.SHA256 ||
			actual.Integrity != expected.Integrity || actual.Source != expected.Source ||
			!reflect.DeepEqual(actual.RuntimeDependencies, expected.RuntimeDependencies) {
			t.Fatalf("Marketplace rollback target %q differs from base pin: got=%#v want=%#v", expected.ID, actual, expected)
		}
	}
}

func TestMarketplaceGeneratedConfigCanActivateStagedUpdate(t *testing.T) {
	layout, err := versionroot.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	initialStage, err := layout.StageInitial()
	if err != nil {
		t.Fatal(err)
	}
	installationID, err := versionroot.InstallationIDForPath(initialStage)
	if err != nil {
		t.Fatal(err)
	}
	if err := receipt.Write(initialStage, contracts.InstallReceipt{
		InstallationID: installationID,
		Plan:           contracts.ResolvedInstallPlan{ServiceGraph: contracts.ServiceGraph{PlatformVersion: "1.0.0"}},
	}); err != nil {
		t.Fatal(err)
	}
	activeV1, err := layout.ActivateInitial(initialStage, "1.0.0", "initial-plan")
	if err != nil {
		t.Fatal(err)
	}
	updateStage, err := layout.Stage()
	if err != nil {
		t.Fatal(err)
	}

	const sourceURL = "http://127.0.0.1:41234"
	plan := contracts.ResolvedInstallPlan{
		Schema: contracts.ResolvedPlanSchema,
		Request: contracts.InstallRequest{
			PlatformRoot:       updateStage,
			MarketplaceSources: &contracts.MarketplaceSources{NpmURL: sourceURL},
		},
		ServiceGraph: contracts.ServiceGraph{PlatformVersion: "1.0.1"},
		PlanHash:     "update-plan",
	}
	if _, err := render.Write(plan); err != nil {
		t.Fatalf("render staged update config: %v", err)
	}
	generatedPath := filepath.Join(updateStage, contracts.GeneratedRuntimeConfigPath())
	content, err := os.ReadFile(generatedPath)
	if err != nil || !bytes.Contains(content, []byte(sourceURL)) {
		t.Fatalf("generated staged config = %q, err=%v", content, err)
	}
	if _, err := os.Lstat(filepath.Join(updateStage, ".kb", "kb.config.jsonc")); !os.IsNotExist(err) {
		t.Fatalf("staged version contains the shared user config: %v", err)
	}

	if _, err := layout.ActivateUpdate(updateStage, "1.0.1", plan.PlanHash, activeV1, versionroot.UpdateMetadata{SnapshotID: "config-render-test"}); err != nil {
		t.Fatalf("activate update with rendered version-owned config: %v", err)
	}
	active, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	if content, err := os.ReadFile(filepath.Join(active, contracts.GeneratedRuntimeConfigPath())); err != nil || !bytes.Contains(content, []byte(sourceURL)) {
		t.Fatalf("activated generated config = %q, err=%v", content, err)
	}
}

func TestJourneyRegistryProxiesUnknownPackagesToSharedRegistry(t *testing.T) {
	var requests []string
	upstream := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Authorization") != "" {
			t.Error("candidate registry forwarded local authorization to the shared registry")
		}
		requests = append(requests, request.URL.EscapedPath())
		writer.Header().Set("content-type", "application/json")
		writer.WriteHeader(http.StatusOK)
		_, _ = writer.Write([]byte(`{"proxied":true}`))
	}))
	defer upstream.Close()
	registry := newJourneyRegistry(t, upstream.URL, t.TempDir())
	defer registry.server.Close()

	request, err := http.NewRequest(http.MethodGet, registry.server.URL+"/"+url.PathEscape("@fixture/external"), nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer local-test-secret")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("request external package metadata through candidate registry: %v", err)
	}
	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if readErr != nil {
		t.Fatal(readErr)
	}
	if response.StatusCode != http.StatusOK || string(body) != `{"proxied":true}` {
		t.Fatalf("proxied package metadata status=%d body=%s", response.StatusCode, body)
	}

	response, err = http.Get(registry.server.URL + "/external/-/external-1.0.0.tgz")
	if err != nil {
		t.Fatalf("request external package tarball through candidate registry: %v", err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("proxied package tarball status=%d, want 200", response.StatusCode)
	}
	if !reflect.DeepEqual(requests, []string{"/@fixture%2Fexternal", "/external/-/external-1.0.0.tgz"}) {
		t.Fatalf("shared registry request paths = %#v", requests)
	}
}

func newJourneyRegistry(t *testing.T, sharedRegistryURL string, directories ...string) *journeyRegistry {
	t.Helper()
	fallback, err := url.Parse(sharedRegistryURL)
	if err != nil || (fallback.Scheme != "http" && fallback.Scheme != "https") || fallback.Host == "" || fallback.User != nil {
		t.Fatalf("shared package registry URL is invalid for candidate fixture proxy")
	}
	registry := &journeyRegistry{packages: make(map[string]map[string]*journeyArchive), fallback: sharedRegistryURL, client: &http.Client{Timeout: 2 * time.Minute}}
	for _, directory := range directories {
		entries, err := os.ReadDir(directory)
		if err != nil {
			t.Fatalf("read prepared candidate archives %s: %v", directory, err)
		}
		for _, entry := range entries {
			if entry.IsDir() || filepath.Ext(entry.Name()) != ".tgz" {
				continue
			}
			archive, err := readJourneyArchive(filepath.Join(directory, entry.Name()))
			if err != nil {
				t.Fatalf("read prepared archive %s: %v", entry.Name(), err)
			}
			if registry.packages[archive.name] == nil {
				registry.packages[archive.name] = make(map[string]*journeyArchive)
			}
			if old := registry.packages[archive.name][archive.version]; old != nil && old.sha256 != archive.sha256 {
				t.Fatalf("prepared candidate contains conflicting bytes for %s@%s", archive.name, archive.version)
			}
			registry.packages[archive.name][archive.version] = archive
		}
	}
	registry.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		decoded, err := url.PathUnescape(strings.TrimPrefix(request.URL.EscapedPath(), "/"))
		if err != nil {
			http.Error(writer, "invalid path", http.StatusBadRequest)
			return
		}
		if pair := strings.Split(decoded, "/-/"); len(pair) == 2 {
			name := strings.TrimPrefix(pair[0], "/")
			versions := registry.packages[name]
			if len(versions) == 0 {
				registry.proxy(writer, request)
				return
			}
			for version, archive := range versions {
				if strings.HasSuffix(pair[1], "-"+version+".tgz") {
					writer.Header().Set("content-type", "application/octet-stream")
					_, _ = writer.Write(archive.bytes)
					return
				}
			}
			http.NotFound(writer, request)
			return
		}
		name := strings.TrimPrefix(decoded, "/")
		versions := registry.packages[name]
		if len(versions) == 0 {
			registry.proxy(writer, request)
			return
		}
		versionEntries := make(map[string]any, len(versions))
		latest := ""
		for version, archive := range versions {
			dist := map[string]any{"integrity": archive.integrity, "tarball": registry.archiveURL(archive)}
			value := map[string]any{"name": archive.name, "version": archive.version, "dist": dist}
			if kb, ok := archive.manifest["kb"]; ok {
				value["kb"] = kb
			}
			for _, dependencyField := range []string{"dependencies", "optionalDependencies", "peerDependencies"} {
				if item, ok := archive.manifest[dependencyField]; ok {
					value[dependencyField] = item
				}
			}
			versionEntries[version] = value
			if latest == "" || version > latest {
				latest = version
			}
		}
		writer.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(writer).Encode(map[string]any{"name": name, "dist-tags": map[string]string{"latest": latest}, "versions": versionEntries})
	}))
	return registry
}

func (registry *journeyRegistry) proxy(writer http.ResponseWriter, request *http.Request) {
	base, err := url.Parse(registry.fallback)
	if err != nil {
		http.Error(writer, "shared registry URL is invalid", http.StatusBadGateway)
		return
	}
	baseRawPath := strings.TrimRight(base.EscapedPath(), "/") + request.URL.EscapedPath()
	decodedPath, err := url.PathUnescape(baseRawPath)
	if err != nil {
		http.Error(writer, "registry request path is invalid", http.StatusBadRequest)
		return
	}
	base.Path = decodedPath
	base.RawPath = baseRawPath
	base.RawQuery = request.URL.RawQuery
	upstreamRequest, err := http.NewRequestWithContext(request.Context(), request.Method, base.String(), nil)
	if err != nil {
		http.Error(writer, "could not create shared registry request", http.StatusBadGateway)
		return
	}
	response, err := registry.client.Do(upstreamRequest)
	if err != nil {
		http.Error(writer, "shared registry request failed", http.StatusBadGateway)
		return
	}
	defer response.Body.Close()
	for _, key := range []string{"Cache-Control", "Content-Length", "Content-Type", "ETag", "Last-Modified", "Vary"} {
		for _, value := range response.Header.Values(key) {
			writer.Header().Add(key, value)
		}
	}
	writer.WriteHeader(response.StatusCode)
	_, _ = io.Copy(writer, response.Body)
}

func (registry *journeyRegistry) archiveURL(archive *journeyArchive) string {
	return registry.server.URL + "/" + url.PathEscape(archive.name) + "/-/" + archive.filename
}

func readJourneyArchive(filename string) (*journeyArchive, error) {
	data, err := os.ReadFile(filename)
	if err != nil {
		return nil, err
	}
	gz, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	defer gz.Close()
	reader := tar.NewReader(gz)
	var manifest map[string]any
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		if header.Name == "package/package.json" {
			if err := json.NewDecoder(reader).Decode(&manifest); err != nil {
				return nil, err
			}
			break
		}
	}
	name, _ := manifest["name"].(string)
	version, _ := manifest["version"].(string)
	if name == "" || version == "" {
		return nil, fmt.Errorf("%s has no package identity", filename)
	}
	sha := sha256.Sum256(data)
	sri := sha512.Sum512(data)
	return &journeyArchive{name: name, version: version, filename: filepath.Base(filename), sha256: hex.EncodeToString(sha[:]), integrity: "sha512-" + base64.StdEncoding.EncodeToString(sri[:]), bytes: data, manifest: manifest}, nil
}

func copyJourneyFile(source, target string) error {
	data, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	return os.WriteFile(target, data, 0o600)
}

func requiredJourneyEnv(t *testing.T, name string) string {
	t.Helper()
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		t.Skipf("%s is set only by reusable installer Journey candidate preparation", name)
	}
	return value
}
