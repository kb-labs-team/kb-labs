package llm

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/kb-testservices/pool"
)

const (
	defaultAPIKey   = "test-llm-key"
	defaultScenario = "default"
	defaultModel    = "test-model"
	defaultCommit   = `{"summary":"chore: update test fixture","commits":[{"message":"chore: update test fixture","files":["README.md"]}]}`

	faultZeroLiability429 = "zero_liability_429"
	faultZeroLiability503 = "zero_liability_503"
	faultAmbiguous500     = "ambiguous_500"
	faultPostWriteDrop    = "post_write_drop"
)

// TokenTotals tracks lossless upstream request, token, and embedding chunk counts.
type TokenTotals struct {
	Requests           int64 `json:"requests"`
	PromptTokens       int64 `json:"promptTokens"`
	CompletionTokens   int64 `json:"completionTokens"`
	CachedTokens       int64 `json:"cachedTokens"`
	CacheWrite5mTokens int64 `json:"cacheWrite5mTokens"`
	CacheWrite1hTokens int64 `json:"cacheWrite1hTokens"`
	ReasoningTokens    int64 `json:"reasoningTokens"`
	EmbeddingChunks    int64 `json:"embeddingChunks"`
}

func (t *TokenTotals) add(requests, prompt, completion, cached, write5m, write1h, reasoning, chunks int64) {
	t.Requests += requests
	t.PromptTokens += prompt
	t.CompletionTokens += completion
	t.CachedTokens += cached
	t.CacheWrite5mTokens += write5m
	t.CacheWrite1hTokens += write1h
	t.ReasoningTokens += reasoning
	t.EmbeddingChunks += chunks
}

// StatsSnapshot is returned by GET /_control/stats.
type StatsSnapshot struct {
	TokenTotals
	ByCredential      map[string]TokenTotals            `json:"byCredential"`
	ByModel           map[string]TokenTotals            `json:"byModel"`
	ByCredentialModel map[string]map[string]TokenTotals `json:"byCredentialModel"`
}

type usageConfig struct {
	costUSD              string
	cachedTokens         int64
	cacheWrite5mTokens   int64
	cacheWrite1hTokens   int64
	reasoningTokens      int64
	embeddingChunkFaults map[int]string
	chatFaults           map[int]string
}

type barrierState struct {
	active    bool
	count     int
	held      int
	waiting   int
	released  bool
	releaseCh chan struct{}
}

// Service implements OpenAI- and Anthropic/VibeProxy-compatible LLM endpoints.
type Service struct {
	apiKey       string
	scenario     string
	responseText string
	mux          *http.ServeMux

	mu                   sync.Mutex
	cfg                  usageConfig
	totals               TokenTotals
	byCredential         map[string]TokenTotals
	byModel              map[string]TokenTotals
	byCredentialModel    map[string]map[string]TokenTotals
	chatSeq              int
	embeddingSeq         int
	embeddingChunkCursor int
	barrier              *barrierState
}

// New constructs an LLM protocol service from config.
func New(cfg map[string]any) (pool.Service, error) {
	apiKey := getString(cfg, "apiKey", defaultAPIKey)
	scenario := getString(cfg, "scenario", defaultScenario)
	responseText := getString(cfg, "responseText", "")

	s := &Service{
		apiKey:            apiKey,
		scenario:          scenario,
		responseText:      responseText,
		mux:               http.NewServeMux(),
		byCredential:      make(map[string]TokenTotals),
		byModel:           make(map[string]TokenTotals),
		byCredentialModel: make(map[string]map[string]TokenTotals),
		cfg: usageConfig{
			embeddingChunkFaults: make(map[int]string),
			chatFaults:           make(map[int]string),
		},
	}
	s.mux.HandleFunc("/v1/chat/completions", s.handleChatCompletions)
	s.mux.HandleFunc("/v1/embeddings", s.handleEmbeddings)
	s.mux.HandleFunc("/v1/messages", s.handleMessages)
	s.mux.HandleFunc("/_control/stats", s.handleControlStats)
	s.mux.HandleFunc("/_control/reset", s.handleControlReset)
	s.mux.HandleFunc("/_control/barrier", s.handleControlBarrier)
	s.mux.HandleFunc("/_control/barrier/release", s.handleControlBarrierRelease)
	s.mux.HandleFunc("/_control/config", s.handleControlConfig)
	return s, nil
}

