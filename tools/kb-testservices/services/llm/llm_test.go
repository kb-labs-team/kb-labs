package llm

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func doJSONReq(t *testing.T, h http.Handler, method, path string, headers map[string]string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != nil {
		switch v := body.(type) {
		case string:
			reader = strings.NewReader(v)
		default:
			b, err := json.Marshal(v)
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			reader = bytes.NewReader(b)
		}
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestLLMAuthAndValidation(t *testing.T) {
	svc, err := New(map[string]any{"apiKey": "k-secret"})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	h := svc.Handler()
	env := svc.Env("http://127.0.0.1:9999")
	if env["OPENAI_API_KEY"] != "k-secret" || env["VIBEPROXY_API_KEY"] != "k-secret" {
		t.Fatalf("unexpected env: %+v", env)
	}

	// Missing/wrong auth -> 401.
	for _, path := range []string{"/v1/chat/completions", "/v1/embeddings", "/v1/messages"} {
		if rec := doJSONReq(t, h, http.MethodPost, path, nil, map[string]any{}); rec.Code != 401 {
			t.Fatalf("%s without auth: expected 401, got %d", path, rec.Code)
		}
		if rec := doJSONReq(t, h, http.MethodPost, path, map[string]string{"Authorization": "Bearer wrong"}, map[string]any{}); rec.Code != 401 {
			t.Fatalf("%s wrong auth: expected 401, got %d", path, rec.Code)
		}
	}

	auth := map[string]string{"Authorization": "Bearer k-secret"}
	// Bad JSON / empty messages / empty input -> 400.
	if rec := doJSONReq(t, h, http.MethodPost, "/v1/chat/completions", auth, "{bad"); rec.Code != 400 {
		t.Fatalf("bad json chat: expected 400, got %d", rec.Code)
	}
	if rec := doJSONReq(t, h, http.MethodPost, "/v1/chat/completions", auth, map[string]any{"messages": []any{}}); rec.Code != 400 {
		t.Fatalf("empty messages chat: expected 400, got %d", rec.Code)
	}
	if rec := doJSONReq(t, h, http.MethodPost, "/v1/embeddings", auth, map[string]any{"input": ""}); rec.Code != 400 {
		t.Fatalf("empty embeddings input: expected 400, got %d", rec.Code)
	}
	if rec := doJSONReq(t, h, http.MethodPost, "/v1/messages", map[string]string{"x-api-key": "k-secret"}, map[string]any{"messages": []any{}}); rec.Code != 400 {
		t.Fatalf("empty anthropic messages: expected 400, got %d", rec.Code)
	}
}

func TestLLMToolCallThenAnswerAndCommitPlan(t *testing.T) {
	svc, _ := New(map[string]any{"scenario": "tool-call-then-answer"})
	h := svc.Handler()
	auth := map[string]string{"Authorization": "Bearer test-llm-key"}

	// OpenAI turn 1 -> tool_calls.
	rec1 := doJSONReq(t, h, http.MethodPost, "/v1/chat/completions", auth, map[string]any{
		"messages": []map[string]any{{"role": "user", "content": "find info"}},
	})
	if rec1.Code != 200 || !strings.Contains(rec1.Body.String(), `"finish_reason":"tool_calls"`) {
		t.Fatalf("openai turn 1 unexpected: %d %s", rec1.Code, rec1.Body.String())
	}
	// OpenAI turn 2 -> final answer.
	rec2 := doJSONReq(t, h, http.MethodPost, "/v1/chat/completions", auth, map[string]any{
		"messages": []map[string]any{
			{"role": "user", "content": "find info"},
			{"role": "tool", "content": "42"},
		},
	})
	if rec2.Code != 200 || !strings.Contains(rec2.Body.String(), `"finish_reason":"stop"`) || !strings.Contains(rec2.Body.String(), "42") {
		t.Fatalf("openai turn 2 unexpected: %d %s", rec2.Code, rec2.Body.String())
	}

	// Anthropic turn 1 -> tool_use.
	aRec1 := doJSONReq(t, h, http.MethodPost, "/v1/messages", map[string]string{"x-api-key": "test-llm-key"}, map[string]any{
		"messages": []map[string]any{{"role": "user", "content": "find info"}},
	})
	if aRec1.Code != 200 || !strings.Contains(aRec1.Body.String(), `"stop_reason":"tool_use"`) {
		t.Fatalf("anthropic turn 1 unexpected: %d %s", aRec1.Code, aRec1.Body.String())
	}
	// Anthropic turn 2 -> end_turn.
	aRec2 := doJSONReq(t, h, http.MethodPost, "/v1/messages", map[string]string{"x-api-key": "test-llm-key"}, map[string]any{
		"messages": []map[string]any{
			{"role": "user", "content": []map[string]any{{"type": "tool_result", "tool_use_id": "toolu_test_1", "content": "found 99"}}},
		},
	})
	if aRec2.Code != 200 || !strings.Contains(aRec2.Body.String(), `"stop_reason":"end_turn"`) || !strings.Contains(aRec2.Body.String(), "found 99") {
		t.Fatalf("anthropic turn 2 unexpected: %d %s", aRec2.Code, aRec2.Body.String())
	}

	// commit-plan returns valid JSON inside assistant message content.
	cpSvc, _ := New(map[string]any{"scenario": "commit-plan"})
	cpRec := doJSONReq(t, cpSvc.Handler(), http.MethodPost, "/v1/chat/completions", auth, map[string]any{
		"messages": []map[string]any{{"role": "user", "content": "plan"}},
	})
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(cpRec.Body.Bytes(), &parsed); err != nil || len(parsed.Choices) == 0 {
		t.Fatalf("commit-plan parse error: %v %s", err, cpRec.Body.String())
	}
	var plan map[string]any
	if err := json.Unmarshal([]byte(parsed.Choices[0].Message.Content), &plan); err != nil {
		t.Fatalf("commit-plan content is not valid JSON: %v %q", err, parsed.Choices[0].Message.Content)
	}
}

func TestLLMStreamingAndEmbeddings(t *testing.T) {
	svc, _ := New(map[string]any{"scenario": "echo", "responseText": "hello streaming world"})
	h := svc.Handler()
	auth := map[string]string{"Authorization": "Bearer test-llm-key"}

	// OpenAI SSE.
	oSSE := doJSONReq(t, h, http.MethodPost, "/v1/chat/completions", auth, map[string]any{
		"stream":   true,
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	if oSSE.Code != 200 || !strings.Contains(oSSE.Header().Get("Content-Type"), "text/event-stream") {
		t.Fatalf("openai SSE header/status wrong: %d %q", oSSE.Code, oSSE.Header().Get("Content-Type"))
	}
	if !strings.Contains(oSSE.Body.String(), "chat.completion.chunk") || !strings.Contains(oSSE.Body.String(), "data: [DONE]\n\n") {
		t.Fatalf("openai SSE body unexpected: %s", oSSE.Body.String())
	}

	// Anthropic SSE.
	aSSE := doJSONReq(t, h, http.MethodPost, "/v1/messages", auth, map[string]any{
		"stream":   true,
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	body := aSSE.Body.String()
	for _, ev := range []string{"message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"} {
		if !strings.Contains(body, "event: "+ev) {
			t.Fatalf("anthropic SSE missing event %s in: %s", ev, body)
		}
	}

	// Deterministic embeddings (string and []string).
	e1 := doJSONReq(t, h, http.MethodPost, "/v1/embeddings", auth, map[string]any{"input": "alpha"})
	e2 := doJSONReq(t, h, http.MethodPost, "/v1/embeddings", auth, map[string]any{"input": []string{"alpha", "beta"}})
	var r1, r2 struct {
		Data []struct {
			Embedding []float64 `json:"embedding"`
		} `json:"data"`
	}
	if err := json.Unmarshal(e1.Body.Bytes(), &r1); err != nil || len(r1.Data) != 1 || len(r1.Data[0].Embedding) != 8 {
		t.Fatalf("embedding 1 unexpected: %v %s", err, e1.Body.String())
	}
	if err := json.Unmarshal(e2.Body.Bytes(), &r2); err != nil || len(r2.Data) != 2 {
		t.Fatalf("embedding 2 unexpected: %v %s", err, e2.Body.String())
	}
	var normSq float64
	for i := range 8 {
		if r1.Data[0].Embedding[i] != r2.Data[0].Embedding[i] {
			t.Fatalf("embeddings not deterministic at index %d", i)
		}
		normSq += r1.Data[0].Embedding[i] * r1.Data[0].Embedding[i]
	}
	if math.Abs(math.Sqrt(normSq)-1.0) > 1e-5 {
		t.Fatalf("expected normalized embedding, got norm=%f", math.Sqrt(normSq))
	}
}

func TestLLMEmbeddingsBase64WireContract(t *testing.T) {
	svc, err := New(map[string]any{})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	h := svc.Handler()
	auth := map[string]string{"Authorization": "Bearer test-llm-key"}
	const sampleInput = "wire-contract-test-input"

	floatRec := doJSONReq(t, h, http.MethodPost, "/v1/embeddings", auth, map[string]any{
		"input":           sampleInput,
		"encoding_format": "float",
	})
	if floatRec.Code != http.StatusOK {
		t.Fatalf("float embeddings: expected 200, got %d %s", floatRec.Code, floatRec.Body.String())
	}
	var floatResp struct {
		Data []struct {
			Embedding []float32 `json:"embedding"`
		} `json:"data"`
	}
	if err := json.Unmarshal(floatRec.Body.Bytes(), &floatResp); err != nil {
		t.Fatalf("float embeddings unmarshal: %v %s", err, floatRec.Body.String())
	}
	if len(floatResp.Data) != 1 || len(floatResp.Data[0].Embedding) == 0 {
		t.Fatalf("float embeddings unexpected payload: %s", floatRec.Body.String())
	}

	b64Rec := doJSONReq(t, h, http.MethodPost, "/v1/embeddings", auth, map[string]any{
		"input":           sampleInput,
		"encoding_format": "base64",
	})
	if b64Rec.Code != http.StatusOK {
		t.Fatalf("base64 embeddings: expected 200, got %d %s", b64Rec.Code, b64Rec.Body.String())
	}
	var b64Resp struct {
		Data []struct {
			Embedding string `json:"embedding"`
		} `json:"data"`
	}
	if err := json.Unmarshal(b64Rec.Body.Bytes(), &b64Resp); err != nil {
		t.Fatalf("base64 embeddings unmarshal: %v %s", err, b64Rec.Body.String())
	}
	if len(b64Resp.Data) != 1 {
		t.Fatalf("base64 embeddings unexpected payload: %s", b64Rec.Body.String())
	}

	raw, err := base64.StdEncoding.DecodeString(b64Resp.Data[0].Embedding)
	if err != nil {
		t.Fatalf("decode base64 embedding: %v", err)
	}
	if len(raw)%4 != 0 {
		t.Fatalf("decoded base64 length %d is not a multiple of 4", len(raw))
	}
	decoded := make([]float32, len(raw)/4)
	for i := range decoded {
		decoded[i] = math.Float32frombits(binary.LittleEndian.Uint32(raw[i*4 : (i+1)*4]))
	}
	want := floatResp.Data[0].Embedding
	if len(decoded) != len(want) {
		t.Fatalf("decoded vector length %d != float vector length %d", len(decoded), len(want))
	}
	for i := range want {
		if decoded[i] != want[i] {
			t.Fatalf("vector mismatch at index %d: decoded=%g (bits=%08x), want=%g (bits=%08x)",
				i, decoded[i], math.Float32bits(decoded[i]), want[i], math.Float32bits(want[i]))
		}
	}

	invalidRec := doJSONReq(t, h, http.MethodPost, "/v1/embeddings", auth, map[string]any{
		"input":           sampleInput,
		"encoding_format": "invalid",
	})
	if invalidRec.Code != http.StatusBadRequest {
		t.Fatalf("invalid encoding_format: expected 400, got %d %s", invalidRec.Code, invalidRec.Body.String())
	}
}
