package marketplace

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/versionroot"
)

func TestMachineBootstrapperSendsExactPinsAndSealedExpectations(t *testing.T) {
	stage := t.TempDir()
	entrypoint := filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if err := os.MkdirAll(filepath.Dir(entrypoint), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entrypoint, []byte("// fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	storedPin, kbHome := writeSQLiteAdapterFixture(t, stage, "@kb-labs/adapters-fs", "2.0.0", "", "")
	t.Setenv(contracts.KBHomeEnv, kbHome)
	pin := contracts.MarketplacePackagePin{
		ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: strings.Repeat("a", 64), Integrity: testSHA512Integrity(),
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
		RuntimeDependencies: []contracts.RuntimeDependency{
			{From: "@kb-labs/adapters-fs", Package: "@kb-labs/shared-contracts", Range: "^2.0.0", Version: "2.0.1", SHA256: strings.Repeat("e", 64), Integrity: testSHA512Integrity(), DependencyType: "dependency", Owner: "marketplace", Source: &contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"}},
			{From: "@kb-labs/adapters-fs", Package: "@kb-labs/platform-helper", Range: "^2.0.0", Version: "2.0.1", SHA256: strings.Repeat("f", 64), Integrity: testSHA512Integrity(), DependencyType: "dependency", Owner: "platform"},
		},
	}
	pin.SHA256, pin.Integrity = storedPin.SHA256, storedPin.Integrity
	var gotInvocation toolchain.Invocation
	bootstrapper := MachineBootstrapper{
		NodePath: "/usr/bin/node", PnpmScript: "/opt/corepack/pnpm.cjs",
		MutationLock: MutationLockToken{Path: filepath.Join(stage, ".kb", "v2", "marketplace.lock.guard"), Token: strings.Repeat("d", 48)},
		Runner: func(_ context.Context, invocation toolchain.Invocation) (toolchain.Result, error) {
			gotInvocation = invocation
			request, err := DecodeBootstrapRequest(invocation.Stdin)
			if err != nil {
				t.Fatalf("decode bootstrap request: %v", err)
			}
			if request.Schema != BootstrapSchema || len(request.Adapters) != 1 || !reflect.DeepEqual(request.Adapters[0], BootstrapAdapterPin{ID: pin.ID, Package: pin.Package, Version: pin.Version, SHA256: pin.SHA256, Integrity: pin.Integrity, Source: pin.Source, RuntimeDependencies: pin.RuntimeDependencies}) {
				t.Fatalf("bootstrap request pins = %#v", request)
			}
			if request.Pnpm.Node != "/usr/bin/node" || request.Pnpm.Script != "/opt/corepack/pnpm.cjs" {
				t.Fatalf("bootstrap pnpm runtime = %#v", request.Pnpm)
			}
			expectedCache, err := versionroot.ForPlatformPath(stage)
			if err != nil {
				t.Fatal(err)
			}
			expectedCacheRoot, err := expectedCache.SharedRuntimePath(".kb/v2/cache")
			if err != nil {
				t.Fatal(err)
			}
			if request.PlatformRuntimeCacheRoot != expectedCacheRoot {
				t.Fatalf("platform runtime cache root = %q, want trusted layout root %q", request.PlatformRuntimeCacheRoot, expectedCacheRoot)
			}
			if !reflect.DeepEqual(request.SealedArtifacts, []BootstrapSealedArtifact{{Package: "@kb/platform", Version: "2.0.0", SHA256: strings.Repeat("c", 64)}, {Package: "@kb/sdk", Version: "2.0.0", SHA256: strings.Repeat("b", 64)}}) {
				t.Fatalf("sealed artifact expectations = %#v", request.SealedArtifacts)
			}
			if !reflect.DeepEqual(request.PlatformRuntimeArtifacts, []BootstrapPlatformRuntimeArtifact{{Package: "@kb-labs/platform-helper", Version: "2.0.1", SHA256: strings.Repeat("f", 64), Integrity: testSHA512Integrity()}}) {
				t.Fatalf("platform runtime artifact expectations = %#v", request.PlatformRuntimeArtifacts)
			}
			writePackageJSON(t, stage, pin.Package, `{"name":"@kb-labs/adapters-fs","version":"2.0.0"}`)
			writePackageJSON(t, stage, "@kb/platform", `{"name":"@kb/platform","version":"2.0.0"}`)
			writePackageJSON(t, stage, "@kb/sdk", `{"name":"@kb/sdk","version":"2.0.0"}`)
			lock := Lock{Schema: Schema, Adapters: map[string]Item{"fs": {Version: pin.Version, Package: pin.Package, ResolvedPath: "node_modules/" + pin.Package, Integrity: pin.Integrity, Source: "marketplace", MarketplaceSource: "npm", MarketplaceSourceURL: pin.Source.URL, SignatureStatus: "unsigned", ArtifactSHA256: pin.SHA256, ManagedBy: "release-default", Enabled: true}}}
			lockBytes, err := json.Marshal(lock)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Join(stage, ".kb"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(stage, ".kb", "marketplace.lock"), lockBytes, 0600); err != nil {
				t.Fatal(err)
			}
			response, err := json.Marshal(BootstrapEnvelope{OK: true, Data: &BootstrapResult{
				Schema: BootstrapResultSchema,
				Installed: []BootstrapInstalled{{
					ID: "fs", Kind: "adapter", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: pin.SHA256, Integrity: pin.Integrity, Enabled: true, ManagedBy: "release-default", ResolvedPath: "node_modules/@kb-labs/adapters-fs",
					Source: BootstrapSource{Kind: "npm", URL: "https://registry.npmjs.org"}, SignatureStatus: "unsigned",
				}},
			}})
			return toolchain.Result{Stdout: string(response)}, err
		},
	}
	installed, err := bootstrapper.Bootstrap(context.Background(), stage, []contracts.MarketplacePackagePin{pin}, nil, []contracts.Artifact{
		{Package: "@kb/sdk", Version: "2.0.0", SHA256: strings.Repeat("b", 64)}, {Package: "@kb/platform", Version: "2.0.0", SHA256: strings.Repeat("c", 64)},
	}, []contracts.Artifact{{Kind: "platform-runtime-dependency", Package: "@kb-labs/platform-helper", Version: "2.0.1", SHA256: strings.Repeat("f", 64), Provenance: contracts.ArtifactProvenance{Integrity: testSHA512Integrity()}}})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	if gotInvocation.Dir != stage || !gotInvocation.SafeCaptureOutput || gotInvocation.Executable != "/usr/bin/node" ||
		!reflect.DeepEqual(gotInvocation.Args, []string{entrypoint, "bootstrap-adapters", "--json"}) {
		t.Fatalf("bootstrap invocation = %#v", gotInvocation)
	}
	if len(installed) != 1 || installed[0].ID != "fs" || installed[0].Package != pin.Package || installed[0].Version != pin.Version ||
		installed[0].SHA256 != pin.SHA256 || installed[0].Integrity != pin.Integrity || installed[0].Source != "npm" || installed[0].SourceURL != pin.Source.URL {
		t.Fatalf("installed Marketplace records = %#v", installed)
	}
}

func testSHA512Integrity() string {
	return "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, 64))
}

func TestDecodeBootstrapRequestRejectsUnknownSchemaAndMissingRuntime(t *testing.T) {
	for name, raw := range map[string]string{
		"schema":  `{"schema":"kb.marketplace.bootstrap/v2","adapters":[{}],"pnpm":{"node":"node","script":"pnpm.cjs"}}`,
		"runtime": `{"schema":"kb.marketplace.bootstrap/v1","adapters":[{}],"pnpm":{}}`,
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := DecodeBootstrapRequest(strings.NewReader(raw)); err == nil {
				t.Fatal("DecodeBootstrapRequest accepted malformed contract")
			}
		})
	}
}

func TestMachineBootstrapperRejectsMissingStagedEntrypoint(t *testing.T) {
	_, err := (MachineBootstrapper{NodePath: "/usr/bin/node", PnpmScript: "/opt/corepack/pnpm.cjs", MutationLock: MutationLockToken{Path: "/tmp/guard", Token: strings.Repeat("d", 48)}}).Bootstrap(
		context.Background(), t.TempDir(), []contracts.MarketplacePackagePin{{ID: "fs"}}, nil, nil, nil)
	if err == nil {
		t.Fatal("Bootstrap accepted a stage without the Marketplace app")
	}
}

// case: S-054.26
func TestMachineBootstrapperPreservesSafePackageManagerDiagnostic(t *testing.T) {
	stage := t.TempDir()
	entrypoint := filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if err := os.MkdirAll(filepath.Dir(entrypoint), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entrypoint, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	bootstrapper := MachineBootstrapper{
		NodePath: "/usr/bin/node", PnpmScript: "/opt/corepack/pnpm.cjs",
		MutationLock: MutationLockToken{Path: filepath.Join(stage, "marketplace.lock.guard"), Token: strings.Repeat("d", 48)},
		Runner: func(context.Context, toolchain.Invocation) (toolchain.Result, error) {
			return toolchain.Result{Stdout: `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","cause":"Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).","hint":"Check the configured package source.","details":{"packageManagerDiagnostic":"ERR_PNPM_NO_OFFLINE_META"}}}`}, nil
		},
	}
	_, err := bootstrapper.Bootstrap(context.Background(), stage, []contracts.MarketplacePackagePin{{ID: "sqlite", Package: "@kb-labs/adapters-sqlite", Version: "1.0.0"}}, nil, nil, nil)
	if err == nil || !strings.Contains(err.Error(), "Package manager: ERR_PNPM_NO_OFFLINE_META") ||
		!strings.Contains(err.Error(), "Primary failure: INSTALL_FAILED; recovery failure: PNPM_OFFLINE_RECONCILE_FAILED.") {
		t.Fatalf("bootstrap failure = %v; want safe package-manager diagnostic", err)
	}
	for _, forbidden := range []string{"token=", "https://", stage, "ERR_PNPM_FAKE_CANARY"} {
		if strings.Contains(err.Error(), forbidden) {
			t.Fatalf("bootstrap failure exposed %q: %v", forbidden, err)
		}
	}
}

// case: S-054.26
func TestMachineBootstrapperSerializesSafeFailureInDossier(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"failed","cause":"Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).","details":{"packageManagerStage":"pnpm-add","packageManagerErrno":"ENOENT","packageManagerDiagnostic":"ERR_PNPM_FETCH_404\nPNPM_OBSERVED_ERRNO_ENOENT","packageManagerPathCategory":"/private/path"}}}`)
	diagnostic := contracts.MarketplaceInstallDiagnostic("release-pinned adapters", "configured Marketplace sources", err)
	envelope, envelopeErr := diag.ToEnvelope(diagnostic)
	if envelopeErr != nil {
		t.Fatal(envelopeErr)
	}
	if envelope.Details["packageManagerStage"] != "pnpm-add" || !strings.Contains(envelope.Cause, "Primary failure: INSTALL_FAILED; recovery failure: PNPM_OFFLINE_RECONCILE_FAILED.") {
		t.Fatalf("catalog dropped failure details: %#v", envelope)
	}
	data, marshalErr := json.Marshal(struct {
		Stage string     `json:"stage"`
		Error *diag.Diag `json:"error"`
	}{Stage: "apply", Error: diagnostic})
	if marshalErr != nil {
		t.Fatal(marshalErr)
	}
	path := filepath.Join(t.TempDir(), "apply.json")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	data, marshalErr = os.ReadFile(path)
	if marshalErr != nil {
		t.Fatal(marshalErr)
	}
	var dossier struct {
		Stage string        `json:"stage"`
		Error diag.Envelope `json:"error"`
	}
	if err := json.Unmarshal(data, &dossier); err != nil {
		t.Fatal(err)
	}
	if dossier.Stage != "apply" || dossier.Error.Code != contracts.CodeMarketplaceInstallFailed ||
		dossier.Error.Details["packageManagerErrno"] != "ENOENT" || dossier.Error.Details["packageManagerDiagnostic"] != "ERR_PNPM_FETCH_404\nPNPM_OBSERVED_ERRNO_ENOENT" || strings.Contains(string(data), "/private/path") {
		t.Fatalf("invalid serialized dossier: %s", data)
	}
}

// case: S-054.26
func TestMachineBootstrapperSerializesEnoentShapeInDossier(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"failed","details":{"packageManagerStage":"pnpm-add","packageManagerDiagnostic":"PNPM_OBSERVED_ERRNO_ENOENT\nPNPM_ENOENT_STDERR_CWD"}}}`)
	diagnostic := contracts.MarketplaceInstallDiagnostic("release-pinned adapters", "configured Marketplace sources", err)
	envelope, envelopeErr := diag.ToEnvelope(diagnostic)
	if envelopeErr != nil {
		t.Fatal(envelopeErr)
	}
	data, marshalErr := json.Marshal(diagnostic)
	if marshalErr != nil {
		t.Fatal(marshalErr)
	}
	var restored diag.Envelope
	if err := json.Unmarshal(data, &restored); err != nil {
		t.Fatal(err)
	}
	const expected = "PNPM_OBSERVED_ERRNO_ENOENT\nPNPM_ENOENT_STDERR_CWD"
	if envelope.Details["packageManagerDiagnostic"] != expected || restored.Details["packageManagerDiagnostic"] != expected {
		t.Fatalf("safe ENOENT shape lost in envelope or dossier: %s", data)
	}
}

