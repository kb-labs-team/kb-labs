//go:build !windows

package v2cli

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/kb-labs/clikit/operationlock"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/doctor"
	"github.com/kb-labs/create/v2/gateway"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/installed"
	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/shim"
	"github.com/kb-labs/create/v2/versionroot"
)

func TestDoctorTextExplainsUnboundPersistentAdapter(t *testing.T) {
	const hint = "From a project using this platform, run `kb adapter bind analytics @kb-labs/adapters-analytics-sqlite`."
	data := renderDoctorPlatformChecks([]doctor.Check{{
		ID:             "adapter-analytics",
		Slot:           "analytics",
		Mode:           "inmemory",
		Implementation: "InMemory",
		Detail:         "analytics is using InMemory although @kb-labs/adapters-analytics-sqlite is bound in the install plan.",
		Hint:           hint,
	}})
	for _, expected := range []string{"Adapter analytics: mode=inmemory implementation=InMemory", "Problem: analytics is using InMemory", hint} {
		if !strings.Contains(data, expected) {
			t.Errorf("doctor text output omits %q: %s", expected, data)
		}
	}
}

func TestDoctorReportsMarketplaceSourcesWithoutCredentialValues(t *testing.T) {
	result := doctorCommandResult{MarketplaceSources: []map[string]any{
		{"kind": "registry", "url": "https://registry.example.test", "signingKeyConfigured": true, "authTokenConfigured": true},
		{"kind": "npm", "url": "https://npm.example.test", "signingKeyConfigured": false, "authTokenConfigured": false},
	}}
	output := result.human()
	for _, expected := range []string{"Marketplace source: registry https://registry.example.test (signing key configured) (token configured)", "Marketplace source: npm https://npm.example.test"} {
		if !strings.Contains(output, expected) {
			t.Fatalf("doctor output omits %q: %s", expected, output)
		}
	}
	if strings.Contains(output, "authToken") || strings.Contains(output, "signingPublicKey") {
		t.Fatalf("doctor output includes credential field names: %s", output)
	}
}

func TestDoctorNamesForeignShimAndGivesOrderedCleanupAndRepairCommands(t *testing.T) {
	inst := newInstallation(t)
	link := shim.Path(inst.launcher)
	removedRoot := filepath.Join(t.TempDir(), "removed-owner")
	writeVersionedReceipt(t, removedRoot, contracts.InstallReceipt{ID: "removed-owner"})
	removedLayout, err := versionroot.ForPlatformPath(removedRoot)
	if err != nil {
		t.Fatal(err)
	}
	removedTarget := shim.Target(removedLayout.PlatformRoot())
	if err := removedLayout.RemoveOwned(); err != nil {
		t.Fatal(err)
	}
	existingFile := filepath.Join(t.TempDir(), "arbitrary-target")
	if err := os.WriteFile(existingFile, []byte("foreign target"), 0o600); err != nil {
		t.Fatal(err)
	}
	missingTarget := filepath.Join(t.TempDir(), "missing-target")
	targets := []struct {
		name   string
		target string
	}{
		{name: "arbitrary existing file", target: existingFile},
		{name: "arbitrary missing target", target: missingTarget},
		{name: "removed managed layout", target: removedTarget},
	}
	for _, item := range targets {
		t.Run(item.name, func(t *testing.T) {
			if err := os.Remove(link); err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
			if err := os.Symlink(item.target, link); err != nil {
				t.Fatal(err)
			}
			removeCommand := contracts.ShellCommand("rm", "--", link)
			repairCommand := contracts.ShellCommand("kb-create", "doctor", "--fix", "--platform-root", inst.root)
			expected := []string{link, item.target, "cannot be mapped to a validated installation", "considers it foreign and will not change it", removeCommand, repairCommand}
			assertOrdered := func(output string) {
				t.Helper()
				last := -1
				for _, fragment := range expected {
					index := strings.Index(output, fragment)
					if index <= last {
						t.Fatalf("doctor output does not explain the foreign shim and next commands in order; missing/out of order %q: %s", fragment, output)
					}
					last = index
				}
			}

			jsonResult, code, jsonOutput := inst.run("doctor", "--json")
			if code != 0 {
				t.Fatalf("JSON doctor failed: %d %s", code, jsonOutput)
			}
			findings, ok := jsonResult["findings"].([]any)
			if !ok {
				t.Fatalf("JSON doctor has no findings: %s", jsonOutput)
			}
			var shimFinding map[string]any
			for _, item := range findings {
				if finding, ok := item.(map[string]any); ok && finding["code"] == "KB_INSTALL_SHIM_DANGLING" {
					shimFinding = finding
				}
			}
			if shimFinding == nil || shimFinding["path"] != link {
				t.Fatalf("JSON doctor omitted the foreign shim path finding: %s", jsonOutput)
			}
			jsonHint, ok := shimFinding["hint"].(string)
			if !ok {
				t.Fatalf("JSON doctor finding has no hint: %#v", shimFinding)
			}
			assertOrdered(jsonHint)

			_, code, humanOutput := inst.run("doctor")
			if code != 0 {
				t.Fatalf("human doctor failed: %d %s", code, humanOutput)
			}
			assertOrdered(humanOutput)
			if got, err := os.Readlink(link); err != nil || got != item.target {
				t.Fatalf("doctor changed the foreign shim: got %q, error %v; want %q", got, err, item.target)
			}
		})
	}
}

