package host

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"math"
	"net"
	"net/http"
	"strings"
	"time"
)

// DefaultLLMFixtureModel is the deterministic model identifier advertised by
// the loopback OpenAI-compatible fixture server.
const DefaultLLMFixtureModel = "journey-fixture-model"

// LLMFixture is an in-process loopback OpenAI-compatible HTTP server used by
// isolated Journey runs that require LLM or embedding endpoints without external
// API credentials.
type LLMFixture struct {
	URL    string
	Model  string
	server *http.Server
	ln     net.Listener
}

// StartLLMFixture binds a loopback HTTP listener serving /v1/models,
// /v1/chat/completions (JSON and SSE stream), and /v1/embeddings.
func StartLLMFixture(_ context.Context) (*LLMFixture, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen loopback llm fixture: %w", err)
	}
	fx := &LLMFixture{
		URL:   fmt.Sprintf("http://%s", ln.Addr().String()),
		Model: DefaultLLMFixtureModel,
		ln:    ln,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/models", fx.handleModels)
	mux.HandleFunc("/models", fx.handleModels)
	mux.HandleFunc("/v1/chat/completions", fx.handleChatCompletions)
	mux.HandleFunc("/chat/completions", fx.handleChatCompletions)
	mux.HandleFunc("/v1/embeddings", fx.handleEmbeddings)
	mux.HandleFunc("/embeddings", fx.handleEmbeddings)
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "model": fx.Model})
	})

	fx.server = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		_ = fx.server.Serve(ln)
	}()
	return fx, nil
}

// Close shuts down the loopback LLM fixture server.
func (f *LLMFixture) Close() error {
	if f == nil || f.server == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err := f.server.Shutdown(ctx)
	if err != nil {
		_ = f.ln.Close()
	}
	return err
}

func (f *LLMFixture) handleModels(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"object": "list",
		"data": []map[string]any{
			{
				"id":       f.Model,
				"object":   "model",
				"created":  1700000000,
				"owned_by": "kb-journey-fixture",
			},
		},
	})
}

func (f *LLMFixture) handleChatCompletions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": map[string]any{"message": "method not allowed"}})
		return
	}
	var req struct {
		Model    string `json:"model"`
		Stream   bool   `json:"stream"`
		Tools    []struct {
			Type     string `json:"type"`
			Function struct {
				Name       string         `json:"name"`
				Parameters map[string]any `json:"parameters"`
			} `json:"function"`
		} `json:"tools"`
		Messages []struct {
			Role    string `json:"role"`
			Content any    `json:"content"`
		} `json:"messages"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = f.Model
	}
	hasToolResult := false
	forbidTools := false
	for _, m := range req.Messages {
		if m.Role == "tool" {
			hasToolResult = true
		}
		if m.Role == "user" {
			if s, ok := m.Content.(string); ok && strings.Contains(strings.ToLower(s), "do not use tools") {
				forbidTools = true
			}
		}
	}
	emitToolCall := !forbidTools && len(req.Tools) > 0 && !hasToolResult && strings.TrimSpace(req.Tools[0].Function.Name) != ""
	created := time.Now().UTC().Unix()
	id := fmt.Sprintf("chatcmpl-journey-%d", created)

	if emitToolCall {
		toolName := strings.TrimSpace(req.Tools[0].Function.Name)
		toolArgs := synthesizeToolArgs(req.Tools[0].Function.Parameters)
		callID := fmt.Sprintf("call_journey_%d", created)
		if req.Stream {
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)
			chunk := map[string]any{
				"id":      id,
				"object":  "chat.completion.chunk",
				"created": created,
				"model":   model,
				"choices": []map[string]any{
					{
						"index": 0,
						"delta": map[string]any{
							"role": "assistant",
							"tool_calls": []map[string]any{
								{
									"index": 0,
									"id":    callID,
									"type":  "function",
									"function": map[string]any{
										"name":      toolName,
										"arguments": toolArgs,
									},
								},
							},
						},
						"finish_reason": nil,
					},
				},
			}
			if b, err := json.Marshal(chunk); err == nil {
				_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
			}
			doneChunk := map[string]any{
				"id":      id,
				"object":  "chat.completion.chunk",
				"created": created,
				"model":   model,
				"choices": []map[string]any{
					{
						"index":         0,
						"delta":         map[string]any{},
						"finish_reason": "tool_calls",
					},
				},
			}
			if b, err := json.Marshal(doneChunk); err == nil {
				_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
			}
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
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
						"content": nil,
						"tool_calls": []map[string]any{
							{
								"id":   callID,
								"type": "function",
								"function": map[string]any{
									"name":      toolName,
									"arguments": toolArgs,
								},
							},
						},
					},
					"finish_reason": "tool_calls",
				},
			},
			"usage": map[string]any{
				"prompt_tokens":     20,
				"completion_tokens": 12,
				"total_tokens":      32,
			},
		})
		return
	}

	reply := synthesizeFixtureReply(req.Messages)

	if req.Stream {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		chunk := map[string]any{
			"id":      id,
			"object":  "chat.completion.chunk",
			"created": created,
			"model":   model,
			"choices": []map[string]any{
				{
					"index":         0,
					"delta":         map[string]any{"role": "assistant", "content": reply},
					"finish_reason": nil,
				},
			},
		}
		if b, err := json.Marshal(chunk); err == nil {
			_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
		}
		doneChunk := map[string]any{
			"id":      id,
			"object":  "chat.completion.chunk",
			"created": created,
			"model":   model,
			"choices": []map[string]any{
				{
					"index":         0,
					"delta":         map[string]any{},
					"finish_reason": "stop",
				},
			},
		}
		if b, err := json.Marshal(doneChunk); err == nil {
			_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
		}
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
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
					"content": reply,
				},
				"finish_reason": "stop",
			},
		},
		"usage": map[string]any{
			"prompt_tokens":     16,
			"completion_tokens": 24,
			"total_tokens":      40,
		},
	})
}

func (f *LLMFixture) handleEmbeddings(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": map[string]any{"message": "method not allowed"}})
		return
	}
	var req struct {
		Model          string `json:"model"`
		Input          any    `json:"input"`
		EncodingFormat string `json:"encoding_format"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = f.Model
	}
	inputs := normalizeEmbeddingInputs(req.Input)
	useBase64 := strings.EqualFold(strings.TrimSpace(req.EncodingFormat), "base64")
	data := make([]map[string]any, 0, len(inputs))
	for i, text := range inputs {
		vec := deterministicEmbedding(text, 32)
		var emb any = vec
		if useBase64 {
			buf := make([]byte, len(vec)*4)
			for j, v := range vec {
				binary.LittleEndian.PutUint32(buf[j*4:(j+1)*4], math.Float32bits(float32(v)))
			}
			emb = base64.StdEncoding.EncodeToString(buf)
		}
		data = append(data, map[string]any{
			"object":    "embedding",
			"index":     i,
			"embedding": emb,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"object": "list",
		"model":  model,
		"data":   data,
		"usage": map[string]any{
			"prompt_tokens": len(inputs) * 4,
			"total_tokens":  len(inputs) * 4,
		},
	})
}

