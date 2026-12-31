package llm

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/kb-labs/kb-testservices/pool"
)

const (
	defaultAPIKey   = "test-llm-key"
	defaultScenario = "default"
	defaultModel    = "test-model"
	defaultCommit   = `{"summary":"chore: update test fixture","commits":[{"message":"chore: update test fixture","files":["README.md"]}]}`
)

// Service implements OpenAI- and Anthropic/VibeProxy-compatible LLM endpoints.
type Service struct {
	apiKey       string
	scenario     string
	responseText string
	mux          *http.ServeMux
}

// New constructs an LLM protocol service from config.
func New(cfg map[string]any) (pool.Service, error) {
	apiKey := getString(cfg, "apiKey", defaultAPIKey)
	scenario := getString(cfg, "scenario", defaultScenario)
	responseText := getString(cfg, "responseText", "")

	s := &Service{
		apiKey:       apiKey,
		scenario:     scenario,
		responseText: responseText,
		mux:          http.NewServeMux(),
	}
	s.mux.HandleFunc("/v1/chat/completions", s.handleChatCompletions)
	s.mux.HandleFunc("/v1/embeddings", s.handleEmbeddings)
	s.mux.HandleFunc("/v1/messages", s.handleMessages)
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

func (s *Service) checkBearer(r *http.Request) bool {
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "Bearer ") {
		return false
	}
	tok := strings.TrimPrefix(auth, "Bearer ")
	return subtle.ConstantTimeCompare([]byte(tok), []byte(s.apiKey)) == 1
}

func (s *Service) checkAnthropicAuth(r *http.Request) bool {
	if key := r.Header.Get("x-api-key"); key != "" {
		return subtle.ConstantTimeCompare([]byte(key), []byte(s.apiKey)) == 1
	}
	return s.checkBearer(r)
}

type openAIMessage struct {
	Role    string `json:"role"`
	Content any    `json:"content"`
}

type openAIChatRequest struct {
	Model    string          `json:"model"`
	Messages []openAIMessage `json:"messages"`
	Stream   bool            `json:"stream"`
}

func (s *Service) handleChatCompletions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "method not allowed")
		return
	}
	if !s.checkBearer(r) {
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
	created := time.Now().Unix()
	id := fmt.Sprintf("chatcmpl-test-%d", created)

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
			"usage": map[string]int{"prompt_tokens": 10, "completion_tokens": 8, "total_tokens": 18},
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
		"usage": map[string]int{"prompt_tokens": 10, "completion_tokens": len(strings.Fields(replyText)), "total_tokens": 10 + len(strings.Fields(replyText))},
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
	if !s.checkBearer(r) {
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
		"usage":  map[string]int{"prompt_tokens": len(inputs) * 4, "total_tokens": len(inputs) * 4},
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
	if !s.checkAnthropicAuth(r) {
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
