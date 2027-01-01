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
	"sync"
	"testing"
	"time"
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

func TestLLMStreamOptionsIncludeUsageAndDisjointOverrides(t *testing.T) {
	svc, err := New(map[string]any{"apiKey": "cred-1", "responseText": "one two three"})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	h := svc.Handler()
	auth := map[string]string{"Authorization": "Bearer cred-1"}

	cfgRec := doJSONReq(t, h, http.MethodPost, "/_control/config", nil, map[string]any{
		"costUsd":            "0.0042",
		"cachedTokens":       12,
		"cacheWrite5mTokens": 3,
		"cacheWrite1hTokens": 5,
		"reasoningTokens":    7,
	})
	if cfgRec.Code != http.StatusOK {
		t.Fatalf("config failed: %d %s", cfgRec.Code, cfgRec.Body.String())
	}

	sseRec := doJSONReq(t, h, http.MethodPost, "/v1/chat/completions", auth, map[string]any{
		"model":          "gpt-test",
		"stream":         true,
		"stream_options": map[string]any{"include_usage": true},
		"messages":       []map[string]any{{"role": "user", "content": "hi"}},
	})
	if sseRec.Code != http.StatusOK {
		t.Fatalf("stream failed: %d %s", sseRec.Code, sseRec.Body.String())
	}

	lines := strings.Split(sseRec.Body.String(), "\n")
	var dataPayloads []string
	for _, line := range lines {
		if strings.HasPrefix(line, "data: ") {
			dataPayloads = append(dataPayloads, strings.TrimPrefix(line, "data: "))
		}
	}
	if len(dataPayloads) < 2 || dataPayloads[len(dataPayloads)-1] != "[DONE]" {
		t.Fatalf("unexpected SSE payloads: %+v", dataPayloads)
	}
	var terminal struct {
		Choices []any `json:"choices"`
		Usage   struct {
			PromptTokens        int64  `json:"prompt_tokens"`
			CompletionTokens    int64  `json:"completion_tokens"`
			CostUSD             string `json:"cost_usd"`
			PromptTokensDetails struct {
				CachedTokens       int64 `json:"cached_tokens"`
				CacheCreation5m    int64 `json:"cache_creation_5m_tokens"`
				CacheCreation1h    int64 `json:"cache_creation_1h_tokens"`
			} `json:"prompt_tokens_details"`
			CompletionTokensDetails struct {
				ReasoningTokens int64 `json:"reasoning_tokens"`
			} `json:"completion_tokens_details"`
		} `json:"usage"`
	}
	if err := json.Unmarshal([]byte(dataPayloads[len(dataPayloads)-2]), &terminal); err != nil {
		t.Fatalf("unmarshal terminal chunk: %v %s", err, dataPayloads[len(dataPayloads)-2])
	}
	if terminal.Choices == nil || len(terminal.Choices) != 0 {
		t.Fatalf("expected empty choices on terminal usage chunk, got %+v", terminal.Choices)
	}
	if terminal.Usage.PromptTokens != 10 || terminal.Usage.CompletionTokens != 3 {
		t.Fatalf("unexpected prompt/completion tokens: %+v", terminal.Usage)
	}
	if terminal.Usage.PromptTokensDetails.CachedTokens != 12 ||
		terminal.Usage.PromptTokensDetails.CacheCreation5m != 3 ||
		terminal.Usage.PromptTokensDetails.CacheCreation1h != 5 ||
		terminal.Usage.CompletionTokensDetails.ReasoningTokens != 7 ||
		terminal.Usage.CostUSD != "0.0042" {
		t.Fatalf("unexpected disjoint usage: %+v", terminal.Usage)
	}

	// include_usage: false omits terminal empty-choices usage chunk.
	sseNoUsage := doJSONReq(t, h, http.MethodPost, "/v1/chat/completions", auth, map[string]any{
		"model":          "gpt-test",
		"stream":         true,
		"stream_options": map[string]any{"include_usage": false},
		"messages":       []map[string]any{{"role": "user", "content": "hi"}},
	})
	if strings.Contains(sseNoUsage.Body.String(), `"choices":[]`) {
		t.Fatalf("did not expect terminal usage chunk when include_usage=false: %s", sseNoUsage.Body.String())
	}

	statsRec := doJSONReq(t, h, http.MethodGet, "/_control/stats", nil, nil)
	var stats StatsSnapshot
	if err := json.Unmarshal(statsRec.Body.Bytes(), &stats); err != nil {
		t.Fatalf("stats unmarshal: %v %s", err, statsRec.Body.String())
	}
	if stats.Requests != 2 || stats.PromptTokens != 20 || stats.CompletionTokens != 6 ||
		stats.CachedTokens != 24 || stats.CacheWrite5mTokens != 6 || stats.CacheWrite1hTokens != 10 ||
		stats.ReasoningTokens != 14 {
		t.Fatalf("unexpected stats totals: %+v", stats)
	}
	if stats.ByCredential["cred-1"].Requests != 2 || stats.ByModel["gpt-test"].Requests != 2 || stats.ByCredentialModel["cred-1"]["gpt-test"].Requests != 2 {
		t.Fatalf("unexpected grouped stats: %+v", stats)
	}
}