func (s *Service) Kind() pool.ServiceKind { return pool.KindLLM }
func (s *Service) Handler() http.Handler  { return s.mux }
func (s *Service) Secrets() []string      { return []string{s.apiKey} }

func (s *Service) Env(baseURL string) map[string]string {
	return map[string]string{
		"OPENAI_BASE_URL":   baseURL,
		"OPENAI_API_KEY":    s.apiKey,
		"VIBEPROXY_URL":     baseURL,
		"VIBEPROXY_API_KEY": s.apiKey,
	}
}

func (s *Service) bearerToken(r *http.Request) (string, bool) {
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "Bearer ") {
		return "", false
	}
	tok := strings.TrimPrefix(auth, "Bearer ")
	if subtle.ConstantTimeCompare([]byte(tok), []byte(s.apiKey)) != 1 {
		return "", false
	}
	return tok, true
}

func (s *Service) anthropicToken(r *http.Request) (string, bool) {
	if key := r.Header.Get("x-api-key"); key != "" {
		if subtle.ConstantTimeCompare([]byte(key), []byte(s.apiKey)) != 1 {
			return "", false
		}
		return key, true
	}
	return s.bearerToken(r)
}

type openAIMessage struct {
	Role    string `json:"role"`
	Content any    `json:"content"`
}

type openAIStreamOptions struct {
	IncludeUsage bool `json:"include_usage"`
}

type openAIChatRequest struct {
	Model         string               `json:"model"`
	Messages      []openAIMessage      `json:"messages"`
	Stream        bool                 `json:"stream"`
	StreamOptions *openAIStreamOptions `json:"stream_options"`
}

