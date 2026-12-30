package control

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/kb-labs/kb-testservices/pool"
	"github.com/kb-labs/kb-testservices/services/github"
	"github.com/kb-labs/kb-testservices/services/llm"
	"github.com/kb-labs/kb-testservices/services/releases"
)

func TestValidateLoopbackAddr(t *testing.T) {
	for _, ok := range []string{"127.0.0.1:0", "127.0.0.1:8080", "[::1]:0", "localhost:9999"} {
		if err := ValidateLoopbackAddr(ok); err != nil {
			t.Fatalf("expected %q valid, got %v", ok, err)
		}
	}
	for _, bad := range []string{"0.0.0.0:8080", ":8080", "[::]:8080", "192.168.1.10:8080", "example.com:8080", "notanaddr"} {
		if err := ValidateLoopbackAddr(bad); err == nil {
			t.Fatalf("expected %q rejected", bad)
		}
	}
}

func ctrlReq(t *testing.T, baseURL, token, method, path string, body any) *http.Response {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode: %v", err)
		}
	}
	req, _ := http.NewRequest(method, baseURL+path, &buf)
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, path, err)
	}
	return resp
}

func TestControlServerFullFlow(t *testing.T) {
	pool.RegisterFactory(pool.KindLLM, llm.New)
	pool.RegisterFactory(pool.KindGitHub, github.New)

	p := pool.New()
	defer func() { _ = p.CloseAll(context.Background()) }()

	srv, err := NewServer(p, "")
	if err != nil {
		t.Fatalf("new server: %v", err)
	}
	if err := srv.Start("127.0.0.1:0"); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer func() { _ = srv.Shutdown(context.Background()) }()

	// Unauthenticated /health works.
	health := ctrlReq(t, srv.URL(), "", http.MethodGet, "/health", nil)
	_ = health.Body.Close()
	if health.StatusCode != 200 {
		t.Fatalf("expected 200 health, got %d", health.StatusCode)
	}

	// /v1/* requires bearer token.
	unauth := ctrlReq(t, srv.URL(), "", http.MethodGet, "/v1/instances", nil)
	_ = unauth.Body.Close()
	if unauth.StatusCode != 401 {
		t.Fatalf("expected 401 unauth, got %d", unauth.StatusCode)
	}

	tok := srv.AdminToken()
	// Create GitHub instance.
	createResp := ctrlReq(t, srv.URL(), tok, http.MethodPost, "/v1/instances", pool.InstanceSpec{
		Kind: pool.KindGitHub,
		Name: "gh1",
	})
	if createResp.StatusCode != 201 {
		t.Fatalf("expected 201 create, got %d", createResp.StatusCode)
	}
	var ghInfo pool.InstanceInfo
	_ = json.NewDecoder(createResp.Body).Decode(&ghInfo)
	_ = createResp.Body.Close()

	// Get instance & list.
	getResp := ctrlReq(t, srv.URL(), tok, http.MethodGet, "/v1/instances/"+ghInfo.ID, nil)
	_ = getResp.Body.Close()
	if getResp.StatusCode != 200 {
		t.Fatalf("expected 200 get instance, got %d", getResp.StatusCode)
	}

	// Set & get faults.
	setFaultsResp := ctrlReq(t, srv.URL(), tok, http.MethodPost, "/v1/instances/"+ghInfo.ID+"/faults", map[string]any{
		"rules": []pool.FaultRule{{Name: "f1", Status: 429, Once: true}},
	})
	_ = setFaultsResp.Body.Close()
	if setFaultsResp.StatusCode != 200 {
		t.Fatalf("expected 200 set faults, got %d", setFaultsResp.StatusCode)
	}
	getFaultsResp := ctrlReq(t, srv.URL(), tok, http.MethodGet, "/v1/instances/"+ghInfo.ID+"/faults", nil)
	var faultsBody struct {
		Rules []pool.FaultRule `json:"rules"`
	}
	_ = json.NewDecoder(getFaultsResp.Body).Decode(&faultsBody)
	_ = getFaultsResp.Body.Close()
	if len(faultsBody.Rules) != 1 || faultsBody.Rules[0].Name != "f1" {
		t.Fatalf("unexpected faults: %+v", faultsBody)
	}

	// Trigger request against instance, check events & verify.
	ghReq, _ := http.NewRequest(http.MethodGet, ghInfo.URL+"/repos/kb-labs/test-repo/git/ref/heads/main", nil)
	ghResp, err := http.DefaultClient.Do(ghReq)
	if err != nil {
		t.Fatalf("gh request: %v", err)
	}
	_ = ghResp.Body.Close()
	if ghResp.StatusCode != 429 {
		t.Fatalf("expected 429 injected fault, got %d", ghResp.StatusCode)
	}

	evsResp := ctrlReq(t, srv.URL(), tok, http.MethodGet, "/v1/instances/"+ghInfo.ID+"/events?method=GET", nil)
	var evsBody struct {
		Events []pool.RecordedEvent `json:"events"`
	}
	_ = json.NewDecoder(evsResp.Body).Decode(&evsBody)
	_ = evsResp.Body.Close()
	if len(evsBody.Events) != 1 {
		t.Fatalf("expected 1 event, got %d", len(evsBody.Events))
	}

	minOne := 1
	verResp := ctrlReq(t, srv.URL(), tok, http.MethodPost, "/v1/instances/"+ghInfo.ID+"/verify", pool.VerifyRequest{MinRequests: &minOne, ForbidStatus5xx: true})
	var verRes pool.VerifyResult
	_ = json.NewDecoder(verResp.Body).Decode(&verRes)
	_ = verResp.Body.Close()
	if !verRes.OK || verRes.Matched != 1 {
		t.Fatalf("unexpected verify: %+v", verRes)
	}

	// Emit webhook via control API.
	hookRecv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer hookRecv.Close()
	hookResp := ctrlReq(t, srv.URL(), tok, http.MethodPost, "/v1/instances/"+ghInfo.ID+"/github/emit-webhook", pool.EmitWebhookRequest{
		TargetURL: hookRecv.URL,
		Event:     "ping",
		Payload:   map[string]any{"zen": "ok"},
	})
	_ = hookResp.Body.Close()
	if hookResp.StatusCode != 200 {
		t.Fatalf("expected 200 emit-webhook, got %d", hookResp.StatusCode)
	}

	// Clear events & delete instance.
	clrResp := ctrlReq(t, srv.URL(), tok, http.MethodDelete, "/v1/instances/"+ghInfo.ID+"/events", nil)
	_ = clrResp.Body.Close()
	if clrResp.StatusCode != 200 {
		t.Fatalf("expected 200 clear events, got %d", clrResp.StatusCode)
	}

	// Non-releases instance rejects releases/index update with 400.
	badKindResp := ctrlReq(t, srv.URL(), tok, http.MethodPost, "/v1/instances/"+ghInfo.ID+"/releases/index", map[string]any{
		"schema": "kb.release-index/v1",
	})
	_ = badKindResp.Body.Close()
	if badKindResp.StatusCode != 400 {
		t.Fatalf("expected 400 on releases/index for github instance, got %d", badKindResp.StatusCode)
	}

	delResp := ctrlReq(t, srv.URL(), tok, http.MethodDelete, "/v1/instances/"+ghInfo.ID, nil)
	_ = delResp.Body.Close()
	if delResp.StatusCode != 200 {
		t.Fatalf("expected 200 delete instance, got %d", delResp.StatusCode)
	}
}