func synthesizeToolArgs(params map[string]any) string {
	args := map[string]any{}
	props, _ := params["properties"].(map[string]any)
	required, _ := params["required"].([]any)
	for _, item := range required {
		key, ok := item.(string)
		if !ok || key == "" {
			continue
		}
		prop, _ := props[key].(map[string]any)
		switch prop["type"] {
		case "number", "integer":
			args[key] = 1
		case "boolean":
			args[key] = true
		case "array":
			args[key] = []any{}
		case "object":
			args[key] = map[string]any{}
		default:
			args[key] = "."
		}
	}
	encoded, err := json.Marshal(args)
	if err != nil {
		return "{}"
	}
	return string(encoded)
}

func synthesizeFixtureReply(messages []struct {
	Role    string `json:"role"`
	Content any    `json:"content"`
}) string {
	var joined strings.Builder
	var toolSummary string
	for _, m := range messages {
		if s, ok := m.Content.(string); ok {
			if m.Role == "tool" && toolSummary == "" && strings.TrimSpace(s) != "" {
				toolSummary = strings.TrimSpace(s)
				if len(toolSummary) > 120 {
					toolSummary = toolSummary[:120]
				}
			}
			joined.WriteString(s)
			joined.WriteByte('\n')
		}
	}
	if toolSummary != "" {
		return "Completed tool inspection: " + toolSummary
	}
	lower := strings.ToLower(joined.String())
	if strings.Contains(lower, "50") && strings.Contains(lower, "numbered") && strings.Contains(lower, "line") {
		var sb strings.Builder
		for i := 1; i <= 50; i++ {
			if i > 1 {
				sb.WriteByte('\n')
			}
			fmt.Fprintf(&sb, "%d. Fixture numbered line %d for streaming verification.", i, i)
		}
		return sb.String()
	}
	if strings.Contains(lower, "heading") && strings.Contains(lower, "150") && strings.Contains(lower, "word") {
		const seed = "deterministic loopback fixture output provides consistent markdown formatting for live studio rendering verification across desktop and narrow viewports without external network latency"
		seedWords := strings.Fields(seed)
		words := make([]string, 0, 150)
		for len(words) < 150 {
			for _, w := range seedWords {
				if len(words) == 150 {
					break
				}
				words = append(words, w)
			}
		}
		return "# Deterministic Fixture Summary\n\n" + strings.Join(words, " ") + "."
	}
	if strings.Contains(lower, "journey marker") {
		return "OPENAI_MOCK_RESPONSE: deterministic loopback completion for journey marker."
	}
	if strings.Contains(lower, "src/plugins.ts") || strings.Contains(lower, "plugin") {
		return "The plugin system loads plugins declared in src/plugins.ts and exposes their commands and routes through the platform runtime."
	}
	if strings.Contains(lower, "src/auth.ts") || strings.Contains(lower, "auth") {
		return "Authentication is implemented in src/auth.ts with scoped session and bearer token verification."
	}
	return "Fixture LLM response from kb-journey loopback provider."
}

func normalizeEmbeddingInputs(raw any) []string {
	switch v := raw.(type) {
	case string:
		return []string{v}
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			out = append(out, fmt.Sprint(item))
		}
		if len(out) > 0 {
			return out
		}
	}
	return []string{""}
}

func deterministicEmbedding(text string, dims int) []float64 {
	vec := make([]float64, dims)
	tokens := strings.Fields(strings.ToLower(text))
	if len(tokens) == 0 {
		vec[0] = 1
		return vec
	}
	var sumSq float64
	for _, tok := range tokens {
		h := fnv.New64a()
		_, _ = h.Write([]byte(tok))
		idx := int(h.Sum64() % uint64(dims))
		vec[idx] += 1
	}
	for _, x := range vec {
		sumSq += x * x
	}
	norm := math.Sqrt(sumSq)
	if norm == 0 {
		vec[0] = 1
		return vec
	}
	for i := range vec {
		vec[i] = vec[i] / norm
	}
	return vec
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
