package activity

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

type mockTransition struct {
	Sequence int            `json:"sequence"`
	RecordID string         `json:"recordId"`
	Type     string         `json:"type"`
	Data     map[string]any `json:"data"`
}

type mockActivityDB struct {
	Seq         int                       `json:"seq"`
	EventSeq    int                       `json:"eventSeq"`
	Records     map[string]map[string]any `json:"records"`
	ByKey       map[string]map[string]any `json:"byKey"`
	Transitions []mockTransition          `json:"transitions"`
	Cursors     map[string]mockCursor     `json:"cursors"`
}

type mockCursor struct {
	Boundary     int    `json:"boundary"`
	View         string `json:"view"`
	FilterStatus string `json:"filterStatus,omitempty"`
}

func loadMockDB(path string) mockActivityDB {
	raw, err := os.ReadFile(path)
	if err != nil {
		return mockActivityDB{
			Records: map[string]map[string]any{},
			ByKey:   map[string]map[string]any{},
			Cursors: map[string]mockCursor{},
		}
	}
	var db mockActivityDB
	_ = json.Unmarshal(raw, &db)
	if db.Records == nil {
		db.Records = map[string]map[string]any{}
	}
	if db.ByKey == nil {
		db.ByKey = map[string]map[string]any{}
	}
	if db.Cursors == nil {
		db.Cursors = map[string]mockCursor{}
	}
	return db
}

func filterMockSnapshot(db mockActivityDB, view, filterStatus string) []map[string]any {
	out := make([]map[string]any, 0)
	for _, rec := range db.Records {
		rt, _ := rec["recordType"].(string)
		st, _ := rec["status"].(string)
		switch view {
		case "live":
			if rt != "activity" {
				continue
			}
		case "inbox":
			if rt != "interaction" || st != "open" {
				continue
			}
		case "history":
			if rt != "activity" && rt != "event" {
				continue
			}
		}
		if filterStatus != "" && st != filterStatus {
			continue
		}
		out = append(out, rec)
	}
	return out
}

func computeMockChanges(db mockActivityDB, cursor string, pageSize int) (map[string]any, error) {
	cur, ok := db.Cursors[cursor]
	if !ok {
		return nil, fmt.Errorf("unknown cursor %q", cursor)
	}
	if pageSize <= 0 {
		pageSize = 20
	}
	var matched []mockTransition
	for _, tr := range db.Transitions {
		if tr.Sequence <= cur.Boundary {
			continue
		}
		data := tr.Data
		if cur.FilterStatus != "" {
			st, _ := data["status"].(string)
			if st != cur.FilterStatus {
				data = map[string]any{"id": tr.RecordID, "removed": true}
			}
		}
		matched = append(matched, mockTransition{
			Sequence: tr.Sequence,
			RecordID: tr.RecordID,
			Type:     tr.Type,
			Data:     data,
		})
	}
	more := len(matched) > pageSize
	page := matched
	nextBoundary := db.EventSeq
	if more {
		page = matched[:pageSize]
		nextBoundary = page[len(page)-1].Sequence
	}
	nextCursor := fmt.Sprintf("cur-%d-%s", nextBoundary, cur.FilterStatus)
	db.Cursors[nextCursor] = mockCursor{
		Boundary:     nextBoundary,
		View:         cur.View,
		FilterStatus: cur.FilterStatus,
	}
	if page == nil {
		page = []mockTransition{}
	}
	return map[string]any{
		"transitions": page,
		"cursor":      nextCursor,
		"more":        more,
	}, nil
}