// case: S-054.26
func TestMachineBootstrapperBridgesTypedPostAddFailureStage(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","cause":"Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).","details":{"packageManagerDiagnostic":"ERR_PNPM_NO_OFFLINE_META","packageManagerStage":"post-add-manifest","packageManagerErrno":"EISDIR"}}}`)
	if err == nil || !strings.Contains(err.Error(), "Package manager stage: post-add-manifest.") ||
		!strings.Contains(err.Error(), "Filesystem errno: EISDIR.") ||
		!strings.Contains(err.Error(), "Package manager: ERR_PNPM_NO_OFFLINE_META") {
		t.Fatalf("bootstrap failure = %v; want typed post-add diagnostic", err)
	}
	for _, forbidden := range []string{"token=", "https://", "ERR_PNPM_FAKE_CANARY"} {
		if strings.Contains(err.Error(), forbidden) {
			t.Fatalf("bootstrap failure exposed %q: %v", forbidden, err)
		}
	}
	installDiagnostic := contracts.MarketplaceInstallDiagnostic("the release-pinned default adapters", "configured Marketplace sources", err)
	if !strings.Contains(installDiagnostic.Cause, "Package manager stage: post-add-manifest.") ||
		!strings.Contains(installDiagnostic.Cause, "Filesystem errno: EISDIR.") {
		t.Fatalf("CLI install diagnostic cause = %q; want safe post-add stage and errno", installDiagnostic.Cause)
	}
}

