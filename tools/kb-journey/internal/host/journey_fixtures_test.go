package host

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLLMFixtureToolCallsAndFollowUp(t *testing.T) {
	fx, err := StartLLMFixture(context.Background())
	if err != nil {
		t.Fatalf("StartLLMFixture: %v", err)
	}
	defer func() { _ = fx.Close() }()

	// Turn 1 with tools returns tool_calls.
	req1 := `{"tools":[{"type":"function","function":{"name":"read_file","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}}],"messages":[{"role":"user","content":"inspect README"}]}`
	resp1, err := http.Post(fx.URL+"/v1/chat/completions", "application/json", bytes.NewBufferString(req1))
	if err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	defer resp1.Body.Close()
	body1, _ := io.ReadAll(resp1.Body)
	if !strings.Contains(string(body1), `"tool_calls"`) || !strings.Contains(string(body1), `"read_file"`) {
		t.Fatalf("expected tool_calls in turn 1, got: %s", string(body1))
	}

	// Turn 2 streaming with tool result returns grounded text + [DONE].
	req2 := `{"stream":true,"tools":[{"type":"function","function":{"name":"read_file"}}],"messages":[{"role":"user","content":"inspect README"},{"role":"tool","content":"README says hello"}]}`
	resp2, err := http.Post(fx.URL+"/v1/chat/completions", "application/json", bytes.NewBufferString(req2))
	if err != nil {
		t.Fatalf("turn 2: %v", err)
	}
	defer resp2.Body.Close()
	body2, _ := io.ReadAll(resp2.Body)
	if !strings.Contains(string(body2), "README says hello") || !strings.Contains(string(body2), "data: [DONE]") {
		t.Fatalf("expected grounded follow-up stream, got: %s", string(body2))
	}

	// Turn 1 streaming with tools returns SSE tool_calls delta.
	req3 := `{"stream":true,"tools":[{"type":"function","function":{"name":"search_code"}}],"messages":[{"role":"user","content":"search"}]}`
	resp3, err := http.Post(fx.URL+"/v1/chat/completions", "application/json", bytes.NewBufferString(req3))
	if err != nil {
		t.Fatalf("turn 1 stream: %v", err)
	}
	defer resp3.Body.Close()
	body3, _ := io.ReadAll(resp3.Body)
	if !strings.Contains(string(body3), `"search_code"`) || !strings.Contains(string(body3), `"finish_reason":"tool_calls"`) {
		t.Fatalf("expected streaming tool_calls, got: %s", string(body3))
	}
}

func TestLoopbackReleaseAndWebhookFixtures(t *testing.T) {
	stage, err := StartStageFixture("cand-123", "abc123")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stage.Close() }()
	sr, err := http.Get(stage.URL + "/health")
	if err != nil {
		t.Fatal(err)
	}
	sr.Body.Close()
	if sr.StatusCode != http.StatusOK {
		t.Fatalf("stage /health = %d", sr.StatusCode)
	}

	missing, err := StartMissingRegistryFixture()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = missing.Close() }()
	mr, err := http.Get(missing.URL + "/release-index.json")
	if err != nil {
		t.Fatal(err)
	}
	mr.Body.Close()
	if mr.StatusCode != http.StatusNotFound {
		t.Fatalf("missing registry status = %d", mr.StatusCode)
	}

	tampered, err := StartTamperedRegistryFixture()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tampered.Close() }()
	tr, err := http.Get(tampered.URL + "/@kb-labs/foo")
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	_ = json.NewDecoder(tr.Body).Decode(&doc)
	tr.Body.Close()
	if doc["name"] != "@kb-labs/foo" {
		t.Fatalf("unexpected tampered doc: %+v", doc)
	}

	wh, err := StartAutomationWebhookFixture()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = wh.Close() }()
	wr, err := http.Post(wh.URL, "application/json", bytes.NewBufferString(`{"grantId":"g-1"}`))
	if err != nil {
		t.Fatal(err)
	}
	wr.Body.Close()
	if wr.StatusCode != http.StatusOK {
		t.Fatalf("webhook status = %d", wr.StatusCode)
	}

	dir, id, err := CreateLocalFailingPlugin(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if id != "@acme/journey-error" {
		t.Fatalf("unexpected plugin id %q", id)
	}
	if _, err := os.Stat(filepath.Join(dir, "dist", "throw.js")); err != nil {
		t.Fatalf("missing throw.js: %v", err)
	}
}