func TestActivitySuiteExecution(t *testing.T) {
	dirA := t.TempDir()
	dirB := t.TempDir()
	stateDir := t.TempDir()
	dbPath := filepath.Join(stateDir, "activities.json")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var req struct {
			Params struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			} `json:"params"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			t.Errorf("invalid MCP JSON: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		db := loadMockDB(dbPath)
		writeToolJSON := func(payload map[string]any) {
			text, _ := json.Marshal(payload)
			resp := map[string]any{
				"jsonrpc": "2.0",
				"id":      1,
				"result": map[string]any{
					"content": []map[string]any{{"type": "text", "text": string(text)}},
				},
			}
			_ = json.NewEncoder(w).Encode(resp)
		}
		switch req.Params.Name {
		case "kb-labs__activity_changes":
			if _, hasLimit := req.Params.Arguments["limit"]; hasLimit {
				t.Errorf("MCP kb-labs__activity_changes must use pageSize, not limit: %+v", req.Params.Arguments)
			}
			cursor, _ := req.Params.Arguments["cursor"].(string)
			if strings.TrimSpace(cursor) == "" {
				t.Errorf("MCP kb-labs__activity_changes missing required cursor: %+v", req.Params.Arguments)
			}
			psFloat, ok := req.Params.Arguments["pageSize"].(float64)
			if !ok || psFloat < 1 {
				t.Errorf("MCP kb-labs__activity_changes missing pageSize: %+v", req.Params.Arguments)
			}
			res, err := computeMockChanges(db, cursor, int(psFloat))
			if err != nil {
				t.Errorf("computeMockChanges: %v", err)
			}
			raw, _ := json.Marshal(db)
			_ = os.WriteFile(dbPath, raw, 0o600)
			writeToolJSON(res)
		case "kb-labs__activity_snapshot":
			view, _ := req.Params.Arguments["view"].(string)
			filterStatus := ""
			if filters, ok := req.Params.Arguments["filters"].(map[string]any); ok {
				filterStatus, _ = filters["status"].(string)
			}
			if view == "inbox" && filterStatus != "" {
				t.Errorf("inbox snapshot should be unfiltered, got filters.status=%q", filterStatus)
			}
			records := filterMockSnapshot(db, view, filterStatus)
			cursor := fmt.Sprintf("cur-%d-%s", db.EventSeq, filterStatus)
			db.Cursors[cursor] = mockCursor{Boundary: db.EventSeq, View: view, FilterStatus: filterStatus}
			raw, _ := json.Marshal(db)
			_ = os.WriteFile(dbPath, raw, 0o600)
			writeToolJSON(map[string]any{"records": records, "cursor": cursor})
		case "kb-labs__activity_read":
			id, _ := req.Params.Arguments["id"].(string)
			writeToolJSON(map[string]any{"record": db.Records[id]})
		case "kb-labs__activity_unsubscribe":
			id, _ := req.Params.Arguments["id"].(string)
			writeToolJSON(map[string]any{"id": id, "subscribed": false})
		default:
			t.Errorf("unexpected MCP tool %q", req.Params.Name)
		}
	}))
	defer srv.Close()

	cliScript := filepath.Join(t.TempDir(), "mock-kb.sh")
	script := `#!/bin/sh
set -eu
STATE="` + stateDir + `"
INPUT="${4:-}"
node -e '(() => {
  const fs = require("node:fs");
  const path = require("node:path");
  const [stateDir, cmd, sub, rawInput, cwd, dirB] = process.argv.slice(1);
  const dbPath = path.join(stateDir, "activities.json");
  const load = () => fs.existsSync(dbPath)
    ? JSON.parse(fs.readFileSync(dbPath, "utf8"))
    : { seq: 0, eventSeq: 0, records: {}, byKey: {}, transitions: [], cursors: {} };
  const save = (db) => fs.writeFileSync(dbPath, JSON.stringify(db));
  const ok = (data) => process.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
  const fail = (code, message, hint) => {
    process.stderr.write(JSON.stringify({ ok: false, error: { code, message, hint } }) + "\n");
    process.exit(1);
  };
  const input = rawInput && rawInput.startsWith("{") ? JSON.parse(rawInput) : {};

  if (cmd === "journey-activity" && sub === "publish") {
    const op = rawInput;
    if (op === "create") return ok({ ok: true, result: { root: { id: "act-plugin-1" } } });
    if (op === "open") return ok({ ok: true, result: { id: "int-plugin-1" } });
    if (["history", "snapshot", "observe"].includes(op)) return ok({ ok: true, result: { records: [] } });
    return fail("KB_RUNTIME_INPUT_INVALID", "unexpected fixture operation " + op);
  }
  if (cmd !== "activity") return fail("KB_RUNTIME_INPUT_INVALID", "unexpected cmd " + cmd);

  const db = load();
  if (sub === "create") {
    if (input.source !== "release" || !input.title || !input.requestKey) {
      return fail("KB_ACTIVITY_INVALID_INPUT", "missing required create fields");
    }
    if (db.byKey[input.requestKey]) return ok(db.byKey[input.requestKey]);
    db.seq += 1;
    const id = input.parentId ? "act-child-" + db.seq : "act-" + db.seq;
    const record = {
      recordType: "activity",
      id,
      schemaVersion: 1,
      source: input.source,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      rootId: input.parentId || id,
      title: input.title,
      status: "running",
      startedAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
      version: 1,
      references: [],
      supportedActions: [],
    };
    db.records[id] = record;
    db.byKey[input.requestKey] = record;
    db.eventSeq += 1;
    db.transitions.push({ sequence: db.eventSeq, recordId: id, type: "activity.created", data: { ...record } });
    save(db);
    return ok(record);
  }
  if (sub === "read") {
    if (cwd === dirB) return fail("KB_ACTIVITY_NOT_FOUND", "cross-project denied");
    const rec = db.records[input.id];
    if (!rec) return fail("KB_ACTIVITY_NOT_FOUND", "not found");
    return ok({ record: rec });
  }
  if (sub === "children") {
    if (!input.parentId) return fail("KB_ACTIVITY_INVALID_INPUT", "missing parentId");
    const records = Object.values(db.records).filter(r => r.recordType === "activity" && r.parentId === input.parentId);
    return ok({ records, count: records.length });
  }
  if (sub === "update") {
    if (rawInput.includes("\"unauthorized-source\"")) return fail("KB_ACTIVITY_FORBIDDEN", "forbidden");
    if (!input.id || typeof input.expectedVersion !== "number" || !input.requestKey || !input.patch || typeof input.patch !== "object" || "status" in input) {
      return fail("KB_ACTIVITY_INVALID_INPUT", "update requires id, expectedVersion, patch, requestKey");
    }
    const rec = db.records[input.id];
    if (!rec) return fail("KB_ACTIVITY_NOT_FOUND", "not found");
    if (rec.version !== input.expectedVersion) return fail("KB_ACTIVITY_CONFLICT", "version conflict");
    const prev = rec.status;
    if (input.patch.status) rec.status = input.patch.status;
    rec.version += 1;
    rec.updatedAt = "2026-12-28T00:01:00.000Z";
    db.eventSeq += 1;
    const type = prev === rec.status ? "activity.updated" : "activity." + rec.status;
    db.transitions.push({ sequence: db.eventSeq, recordId: rec.id, type, data: { ...rec } });
    save(db);
    return ok(rec);
  }
  if (sub === "event-publish") {
    if (!input.source || !input.type || !input.summary || !input.requestKey) {
      return fail("KB_ACTIVITY_INVALID_INPUT", "event-publish missing required fields");
    }
    db.seq += 1;
    const id = "evt-" + db.seq;
    const ev = {
      recordType: "event",
      id,
      schemaVersion: 1,
      source: input.source,
      type: input.type,
      summary: input.summary,
      occurredAt: "2026-12-28T00:02:00.000Z",
      references: [],
    };
    db.records[id] = ev;
    db.eventSeq += 1;
    db.transitions.push({ sequence: db.eventSeq, recordId: id, type: "event.published", data: { ...ev } });
    save(db);
    return ok(ev);
  }
  if (sub === "interaction-open") {
    if (!input.activityId || !input.kind || !input.prompt || !input.requestKey) {
      return fail("KB_ACTIVITY_INVALID_INPUT", "interaction-open missing required fields");
    }
    db.seq += 1;
    const id = "int-" + db.seq;
    const inter = {
      recordType: "interaction",
      id,
      schemaVersion: 1,
      activityId: input.activityId,
      kind: input.kind,
      prompt: input.prompt,
      ...(input.inputSchema ? { inputSchema: input.inputSchema } : {}),
      ...(input.choices ? { choices: input.choices } : {}),
      status: "open",
      version: 1,
      humanOnly: input.humanOnly === true,
    };
    db.records[id] = inter;
    db.eventSeq += 1;
    db.transitions.push({ sequence: db.eventSeq, recordId: id, type: "interaction.opened", data: { ...inter } });
    save(db);
    return ok(inter);
  }
  if (sub === "interaction-answer") {
    if (input.id === "int-human-only") return fail("KB_AUTH_FORBIDDEN", "human only");
    const rec = db.records[input.id];
    if (!rec || rec.recordType !== "interaction") {
      if (input.id === "int-plugin-1") return ok({ answered: true });
      return fail("KB_ACTIVITY_NOT_FOUND", "interaction not found");
    }
    if (rec.humanOnly === true) {
      return fail("KB_AUTH_FORBIDDEN", "A verified human identity is required.");
    }
    if (rec.kind === "text" && (typeof input.answer !== "string" || !input.answer.trim())) {
      return fail("KB_ACTIVITY_INVALID_INPUT", "Text is required.", "Correct the answer and submit it again.");
    }
    if (rec.status === "accepted") {
      if (db.byKey["ans:" + input.requestKey]) return ok(db.byKey["ans:" + input.requestKey]);
      return fail("KB_ACTIVITY_CONFLICT", "already resolved");
    }
    rec.status = "accepted";
    rec.version += 1;
    db.byKey["ans:" + input.requestKey] = { answered: true, id: rec.id };
    db.eventSeq += 1;
    db.transitions.push({ sequence: db.eventSeq, recordId: rec.id, type: "interaction.accepted", data: { ...rec } });
    save(db);
    return ok({ answered: true, id: rec.id });
  }
  if (sub === "control") {
    const rec = db.records[input.id];
    if (!rec || rec.recordType !== "activity") return fail("KB_ACTIVITY_NOT_FOUND", "not found");
    return ok({ id: "rcpt-retry-1" });
  }
  if (sub === "snapshot") {
    if (!["live", "inbox", "history"].includes(input.view)) return fail("KB_ACTIVITY_INVALID_INPUT", "invalid view");
    if ("limit" in input) return fail("KB_ACTIVITY_INVALID_INPUT", "use pageSize not limit");
    const filterStatus = input.filters && input.filters.status ? input.filters.status : "";
    if (input.view === "inbox" && filterStatus) return fail("KB_ACTIVITY_INVALID_INPUT", "inbox snapshot should be unfiltered");
    const records = Object.values(db.records).filter(rec => {
      if (input.view === "live" && rec.recordType !== "activity") return false;
      if (input.view === "inbox" && (rec.recordType !== "interaction" || rec.status !== "open")) return false;
      if (input.view === "history" && rec.recordType !== "activity" && rec.recordType !== "event") return false;
      if (filterStatus && rec.status !== filterStatus) return false;
      return true;
    });
    const cursor = "cur-" + db.eventSeq + "-" + filterStatus;
    db.cursors[cursor] = { boundary: db.eventSeq, view: input.view, filterStatus };
    save(db);
    return ok({ records, cursor });
  }
  if (sub === "changes") {
    if (input.cursor === "expired-cursor") return fail("KB_ACTIVITY_CURSOR_EXPIRED", "cursor expired");
    if (!input.cursor || "limit" in input) return fail("KB_ACTIVITY_INVALID_INPUT", "changes requires cursor and pageSize");
    const cur = db.cursors[input.cursor];
    if (!cur) return fail("KB_ACTIVITY_CURSOR_EXPIRED", "unknown cursor");
    const pageSize = input.pageSize || 20;
    const matched = db.transitions
      .filter(t => t.sequence > cur.boundary)
      .map(t => {
        if (cur.filterStatus && t.data.status !== cur.filterStatus) {
          return { ...t, data: { id: t.recordId, removed: true } };
        }
        return t;
      });
    const more = matched.length > pageSize;
    const transitions = more ? matched.slice(0, pageSize) : matched;
    const nextBoundary = more ? transitions[transitions.length - 1].sequence : db.eventSeq;
    const nextCursor = "cur-" + nextBoundary + "-" + (cur.filterStatus || "");
    db.cursors[nextCursor] = { boundary: nextBoundary, view: cur.view, filterStatus: cur.filterStatus || "" };
    save(db);
    return ok({ transitions, cursor: nextCursor, more });
  }
  return fail("KB_RUNTIME_INPUT_INVALID", "unexpected subcommand " + sub);
})()' "$STATE" "$1" "$2" "$INPUT" "$(pwd)" "` + dirB + `"
`
	if err := os.WriteFile(cliScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	suite := NewActivitySuite(Config{
		CLIBin:      cliScript,
		BaseURL:     srv.URL,
		ProjectID:   "project-a",
		ProjectDir:  dirA,
		ProjectBDir: dirB,
		ProjectBId:  "project-b",
		HTTPClient:  srv.Client(),
	})
	if len(suite.Steps()) != 24 {
		t.Fatalf("expected 24 activity steps, got %d", len(suite.Steps()))
	}
	res, err := suite.Run(context.Background(), cases.RunConfig{Mode: "local"})
	if err != nil {
		t.Fatalf("suite.Run error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected suite to pass, steps=%+v", res.Report.Steps)
	}
}

func TestCallProjectMCPJSONRejectsErrors(t *testing.T) {
	casesList := []struct {
		name string
		body string
	}{
		{"json-rpc error", `{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"bad params"}}`},
		{"tool isError", `{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"boom"}]}}`},
		{"empty content", `{"jsonrpc":"2.0","id":1,"result":{"content":[]}}`},
		{"non-json text", `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"not json"}]}}`},
	}
	for _, tc := range casesList {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			cfg := Config{BaseURL: srv.URL, ProjectID: "proj-a", HTTPClient: srv.Client()}
			if _, err := callProjectMCPJSON(&cases.Context{Ctx: context.Background()}, cfg, "proj-a", "kb-labs__activity_changes", map[string]any{"cursor": "c1", "pageSize": 2}); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}
}

func TestActivitySuiteRunCLIForwardsCfgEnv(t *testing.T) {
	dir := t.TempDir()
	cliScript := filepath.Join(dir, "env-kb.sh")
	script := `#!/bin/sh
printf '{"ok":true,"data":{"gateway":"%s","home":"%s"}}\n' "${KB_GATEWAY_URL:-}" "${KB_HOME:-}"
`
	if err := os.WriteFile(cliScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := normalizeConfig(Config{
		CLIBin: cliScript,
		Env: map[string]string{
			"KB_GATEWAY_URL": "http://127.0.0.1:45678",
			"KB_HOME":        "/tmp/isolated-kb-home",
		},
	})
	res, err := runCLI(&cases.Context{Ctx: context.Background()}, cfg, dir, "activity", "changes", "--json")
	if err != nil {
		t.Fatalf("runCLI error: %v", err)
	}
	data, err := requireSuccessData(res, "env-kb")
	if err != nil {
		t.Fatalf("requireSuccessData error: %v", err)
	}
	if data["gateway"] != "http://127.0.0.1:45678" || data["home"] != "/tmp/isolated-kb-home" {
		t.Fatalf("runCLI did not forward cfg.Env: %+v", data)
	}
}