func (s *Service) handleChatCompletions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "method not allowed")
		return
	}
	cred, ok := s.bearerToken(r)
	if !ok {
		writeJSONError(w, http.StatusUnauthorized, "authentication_error", "invalid or missing API key")
		return
	}

	var req openAIChatRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid JSON body")
		return
	}
	if len(req.Messages) == 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "messages must not be empty")
		return
	}
	model := req.Model
	if model == "" {
		model = defaultModel
	}

	hasToolResult := false
	lastToolContent := ""
	lastUserContent := ""
	for _, msg := range req.Messages {
		text := extractTextContent(msg.Content)
		if msg.Role == "tool" {
			hasToolResult = true
			lastToolContent = text
		}
		if msg.Role == "user" {
			lastUserContent = text
		}
	}

	isToolCallTurn := s.scenario == "tool-call-then-answer" && !hasToolResult
	replyText := s.chooseText(hasToolResult, lastToolContent, lastUserContent)
	const promptTokens int64 = 10
	compTokens := int64(len(strings.Fields(replyText)))
	if isToolCallTurn {
		compTokens = 8
	}

	if err := s.waitBarrier(r.Context()); err != nil {
		return
	}

	fault, snap := s.nextChatFaultAndConfig()
	isZeroLiability := fault == faultZeroLiability429 || fault == faultZeroLiability503
	if isZeroLiability {
		s.recordUsage(cred, model, 1, 0, 0, 0, 0, 0, 0, 0)
		applyFaultResponse(w, fault)
		return
	}
	s.recordUsage(cred, model, 1, promptTokens, compTokens, snap.cachedTokens, snap.cacheWrite5mTokens, snap.cacheWrite1hTokens, snap.reasoningTokens, 0)
	if fault != "" {
		applyFaultResponse(w, fault)
		return
	}

	created := time.Now().Unix()
	id := fmt.Sprintf("chatcmpl-test-%d", created)
	includeUsage := req.StreamOptions != nil && req.StreamOptions.IncludeUsage

	if req.Stream {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)

		writeSSEData(w, fl, map[string]any{
			"id":      id,
			"object":  "chat.completion.chunk",
			"created": created,
			"model":   model,
			"choices": []map[string]any{
				{"index": 0, "delta": map[string]any{"role": "assistant"}, "finish_reason": nil},
			},
		})

		if isToolCallTurn {
			writeSSEData(w, fl, map[string]any{
				"id":      id,
				"object":  "chat.completion.chunk",
				"created": created,
				"model":   model,
				"choices": []map[string]any{
					{
						"index": 0,
						"delta": map[string]any{
							"tool_calls": []map[string]any{
								{
									"index": 0,
									"id":    "call_test_1",
									"type":  "function",
									"function": map[string]any{
										"name":      "lookup_info",
										"arguments": `{"query":"test"}`,
									},
								},
							},
						},
						"finish_reason": nil,
					},
				},
			})
			writeSSEData(w, fl, map[string]any{
				"id":      id,
				"object":  "chat.completion.chunk",
				"created": created,
				"model":   model,
				"choices": []map[string]any{
					{"index": 0, "delta": map[string]any{}, "finish_reason": "tool_calls"},
				},
			})
		} else {
			for _, chunk := range splitChunks(replyText, 24) {
				writeSSEData(w, fl, map[string]any{
					"id":      id,
					"object":  "chat.completion.chunk",
					"created": created,
					"model":   model,
					"choices": []map[string]any{
						{"index": 0, "delta": map[string]any{"content": chunk}, "finish_reason": nil},
					},
				})
			}
			writeSSEData(w, fl, map[string]any{
				"id":      id,
				"object":  "chat.completion.chunk",
				"created": created,
				"model":   model,
				"choices": []map[string]any{
					{"index": 0, "delta": map[string]any{}, "finish_reason": "stop"},
				},
			})
		}
		if includeUsage {
			writeSSEData(w, fl, map[string]any{
				"id":      id,
				"object":  "chat.completion.chunk",
				"created": created,
				"model":   model,
				"choices": []any{},
				"usage":   buildChatUsage(promptTokens, compTokens, snap, true),
			})
		}
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if fl != nil {
			fl.Flush()
		}
		return
	}

	if isToolCallTurn {
		writeJSON(w, http.StatusOK, map[string]any{
			"id":      id,
			"object":  "chat.completion",
			"created": created,
			"model":   model,
			"choices": []map[string]any{
				{
					"index": 0,
					"message": map[string]any{
						"role":    "assistant",
						"content": nil,
						"tool_calls": []map[string]any{
							{
								"id":   "call_test_1",
								"type": "function",
								"function": map[string]any{
									"name":      "lookup_info",
									"arguments": `{"query":"test"}`,
								},
							},
						},
					},
					"finish_reason": "tool_calls",
				},
			},
			"usage": buildChatUsage(promptTokens, compTokens, snap, false),
		})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"id":      id,
		"object":  "chat.completion",
		"created": created,
		"model":   model,
		"choices": []map[string]any{
			{
				"index": 0,
				"message": map[string]any{
					"role":    "assistant",
					"content": replyText,
				},
				"finish_reason": "stop",
			},
		},
		"usage": buildChatUsage(promptTokens, compTokens, snap, false),
	})
}

type openAIEmbeddingsRequest struct {
	Model          string `json:"model"`
	Input          any    `json:"input"`
	EncodingFormat string `json:"encoding_format"`
}

func encodeEmbeddingBase64(vec []float32) string {
	buf := make([]byte, len(vec)*4)
	for i, v := range vec {
		binary.LittleEndian.PutUint32(buf[i*4:(i+1)*4], math.Float32bits(v))
	}
	return base64.StdEncoding.EncodeToString(buf)
}

func (s *Service) handleEmbeddings(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "method not allowed")
		return
	}
	cred, ok := s.bearerToken(r)
	if !ok {
		writeJSONError(w, http.StatusUnauthorized, "authentication_error", "invalid or missing API key")
		return
	}

	var req openAIEmbeddingsRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid JSON body")
		return
	}

	inputs, err := parseEmbeddingInputs(req.Input)
	if err != nil || len(inputs) == 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "input must be a non-empty string or array of strings")
		return
	}

	encodingFormat := strings.ToLower(strings.TrimSpace(req.EncodingFormat))
	if encodingFormat != "" && encodingFormat != "float" && encodingFormat != "base64" {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "encoding_format must be 'float' or 'base64'")
		return
	}

	model := req.Model
	if model == "" {
		model = "test-embedding-model"
	}

	if err := s.waitBarrier(r.Context()); err != nil {
		return
	}

	fault := s.nextEmbeddingFault(len(inputs))
	promptTokens := int64(len(inputs) * 4)
	isZeroLiability := fault == faultZeroLiability429 || fault == faultZeroLiability503
	if isZeroLiability {
		s.recordUsage(cred, model, 1, 0, 0, 0, 0, 0, 0, 0)
		applyFaultResponse(w, fault)
		return
	}
	s.recordUsage(cred, model, 1, promptTokens, 0, 0, 0, 0, 0, int64(len(inputs)))
	if fault != "" {
		applyFaultResponse(w, fault)
		return
	}

	data := make([]map[string]any, len(inputs))
	for i, text := range inputs {
		vec := deterministicEmbedding(text)
		var encoded any = vec
		if encodingFormat == "base64" {
			encoded = encodeEmbeddingBase64(vec)
		}
		data[i] = map[string]any{
			"object":    "embedding",
			"index":     i,
			"embedding": encoded,
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"object": "list",
		"model":  model,
		"data":   data,
		"usage":  map[string]int64{"prompt_tokens": promptTokens, "total_tokens": promptTokens},
	})
}