func TestLLMFaultInjectionAndPostWriteDrop(t *testing.T) {
	svc, err := New(map[string]any{"apiKey": "fault-key", "responseText": "alpha beta"})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ts := httptest.NewServer(svc.Handler())
	defer ts.Close()
	client := ts.Client()

	post := func(path, authHeaderName, authVal string, payload any) (*http.Response, error) {
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, ts.URL+path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		if authHeaderName != "" {
			req.Header.Set(authHeaderName, authVal)
		}
		return client.Do(req)
	}

	// Invalid fault mode rejected.
	badCfg, err := post("/_control/config", "", "", map[string]any{
		"chatFaults": map[string]string{"0": "bogus_mode"},
	})
	if err != nil {
		t.Fatalf("bad cfg err: %v", err)
	}
	_ = badCfg.Body.Close()
	if badCfg.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 invalid fault mode, got %d", badCfg.StatusCode)
	}

	// Configure chat faults across chat completions + messages.
	cfgResp, err := post("/_control/config", "", "", map[string]any{
		"chatFaults": map[string]string{
			"0": "zero_liability_429",
			"1": "zero_liability_503",
			"2": "ambiguous_500",
			"3": "post_write_drop",
		},
	})
	if err != nil {
		t.Fatalf("cfg err: %v", err)
	}
	_ = cfgResp.Body.Close()
	if cfgResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 config, got %d", cfgResp.StatusCode)
	}

	chatBody := map[string]any{"model": "m1", "messages": []map[string]any{{"role": "user", "content": "x"}}}
	r0, err := post("/v1/chat/completions", "Authorization", "Bearer fault-key", chatBody)
	if err != nil {
		t.Fatalf("r0 err: %v", err)
	}
	_ = r0.Body.Close()
	if r0.StatusCode != http.StatusTooManyRequests || r0.Header.Get("Retry-After") == "" {
		t.Fatalf("expected 429 with Retry-After, got %d %+v", r0.StatusCode, r0.Header)
	}

	r1, err := post("/v1/messages", "x-api-key", "fault-key", chatBody)
	if err != nil {
		t.Fatalf("r1 err: %v", err)
	}
	_ = r1.Body.Close()
	if r1.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d", r1.StatusCode)
	}

	r2, err := post("/v1/chat/completions", "Authorization", "Bearer fault-key", chatBody)
	if err != nil {
		t.Fatalf("r2 err: %v", err)
	}
	_ = r2.Body.Close()
	if r2.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500, got %d", r2.StatusCode)
	}

	// post_write_drop must abruptly close TCP connection.
	r3, err := post("/v1/chat/completions", "Authorization", "Bearer fault-key", chatBody)
	if err == nil {
		_ = r3.Body.Close()
		t.Fatalf("expected TCP drop error for post_write_drop, got status %d", r3.StatusCode)
	}

	// 5th request succeeds.
	r4, err := post("/v1/chat/completions", "Authorization", "Bearer fault-key", chatBody)
	if err != nil {
		t.Fatalf("r4 err: %v", err)
	}
	_ = r4.Body.Close()
	if r4.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 after faults drained, got %d", r4.StatusCode)
	}

	// Verify atomic accounting: all 5 attempts counted; tokens billed on r2 (500), r3 (drop), r4 (200) = 3 * (10, 2).
	statsResp, err := http.Get(ts.URL + "/_control/stats")
	if err != nil {
		t.Fatalf("stats err: %v", err)
	}
	var stats StatsSnapshot
	_ = json.NewDecoder(statsResp.Body).Decode(&stats)
	_ = statsResp.Body.Close()
	if stats.Requests != 5 || stats.PromptTokens != 30 || stats.CompletionTokens != 6 {
		t.Fatalf("unexpected chat fault stats: %+v", stats)
	}

	// Reset and test embeddingChunkFaults.
	resetResp, err := post("/_control/reset", "", "", nil)
	if err != nil {
		t.Fatalf("reset err: %v", err)
	}
	_ = resetResp.Body.Close()

	eCfgResp, err := post("/_control/config", "", "", map[string]any{
		"embeddingChunkFaults": map[string]string{
			"1": "ambiguous_500",
			"2": "post_write_drop",
		},
	})
	if err != nil {
		t.Fatalf("emb cfg err: %v", err)
	}
	_ = eCfgResp.Body.Close()

	e0, err := post("/v1/embeddings", "Authorization", "Bearer fault-key", map[string]any{"input": "chunk-0"})
	if err != nil {
		t.Fatalf("e0 err: %v", err)
	}
	_ = e0.Body.Close()
	if e0.StatusCode != http.StatusOK {
		t.Fatalf("expected e0 200, got %d", e0.StatusCode)
	}

	e1, err := post("/v1/embeddings", "Authorization", "Bearer fault-key", map[string]any{"input": "chunk-1"})
	if err != nil {
		t.Fatalf("e1 err: %v", err)
	}
	_ = e1.Body.Close()
	if e1.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected e1 500, got %d", e1.StatusCode)
	}

	e2, err := post("/v1/embeddings", "Authorization", "Bearer fault-key", map[string]any{"input": "chunk-2"})
	if err == nil {
		_ = e2.Body.Close()
		t.Fatalf("expected e2 TCP drop error, got status %d", e2.StatusCode)
	}

	e3, err := post("/v1/embeddings", "Authorization", "Bearer fault-key", map[string]any{"input": []string{"a", "b"}})
	if err != nil {
		t.Fatalf("e3 err: %v", err)
	}
	_ = e3.Body.Close()
	if e3.StatusCode != http.StatusOK {
		t.Fatalf("expected e3 200, got %d", e3.StatusCode)
	}

	eStatsResp, err := http.Get(ts.URL + "/_control/stats")
	if err != nil {
		t.Fatalf("emb stats err: %v", err)
	}
	var eStats StatsSnapshot
	_ = json.NewDecoder(eStatsResp.Body).Decode(&eStats)
	_ = eStatsResp.Body.Close()
	if eStats.Requests != 4 || eStats.EmbeddingChunks != 5 {
		t.Fatalf("unexpected embedding stats: %+v", eStats)
	}
}