// case: S-054.26
func TestMachineBootstrapperBridgesTypedPnpmAddFailureStage(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","cause":"Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).","details":{"packageManagerDiagnostic":"No recognized pnpm error code","packageManagerStage":"pnpm-add"}}}`)
	if err == nil || !strings.Contains(err.Error(), "Package manager stage: pnpm-add.") ||
		!strings.Contains(err.Error(), "Package manager: No recognized pnpm error code") {
		t.Fatalf("bootstrap failure = %v; want safe pnpm-add stage and unknown-code fallback", err)
	}
	installDiagnostic := contracts.MarketplaceInstallDiagnostic("the release-pinned default adapters", "configured Marketplace sources", err)
	if !strings.Contains(installDiagnostic.Cause, "Package manager stage: pnpm-add.") {
		t.Fatalf("CLI install diagnostic cause = %q; want safe pnpm-add stage", installDiagnostic.Cause)
	}
}

// case: S-054.26
func TestMachineBootstrapperBridgesSafeNodeEnoentClassification(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","details":{"packageManagerStage":"pnpm-add","packageManagerErrno":"ENOENT","packageManagerSyscall":"open","packageManagerPathCategory":"store"}}}`)
	if err == nil || !strings.Contains(err.Error(), "Filesystem errno: ENOENT.") ||
		!strings.Contains(err.Error(), "Package manager syscall: open.") ||
		!strings.Contains(err.Error(), "Missing path category: store.") {
		t.Fatalf("bootstrap failure = %v; want safe ENOENT classification", err)
	}
	for _, forbidden := range []string{"/private", "token=", "https://"} {
		if strings.Contains(err.Error(), forbidden) {
			t.Fatalf("bootstrap failure exposed %q: %v", forbidden, err)
		}
	}
}

// case: S-054.26
func TestMachineBootstrapperRejectsUnsafeNodeEnoentClassification(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","details":{"packageManagerSyscall":"open /private/path","packageManagerPathCategory":"store token=secret"}}}`)
	if err == nil || strings.Contains(err.Error(), "Package manager syscall:") ||
		strings.Contains(err.Error(), "Missing path category:") || strings.Contains(err.Error(), "private") || strings.Contains(err.Error(), "secret") {
		t.Fatalf("bootstrap propagated malformed Node ENOENT classification: %v", err)
	}
}

// case: S-054.26
func TestMachineBootstrapperBridgesSafeFilesystemErrnoClassification(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","details":{"packageManagerDiagnostic":"PNPM_OBSERVED_ERRNO_ENOSPC"}}}`)
	if err == nil || !strings.Contains(err.Error(), "Package manager: PNPM_OBSERVED_ERRNO_ENOSPC") {
		t.Fatalf("bootstrap failure = %v; want allowlisted filesystem errno classification", err)
	}
	for _, forbidden := range []string{"/private/path", "token=", "ENOSPC at", "secret"} {
		if strings.Contains(err.Error(), forbidden) {
			t.Fatalf("bootstrap failure exposed %q: %v", forbidden, err)
		}
	}
}

// case: S-054.26
func TestMachineBootstrapperRejectsUnallowlistedPostAddStageAndErrno(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","details":{"packageManagerStage":"post-add-secret /private/path","packageManagerErrno":"EFAKE token=private"}}}`)
	if err == nil || strings.Contains(err.Error(), "Package manager stage:") ||
		strings.Contains(err.Error(), "Filesystem errno:") || strings.Contains(err.Error(), "private") {
		t.Fatalf("bootstrap propagated malformed post-add diagnostic: %v", err)
	}
}