type anthropicRequest struct {
	Model    string          `json:"model"`
	Messages []openAIMessage `json:"messages"`
	Stream   bool            `json:"stream"`
}

func (s *Service) handleMessages(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "method not allowed")
		return
	}
	cred, ok := s.anthropicToken(r)
	if !ok {
		writeJSONError(w, http.StatusUnauthorized, "authentication_error", "invalid or missing API key")
		return
	}

	var req anthropicRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid JSON body")
		return
	}
	if len(req.Messages) == 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "messages must not be empty")
		return
	}
	model := req.Model
	if model == "" {
		model = defaultModel
	}

	hasToolResult := false
	lastToolContent := ""
	lastUserContent := ""
	for _, msg := range req.Messages {
		if found, txt := extractAnthropicToolResult(msg.Content); found {
			hasToolResult = true
			lastToolContent = txt
		}
		if msg.Role == "user" {
			if txt := extractTextContent(msg.Content); txt != "" {
				lastUserContent = txt
			}
		}
	}

	isToolUseTurn := s.scenario == "tool-call-then-answer" && !hasToolResult
	replyText := s.chooseText(hasToolResult, lastToolContent, lastUserContent)
	const promptTokens int64 = 10
	compTokens := int64(len(strings.Fields(replyText)))
	if isToolUseTurn {
		compTokens = 8
	}

	if err := s.waitBarrier(r.Context()); err != nil {
		return
	}

	fault, snap := s.nextChatFaultAndConfig()
	isZeroLiability := fault == faultZeroLiability429 || fault == faultZeroLiability503
	if isZeroLiability {
		s.recordUsage(cred, model, 1, 0, 0, 0, 0, 0, 0, 0)
		applyFaultResponse(w, fault)
		return
	}
	s.recordUsage(cred, model, 1, promptTokens, compTokens, snap.cachedTokens, snap.cacheWrite5mTokens, snap.cacheWrite1hTokens, snap.reasoningTokens, 0)
	if fault != "" {
		applyFaultResponse(w, fault)
		return
	}

	id := fmt.Sprintf("msg_test_%d", time.Now().Unix())

	if req.Stream {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)

		writeNamedSSE(w, fl, "message_start", map[string]any{
			"type": "message_start",
			"message": map[string]any{
				"id":      id,
				"type":    "message",
				"role":    "assistant",
				"model":   model,
				"content": []any{},
				"usage":   map[string]int{"input_tokens": 10, "output_tokens": 0},
			},
		})

		if isToolUseTurn {
			writeNamedSSE(w, fl, "content_block_start", map[string]any{
				"type":  "content_block_start",
				"index": 0,
				"content_block": map[string]any{
					"type":  "tool_use",
					"id":    "toolu_test_1",
					"name":  "lookup_info",
					"input": map[string]any{},
				},
			})
			writeNamedSSE(w, fl, "content_block_delta", map[string]any{
				"type":  "content_block_delta",
				"index": 0,
				"delta": map[string]any{
					"type":         "input_json_delta",
					"partial_json": `{"query":"test"}`,
				},
			})
			writeNamedSSE(w, fl, "content_block_stop", map[string]any{"type": "content_block_stop", "index": 0})
			writeNamedSSE(w, fl, "message_delta", map[string]any{
				"type":  "message_delta",
				"delta": map[string]any{"stop_reason": "tool_use", "stop_sequence": nil},
				"usage": map[string]int{"output_tokens": 8},
			})
		} else {
			writeNamedSSE(w, fl, "content_block_start", map[string]any{
				"type":          "content_block_start",
				"index":         0,
				"content_block": map[string]any{"type": "text", "text": ""},
			})
			for _, chunk := range splitChunks(replyText, 24) {
				writeNamedSSE(w, fl, "content_block_delta", map[string]any{
					"type":  "content_block_delta",
					"index": 0,
					"delta": map[string]any{"type": "text_delta", "text": chunk},
				})
			}
			writeNamedSSE(w, fl, "content_block_stop", map[string]any{"type": "content_block_stop", "index": 0})
			writeNamedSSE(w, fl, "message_delta", map[string]any{
				"type":  "message_delta",
				"delta": map[string]any{"stop_reason": "end_turn", "stop_sequence": nil},
				"usage": map[string]int{"output_tokens": len(strings.Fields(replyText))},
			})
		}

		writeNamedSSE(w, fl, "message_stop", map[string]any{"type": "message_stop"})
		return
	}

	if isToolUseTurn {
		writeJSON(w, http.StatusOK, map[string]any{
			"id":          id,
			"type":        "message",
			"role":        "assistant",
			"model":       model,
			"stop_reason": "tool_use",
			"content": []map[string]any{
				{
					"type":  "tool_use",
					"id":    "toolu_test_1",
					"name":  "lookup_info",
					"input": map[string]any{"query": "test"},
				},
			},
			"usage": map[string]int{"input_tokens": 10, "output_tokens": 8},
		})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"id":          id,
		"type":        "message",
		"role":        "assistant",
		"model":       model,
		"stop_reason": "end_turn",
		"content": []map[string]any{
			{"type": "text", "text": replyText},
		},
		"usage": map[string]int{"input_tokens": 10, "output_tokens": len(strings.Fields(replyText))},
	})
}

