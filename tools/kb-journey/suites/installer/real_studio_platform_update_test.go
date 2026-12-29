//go:build !windows

package installer_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/control"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/supervisor"
	"github.com/kb-labs/create/v2/versionroot"
)

type journeyHostRunner struct {
	healthURL string
	onStart   func()
}

func (r *journeyHostRunner) Name() string { return "journey-host" }
func (r *journeyHostRunner) Start(context.Context) (host.Info, error) {
	if r.onStart != nil {
		r.onStart()
	}
	return host.Info{Runner: r.Name(), PID: os.Getpid(), HealthURL: r.healthURL}, nil
}
func (r *journeyHostRunner) Stop(context.Context) (host.StopResult, error) {
	return host.StopResult{Runner: r.Name()}, nil
}
func (r *journeyHostRunner) Status(context.Context) (host.Status, error) {
	return host.Status{Runner: r.Name(), State: "running", Healthy: true, HealthURL: r.healthURL}, nil
}

func setupJourneyOwnershipRoot(t *testing.T, healthURL string) string {
	t.Helper()
	installRoot := t.TempDir()
	layout, err := versionroot.New(installRoot)
	if err != nil {
		t.Fatal(err)
	}
	stage, err := layout.StageInitial()
	if err != nil {
		t.Fatal(err)
	}
	installationID, err := versionroot.InstallationIDForPath(stage)
	if err != nil {
		t.Fatal(err)
	}
	plan := contracts.ResolvedInstallPlan{
		Schema: contracts.ResolvedPlanSchema,
		Host:   &contracts.HostSpec{Command: "host", HealthURL: healthURL},
		ServiceGraph: contracts.ServiceGraph{
			PlatformVersion: "2.124.0",
			Services:        []contracts.Service{{ID: "gateway"}},
		},
	}
	if err := receipt.Write(stage, contracts.InstallReceipt{
		ID:             "journey-receipt-v1",
		InstallationID: installationID,
		Plan:           plan,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.ActivateInitial(stage, "2.124.0", "journey-plan"); err != nil {
		t.Fatal(err)
	}
	return installRoot
}

func waitForControlFile(t *testing.T, state host.State, runDone <-chan error) *control.Client {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		select {
		case err := <-runDone:
			t.Fatalf("supervisor exited prematurely before publishing control.json: %v", err)
		default:
		}
		client, err := control.Connect(state)
		if err == nil {
			return client
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for control.json in %s: %v", state.Dir, err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func waitForJourneyUpdatePhase(t *testing.T, ctx context.Context, client *control.Client, opID string, wantTerminal bool) control.UpdateOperation {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		resp, err := client.GetUpdateOperation(ctx, opID)
		if err == nil {
			ph := resp.Operation.Phase
			if !wantTerminal && ph != "staging" {
				return resp.Operation
			}
			if wantTerminal && (ph == "succeeded" || ph == "rolledBack" || ph == "failed" || ph == "blocked") {
				return resp.Operation
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for update %s (wantTerminal=%v)", opID, wantTerminal)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func waitForJourneyRestartTerminal(t *testing.T, ctx context.Context, client *control.Client, opID string) control.RestartOperation {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		resp, err := client.GetRestartOperation(ctx, opID)
		if err == nil {
			st := resp.Operation.Status
			if st == "succeeded" || st == "rolled-back" || st == "failed" {
				return resp.Operation
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for restart %s", opID)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// TestRealStudioPlatformUpdateControlFlow drives the REAL supervisor.Supervisor
// lifecycle (control.Server + control.Client + bearer auth + 0600 durable records
// + real loopback HTTP Gateway /health?fresh=1 and /ready verification) end to end
// for both verified upgrade success, binding conflicts, and verified rollback.
//
// Full live binary-backed install/upgrade flows additionally run when
// KB_CREATE_BIN and sealed release indexes are supplied.
func TestRealStudioPlatformUpdateControlFlow(t *testing.T) {
	kbCreateBin := strings.TrimSpace(os.Getenv("KB_CREATE_BIN"))
	indexV1 := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V1"))
	indexV2 := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V2"))

	// Real local HTTP release catalog server.
	catalogSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"schema":   "kb.create.release-index/v2",
			"digest":   "sha256:real-journey-v2",
			"channels": map[string]string{"stable": "2.125.0"},
			"platforms": []map[string]any{
				{"version": "2.125.0", "releaseNotes": "## 2.125.0\nReal catalog entry"},
			},
		})
	}))
	defer catalogSrv.Close()

	// Real local HTTP Gateway health/readiness endpoint returning platformVersion + bootId.
	var activeBootSeq atomic.Int32
	var activeVersion atomic.Value
	activeBootSeq.Store(1)
	activeVersion.Store("2.124.0")

	gatewaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":          "healthy",
				"version":         "1.0", // legacy schema version sentinel (must be ignored by Go probe)
				"platformVersion": activeVersion.Load().(string),
				"bootId":          fmt.Sprintf("boot-%d", activeBootSeq.Load()),
			})
		case "/ready":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ready":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer gatewaySrv.Close()

	identity, err := host.NewProcessIdentityToken()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(host.ProcessIdentityEnv, identity)

	installRoot := setupJourneyOwnershipRoot(t, gatewaySrv.URL+"/health")
	platformRoot := filepath.Join(installRoot, "current")
	state := host.State{Dir: filepath.Join(installRoot, "installer", "host")}
	if err := state.Ensure(); err != nil {
		t.Fatal(err)
	}

	var stagedVersion atomic.Value
	stagedVersion.Store("2.124.0")
	var rollbackCalls atomic.Int32

	sup := &supervisor.Supervisor{
		Runner:       &journeyHostRunner{healthURL: gatewaySrv.URL + "/health"},
		State:        state,
		PlatformRoot: platformRoot,
		Version:      "2.124.0",
		RunUpdate: func(_ context.Context, req control.ApplyUpdateRequest) (string, error) {
			stagedVersion.Store(req.TargetVersion)
			return req.TargetVersion, nil
		},
		RestartHost: func(context.Context) (host.Info, host.Runner, error) {
			activeBootSeq.Add(1)
			activeVersion.Store(stagedVersion.Load().(string))
			return host.Info{Runner: "journey-host", PID: os.Getpid(), HealthURL: gatewaySrv.URL + "/health"},
				&journeyHostRunner{healthURL: gatewaySrv.URL + "/health"}, nil
		},
		RollbackPlatform: func(_ context.Context, _ control.RestartOperation) (string, error) {
			rollbackCalls.Add(1)
			stagedVersion.Store("2.125.0")
			return "2.125.0", nil
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- sup.Run(ctx) }()
	defer func() {
		cancel()
		select {
		case <-runDone:
		case <-time.After(5 * time.Second):
			t.Log("supervisor did not exit within 5s after cancel")
		}
	}()

	client := waitForControlFile(t, state, runDone)

	// 1. Real upgrade flow: 2.124.0 -> 2.125.0 (verified via real /health?fresh=1 + /ready).
	applyResp, err := client.ApplyUpdate(ctx, control.ApplyUpdateRequest{
		TargetVersion: "2.125.0",
		Channel:       "stable",
		CatalogDigest: "sha256:real-journey-v2",
	})
	if err != nil {
		t.Fatalf("ApplyUpdate failed: %v", err)
	}
	pending := waitForJourneyUpdatePhase(t, ctx, client, applyResp.Operation.OperationID, false)
	if pending.Phase != "pendingRestart" || pending.InstalledVersion != "2.125.0" {
		t.Fatalf("expected pendingRestart at 2.125.0, got %+v", pending)
	}

	// Unbound restart MUST be rejected with KB_UPDATE_CONFLICT.
	if _, err := client.PrepareRestart(ctx, control.PrepareRestartRequest{PriorBootID: "boot-1"}); err == nil {
		t.Fatal("expected unbound PrepareRestart to fail with KB_UPDATE_CONFLICT")
	} else {
		var typed *diag.Diag
		if !errors.As(err, &typed) || typed.Code != "KB_UPDATE_CONFLICT" {
			t.Fatalf("expected KB_UPDATE_CONFLICT, got %v", err)
		}
	}

	// Bound restart succeeds and updates BOTH restart op and durable update op to succeeded.
	prep, err := client.PrepareRestart(ctx, control.PrepareRestartRequest{
		PriorBootID:       "boot-1",
		UpdateOperationID: applyResp.Operation.OperationID,
	})
	if err != nil {
		t.Fatalf("bound PrepareRestart failed: %v", err)
	}
	if _, err := client.CommitRestart(ctx, control.CommitRestartRequest{OperationID: prep.Operation.OperationID}); err != nil {
		t.Fatalf("CommitRestart failed: %v", err)
	}
	rst := waitForJourneyRestartTerminal(t, ctx, client, prep.Operation.OperationID)
	if rst.Status != "succeeded" || rst.RunningVersion != "2.125.0" || rst.NewBootID == "boot-1" || rst.NewBootID == "" {
		t.Fatalf("unexpected verified restart result: %+v", rst)
	}
	upd := waitForJourneyUpdatePhase(t, ctx, client, applyResp.Operation.OperationID, true)
	if upd.Phase != "succeeded" || upd.RunningVersion != "2.125.0" {
		t.Fatalf("unexpected completed update op: %+v", upd)
	}

	// Verify 0600 durable record on disk.
	opPath := filepath.Join(state.OperationsDir(), applyResp.Operation.OperationID+".json")
	if info, statErr := os.Stat(opPath); statErr != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 durable record at %s, err=%v info=%v", opPath, statErr, info)
	}

	// 2. Real rollback flow: 2.125.0 -> 3.0.0 where target health returns wrong version -> verified rollback to 2.125.0.
	sup.RestartHost = func(context.Context) (host.Info, host.Runner, error) {
		activeBootSeq.Add(1)
		if rollbackCalls.Load() == 0 {
			activeVersion.Store("2.125.0") // target 3.0.0 boots wrong version
		} else {
			activeVersion.Store("2.125.0") // restored 2.125.0 boots real restored version
		}
		return host.Info{Runner: "journey-host", PID: os.Getpid(), HealthURL: gatewaySrv.URL + "/health"},
			&journeyHostRunner{healthURL: gatewaySrv.URL + "/health"}, nil
	}
	applyV3, err := client.ApplyUpdate(ctx, control.ApplyUpdateRequest{
		TargetVersion: "3.0.0",
		Channel:       "stable",
		CatalogDigest: "sha256:real-journey-v3",
	})
	if err != nil {
		t.Fatalf("ApplyUpdate v3 failed: %v", err)
	}
	_ = waitForJourneyUpdatePhase(t, ctx, client, applyV3.Operation.OperationID, false)

	prepV3, err := client.PrepareRestart(ctx, control.PrepareRestartRequest{
		PriorBootID:       rst.NewBootID,
		UpdateOperationID: applyV3.Operation.OperationID,
	})
	if err != nil {
		t.Fatalf("PrepareRestart v3 failed: %v", err)
	}
	if _, err := client.CommitRestart(ctx, control.CommitRestartRequest{OperationID: prepV3.Operation.OperationID}); err != nil {
		t.Fatalf("CommitRestart v3 failed: %v", err)
	}
	rstV3 := waitForJourneyRestartTerminal(t, ctx, client, prepV3.Operation.OperationID)
	if rollbackCalls.Load() != 1 || rstV3.Status != "rolled-back" || !rstV3.RolledBack || rstV3.RunningVersion != "2.125.0" {
		t.Fatalf("expected verified rollback to 2.125.0, got calls=%d op=%+v", rollbackCalls.Load(), rstV3)
	}
	updV3 := waitForJourneyUpdatePhase(t, ctx, client, applyV3.Operation.OperationID, true)
	if updV3.Phase != "rolledBack" || updV3.RunningVersion != "2.125.0" {
		t.Fatalf("expected durable rolledBack at 2.125.0, got %+v", updV3)
	}

	// Optional full live binary-backed flow when sealed release indexes are supplied.
	if kbCreateBin == "" || indexV1 == "" || indexV2 == "" {
		t.Log("live binary-backed phase skipped (set KB_CREATE_BIN, KB_RELEASE_INDEX_V1, KB_RELEASE_INDEX_V2 to execute full sealed install/update)")
		return
	}
	absBin, absV1 := requireExecutableAndFile(t, kbCreateBin, indexV1)
	absV2 := mustAbsExistingFile(t, "KB_RELEASE_INDEX_V2", indexV2)
	iso := newIsolatedInstallerEnv(t, absV1)
	t.Cleanup(func() { stopPlatformHostBestEffort(t, absBin, iso) })
	_, code, raw := runKBCreateJSON(t, ctx, absBin, iso, "apply", "--index", absV1, "--platform-root", iso.platformRoot, "--gateway-url", iso.gatewayURL, "--components", "", "--json")
	if code != 0 {
		t.Fatalf("live V1 apply failed (%d): %s", code, raw)
	}
	_, code, raw = runKBCreateJSON(t, ctx, absBin, iso, "update", "--index", absV2, "--platform-root", iso.platformRoot, "--json")
	if code != 0 {
		t.Fatalf("live V1->V2 update failed (%d): %s", code, raw)
	}
}