func TestDoctorNamesAnotherValidatedShimOwnerAndRequiresExplicitSwitch(t *testing.T) {
	inst := newInstallation(t)
	otherRoot := filepath.Join(t.TempDir(), "other-platform")
	writeVersionedReceipt(t, otherRoot, contracts.InstallReceipt{ID: "other-owner"})
	otherLayout, err := versionroot.New(otherRoot)
	if err != nil {
		t.Fatal(err)
	}
	link := shim.Path(inst.launcher)
	target := shim.Target(otherLayout.PlatformRoot())
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	remove := contracts.ShellCommand("rm", "--", link)
	repair := contracts.ShellCommand("kb-create", "doctor", "--fix", "--platform-root", inst.root)
	for _, human := range []bool{false, true} {
		args := []string{"doctor", "--json"}
		if human {
			args = []string{"doctor"}
		}
		result, code, output := inst.run(args...)
		if code != 0 {
			t.Fatalf("doctor human=%t failed: %d %s", human, code, output)
		}
		text := output
		if !human {
			installation, ok := result["installation"].(map[string]any)
			if !ok {
				t.Fatalf("JSON doctor omitted installation checks: %#v", result)
			}
			checks, _ := installation["checks"].([]any)
			found := false
			for _, value := range checks {
				if check, ok := value.(map[string]any); ok && check["id"] == "kb-command-shim" {
					text, _ = check["hint"].(string)
					found = true
				}
			}
			if !found {
				t.Fatalf("JSON doctor omitted the shim ownership check: %#v", result)
			}
		}
		ordered := []string{link, "validated installation", otherLayout.InstallRoot(), "leaves it with that installation", remove, repair}
		last := -1
		for _, fragment := range ordered {
			index := strings.Index(text, fragment)
			if index <= last {
				t.Fatalf("doctor did not explain another shim owner and deliberate switch in order; missing/out of order %q: %s", fragment, text)
			}
			last = index
		}
		if got, err := os.Readlink(link); err != nil || got != target {
			t.Fatalf("doctor changed the other installation's shim: got %q, error %v", got, err)
		}
	}
}