func (s *Service) chooseText(hasToolResult bool, lastToolContent, lastUserContent string) string {
	if s.responseText != "" {
		return s.responseText
	}
	switch s.scenario {
	case "commit-plan":
		return defaultCommit
	case "tool-call-then-answer":
		if hasToolResult {
			return fmt.Sprintf("Final answer based on tool result: %s", lastToolContent)
		}
		return "calling tool"
	default:
		if lastUserContent != "" {
			return fmt.Sprintf("echo: %s", lastUserContent)
		}
		return "echo: ok"
	}
}

func extractTextContent(content any) string {
	switch v := content.(type) {
	case string:
		return v
	case []any:
		var parts []string
		for _, item := range v {
			if m, ok := item.(map[string]any); ok {
				if t, ok := m["text"].(string); ok {
					parts = append(parts, t)
				}
			}
		}
		return strings.Join(parts, "")
	default:
		return ""
	}
}

func extractAnthropicToolResult(content any) (bool, string) {
	arr, ok := content.([]any)
	if !ok {
		return false, ""
	}
	for _, item := range arr {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if typ, _ := m["type"].(string); typ == "tool_result" {
			return true, extractTextContent(m["content"])
		}
	}
	return false, ""
}

func parseEmbeddingInputs(raw any) ([]string, error) {
	switch v := raw.(type) {
	case string:
		if v == "" {
			return nil, fmt.Errorf("empty input")
		}
		return []string{v}, nil
	case []any:
		if len(v) == 0 {
			return nil, fmt.Errorf("empty input")
		}
		out := make([]string, len(v))
		for i, item := range v {
			str, ok := item.(string)
			if !ok || str == "" {
				return nil, fmt.Errorf("invalid input element")
			}
			out[i] = str
		}
		return out, nil
	default:
		return nil, fmt.Errorf("unsupported input")
	}
}

func deterministicEmbedding(text string) []float32 {
	sum := sha256.Sum256([]byte(text))
	vec := make([]float32, 8)
	var normSq float64
	for i := range 8 {
		u := binary.BigEndian.Uint32(sum[i*4 : i*4+4])
		val := (float64(u) / float64(math.MaxUint32))*2.0 - 1.0
		vec[i] = float32(val)
		normSq += val * val
	}
	norm := math.Sqrt(normSq)
	if norm > 0 {
		for i := range 8 {
			vec[i] = float32(float64(vec[i]) / norm)
		}
	}
	return vec
}

