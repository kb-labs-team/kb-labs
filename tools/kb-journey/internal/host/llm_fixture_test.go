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

func TestLLMFixtureRespectsDoNotUseToolsAndFormatsStructuredPrompts(t *testing.T) {
	fx, err := StartLLMFixture(context.Background())
	if err != nil {
		t.Fatalf("StartLLMFixture: %v", err)
	}
	defer func() { _ = fx.Close() }()

	// "do not use tools" suppresses tool calls even when tools are declared.
	noToolPayload := `{
		"tools": [{"type":"function","function":{"name":"read_file","parameters":{"type":"object"}}}],
		"messages": [{"role":"user","content":"Reply with a Markdown heading and a 150-word paragraph. Do not use tools."}]
	}`
	resp, err := http.Post(fx.URL+"/v1/chat/completions", "application/json", bytes.NewBufferString(noToolPayload))
	if err != nil {
		t.Fatalf("POST no-tool chat: %v", err)
	}
	defer resp.Body.Close()
	var doc struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content   string `json:"content"`
				ToolCalls []any  `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		t.Fatalf("decode no-tool response: %v", err)
	}
	if len(doc.Choices) != 1 {
		t.Fatalf("expected 1 choice, got %d", len(doc.Choices))
	}
	if len(doc.Choices[0].Message.ToolCalls) != 0 || doc.Choices[0].FinishReason != "stop" {
		t.Fatalf("expected tool calls suppressed when prompt forbids tools, got %+v", doc.Choices[0])
	}
	content := doc.Choices[0].Message.Content
	if !strings.HasPrefix(content, "# ") {
		t.Fatalf("expected Markdown heading prefix, got %q", content)
	}
	_, para, ok := strings.Cut(content, "\n\n")
	if !ok {
		t.Fatalf("expected heading followed by paragraph, got %q", content)
	}
	if wc := len(strings.Fields(para)); wc != 150 {
		t.Fatalf("expected 150-word paragraph, got %d words", wc)
	}

	// 50 numbered lines format (@S-364.28).
	linesPayload := `{
		"tools": [{"type":"function","function":{"name":"shell","parameters":{"type":"object"}}}],
		"messages": [{"role":"user","content":"Output 50 short numbered lines. Do not use tools."}]
	}`
	linesResp, err := http.Post(fx.URL+"/v1/chat/completions", "application/json", bytes.NewBufferString(linesPayload))
	if err != nil {
		t.Fatalf("POST 50-line chat: %v", err)
	}
	defer linesResp.Body.Close()
	var linesDoc struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.NewDecoder(linesResp.Body).Decode(&linesDoc); err != nil {
		t.Fatalf("decode 50-line response: %v", err)
	}
	if linesDoc.Choices[0].FinishReason != "stop" {
		t.Fatalf("expected stop finish_reason, got %q", linesDoc.Choices[0].FinishReason)
	}
	lines := strings.Split(strings.TrimSpace(linesDoc.Choices[0].Message.Content), "\n")
	if len(lines) != 50 {
		t.Fatalf("expected 50 numbered lines, got %d", len(lines))
	}
	if !strings.HasPrefix(lines[0], "1. ") || !strings.HasPrefix(lines[49], "50. ") {
		t.Fatalf("unexpected numbered line bounds: first=%q last=%q", lines[0], lines[49])
	}
}

func TestLLMFixtureMatchesAgentJourneyToolsAndParagraphPrompts(t *testing.T) {
	fx, err := StartLLMFixture(context.Background())
	if err != nil {
		t.Fatalf("StartLLMFixture: %v", err)
	}
	defer func() { _ = fx.Close() }()

	tools := `[{"type":"function","function":{"name":"Skill","parameters":{"type":"object"}}},{"type":"function","function":{"name":"fs_read","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}},{"type":"function","function":{"name":"grep_search","parameters":{"type":"object","properties":{"pattern":{"type":"string"}},"required":["pattern"]}}},{"type":"function","function":{"name":"shell_exec","parameters":{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}}}]`

	type toolCallResp struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content   string `json:"content"`
				ToolCalls []struct {
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}

	post := func(payload string) toolCallResp {
		t.Helper()
		resp, err := http.Post(fx.URL+"/v1/chat/completions", "application/json", bytes.NewBufferString(payload))
		if err != nil {
			t.Fatalf("POST chat: %v", err)
		}
		defer resp.Body.Close()
		var out toolCallResp
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatalf("decode chat: %v", err)
		}
		return out
	}

	// Cat story skips tools completely.
	cat := post(`{"tools":` + tools + `,"messages":[{"role":"user","content":"Tell me a short story about a cat."}]}`)
	if len(cat.Choices[0].Message.ToolCalls) != 0 || !strings.Contains(strings.ToLower(cat.Choices[0].Message.Content), "cat") {
		t.Fatalf("unexpected cat story response: %+v", cat)
	}

	// Multi-turn follow-up requesting package.json calls fs_read instead of Skill or suppressing tools due to earlier cat message.
	pkg := post(`{"tools":` + tools + `,"messages":[{"role":"user","content":"Tell me a short story about a cat."},{"role":"assistant","content":"A cat slept."},{"role":"user","content":"Read package.json and tell me its name, citing the file you read."}]}`)
	if len(pkg.Choices[0].Message.ToolCalls) != 1 || pkg.Choices[0].Message.ToolCalls[0].Function.Name != "fs_read" || !strings.Contains(pkg.Choices[0].Message.ToolCalls[0].Function.Arguments, "package.json") {
		t.Fatalf("unexpected package.json tool call: %+v", pkg)
	}

	// README.md selects fs_read, and post-tool turn returns 10 blank-line-separated paragraphs.
	readme := post(`{"tools":` + tools + `,"messages":[{"role":"user","content":"Read README.md and write ten detailed paragraphs about this project."}]}`)
	if len(readme.Choices[0].Message.ToolCalls) != 1 || readme.Choices[0].Message.ToolCalls[0].Function.Name != "fs_read" || !strings.Contains(readme.Choices[0].Message.ToolCalls[0].Function.Arguments, "README.md") {
		t.Fatalf("unexpected README.md tool call: %+v", readme)
	}
	ten := post(`{"tools":` + tools + `,"messages":[{"role":"user","content":"Read README.md and write ten detailed paragraphs about this project."},{"role":"tool","content":"# Demo"}]}`)
	if paras := strings.Split(strings.TrimSpace(ten.Choices[0].Message.Content), "\n\n"); len(paras) != 10 {
		t.Fatalf("expected 10 paragraphs, got %d", len(paras))
	}

	// Parallel grep_search emits 2 parallel calls with export and function.
	grep := post(`{"tools":` + tools + `,"messages":[{"role":"user","content":"Run exactly two grep_search calls in parallel, one for each pattern: search for \"export\" and search for \"function\". Use no other tools."}]}`)
	if len(grep.Choices[0].Message.ToolCalls) != 2 ||
		grep.Choices[0].Message.ToolCalls[0].Function.Name != "grep_search" ||
		!strings.Contains(grep.Choices[0].Message.ToolCalls[0].Function.Arguments, "export") ||
		grep.Choices[0].Message.ToolCalls[1].Function.Name != "grep_search" ||
		!strings.Contains(grep.Choices[0].Message.ToolCalls[1].Function.Arguments, "function") {
		t.Fatalf("unexpected parallel grep_search calls: %+v", grep)
	}

	// shell_exec prompt selects shell_exec with echo ready.
	shell := post(`{"tools":` + tools + `,"messages":[{"role":"user","content":"Request shell_exec for \"echo ready\" exactly once. Wait for approval."}]}`)
	if len(shell.Choices[0].Message.ToolCalls) != 1 || shell.Choices[0].Message.ToolCalls[0].Function.Name != "shell_exec" || !strings.Contains(shell.Choices[0].Message.ToolCalls[0].Function.Arguments, "echo ready") {
		t.Fatalf("unexpected shell_exec tool call: %+v", shell)
	}

	// 40 detailed paragraphs returns 40 blank-line-separated paragraphs with 0 tool calls.
	forty := post(`{"tools":` + tools + `,"messages":[{"role":"user","content":"Write 40 detailed paragraphs about software testing, separated by blank lines. Do not use tools."}]}`)
	if len(forty.Choices[0].Message.ToolCalls) != 0 {
		t.Fatalf("expected no tool calls for 40 paragraphs, got %+v", forty)
	}
	if paras := strings.Split(strings.TrimSpace(forty.Choices[0].Message.Content), "\n\n"); len(paras) != 40 {
		t.Fatalf("expected 40 paragraphs, got %d", len(paras))
	}

	// Streaming emits multiple SSE content chunks.
	streamResp, err := http.Post(fx.URL+"/v1/chat/completions", "application/json",
		bytes.NewBufferString(`{"stream":true,"messages":[{"role":"user","content":"Write 40 detailed paragraphs about software testing, separated by blank lines. Do not use tools."}]}`))
	if err != nil {
		t.Fatalf("POST paced stream: %v", err)
	}
	defer streamResp.Body.Close()
	streamBody, _ := io.ReadAll(streamResp.Body)
	chunkCount := strings.Count(string(streamBody), `"chat.completion.chunk"`)
	if chunkCount < 10 {
		t.Fatalf("expected paced streaming with multiple chunks, got %d chunks", chunkCount)
	}
}