func TestDoctorHandlerReturnsTypedFindingsAndNextAction(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv(platformRootEnv, "")
	inputPath := filepath.Join(t.TempDir(), "doctor-input.json")
	input := map[string]any{
		"manifests": []any{map[string]any{"id": "@kb/plugin", "requirements": []any{map[string]any{
			"path": "/plugin/token", "required": true, "hint": "Set PLUGIN_TOKEN and rerun doctor.", "action": "set PLUGIN_TOKEN",
		}}}},
		"configured": map[string]bool{},
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(inputPath, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	value, failure, code, _ := executeForTest(t, operationTestSetup{Operation: "doctor", DoctorInput: inputPath, JSON: true})
	if code != 0 || failure != nil {
		t.Fatalf("doctor exit = %d, failure = %#v", code, failure)
	}
	response, ok := value.(doctorCommandResult)
	if !ok || len(response.Findings) != 1 {
		t.Fatalf("doctor output is not a typed report: %#v", value)
	}
	finding := response.Findings[0]
	if finding.Code == "" || finding.Component != "@kb/plugin" || finding.Path != "/plugin/token" ||
		finding.Action != "set PLUGIN_TOKEN" || finding.Hint != "Set PLUGIN_TOKEN and rerun doctor." {
		t.Fatalf("doctor finding is missing its typed action: %#v", finding)
	}
}

func TestProjectionFindingsOnlySuggestDoctorFixWhenRepairable(t *testing.T) {
	findings := projectionFindings([]installed.ProjectionIssue{
		{
			ArtifactID: "workflow",
			Package:    "@kb-labs/workflow-entry",
			Reason:     "installed manifest projection is missing or does not match the receipt",
			Repairable: true,
		},
		{
			ArtifactID: "workflow",
			Package:    "@kb-labs/workflow-daemon",
			Reason:     "installed package identity @kb-labs/workflow-daemon@9.9.9 does not match receipt version 2.122.0",
			Repairable: false,
		},
	})
	if len(findings) != 2 {
		t.Fatalf("expected 2 findings, got %d", len(findings))
	}
	if !findings[0].SafeFix || !strings.Contains(findings[0].Hint, "kb-create doctor --fix") {
		t.Fatalf("repairable projection finding should set SafeFix=true and mention doctor --fix: %#v", findings[0])
	}
	if findings[1].SafeFix || strings.Contains(findings[1].Hint, "kb-create doctor --fix") {
		t.Fatalf("non-repairable projection finding must have SafeFix=false and omit doctor --fix hint: %#v", findings[1])
	}
}

func deadHelperPID(t *testing.T) int {
	t.Helper()
	cmd := exec.Command("sh", "-c", "exit 0")
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	return cmd.Process.Pid
}

// case: S-392.5
func TestDoctorStaleHostPIDAndOperationLockSelfHeal(t *testing.T) {
	inst := newInstallation(t)
	state, err := host.StateForRoot(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(state.Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	dead := deadHelperPID(t)
	pidPayload, err := json.Marshal(map[string]any{
		"pid":             dead,
		"installationId":  "stale-inst",
		"processIdentity": "dead-token",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(state.HostPID(), pidPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(state.OperationLock(), []byte(fmt.Sprintf("%d update\n", dead)), 0o600); err != nil {
		t.Fatal(err)
	}
	lockBefore, err := os.Stat(state.OperationLock())
	if err != nil {
		t.Fatal(err)
	}

	result, code, raw := inst.run("doctor", "--json")
	if code != 0 {
		t.Fatalf("read-only doctor failed: %d %s", code, raw)
	}
	if _, err := os.Stat(state.HostPID()); err != nil {
		t.Fatalf("read-only doctor deleted stale host.pid before --fix: %v", err)
	}
	foundPIDCheck := false
	if section, ok := result["installation"].(map[string]any); ok {
		if checks, ok := section["checks"].([]any); ok {
			for _, item := range checks {
				chk, ok := item.(map[string]any)
				if ok && chk["id"] == "host-pid" && chk["ok"] == false && chk["code"] == contracts.CodeHostProcessIdentityStale {
					foundPIDCheck = true
				}
			}
		}
	}
	if !foundPIDCheck {
		t.Fatalf("doctor --json omitted stale host-pid check: %s", raw)
	}
	foundLockCheck := false
	if section, ok := result["installation"].(map[string]any); ok {
		if checks, ok := section["checks"].([]any); ok {
			for _, item := range checks {
				chk, ok := item.(map[string]any)
				if ok && chk["id"] == "operation-lock" && chk["code"] == contracts.CodeOperationInProgress && chk["ok"] == true {
					if hint, _ := chk["hint"].(string); strings.TrimSpace(hint) != "" {
						foundLockCheck = true
					}
				}
			}
		}
	}
	if !foundLockCheck {
		t.Fatalf("doctor --json omitted stale operation.lock check: %s", raw)
	}

	_, code, fixRaw := inst.run("doctor", "--fix", "--yes", "--json")
	if code != 0 {
		t.Fatalf("doctor --fix failed: %d %s", code, fixRaw)
	}
	if _, err := os.Stat(state.HostPID()); !os.IsNotExist(err) {
		t.Fatalf("doctor --fix did not remove stale host.pid: %v", err)
	}
	lockAfter, err := os.Stat(state.OperationLock())
	if err != nil || !os.SameFile(lockBefore, lockAfter) || lockAfter.Size() != 0 {
		t.Fatalf("doctor --fix did not safely clear operation.lock metadata keeping inode: info=%v err=%v", lockAfter, err)
	}
}

// case: S-392.5
func TestDoctorPreservesLiveReusedPIDAndActiveLock(t *testing.T) {
	t.Run("live reused PID", func(t *testing.T) {
		inst := newInstallation(t)
		state, err := host.StateForRoot(inst.root)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(state.Dir, 0o700); err != nil {
			t.Fatal(err)
		}
		helper := exec.Command("sleep", "60")
		if err := helper.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if helper.Process != nil {
				_ = helper.Process.Kill()
				_, _ = helper.Process.Wait()
			}
		})
		pidPayload, err := json.Marshal(map[string]any{
			"pid":             helper.Process.Pid,
			"installationId":  "other-inst",
			"processIdentity": "unrelated-token",
			"healthUrl":       "http://127.0.0.1:4000/health",
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(state.HostPID(), pidPayload, 0o600); err != nil {
			t.Fatal(err)
		}
		_, code, raw := inst.run("doctor", "--json")
		if code != 0 || !strings.Contains(raw, contracts.CodeHostProcessIdentityStale) {
			t.Fatalf("doctor reused PID: code=%d raw=%s", code, raw)
		}
		_, _, _ = inst.run("doctor", "--fix", "--yes", "--json")
		if _, err := os.Stat(state.HostPID()); err != nil {
			t.Fatalf("doctor --fix removed live reused host.pid: %v", err)
		}
		if !host.ProcessAlive(helper.Process.Pid) {
			t.Fatalf("doctor --fix killed unrelated live PID %d", helper.Process.Pid)
		}
	})

	t.Run("active operation lock", func(t *testing.T) {
		inst := newInstallation(t)
		state, err := host.StateForRoot(inst.root)
		if err != nil {
			t.Fatal(err)
		}
		lease, err := operationlock.Acquire(state.OperationLock(), "update")
		if err != nil {
			t.Fatal(err)
		}
		defer lease.Release()
		dead := deadHelperPID(t)
		pidPayload, _ := json.Marshal(map[string]any{"pid": dead, "installationId": "stale-inst"})
		if err := os.WriteFile(state.HostPID(), pidPayload, 0o600); err != nil {
			t.Fatal(err)
		}

		_, code, raw := inst.run("doctor", "--json")
		if code != 0 || !strings.Contains(raw, contracts.CodeOperationInProgress) {
			t.Fatalf("doctor active lock: code=%d raw=%s", code, raw)
		}
		_, fixCode, fixRaw := inst.run("doctor", "--fix", "--yes", "--json")
		if fixCode == 0 || !strings.Contains(fixRaw, contracts.CodeOperationInProgress) {
			t.Fatalf("doctor --fix should refuse while lock is held: code=%d raw=%s", fixCode, fixRaw)
		}
		if _, err := os.Stat(state.HostPID()); err != nil {
			t.Fatalf("doctor --fix removed host.pid while lock was held: %v", err)
		}
	})
}

// case: S-392.5
func TestDoctorCorruptGatewayRootsQuarantineAndRepair(t *testing.T) {
	inst := newInstallation(t)
	activeRoot := platformRootForTest(t, inst.root)
	active, err := receipt.Read(activeRoot)
	if err != nil {
		t.Fatal(err)
	}
	active.Plan.Request.GatewayURL = fmt.Sprintf("http://127.0.0.1:%d", inst.port)
	if err := receipt.Write(activeRoot, active); err != nil {
		t.Fatal(err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	registryPath := gateway.RegistryPath(home)
	if err := os.MkdirAll(filepath.Dir(registryPath), 0o700); err != nil {
		t.Fatal(err)
	}
	const corrupt = `{"schema":2,"roots":[`
	if err := os.WriteFile(registryPath, []byte(corrupt), 0o600); err != nil {
		t.Fatal(err)
	}

	_, code, raw := inst.run("doctor", "--json")
	if code == 0 || !strings.Contains(raw, contracts.CodeGatewayIndexUnavailable) {
		t.Fatalf("doctor corrupt gateway-roots: code=%d raw=%s", code, raw)
	}
	if afterReadOnly, err := os.ReadFile(registryPath); err != nil || string(afterReadOnly) != corrupt {
		t.Fatalf("read-only doctor modified corrupt gateway-roots: %q, %v", afterReadOnly, err)
	}
	var errEnvelope struct {
		Error struct {
			Code string `json:"code"`
			Hint string `json:"hint"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(raw), &errEnvelope); err != nil || errEnvelope.Error.Hint == "" {
		t.Fatalf("corrupt gateway-roots missing non-empty hint: %s (err=%v)", raw, err)
	}

	_, fixCode, fixRaw := inst.run("doctor", "--fix", "--yes", "--json")
	if fixCode != 0 {
		t.Fatalf("doctor --fix corrupt gateway-roots failed: code=%d raw=%s", fixCode, fixRaw)
	}
	quarantined, err := filepath.Glob(registryPath + ".corrupt-*")
	if err != nil || len(quarantined) != 1 {
		t.Fatalf("expected one quarantined corrupt registry backup, got %v (err=%v)", quarantined, err)
	}
	if backup, err := os.ReadFile(quarantined[0]); err != nil || string(backup) != corrupt {
		t.Fatalf("quarantined backup contents = %q, err=%v", backup, err)
	}
	roots, err := (gateway.Registry{Path: registryPath}).Read()
	active, receiptErr := receipt.Read(platformRootForTest(t, inst.root))
	if err != nil || receiptErr != nil || len(roots) != 1 || roots[0].InstallationID != active.InstallationID {
		t.Fatalf("rebuilt gateway-roots = %#v, err=%v, receiptErr=%v", roots, err, receiptErr)
	}
}

// case: S-392.2
func TestDoctorFixNeverClobbersForeignShimBinaryOrSymlink(t *testing.T) {
	t.Run("foreign regular binary", func(t *testing.T) {
		inst := newInstallation(t)
		link := shim.Path(inst.launcher)
		const content = "#!/bin/sh\necho user-kb\n"
		if err := os.WriteFile(link, []byte(content), 0o755); err != nil {
			t.Fatal(err)
		}
		res, code, raw := inst.run("doctor", "--json")
		if code != 0 {
			t.Fatalf("doctor failed: %d %s", code, raw)
		}
		if !hasNonEmptyFindingHint(res, "KB_INSTALL_SHIM_DANGLING") {
			t.Fatalf("missing non-empty KB_INSTALL_SHIM_DANGLING hint: %s", raw)
		}
		_, fixCode, fixRaw := inst.run("doctor", "--fix", "--yes", "--json")
		if fixCode == 0 {
			t.Fatalf("doctor --fix should refuse to overwrite foreign binary: %s", fixRaw)
		}
		data, err := os.ReadFile(link)
		if err != nil || string(data) != content {
			t.Fatalf("foreign kb binary was modified: %q, %v", data, err)
		}
	})

	t.Run("foreign symlink", func(t *testing.T) {
		inst := newInstallation(t)
		link := shim.Path(inst.launcher)
		foreignTarget := filepath.Join(t.TempDir(), "user-owned-kb")
		if err := os.Symlink(foreignTarget, link); err != nil {
			t.Fatal(err)
		}
		_, fixCode, fixRaw := inst.run("doctor", "--fix", "--yes", "--json")
		if fixCode == 0 {
			t.Fatalf("doctor --fix should refuse to overwrite foreign symlink: %s", fixRaw)
		}
		got, err := os.Readlink(link)
		if err != nil || got != foreignTarget {
			t.Fatalf("foreign kb symlink was modified: %q, %v", got, err)
		}
	})
}

func hasNonEmptyFindingHint(result map[string]any, code string) bool {
	findings, ok := result["findings"].([]any)
	if !ok {
		return false
	}
	for _, item := range findings {
		if finding, ok := item.(map[string]any); ok && finding["code"] == code {
			hint, _ := finding["hint"].(string)
			if strings.TrimSpace(hint) != "" {
				return true
			}
		}
	}
	return false
}

// case: S-392.3
func TestDoctorReadOnlyXDGDataHomeReturnsTypedDiagnostic(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("running as root ignores chmod 0555")
	}
	inst := newInstallation(t)
	activeRoot := platformRootForTest(t, inst.root)
	active, err := receipt.Read(activeRoot)
	if err != nil {
		t.Fatal(err)
	}
	active.Plan.Request.GatewayURL = fmt.Sprintf("http://127.0.0.1:%d", inst.port)
	if err := receipt.Write(activeRoot, active); err != nil {
		t.Fatal(err)
	}
	roXDG := t.TempDir()
	if err := os.Chmod(roXDG, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(roXDG, 0o755) })
	t.Setenv("XDG_DATA_HOME", roXDG)

	_, code, raw := inst.run("doctor", "--fix", "--yes", "--json")
	if code == 0 {
		t.Fatalf("expected non-zero exit with read-only XDG_DATA_HOME: %s", raw)
	}
	var envelope struct {
		Error struct {
			Code string `json:"code"`
			Hint string `json:"hint"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(raw), &envelope); err != nil {
		t.Fatalf("doctor error was not valid JSON: %v; raw=%s", err, raw)
	}
	if envelope.Error.Code != contracts.CodeHostStateDirUnwritable || strings.TrimSpace(envelope.Error.Hint) == "" {
		t.Fatalf("unexpected diagnostic for read-only XDG_DATA_HOME: %+v", envelope.Error)
	}
}

// case: S-392.3
func TestDoctorHandlesSpacesAndUnicodePaths(t *testing.T) {
	home := filepath.Join(t.TempDir(), "my проект home")
	if err := os.MkdirAll(home, 0o750); err != nil {
		t.Fatal(err)
	}
	xdg := filepath.Join(home, "xdg data")
	if err := os.MkdirAll(xdg, 0o750); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", xdg)
	t.Setenv(platformRootEnv, "")

	root := filepath.Join(home, "kb platform")
	port := freeAllocatedGatewayPortWithOffsets(t)
	writeVersionedReceipt(t, root, contracts.InstallReceipt{
		ID: "unicode-r1",
		Plan: contracts.ResolvedInstallPlan{
			Schema:       contracts.ResolvedPlanSchema,
			ServiceGraph: contracts.ServiceGraph{PlatformVersion: "2.5.0", Services: []contracts.Service{{ID: "gateway", Command: "serve", Port: port, HealthCheck: "/health", Required: true}}},
			Host:         &contracts.HostSpec{Command: "/bin/sh", HealthURL: fmt.Sprintf("http://127.0.0.1:%d/health", port)},
			Request:      contracts.InstallRequest{GatewayURL: fmt.Sprintf("http://127.0.0.1:%d", port)},
		},
	})
	value, failure, code, _ := executeForTest(t, operationTestSetup{Operation: "doctor", PlatformRoot: root, JSON: true})
	if code != 0 || failure != nil {
		t.Fatalf("doctor unicode/spaces failed: code=%d failure=%#v", code, failure)
	}
	if _, ok := value.(doctorCommandResult); !ok {
		t.Fatalf("unexpected doctor result type: %T", value)
	}
	_, fixFailure, fixCode, _ := executeForTest(t, operationTestSetup{Operation: "doctor", PlatformRoot: root, Fix: true, JSON: true})
	if fixCode != 0 || fixFailure != nil {
		t.Fatalf("doctor --fix unicode/spaces failed: code=%d failure=%#v", fixCode, fixFailure)
	}
}

// case: S-468.9
func TestDoctorReportsLoopbackLockClassificationsWithoutCredentialsOrMutation(t *testing.T) {
	const (
		npmSentinel   = "cli-npm-token-sentinel-s468-9"
		nodeSentinel  = "cli-node-auth-sentinel-s468-9"
		querySentinel = "cli-query-token-sentinel-s468-9"
	)
	t.Setenv("NPM_TOKEN", npmSentinel)
	t.Setenv("NODE_AUTH_TOKEN", nodeSentinel)

	var liveRequests atomic.Int64
	liveServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		liveRequests.Add(1)
		for _, header := range []string{"Authorization", "Proxy-Authorization", "Cookie"} {
			if value := r.Header.Get(header); value != "" {
				t.Errorf("doctor loopback probe sent %s=%q", header, value)
			}
		}
		if r.URL.RawQuery != "" {
			t.Errorf("doctor loopback probe sent query %q", r.URL.RawQuery)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer liveServer.Close()

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closedPort := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()

	inst := newInstallation(t)
	activeRoot := platformRootForTest(t, inst.root)
	layout, err := versionroot.ForPlatformPath(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	cacheRoot, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		t.Fatal(err)
	}
	packagesDir := filepath.Join(cacheRoot, "marketplace", "packages")
	if err := os.MkdirAll(packagesDir, 0o700); err != nil {
		t.Fatal(err)
	}

	validData := []byte("valid-cli-archive")
	validSum := sha256.Sum256(validData)
	validSHA := hex.EncodeToString(validSum[:])
	validSRI := "sha256-" + base64.StdEncoding.EncodeToString(validSum[:])
	validArchive := filepath.Join(packagesDir, validSHA+".tgz")
	if err := os.WriteFile(validArchive, validData, 0o600); err != nil {
		t.Fatal(err)
	}

	missingSum := sha256.Sum256([]byte("missing-cli-archive"))
	missingSHA := hex.EncodeToString(missingSum[:])
	missingSRI := "sha256-" + base64.StdEncoding.EncodeToString(missingSum[:])

	corruptSum := sha256.Sum256([]byte("expected-cli-archive"))
	corruptSHA := hex.EncodeToString(corruptSum[:])
	corruptSRI := "sha256-" + base64.StdEncoding.EncodeToString(corruptSum[:])
	corruptBytes := []byte("corrupt-cli-archive")
	corruptArchive := filepath.Join(packagesDir, corruptSHA+".tgz")
	if err := os.WriteFile(corruptArchive, corruptBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	lock := marketplace.Lock{
		Schema: marketplace.Schema,
		Plugins: map[string]marketplace.Item{
			"@kb/valid-cached": {
				Version:              "1.0.0",
				Source:               "marketplace",
				MarketplaceSource:    "registry",
				MarketplaceSourceURL: fmt.Sprintf("http://127.0.0.1:%d/reg?token=%s", closedPort, querySentinel),
				ArtifactSHA256:       validSHA,
				Integrity:            validSRI,
				SignatureStatus:      "verified",
				Enabled:              true,
			},
			"@kb/missing-cached": {
				Version:              "1.0.1",
				Source:               "marketplace",
				MarketplaceSource:    "registry",
				MarketplaceSourceURL: fmt.Sprintf("http://localhost:%d/reg", closedPort),
				ArtifactSHA256:       missingSHA,
				Integrity:            missingSRI,
				SignatureStatus:      "verified",
				Enabled:              true,
			},
			"@kb/corrupt-cached": {
				Version:              "1.0.2",
				Source:               "marketplace",
				MarketplaceSource:    "registry",
				MarketplaceSourceURL: fmt.Sprintf("http://127.0.0.1:%d/corrupt", closedPort),
				ArtifactSHA256:       corruptSHA,
				Integrity:            corruptSRI,
				SignatureStatus:      "verified",
				Enabled:              true,
			},
			"@kb/live-probe": {
				Version:              "1.0.3",
				Source:               "marketplace",
				MarketplaceSource:    "registry",
				MarketplaceSourceURL: liveServer.URL + "/live?token=" + querySentinel,
				SignatureStatus:      "verified",
				Enabled:              true,
			},
		},
	}
	lockPath := filepath.Join(activeRoot, ".kb", "marketplace.lock")
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		t.Fatal(err)
	}
	lockBytes, err := json.MarshalIndent(lock, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lockPath, lockBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	result, code, jsonRaw := inst.run("doctor", "--json")
	if code != 0 {
		t.Fatalf("doctor --json failed: code=%d raw=%s", code, jsonRaw)
	}
	if result["ok"] != false || result["status"] != "unhealthy" {
		t.Fatalf("expected unhealthy status for missing/corrupt loopback archives, got ok=%v status=%v", result["ok"], result["status"])
	}
	for _, secret := range []string{npmSentinel, nodeSentinel, querySentinel} {
		if strings.Contains(jsonRaw, secret) {
			t.Fatalf("doctor --json leaked sentinel %q: %s", secret, jsonRaw)
		}
	}
	loopbackRaw, ok := result["marketplaceLoopback"].([]any)
	if !ok || len(loopbackRaw) != 4 {
		t.Fatalf("expected 4 marketplaceLoopback records, got %#v", result["marketplaceLoopback"])
	}
	gotClass := map[string]string{}
	for _, item := range loopbackRaw {
		rec := item.(map[string]any)
		gotClass[rec["packageId"].(string)] = rec["classification"].(string)
	}
	wantClass := map[string]string{
		"@kb/valid-cached":   doctor.LoopbackClassificationValidCachedArchive,
		"@kb/missing-cached": doctor.LoopbackClassificationMissingArchive,
		"@kb/corrupt-cached": doctor.LoopbackClassificationIntegrityMismatch,
		"@kb/live-probe":     doctor.LoopbackClassificationReachable,
	}
	for id, want := range wantClass {
		if gotClass[id] != want {
			t.Fatalf("classification for %s = %q, want %q (all=%v)", id, gotClass[id], want, gotClass)
		}
	}
	if got := liveRequests.Load(); got != 1 {
		t.Fatalf("expected live loopback listener to receive 1 probe, got %d", got)
	}

	_, humanCode, humanRaw := inst.run("doctor")
	if humanCode != 0 {
		t.Fatalf("human doctor failed: code=%d raw=%s", humanCode, humanRaw)
	}
	for _, want := range []string{"valid-cached-archive", "missing-archive", "integrity-mismatch"} {
		if !strings.Contains(humanRaw, want) {
			t.Fatalf("human doctor output omitted %q: %s", want, humanRaw)
		}
	}
	for _, secret := range []string{npmSentinel, nodeSentinel, querySentinel} {
		if strings.Contains(humanRaw, secret) {
			t.Fatalf("human doctor leaked sentinel %q: %s", secret, humanRaw)
		}
	}

	// Ensure doctor --fix in WP 8 does NOT mutate marketplace.lock or cached archives.
	_, _, _ = inst.run("doctor", "--fix", "--yes", "--json")

	if after, err := os.ReadFile(lockPath); err != nil || string(after) != string(lockBytes) {
		t.Fatalf("marketplace.lock was mutated by doctor/doctor --fix: err=%v", err)
	}
	if after, err := os.ReadFile(validArchive); err != nil || string(after) != string(validData) {
		t.Fatalf("valid cached archive was mutated: err=%v", err)
	}
	if after, err := os.ReadFile(corruptArchive); err != nil || string(after) != string(corruptBytes) {
		t.Fatalf("corrupt cached archive was mutated: err=%v", err)
	}
}