func splitChunks(s string, size int) []string {
	if s == "" {
		return []string{""}
	}
	runes := []rune(s)
	out := make([]string, 0, (len(runes)+size-1)/size)
	for i := 0; i < len(runes); i += size {
		end := min(i+size, len(runes))
		out = append(out, string(runes[i:end]))
	}
	return out
}

func writeSSEData(w http.ResponseWriter, fl http.Flusher, payload any) {
	b, _ := json.Marshal(payload)
	_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
	if fl != nil {
		fl.Flush()
	}
}

func writeNamedSSE(w http.ResponseWriter, fl http.Flusher, event string, payload any) {
	b, _ := json.Marshal(payload)
	_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, b)
	if fl != nil {
		fl.Flush()
	}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, errType, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{
			"type":    errType,
			"message": message,
		},
	})
}

func getString(cfg map[string]any, key, fallback string) string {
	if cfg == nil {
		return fallback
	}
	if v, ok := cfg[key].(string); ok && v != "" {
		return v
	}
	return fallback
}

func isValidFaultMode(mode string) bool {
	switch mode {
	case faultZeroLiability429, faultZeroLiability503, faultAmbiguous500, faultPostWriteDrop:
		return true
	default:
		return false
	}
}

func buildChatUsage(promptTokens, completionTokens int64, cfg usageConfig, alwaysIncludeDetails bool) map[string]any {
	u := map[string]any{
		"prompt_tokens":     promptTokens,
		"completion_tokens": completionTokens,
		"total_tokens":      promptTokens + completionTokens,
	}
	if alwaysIncludeDetails || cfg.cachedTokens != 0 || cfg.cacheWrite5mTokens != 0 || cfg.cacheWrite1hTokens != 0 {
		u["prompt_tokens_details"] = map[string]int64{
			"cached_tokens":            cfg.cachedTokens,
			"cache_creation_5m_tokens": cfg.cacheWrite5mTokens,
			"cache_creation_1h_tokens": cfg.cacheWrite1hTokens,
		}
	}
	if alwaysIncludeDetails || cfg.reasoningTokens != 0 {
		u["completion_tokens_details"] = map[string]int64{
			"reasoning_tokens": cfg.reasoningTokens,
		}
	}
	if cfg.costUSD != "" {
		u["cost_usd"] = cfg.costUSD
	}
	return u
}

func applyFaultResponse(w http.ResponseWriter, mode string) {
	switch mode {
	case faultZeroLiability429:
		w.Header().Set("Retry-After", "1")
		writeJSONError(w, http.StatusTooManyRequests, "rate_limit_error", "injected zero_liability_429")
	case faultZeroLiability503:
		w.Header().Set("Retry-After", "1")
		writeJSONError(w, http.StatusServiceUnavailable, "service_unavailable_error", "injected zero_liability_503")
	case faultAmbiguous500:
		writeJSONError(w, http.StatusInternalServerError, "server_error", "injected ambiguous_500")
	case faultPostWriteDrop:
		if hj, ok := w.(http.Hijacker); ok {
			conn, _, err := hj.Hijack()
			if err == nil {
				_ = conn.Close()
				return
			}
		}
		panic(http.ErrAbortHandler)
	}
}

func (s *Service) nextChatFaultAndConfig() (string, usageConfig) {
	s.mu.Lock()
	defer s.mu.Unlock()

	seq := s.chatSeq
	s.chatSeq++
	fault := s.cfg.chatFaults[seq]
	if fault != "" {
		delete(s.cfg.chatFaults, seq)
	}
	snap := usageConfig{
		costUSD:            s.cfg.costUSD,
		cachedTokens:       s.cfg.cachedTokens,
		cacheWrite5mTokens: s.cfg.cacheWrite5mTokens,
		cacheWrite1hTokens: s.cfg.cacheWrite1hTokens,
		reasoningTokens:    s.cfg.reasoningTokens,
	}
	return fault, snap
}