// case: S-054.26
func TestMachineBootstrapperDoesNotInferUnknownMarketplaceCauseCodes(t *testing.T) {
	stage := t.TempDir()
	entrypoint := filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if err := os.MkdirAll(filepath.Dir(entrypoint), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entrypoint, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	bootstrapper := MachineBootstrapper{
		NodePath: "/usr/bin/node", PnpmScript: "/opt/corepack/pnpm.cjs",
		MutationLock: MutationLockToken{Path: filepath.Join(stage, "marketplace.lock.guard"), Token: strings.Repeat("d", 48)},
		Runner: func(context.Context, toolchain.Invocation) (toolchain.Result, error) {
			return toolchain.Result{Stdout: `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","cause":"Marketplace install failed (UNKNOWN_SECRET_TOKEN); package-manager recovery failed (UNKNOWN_RECOVERY_TOKEN)."}}`}, nil
		},
	}
	_, err := bootstrapper.Bootstrap(context.Background(), stage, []contracts.MarketplacePackagePin{{ID: "sqlite", Package: "@kb-labs/adapters-sqlite", Version: "1.0.0"}}, nil, nil, nil)
	if err == nil || strings.Contains(err.Error(), "Primary failure:") || strings.Contains(err.Error(), "UNKNOWN_SECRET_TOKEN") || strings.Contains(err.Error(), "UNKNOWN_RECOVERY_TOKEN") {
		t.Fatalf("bootstrap error inferred or exposed unknown cause codes: %v", err)
	}
}

// case: S-054.26
func TestMachineBootstrapperBridgesSafePrimaryCodeAndUnknownCodeFallback(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","cause":"Package manager operation failed (INSTALL_FAILED).","details":{"packageManagerDiagnostic":"No recognized pnpm error code"}}}`)
	if err == nil || !strings.Contains(err.Error(), "Primary failure: INSTALL_FAILED.") ||
		!strings.Contains(err.Error(), "Package manager: No recognized pnpm error code") || strings.Contains(err.Error(), "recovery failure") {
		t.Fatalf("fallback bootstrap failure = %v; want allowlisted primary and explicit fallback only", err)
	}
}

// case: S-054.26
func TestMachineBootstrapperRejectsUnallowlistedPackageManagerDiagnostic(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","cause":"Package manager operation failed (INSTALL_FAILED).","details":{"packageManagerDiagnostic":"ERR_PNPM_NO_OFFLINE_META token=private-sentinel https://user:password@registry.invalid/?_authToken=private-sentinel"}}}`)
	if err == nil || !strings.Contains(err.Error(), "Primary failure: INSTALL_FAILED.") ||
		strings.Contains(err.Error(), "Package manager:") || strings.Contains(err.Error(), "private-sentinel") ||
		strings.Contains(err.Error(), "registry.invalid") || strings.Contains(err.Error(), "token=") {
		t.Fatalf("bootstrap propagated malformed package-manager diagnostic: %v", err)
	}
	failure := contracts.MarketplaceInstallDiagnostic("the release-pinned default adapters", "configured Marketplace sources", err)
	if _, ok := failure.Meta["packageManagerDiagnostic"]; ok {
		t.Fatalf("structured diagnostic retained an unallowlisted value: %#v", failure.Meta)
	}
}

// case: S-054.26
func TestMachineBootstrapperClassificationSurvivesTopLevelInstallEnvelope(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","cause":"Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).","details":{"packageManagerDiagnostic":"PNPM_OBSERVED_ERRNO_ENOENT","packageManagerStage":"pnpm-add","packageManagerErrno":"ENOENT","packageManagerSyscall":"scandir","packageManagerPathCategory":"store"}}}`)
	if err == nil {
		t.Fatal("bootstrap unexpectedly accepted a failed Marketplace envelope")
	}
	failure := contracts.MarketplaceInstallDiagnostic("the release-pinned default adapters", "configured Marketplace sources", err)
	envelope, err := diag.ToEnvelope(failure)
	if err != nil {
		t.Fatalf("serialize top-level install diagnostic: %v", err)
	}
	for key, value := range map[string]string{
		"packageManagerDiagnostic": "PNPM_OBSERVED_ERRNO_ENOENT", "packageManagerStage": "pnpm-add",
		"packageManagerErrno": "ENOENT", "packageManagerSyscall": "scandir", "packageManagerPathCategory": "store",
	} {
		if envelope.Details[key] != value {
			t.Errorf("structured diagnostic %s = %#v; want %q", key, envelope.Details[key], value)
		}
	}
	encoded, err := json.Marshal(envelope)
	if err != nil {
		t.Fatalf("marshal top-level install envelope: %v", err)
	}
	for _, expected := range []string{
		"Primary failure: INSTALL_FAILED; recovery failure: PNPM_OFFLINE_RECONCILE_FAILED.",
		"Package manager: PNPM_OBSERVED_ERRNO_ENOENT", "Package manager stage: pnpm-add.",
		"Filesystem errno: ENOENT.", "Package manager syscall: scandir.", "Missing path category: store.",
	} {
		if !strings.Contains(envelope.Cause, expected) {
			t.Errorf("top-level cause %q does not retain safe Marketplace detail %q", envelope.Cause, expected)
		}
	}
	for _, forbidden := range []string{"/private", "token=", "https://", "missing-store"} {
		if strings.Contains(string(encoded), forbidden) {
			t.Errorf("top-level Marketplace envelope exposed %q: %s", forbidden, encoded)
		}
	}
}

