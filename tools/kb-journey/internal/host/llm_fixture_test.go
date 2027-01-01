package host

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestLLMFixtureServesModelsChatStreamAndEmbeddings(t *testing.T) {
	fx, err := StartLLMFixture(context.Background())
	if err != nil {
		t.Fatalf("StartLLMFixture: %v", err)
	}
	defer func() { _ = fx.Close() }()

	// GET /v1/models
	resp, err := http.Get(fx.URL + "/v1/models")
	if err != nil {
		t.Fatalf("GET /v1/models: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/v1/models status = %d", resp.StatusCode)
	}
	var models struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&models); err != nil {
		t.Fatalf("decode models: %v", err)
	}
	if len(models.Data) == 0 || models.Data[0].ID != DefaultLLMFixtureModel {
		t.Fatalf("unexpected models: %+v", models)
	}

	// POST /v1/chat/completions (non-stream)
	chatResp, err := http.Post(fx.URL+"/v1/chat/completions", "application/json",
		bytes.NewBufferString(`{"messages":[{"role":"user","content":"explain the plugin system in src/plugins.ts"}]}`))
	if err != nil {
		t.Fatalf("POST /v1/chat/completions: %v", err)
	}
	defer chatResp.Body.Close()
	if chatResp.StatusCode != http.StatusOK {
		t.Fatalf("chat status = %d", chatResp.StatusCode)
	}
	chatBody, _ := io.ReadAll(chatResp.Body)
	if !strings.Contains(string(chatBody), "src/plugins.ts") {
		t.Fatalf("expected chat response to reference src/plugins.ts, got: %s", string(chatBody))
	}

	// POST /v1/chat/completions (SSE stream)
	streamResp, err := http.Post(fx.URL+"/v1/chat/completions", "application/json",
		bytes.NewBufferString(`{"stream":true,"messages":[{"role":"user","content":"hello"}]}`))
	if err != nil {
		t.Fatalf("POST stream chat: %v", err)
	}
	defer streamResp.Body.Close()
	if ct := streamResp.Header.Get("Content-Type"); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("unexpected stream content-type %q", ct)
	}
	streamBody, _ := io.ReadAll(streamResp.Body)
	if !strings.Contains(string(streamBody), "data: [DONE]") {
		t.Fatalf("stream missing [DONE]: %s", string(streamBody))
	}

	// POST /v1/embeddings
	embResp, err := http.Post(fx.URL+"/v1/embeddings", "application/json",
		bytes.NewBufferString(`{"input":["alpha beta","gamma delta"]}`))
	if err != nil {
		t.Fatalf("POST /v1/embeddings: %v", err)
	}
	defer embResp.Body.Close()
	var emb struct {
		Data []struct {
			Embedding []float64 `json:"embedding"`
		} `json:"data"`
	}
	if err := json.NewDecoder(embResp.Body).Decode(&emb); err != nil {
		t.Fatalf("decode embeddings: %v", err)
	}
	if len(emb.Data) != 2 || len(emb.Data[0].Embedding) != 32 {
		t.Fatalf("unexpected embeddings payload: %+v", emb)
	}

	// POST /v1/embeddings (encoding_format: base64)
	embB64Resp, err := http.Post(fx.URL+"/v1/embeddings", "application/json",
		bytes.NewBufferString(`{"encoding_format":"base64","input":["alpha beta"]}`))
	if err != nil {
		t.Fatalf("POST /v1/embeddings base64: %v", err)
	}
	defer embB64Resp.Body.Close()
	var embB64 struct {
		Data []struct {
			Embedding string `json:"embedding"`
		} `json:"data"`
	}
	if err := json.NewDecoder(embB64Resp.Body).Decode(&embB64); err != nil {
		t.Fatalf("decode base64 embeddings: %v", err)
	}
	if len(embB64.Data) != 1 || embB64.Data[0].Embedding == "" {
		t.Fatalf("unexpected base64 embeddings payload: %+v", embB64)
	}

	// POST /v1/chat/completions with journey marker
	markerResp, err := http.Post(fx.URL+"/v1/chat/completions", "application/json",
		bytes.NewBufferString(`{"messages":[{"role":"user","content":"please echo journey marker"}]}`))
	if err != nil {
		t.Fatalf("POST marker chat: %v", err)
	}
	defer markerResp.Body.Close()
	markerBody, _ := io.ReadAll(markerResp.Body)
	if !strings.Contains(string(markerBody), "OPENAI_MOCK_RESPONSE") {
		t.Fatalf("expected OPENAI_MOCK_RESPONSE for journey marker, got: %s", string(markerBody))
	}
}
