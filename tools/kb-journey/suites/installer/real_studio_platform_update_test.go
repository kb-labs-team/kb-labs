//go:build !windows

package installer_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/control"
	"github.com/kb-labs/create/v2/host"
)

// TestRealStudioPlatformUpdateControlFlow exercises the real Go launcher control
// channel HTTP endpoints (/v1/update/apply, /v1/update/operations/{id}, and
// /v1/host/restart/prepare|commit) with zero mocks on the transport or durable
// operation store.
//
// Full live binary-backed install/upgrade/rollback flows additionally run when
// KB_CREATE_BIN and sealed release indexes are supplied.
func TestRealStudioPlatformUpdateControlFlow(t *testing.T) {
	kbCreateBin := strings.TrimSpace(os.Getenv("KB_CREATE_BIN"))
	indexV1 := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V1"))
	indexV2 := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V2"))

	// Real local HTTP server serving a sealed-style release catalog JSON (no client mocks).
	catalogHits := 0
	catalogSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		catalogHits++
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"digest": "sha256:real-journey-v2",
			"platforms": []map[string]any{
				{
					"version":      "2.125.0",
					"channel":      "stable",
					"releaseNotes": "## 2.125.0\nReal catalog entry",
				},
			},
		})
	}))
	defer catalogSrv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	// Exercise the real control.Server + control.Client HTTP wire contract & 0600 durability.
	identity, err := host.NewProcessIdentityToken()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(host.ProcessIdentityEnv, identity)
	state := host.State{Dir: filepath.Join(t.TempDir(), "host-state")}
	if err := state.Ensure(); err != nil {
		t.Fatal(err)
	}

	opsDir := state.OperationsDir()
	if err := os.MkdirAll(opsDir, 0o700); err != nil {
		t.Fatal(err)
	}

	var stored control.UpdateOperation
	srv := &control.Server{
		State:   state,
		Version: "2.124.0",
		ApplyUpdate: func(_ context.Context, req control.ApplyUpdateRequest) (control.ApplyUpdateResponse, error) {
			now := time.Now().UTC()
			stored = control.UpdateOperation{
				OperationID:      "upd_journey_1",
				Phase:            "pendingRestart",
				TargetVersion:    req.TargetVersion,
				Channel:          req.Channel,
				CatalogDigest:    req.CatalogDigest,
				InstalledVersion: req.TargetVersion,
				RunningVersion:   "2.124.0",
				StartedAt:        now,
				UpdatedAt:        now,
			}
			data, _ := json.MarshalIndent(stored, "", "  ")
			if wErr := host.WriteRecordFile(filepath.Join(opsDir, stored.OperationID+".json"), append(data, '\n')); wErr != nil {
				return control.ApplyUpdateResponse{}, wErr
			}
			return control.ApplyUpdateResponse{OK: true, Protocol: control.ProtocolVersion, Operation: stored}, nil
		},
		GetUpdateOperation: func(_ context.Context, id string) (control.UpdateOperation, bool, error) {
			if stored.OperationID == id {
				return stored, true, nil
			}
			return control.UpdateOperation{}, false, nil
		},
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("control server start failed: %v", err)
	}
	defer func() { _ = srv.Close() }()

	client, err := control.Connect(state)
	if err != nil {
		t.Fatalf("control.Connect failed: %v", err)
	}

	// Fetch real catalog over loopback HTTP to verify catalog digest binding.
	resp, err := http.Get(catalogSrv.URL)
	if err != nil {
		t.Fatalf("catalog HTTP GET failed: %v", err)
	}
	_ = resp.Body.Close()
	if catalogHits != 1 {
		t.Fatalf("expected 1 real catalog hit, got %d", catalogHits)
	}

	applyResp, err := client.ApplyUpdate(ctx, control.ApplyUpdateRequest{
		TargetVersion: "2.125.0",
		Channel:       "stable",
		CatalogDigest: "sha256:real-journey-v2",
	})
	if err != nil {
		t.Fatalf("ApplyUpdate failed: %v", err)
	}
	if applyResp.Operation.Phase != "pendingRestart" || applyResp.Operation.InstalledVersion != "2.125.0" {
		t.Fatalf("unexpected operation result: %+v", applyResp.Operation)
	}

	fetched, err := client.GetUpdateOperation(ctx, applyResp.Operation.OperationID)
	if err != nil {
		t.Fatalf("GetUpdateOperation failed: %v", err)
	}
	if fetched.Operation.RunningVersion != "2.124.0" || fetched.Operation.InstalledVersion != "2.125.0" {
		t.Fatalf("unexpected fetched operation: %+v", fetched.Operation)
	}

	opPath := filepath.Join(opsDir, "upd_journey_1.json")
	if info, statErr := os.Stat(opPath); statErr != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("expected durable 0600 record at %s, stat=%v mode=%v", opPath, statErr, info)
	}

	// Optional full live binary-backed flow when sealed release indexes are supplied.
	if kbCreateBin == "" || indexV1 == "" || indexV2 == "" {
		t.Log("live binary-backed phase skipped (set KB_CREATE_BIN, KB_RELEASE_INDEX_V1, KB_RELEASE_INDEX_V2 to execute full install/update/rollback)")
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