func TestControlServerReleasesFlow(t *testing.T) {
	pool.RegisterFactory(pool.KindReleases, releases.New)
	p := pool.New()
	defer func() { _ = p.CloseAll(context.Background()) }()

	srv, err := NewServer(p, "")
	if err != nil {
		t.Fatalf("new server: %v", err)
	}
	if err := srv.Start("127.0.0.1:0"); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer func() { _ = srv.Shutdown(context.Background()) }()

	tok := srv.AdminToken()
	createResp := ctrlReq(t, srv.URL(), tok, http.MethodPost, "/v1/instances", pool.InstanceSpec{
		Kind: pool.KindReleases,
		Name: "rel1",
	})
	if createResp.StatusCode != 201 {
		t.Fatalf("expected 201 create releases, got %d", createResp.StatusCode)
	}
	var info pool.InstanceInfo
	_ = json.NewDecoder(createResp.Body).Decode(&info)
	_ = createResp.Body.Close()

	// Update index over control plane.
	swapResp := ctrlReq(t, srv.URL(), tok, http.MethodPost, "/v1/instances/"+info.ID+"/releases/index", map[string]any{
		"schema":   "kb.release-index/v1",
		"channels": map[string]string{"stable": "2.99.0"},
		"releases": []any{},
	})
	_ = swapResp.Body.Close()
	if swapResp.StatusCode != 200 {
		t.Fatalf("expected 200 set releases index, got %d", swapResp.StatusCode)
	}

	// Missing instance returns 404.
	missResp := ctrlReq(t, srv.URL(), tok, http.MethodPost, "/v1/instances/missing/releases/index", map[string]any{"schema": "kb.release-index/v1"})
	_ = missResp.Body.Close()
	if missResp.StatusCode != 404 {
		t.Fatalf("expected 404 for missing releases instance, got %d", missResp.StatusCode)
	}

	// Verify served bytes.
	getIdx, err := http.Get(info.Env["KB_UPDATES_INDEX_URL"])
	if err != nil {
		t.Fatalf("GET release-index.json: %v", err)
	}
	var payload struct {
		Channels map[string]string `json:"channels"`
	}
	_ = json.NewDecoder(getIdx.Body).Decode(&payload)
	_ = getIdx.Body.Close()
	if payload.Channels["stable"] != "2.99.0" {
		t.Fatalf("served stable=%q, want 2.99.0", payload.Channels["stable"])
	}
}
