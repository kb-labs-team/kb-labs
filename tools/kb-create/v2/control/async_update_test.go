package control

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/host"
)

// case: S-474.4
// case: S-474.5
func TestControlAsyncUpdateEndpoints(t *testing.T) {
	identity, err := host.NewProcessIdentityToken()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(host.ProcessIdentityEnv, identity)
	state := host.State{Dir: t.TempDir()}
	var stored UpdateOperation
	srv := &Server{
		Runner:  &fakeRunner{},
		State:   state,
		Version: "2.124.0",
		ApplyUpdate: func(_ context.Context, req ApplyUpdateRequest) (ApplyUpdateResponse, error) {
			now := time.Now().UTC()
			stored = UpdateOperation{
				OperationID:   "upd_ctrl_1",
				Phase:         "staging",
				TargetVersion: req.TargetVersion,
				Channel:       req.Channel,
				CatalogDigest: req.CatalogDigest,
				StartedAt:     now,
				UpdatedAt:     now,
			}
			return ApplyUpdateResponse{OK: true, Protocol: ProtocolVersion, Operation: stored}, nil
		},
		GetUpdateOperation: func(_ context.Context, id string) (UpdateOperation, bool, error) {
			if stored.OperationID == id {
				return stored, true, nil
			}
			return UpdateOperation{}, false, nil
		},
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("server start failed: %v", err)
	}
	defer func() { _ = srv.Close() }()

	// Missing required fields rejected with 400.
	badReq, _ := http.NewRequest(http.MethodPost, "http://"+srv.Address()+"/v1/update/apply", bytes.NewBufferString(`{"targetVersion":"3.0.0"}`))
	badReq.Header.Set("Authorization", "Bearer "+srv.Token())
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for incomplete apply body, got %d", badResp.StatusCode)
	}

	// Valid apply returns 202 and persists lookup.
	body, _ := json.Marshal(ApplyUpdateRequest{
		TargetVersion: "3.0.0",
		Channel:       "stable",
		CatalogDigest: "sha256:v3",
	})
	req, _ := http.NewRequest(http.MethodPost, "http://"+srv.Address()+"/v1/update/apply", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+srv.Token())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202, got %d", resp.StatusCode)
	}

	client, err := Connect(state)
	if err != nil {
		t.Fatalf("Connect failed: %v", err)
	}
	opResp, err := client.GetUpdateOperation(context.Background(), "upd_ctrl_1")
	if err != nil {
		t.Fatalf("GetUpdateOperation failed: %v", err)
	}
	if opResp.Operation.TargetVersion != "3.0.0" {
		t.Fatalf("got %+v, want targetVersion 3.0.0", opResp.Operation)
	}
}