func (s *Service) nextEmbeddingFault(chunkCount int) string {
	s.mu.Lock()
	defer s.mu.Unlock()

	seq := s.embeddingSeq
	s.embeddingSeq++
	chunkStart := s.embeddingChunkCursor
	s.embeddingChunkCursor += chunkCount

	if fault, ok := s.cfg.embeddingChunkFaults[seq]; ok {
		delete(s.cfg.embeddingChunkFaults, seq)
		return fault
	}
	for idx := chunkStart; idx < chunkStart+chunkCount; idx++ {
		if fault, ok := s.cfg.embeddingChunkFaults[idx]; ok {
			delete(s.cfg.embeddingChunkFaults, idx)
			return fault
		}
	}
	return ""
}

func (s *Service) recordUsage(cred, model string, requests, prompt, completion, cached, write5m, write1h, reasoning, chunks int64) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.totals.add(requests, prompt, completion, cached, write5m, write1h, reasoning, chunks)

	ct := s.byCredential[cred]
	ct.add(requests, prompt, completion, cached, write5m, write1h, reasoning, chunks)
	s.byCredential[cred] = ct

	mt := s.byModel[model]
	mt.add(requests, prompt, completion, cached, write5m, write1h, reasoning, chunks)
	s.byModel[model] = mt

	perModel, ok := s.byCredentialModel[cred]
	if !ok {
		perModel = make(map[string]TokenTotals)
		s.byCredentialModel[cred] = perModel
	}
	cmt := perModel[model]
	cmt.add(requests, prompt, completion, cached, write5m, write1h, reasoning, chunks)
	perModel[model] = cmt
}

func (s *Service) waitBarrier(ctx context.Context) error {
	s.mu.Lock()
	b := s.barrier
	if b == nil || !b.active || b.released || b.held >= b.count {
		s.mu.Unlock()
		return nil
	}
	b.held++
	b.waiting++
	ch := b.releaseCh
	s.mu.Unlock()

	var err error
	select {
	case <-ch:
	case <-ctx.Done():
		err = ctx.Err()
	}

	s.mu.Lock()
	b.waiting--
	s.mu.Unlock()
	return err
}

func (s *Service) releaseBarrierLocked() (released bool, waiting int) {
	b := s.barrier
	if b == nil || !b.active || b.released {
		return false, 0
	}
	waiting = b.waiting
	b.released = true
	b.active = false
	close(b.releaseCh)
	return true, waiting
}

func (s *Service) handleControlStats(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "method not allowed")
		return
	}
	s.mu.Lock()
	byCred := make(map[string]TokenTotals, len(s.byCredential))
	maps.Copy(byCred, s.byCredential)
	byModel := make(map[string]TokenTotals, len(s.byModel))
	maps.Copy(byModel, s.byModel)
	byCredModel := make(map[string]map[string]TokenTotals, len(s.byCredentialModel))
	for c, mm := range s.byCredentialModel {
		cp := make(map[string]TokenTotals, len(mm))
		maps.Copy(cp, mm)
		byCredModel[c] = cp
	}
	snap := StatsSnapshot{
		TokenTotals:       s.totals,
		ByCredential:      byCred,
		ByModel:           byModel,
		ByCredentialModel: byCredModel,
	}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, snap)
}

func (s *Service) handleControlReset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "method not allowed")
		return
	}
	s.mu.Lock()
	s.releaseBarrierLocked()
	s.barrier = nil
	s.totals = TokenTotals{}
	s.byCredential = make(map[string]TokenTotals)
	s.byModel = make(map[string]TokenTotals)
	s.byCredentialModel = make(map[string]map[string]TokenTotals)
	s.chatSeq = 0
	s.embeddingSeq = 0
	s.embeddingChunkCursor = 0
	s.cfg = usageConfig{
		embeddingChunkFaults: make(map[int]string),
		chatFaults:           make(map[int]string),
	}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]bool{"reset": true})
}