func runBootstrapErrorEnvelope(t *testing.T, response string) error {
	t.Helper()
	stage := t.TempDir()
	entrypoint := filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if err := os.MkdirAll(filepath.Dir(entrypoint), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entrypoint, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	bootstrapper := MachineBootstrapper{
		NodePath: "/usr/bin/node", PnpmScript: "/opt/corepack/pnpm.cjs",
		MutationLock: MutationLockToken{Path: filepath.Join(stage, "marketplace.lock.guard"), Token: strings.Repeat("d", 48)},
		Runner: func(context.Context, toolchain.Invocation) (toolchain.Result, error) {
			return toolchain.Result{Stdout: response}, nil
		},
	}
	_, err := bootstrapper.Bootstrap(context.Background(), stage, []contracts.MarketplacePackagePin{{ID: "sqlite", Package: "@kb-labs/adapters-sqlite", Version: "1.0.0"}}, nil, nil, nil)
	return err
}

func TestMachineBootstrapperUsesInstallOwnedCorepackAndCachePaths(t *testing.T) {
	stage := t.TempDir()
	t.Setenv(contracts.KBHomeEnv, "relative-kbhome")
	entrypoint := filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if err := os.MkdirAll(filepath.Dir(entrypoint), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entrypoint, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	layout, err := versionroot.ForPlatformPath(stage)
	if err != nil {
		t.Fatal(err)
	}
	corepack := filepath.Join(layout.PackageManagerStateDir(), "corepack")
	pnpm := filepath.Join(corepack, "v1", "pnpm", toolchain.SupportedPnpm, "bin", "pnpm.cjs")
	if err := os.MkdirAll(filepath.Dir(pnpm), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pnpm, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	bootstrapper := MachineBootstrapper{Offline: true, MutationLock: MutationLockToken{Path: filepath.Join(stage, ".kb", "v2", "marketplace.lock.guard"), Token: strings.Repeat("d", 48)}, Runner: func(_ context.Context, invocation toolchain.Invocation) (toolchain.Result, error) {
		request, err := DecodeBootstrapRequest(invocation.Stdin)
		if err != nil {
			t.Fatal(err)
		}
		cacheRoot, err := layout.SharedRuntimePath(".kb/v2/cache")
		if err != nil {
			t.Fatal(err)
		}
		if request.Pnpm.CorepackHome != corepack || request.Pnpm.Script != pnpm || !request.Pnpm.Offline ||
			request.Pnpm.CacheDir != contracts.PackageManagerPnpmCacheDirectory(layout.PackageManagerStateDir()) ||
			request.Pnpm.StoreDir != contracts.PackageManagerPnpmStoreDirectory(layout.PackageManagerStateDir()) || request.PlatformRuntimeCacheRoot != cacheRoot {
			t.Fatalf("managed pnpm state = %#v", request.Pnpm)
		}
		if !filepath.IsAbs(request.Pnpm.Node) {
			t.Fatalf("Node path is not absolute: %q", request.Pnpm.Node)
		}
		expectedKBHome := filepath.Join(stage, "relative-kbhome")
		for _, key := range []string{"KB_HOME=" + expectedKBHome, "COREPACK_HOME=" + corepack,
			"npm_config_offline=true", "npm_config_cache=" + request.Pnpm.CacheDir, "npm_config_store_dir=" + request.Pnpm.StoreDir,
			"PNPM_HOME=" + request.Pnpm.CacheDir, "PNPM_STORE_DIR=" + request.Pnpm.StoreDir} {
			found := false
			for _, value := range invocation.Env {
				if value == key {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("bootstrap environment omitted %q: %#v", key, invocation.Env)
			}
		}
		return toolchain.Result{}, errors.New("stop after checking managed runtime")
	}}
	_, err = bootstrapper.Bootstrap(context.Background(), stage, []contracts.MarketplacePackagePin{{ID: "fs"}}, nil, nil, nil)
	if err == nil || !strings.Contains(err.Error(), "stop after checking managed runtime") {
		t.Fatalf("Bootstrap result = %v", err)
	}
}

func TestMachineBootstrapperUsesSharedCacheForUnprojectedLayoutStage(t *testing.T) {
	installRoot := filepath.Join(t.TempDir(), "install")
	layout, err := versionroot.New(installRoot)
	if err != nil {
		t.Fatal(err)
	}
	initial, err := layout.StageInitial()
	if err != nil {
		t.Fatal(err)
	}
	installationID, err := versionroot.InstallationIDForPath(installRoot)
	if err != nil {
		t.Fatal(err)
	}
	if err := receipt.Write(initial, contracts.InstallReceipt{ID: "initial", InstallationID: installationID,
		Plan: contracts.ResolvedInstallPlan{Request: contracts.InstallRequest{PlatformRoot: initial}, ServiceGraph: contracts.ServiceGraph{PlatformVersion: "1.0.0"}, PlanHash: "initial-plan"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.ActivateInitial(initial, "1.0.0", "initial-plan"); err != nil {
		t.Fatal(err)
	}
	stage, err := layout.Stage()
	if err != nil {
		t.Fatal(err)
	}
	projection := filepath.Join(stage, ".kb", "v2", "cache")
	if _, err := os.Lstat(projection); !os.IsNotExist(err) {
		t.Fatalf("Layout.Stage unexpectedly creates a shared cache projection: %v", err)
	}
	entrypoint := filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if err := os.MkdirAll(filepath.Dir(entrypoint), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entrypoint, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	cacheRoot, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		t.Fatal(err)
	}
	lockPath := filepath.Join(installRoot, "state", "marketplace.lock.guard")
	var observed BootstrapRequest
	bootstrapper := MachineBootstrapper{NodePath: "/usr/bin/node", PnpmScript: "/opt/pnpm.cjs", MutationLock: MutationLockToken{Path: lockPath, Token: strings.Repeat("d", 48)}, Runner: func(_ context.Context, invocation toolchain.Invocation) (toolchain.Result, error) {
		var decodeErr error
		observed, decodeErr = DecodeBootstrapRequest(invocation.Stdin)
		return toolchain.Result{Stdout: `{"ok":false,"error":{"code":"KB_RUNTIME_INPUT_INVALID","message":"stop after contract assertion"}}`}, decodeErr
	}}
	_, err = bootstrapper.Bootstrap(context.Background(), stage, []contracts.MarketplacePackagePin{{ID: "fs"}}, nil, nil, nil)
	if err == nil || !strings.Contains(err.Error(), "stop after contract assertion") {
		t.Fatalf("Bootstrap result = %v, want the fixture runner's typed stop", err)
	}
	if observed.PlatformRuntimeCacheRoot != cacheRoot || filepath.Clean(observed.PlatformRuntimeCacheRoot) == filepath.Clean(projection) {
		t.Fatalf("bootstrap cache root = %q, want install-owned shared root %q (stage projection %q)", observed.PlatformRuntimeCacheRoot, cacheRoot, projection)
	}
}

func TestBootstrapEnvironmentForwardsOnlyConfiguredMarketplaceSecretsAndProxy(t *testing.T) {
	t.Setenv("KB_FIXTURE_REGISTRY_KEY", "registry-key-value")
	t.Setenv("KB_FIXTURE_REGISTRY_TOKEN", "registry-token-value")
	t.Setenv("HTTPS_PROXY", "https://proxy.example.test")
	t.Setenv("HTTP_PROXY", "http://proxy.example.test")
	t.Setenv("NO_PROXY", "localhost,127.0.0.1")
	t.Setenv("NODE_USE_ENV_PROXY", "1")
	t.Setenv("KB_UNRELATED_SECRET", "must-not-cross-child-boundary")

	environment := bootstrapEnvironment(BootstrapPnpm{
		Node: "/opt/node/bin/node", CorepackHome: "/platform/state/corepack",
		CacheDir: "/platform/state/pnpm-cache", StoreDir: "/platform/state/pnpm-store",
	}, "/platform/.kb", &contracts.MarketplaceSources{
		SigningPublicKeyEnv: "KB_FIXTURE_REGISTRY_KEY",
		RegistryTokenEnv:    "KB_FIXTURE_REGISTRY_TOKEN",
	})
	got := make(map[string]string, len(environment))
	for _, item := range environment {
		name, value, ok := strings.Cut(item, "=")
		if !ok {
			t.Fatalf("bootstrap environment entry has no separator")
		}
		got[name] = value
	}
	for _, name := range []string{"KB_FIXTURE_REGISTRY_KEY", "KB_FIXTURE_REGISTRY_TOKEN", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"} {
		if _, ok := got[name]; !ok {
			t.Errorf("bootstrap environment omitted allowlisted %s", name)
		}
	}
	if _, ok := got["KB_UNRELATED_SECRET"]; ok {
		t.Error("bootstrap environment forwarded an unrelated secret")
	}
	if got["npm_config_auto_install_peers"] != "false" {
		t.Error("bootstrap must disable peer auto-install")
	}
}

// case: S-054.26
func TestPostFailureResourceStateContainsOnlyAccessibility(t *testing.T) {
	root := t.TempDir()
	node := filepath.Join(root, "node")
	if err := os.WriteFile(node, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	state := postFailureResourceState(root, BootstrapPnpm{
		Node: node, Script: filepath.Join(root, "missing-script"), CorepackHome: filepath.Join(root, "corepack"),
		StoreDir: root, CacheDir: filepath.Join(root, "missing-cache"),
	})
	want := map[string]bool{
		"stageRootAccessible": true, "nodeAccessible": true, "scriptAccessible": false,
		"storeAccessible": true, "pnpmHomeAccessible": false,
		"npmCacheAccessible": false, "xdgCacheAccessible": false,
	}
	if !reflect.DeepEqual(state, want) {
		t.Fatalf("unexpected post-failure state: %#v", state)
	}
}

func TestMachineBootstrapperCapturesObservedEnoentWithoutTypedErrno(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"Marketplace package-manager operation failed.","details":{"packageManagerDiagnostic":"PNPM_OBSERVED_ERRNO_ENOENT\nPNPM_ENOENT_STDERR_PLAINTEXT","packageManagerStage":"pnpm-add"}}}`)
	var state interface{ PostFailureResourceState() map[string]bool }
	if !errors.As(err, &state) || state.PostFailureResourceState() == nil || !state.PostFailureResourceState()["stageRootAccessible"] {
		t.Fatalf("missing post-failure state: %v", err)
	}
}

func TestBootstrapPreservesPlainFingerprint(t *testing.T) {
	err := runBootstrapErrorEnvelope(t, `{"ok":false,"error":{"code":"KB_MARKETPLACE_INSTALL_FAILED","message":"failed","details":{"packageManagerDiagnostic":"PNPM_OBSERVED_ERRNO_ENOENT\nPNPM_ENOENT_STDERR_PLAIN_EMBEDDED_LONG","packageManagerStage":"pnpm-add"}}}`)
	failure := contracts.MarketplaceInstallDiagnostic("defaults", "configured", err)
	if failure.Meta["packageManagerDiagnostic"] != "PNPM_OBSERVED_ERRNO_ENOENT\nPNPM_ENOENT_STDERR_PLAIN_EMBEDDED_LONG" {
		t.Fatal("fingerprint missing from bootstrap diagnostic")
	}
}

func writeStagedLockForTest(t *testing.T, stage string, lock Lock) {
	t.Helper()
	lockBytes, err := json.Marshal(lock)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(stage, ".kb"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stage, ".kb", "marketplace.lock"), lockBytes, 0o600); err != nil {
		t.Fatal(err)
	}
}

func preservedMarketplaceFixture() Item {
	return Item{
		Version:              "1.2.3",
		Integrity:            testSHA512Integrity(),
		Package:              "@kb-labs/agents",
		Source:               "marketplace",
		MarketplaceSource:    "npm",
		MarketplaceSourceURL: "https://registry.npmjs.org",
		SignatureStatus:      "unsigned",
		ArtifactSHA256:       strings.Repeat("a", 64),
		Enabled:              true,
		ManagedBy:            "user",
		Extra: map[string]json.RawMessage{
			"primaryKind": json.RawMessage(`"plugin"`),
			"provides":    json.RawMessage(`["cli","rest"]`),
			"trust":       json.RawMessage(`{"level":"community"}`),
		},
	}
}

// case: S-023.23
func TestVerifyStagedBootstrapStateAllowsPopulatedResolvedPathForPreservedMarketplacePlugin(t *testing.T) {
	stage := t.TempDir()
	preserved := preservedMarketplaceFixture()
	staged := preserved
	staged.ResolvedPath = "node_modules/@kb-labs/agents"

	writePackageJSON(t, stage, "@kb-labs/agents", `{"name":"@kb-labs/agents","version":"1.2.3"}`)
	writeStagedLockForTest(t, stage, Lock{
		Schema:  Schema,
		Plugins: map[string]Item{"agents": staged},
	})

	err := verifyStagedBootstrapState(stage, BootstrapRequest{
		PreservedEntries: []PreservedEntry{{
			ID:      "agents",
			Kind:    "plugin",
			Package: "@kb-labs/agents",
			Entry:   preserved,
		}},
	})
	if err != nil {
		t.Fatalf("verifyStagedBootstrapState rejected populated resolvedPath for preserved marketplace plugin: %v", err)
	}
}

// case: S-023.23
func TestVerifyStagedBootstrapStateRejectsInvalidResolvedPathForPreservedMarketplacePlugin(t *testing.T) {
	tests := []struct {
		name  string
		setup func(t *testing.T, stage string) string
	}{
		{
			name: "wrong-package",
			setup: func(t *testing.T, stage string) string {
				writePackageJSON(t, stage, "@kb-labs/agents", `{"name":"@kb-labs/other","version":"1.2.3"}`)
				return "node_modules/@kb-labs/agents"
			},
		},
		{
			name: "wrong-version",
			setup: func(t *testing.T, stage string) string {
				writePackageJSON(t, stage, "@kb-labs/agents", `{"name":"@kb-labs/agents","version":"9.9.9"}`)
				return "node_modules/@kb-labs/agents"
			},
		},
		{
			name: "escapes-stage-root",
			setup: func(_ *testing.T, _ string) string {
				return "../outside-agents"
			},
		},
		{
			name: "symlink-escapes-stage-root",
			setup: func(t *testing.T, stage string) string {
				outside := t.TempDir()
				writePackageJSON(t, outside, "@kb-labs/agents", `{"name":"@kb-labs/agents","version":"1.2.3"}`)
				linkPath := filepath.Join(stage, "node_modules", "@kb-labs", "agents")
				if err := os.MkdirAll(filepath.Dir(linkPath), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Join(outside, "node_modules", "@kb-labs", "agents"), linkPath); err != nil {
					t.Fatal(err)
				}
				return "node_modules/@kb-labs/agents"
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			stage := t.TempDir()
			preserved := preservedMarketplaceFixture()
			staged := preserved
			staged.ResolvedPath = tc.setup(t, stage)

			writeStagedLockForTest(t, stage, Lock{
				Schema:  Schema,
				Plugins: map[string]Item{"agents": staged},
			})

			err := verifyStagedBootstrapState(stage, BootstrapRequest{
				PreservedEntries: []PreservedEntry{{
					ID:      "agents",
					Kind:    "plugin",
					Package: "@kb-labs/agents",
					Entry:   preserved,
				}},
			})
			if err == nil || !strings.Contains(err.Error(), `verify preserved Marketplace row "agents"`) {
				t.Fatalf("expected verify preserved Marketplace row failure for %s, got: %v", tc.name, err)
			}
		})
	}
}

// case: S-023.23
func TestVerifyStagedBootstrapStateReportsExactDiffFieldsForPreservedMarketplacePlugin(t *testing.T) {
	cloneExtra := func(src map[string]json.RawMessage) map[string]json.RawMessage {
		dst := make(map[string]json.RawMessage, len(src))
		for k, v := range src {
			dst[k] = append(json.RawMessage(nil), v...)
		}
		return dst
	}

	tests := []struct {
		name       string
		mutate     func(item *Item)
		wantFields string
	}{
		{
			name:       "integrity",
			mutate:     func(item *Item) { item.Integrity = "sha512-" + base64.StdEncoding.EncodeToString([]byte(strings.Repeat("x", 64))) },
			wantFields: "integrity",
		},
		{
			name:       "artifactSha256",
			mutate:     func(item *Item) { item.ArtifactSHA256 = strings.Repeat("b", 64) },
			wantFields: "artifactSha256",
		},
		{
			name:       "marketplaceSourceUrl",
			mutate:     func(item *Item) { item.MarketplaceSourceURL = "https://other.example.test" },
			wantFields: "marketplaceSourceUrl",
		},
		{
			name:       "enabled",
			mutate:     func(item *Item) { item.Enabled = false },
			wantFields: "enabled",
		},
		{
			name:       "managedBy",
			mutate:     func(item *Item) { item.ManagedBy = "release-default" },
			wantFields: "managedBy",
		},
		{
			name:       "extra.trust-changed",
			mutate:     func(item *Item) { item.Extra["trust"] = json.RawMessage(`{"level":"verified"}`) },
			wantFields: "extra.trust",
		},
		{
			name:       "extra.provides-changed",
			mutate:     func(item *Item) { item.Extra["provides"] = json.RawMessage(`["cli"]`) },
			wantFields: "extra.provides",
		},
		{
			name:       "extra.signature-added",
			mutate:     func(item *Item) { item.Extra["signature"] = json.RawMessage(`"sig-123"`) },
			wantFields: "extra.signature",
		},
		{
			name:       "extra.provides-removed",
			mutate:     func(item *Item) { delete(item.Extra, "provides") },
			wantFields: "extra.provides",
		},
		{
			name: "multiple-sorted",
			mutate: func(item *Item) {
				item.Enabled = false
				item.ArtifactSHA256 = strings.Repeat("c", 64)
				item.Extra["trust"] = json.RawMessage(`{"level":"tampered"}`)
			},
			wantFields: "artifactSha256, enabled, extra.trust",
		},
		{
			name: "source-changed-to-local",
			mutate: func(item *Item) {
				item.Source = "local"
				item.Link = "/work/agents"
				item.MarketplaceSource = ""
				item.MarketplaceSourceURL = ""
				item.SignatureStatus = ""
				item.ArtifactSHA256 = ""
				item.ManagedBy = ""
			},
			wantFields: "artifactSha256, link, managedBy, marketplaceSource, marketplaceSourceUrl, signatureStatus, source",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			stage := t.TempDir()
			preserved := preservedMarketplaceFixture()
			staged := preserved
			staged.ResolvedPath = "node_modules/@kb-labs/agents"
			staged.Extra = cloneExtra(preserved.Extra)
			tc.mutate(&staged)

			writePackageJSON(t, stage, "@kb-labs/agents", `{"name":"@kb-labs/agents","version":"1.2.3"}`)
			writeStagedLockForTest(t, stage, Lock{
				Schema:  Schema,
				Plugins: map[string]Item{"agents": staged},
			})

			err := verifyStagedBootstrapState(stage, BootstrapRequest{
				PreservedEntries: []PreservedEntry{{
					ID:      "agents",
					Kind:    "plugin",
					Package: "@kb-labs/agents",
					Entry:   preserved,
				}},
			})
			want := `staged lock changed preserved Marketplace row "agents" (fields: ` + tc.wantFields + `)`
			if err == nil || err.Error() != want {
				t.Fatalf("got error %v, want %q", err, want)
			}
		})
	}
}

// case: S-023.23
func TestVerifyStagedBootstrapStateIgnoresExtraJSONWhitespaceForPreservedMarketplacePlugin(t *testing.T) {
	stage := t.TempDir()
	preserved := preservedMarketplaceFixture()
	preserved.Extra = map[string]json.RawMessage{
		"primaryKind": json.RawMessage(`"plugin"`),
		"provides":    json.RawMessage("[\n  \"cli\",\n  \"rest\"\n]"),
		"trust":       json.RawMessage("{\n  \"verified\": true,\n  \"level\": \"community\"\n}"),
	}
	staged := preserved
	staged.ResolvedPath = "node_modules/@kb-labs/agents"
	staged.Extra = map[string]json.RawMessage{
		"primaryKind": json.RawMessage(`"plugin"`),
		"provides":    json.RawMessage(`["cli","rest"]`),
		"trust":       json.RawMessage(`{"level":"community","verified":true}`),
	}

	writePackageJSON(t, stage, "@kb-labs/agents", `{"name":"@kb-labs/agents","version":"1.2.3"}`)
	writeStagedLockForTest(t, stage, Lock{
		Schema:  Schema,
		Plugins: map[string]Item{"agents": staged},
	})

	err := verifyStagedBootstrapState(stage, BootstrapRequest{
		PreservedEntries: []PreservedEntry{{
			ID:      "agents",
			Kind:    "plugin",
			Package: "@kb-labs/agents",
			Entry:   preserved,
		}},
	})
	if err != nil {
		t.Fatalf("verifyStagedBootstrapState failed on whitespace-only Extra JSON difference: %v", err)
	}
}

// case: S-023.23
func TestDiffPreservedMarketplaceItemFallsBackToRawBytesOnInvalidJSON(t *testing.T) {
	base := preservedMarketplaceFixture()
	same := preservedMarketplaceFixture()
	base.Extra = map[string]json.RawMessage{"raw": json.RawMessage(`{invalid`)}
	same.Extra = map[string]json.RawMessage{"raw": json.RawMessage(`{invalid`)}
	if diffs := diffPreservedMarketplaceItem(same, base, true); len(diffs) != 0 {
		t.Fatalf("identical invalid JSON raw bytes should match, got %v", diffs)
	}
	different := preservedMarketplaceFixture()
	different.Extra = map[string]json.RawMessage{"raw": json.RawMessage(`{other`)}
	if diffs := diffPreservedMarketplaceItem(different, base, true); !reflect.DeepEqual(diffs, []string{"extra.raw"}) {
		t.Fatalf("different invalid JSON raw bytes got %v, want [extra.raw]", diffs)
	}
}

// case: S-023.23
func TestVerifyStagedBootstrapStateRejectsChangedLocalRowResolvedPathOrLink(t *testing.T) {
	tests := []struct {
		name       string
		mutate     func(item *Item)
		wantFields string
	}{
		{
			name:       "resolvedPath-changed",
			mutate:     func(item *Item) { item.ResolvedPath = "node_modules/@kb-labs/other" },
			wantFields: "resolvedPath",
		},
		{
			name:       "link-changed",
			mutate:     func(item *Item) { item.Link = "/other/local/plugin" },
			wantFields: "link",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			stage := t.TempDir()
			preserved := Item{
				Version:      "0.1.0",
				Package:      "@kb-labs/local-dev",
				Source:       "local",
				Link:         "/work/local/plugin",
				ResolvedPath: "node_modules/@kb-labs/local-dev",
				Enabled:      true,
			}
			staged := preserved
			tc.mutate(&staged)

			writeStagedLockForTest(t, stage, Lock{
				Schema:  Schema,
				Plugins: map[string]Item{"local-dev": staged},
			})

			err := verifyStagedBootstrapState(stage, BootstrapRequest{
				PreservedEntries: []PreservedEntry{{
					ID:      "local-dev",
					Kind:    "plugin",
					Package: "@kb-labs/local-dev",
					Entry:   preserved,
				}},
			})
			want := `staged lock changed preserved local row "local-dev" (fields: ` + tc.wantFields + `)`
			if err == nil || err.Error() != want {
				t.Fatalf("got error %v, want %q", err, want)
			}
		})
	}
}

// case: S-468.10
func TestBootstrapEnvironmentOfflineIsolatesConfigAndTokens(t *testing.T) {
	t.Setenv("NPM_TOKEN", "ambient-npm-token-sentinel")
	t.Setenv("NODE_AUTH_TOKEN", "ambient-node-auth-sentinel")
	t.Setenv("MY_CUSTOM_REG_TOKEN", "ambient-custom-reg-token-sentinel")
	t.Setenv("npm_token", "ambient-lower-npm-token-sentinel")
	t.Setenv("KB_FIXTURE_REG_TOKEN", "registry-token-sentinel")

	environment := bootstrapEnvironment(BootstrapPnpm{
		Node: "/opt/node/bin/node", CorepackHome: "/platform/state/corepack",
		CacheDir: "/platform/state/pnpm-cache", StoreDir: "/platform/state/pnpm-store",
		Offline: true,
	}, "/platform/.kb", &contracts.MarketplaceSources{
		RegistryTokenEnv: "KB_FIXTURE_REG_TOKEN",
	})
	got := make(map[string]string, len(environment))
	for _, item := range environment {
		k, v, ok := strings.Cut(item, "=")
		if ok {
			got[k] = v
		}
	}
	if got["npm_config_offline"] != "true" {
		t.Fatalf("npm_config_offline = %q, want true", got["npm_config_offline"])
	}
	if got["npm_config_userconfig"] != os.DevNull || got["npm_config_globalconfig"] != os.DevNull {
		t.Fatalf("user/global npm configs not isolated: %q / %q", got["npm_config_userconfig"], got["npm_config_globalconfig"])
	}
	for _, forbidden := range []string{"NPM_TOKEN", "NODE_AUTH_TOKEN", "npm_token", "MY_CUSTOM_REG_TOKEN", "KB_FIXTURE_REG_TOKEN"} {
		if _, leaked := got[forbidden]; leaked {
			t.Fatalf("offline bootstrap environment leaked %s", forbidden)
		}
	}
}

// case: S-468.11
func TestBootstrapProgressForwarderFiltersAndRedactsEvents(t *testing.T) {
	var out bytes.Buffer
	var events []BootstrapProgressEvent
	forward := newBootstrapProgressForwarder(&out, func(e BootstrapProgressEvent) {
		events = append(events, e)
	}, []string{"top-secret-op"})

	forward("not json noise")
	forward(`{"schema":"wrong","opId":"op-1","stage":"prepare","status":"started"}`)
	forward(`{"schema":"kb.marketplace.bootstrap-progress/v1","opId":"op-top-secret-op","stage":"materialize","sourceKind":"mixed","completed":2,"total":5,"elapsedMs":120,"status":"running"}`)
	forward(`{"schema":"kb.marketplace.bootstrap-progress/v1","opId":"op-bad-stage","stage":"evil","status":"running"}`)

	if len(events) != 1 {
		t.Fatalf("expected 1 valid progress event, got %#v", events)
	}
	if events[0].OpID != "op-[REDACTED]" || events[0].Stage != "materialize" || events[0].SourceKind != "mixed" || events[0].Completed != 2 || events[0].Total != 5 {
		t.Fatalf("unexpected forwarded event: %#v", events[0])
	}
	if strings.Contains(out.String(), "top-secret-op") || !strings.HasSuffix(out.String(), "\n") {
		t.Fatalf("unexpected NDJSON output: %q", out.String())
	}
}