func TestLLMConcurrencyBarrier(t *testing.T) {
	svc, err := New(map[string]any{"apiKey": "bar-key"})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ts := httptest.NewServer(svc.Handler())
	defer ts.Close()

	// Set barrier holding 2 requests.
	bBody, _ := json.Marshal(map[string]any{"count": 2})
	bResp, err := http.Post(ts.URL+"/_control/barrier", "application/json", bytes.NewReader(bBody))
	if err != nil {
		t.Fatalf("barrier set err: %v", err)
	}
	_ = bResp.Body.Close()
	if bResp.StatusCode != http.StatusOK {
		t.Fatalf("barrier set status: %d", bResp.StatusCode)
	}

	doneCh := make(chan int, 2)
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			payload, _ := json.Marshal(map[string]any{
				"messages": []map[string]any{{"role": "user", "content": "held"}},
			})
			req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/chat/completions", bytes.NewReader(payload))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer bar-key")
			resp, err := ts.Client().Do(req)
			if err != nil {
				doneCh <- 0
				return
			}
			_ = resp.Body.Close()
			doneCh <- resp.StatusCode
		}()
	}

	// Wait until 2 requests are held in the barrier.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		r, err := http.Get(ts.URL + "/_control/barrier")
		if err != nil {
			t.Fatalf("barrier get err: %v", err)
		}
		var state struct {
			Waiting int `json:"waiting"`
		}
		_ = json.NewDecoder(r.Body).Decode(&state)
		_ = r.Body.Close()
		if state.Waiting == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Neither held request should have completed yet.
	select {
	case code := <-doneCh:
		t.Fatalf("held request finished before release with code %d", code)
	default:
	}

	// A 3rd request passes through immediately without blocking.
	p3, _ := json.Marshal(map[string]any{"messages": []map[string]any{{"role": "user", "content": "unheld"}}})
	req3, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/chat/completions", bytes.NewReader(p3))
	req3.Header.Set("Content-Type", "application/json")
	req3.Header.Set("Authorization", "Bearer bar-key")
	resp3, err := ts.Client().Do(req3)
	if err != nil {
		t.Fatalf("3rd req err: %v", err)
	}
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("3rd req expected 200, got %d", resp3.StatusCode)
	}

	// Release barrier and wait for both held requests.
	relResp, err := http.Post(ts.URL+"/_control/barrier/release", "application/json", nil)
	if err != nil {
		t.Fatalf("release err: %v", err)
	}
	_ = relResp.Body.Close()
	if relResp.StatusCode != http.StatusOK {
		t.Fatalf("release status: %d", relResp.StatusCode)
	}

	wg.Wait()
	close(doneCh)
	for code := range doneCh {
		if code != http.StatusOK {
			t.Fatalf("expected held request 200, got %d", code)
		}
	}

	statsResp, err := http.Get(ts.URL + "/_control/stats")
	if err != nil {
		t.Fatalf("stats err: %v", err)
	}
	var stats StatsSnapshot
	_ = json.NewDecoder(statsResp.Body).Decode(&stats)
	_ = statsResp.Body.Close()
	if stats.Requests != 3 {
		t.Fatalf("expected 3 total requests, got %d", stats.Requests)
	}
}