func (s *Service) handleControlBarrier(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		s.mu.Lock()
		resp := map[string]any{
			"active":   false,
			"count":    0,
			"waiting":  0,
			"released": false,
		}
		if s.barrier != nil {
			resp["active"] = s.barrier.active
			resp["count"] = s.barrier.count
			resp["waiting"] = s.barrier.waiting
			resp["released"] = s.barrier.released
		}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, resp)

	case http.MethodPost:
		var body struct {
			Count int `json:"count"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid JSON body")
			return
		}
		if body.Count <= 0 {
			writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "count must be > 0")
			return
		}
		s.mu.Lock()
		s.releaseBarrierLocked()
		s.barrier = &barrierState{
			active:    true,
			count:     body.Count,
			releaseCh: make(chan struct{}),
		}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{
			"active":   true,
			"count":    body.Count,
			"waiting":  0,
			"released": false,
		})

	default:
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "method not allowed")
	}
}

func (s *Service) handleControlBarrierRelease(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "method not allowed")
		return
	}
	s.mu.Lock()
	released, waiting := s.releaseBarrierLocked()
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"released": released,
		"waiting":  waiting,
	})
}

type controlConfigRequest struct {
	CostUSD              *string        `json:"costUsd"`
	CachedTokens         *int64         `json:"cachedTokens"`
	CacheWrite5mTokens   *int64         `json:"cacheWrite5mTokens"`
	CacheWrite1hTokens   *int64         `json:"cacheWrite1hTokens"`
	ReasoningTokens      *int64         `json:"reasoningTokens"`
	EmbeddingChunkFaults map[int]string `json:"embeddingChunkFaults"`
	ChatFaults           map[int]string `json:"chatFaults"`
}

func validateFaultMap(name string, m map[int]string) error {
	for idx, mode := range m {
		if idx < 0 {
			return fmt.Errorf("%s index must be >= 0, got %d", name, idx)
		}
		if !isValidFaultMode(mode) {
			return fmt.Errorf("invalid %s mode %q", name, mode)
		}
	}
	return nil
}

func (s *Service) handleControlConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "method not allowed")
		return
	}
	var req controlConfigRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid JSON body")
		return
	}
	if req.EmbeddingChunkFaults != nil {
		if err := validateFaultMap("embeddingChunkFaults", req.EmbeddingChunkFaults); err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid_request_error", err.Error())
			return
		}
	}
	if req.ChatFaults != nil {
		if err := validateFaultMap("chatFaults", req.ChatFaults); err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid_request_error", err.Error())
			return
		}
	}
	if req.CachedTokens != nil && *req.CachedTokens < 0 ||
		req.CacheWrite5mTokens != nil && *req.CacheWrite5mTokens < 0 ||
		req.CacheWrite1hTokens != nil && *req.CacheWrite1hTokens < 0 ||
		req.ReasoningTokens != nil && *req.ReasoningTokens < 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", errors.New("token overrides must be >= 0").Error())
		return
	}

	s.mu.Lock()
	if req.CostUSD != nil {
		s.cfg.costUSD = *req.CostUSD
	}
	if req.CachedTokens != nil {
		s.cfg.cachedTokens = *req.CachedTokens
	}
	if req.CacheWrite5mTokens != nil {
		s.cfg.cacheWrite5mTokens = *req.CacheWrite5mTokens
	}
	if req.CacheWrite1hTokens != nil {
		s.cfg.cacheWrite1hTokens = *req.CacheWrite1hTokens
	}
	if req.ReasoningTokens != nil {
		s.cfg.reasoningTokens = *req.ReasoningTokens
	}
	if req.EmbeddingChunkFaults != nil {
		cp := make(map[int]string, len(req.EmbeddingChunkFaults))
		maps.Copy(cp, req.EmbeddingChunkFaults)
		s.cfg.embeddingChunkFaults = cp
		s.embeddingSeq = 0
		s.embeddingChunkCursor = 0
	}
	if req.ChatFaults != nil {
		cp := make(map[int]string, len(req.ChatFaults))
		maps.Copy(cp, req.ChatFaults)
		s.cfg.chatFaults = cp
		s.chatSeq = 0
	}
	embFaults := make(map[int]string, len(s.cfg.embeddingChunkFaults))
	maps.Copy(embFaults, s.cfg.embeddingChunkFaults)
	chatFaults := make(map[int]string, len(s.cfg.chatFaults))
	maps.Copy(chatFaults, s.cfg.chatFaults)
	resp := map[string]any{
		"costUsd":              s.cfg.costUSD,
		"cachedTokens":         s.cfg.cachedTokens,
		"cacheWrite5mTokens":   s.cfg.cacheWrite5mTokens,
		"cacheWrite1hTokens":   s.cfg.cacheWrite1hTokens,
		"reasoningTokens":      s.cfg.reasoningTokens,
		"embeddingChunkFaults": embFaults,
		"chatFaults":           chatFaults,
	}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, resp)
}
