package activity

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestActivitySuiteExecution(t *testing.T) {
	dirA := t.TempDir()
	dirB := t.TempDir()
	stateDir := t.TempDir()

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
		if req.Params.Name == "kb-labs__activity_changes" {
			if _, hasLimit := req.Params.Arguments["limit"]; hasLimit {
				t.Errorf("MCP kb-labs__activity_changes must use pageSize, not limit: %+v", req.Params.Arguments)
			}
			cursor, _ := req.Params.Arguments["cursor"].(string)
			if strings.TrimSpace(cursor) == "" {
				t.Errorf("MCP kb-labs__activity_changes missing required cursor: %+v", req.Params.Arguments)
			}
			if _, hasPageSize := req.Params.Arguments["pageSize"]; !hasPageSize {
				t.Errorf("MCP kb-labs__activity_changes missing pageSize: %+v", req.Params.Arguments)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"act-root-1"}]}}`))
	}))
	defer srv.Close()

	cliScript := filepath.Join(t.TempDir(), "mock-kb.sh")
	script := `#!/bin/sh
set -eu
STATE="` + stateDir + `"
INPUT="${4:-}"
case "$1 $2" in
  "activity create")
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const stateDir = process.argv[1];
      const input = JSON.parse(process.argv[2]);
      if (input.source !== "release" || !input.title || !input.requestKey) {
        process.stderr.write(JSON.stringify({ ok: false, error: { code: "KB_ACTIVITY_INVALID_INPUT", message: "missing required create fields" } }) + "\n");
        process.exit(1);
      }
      const dbPath = path.join(stateDir, "activities.json");
      const db = fs.existsSync(dbPath) ? JSON.parse(fs.readFileSync(dbPath, "utf8")) : { seq: 0, byKey: {}, children: [] };
      if (db.byKey[input.requestKey]) {
        process.stdout.write(JSON.stringify({ ok: true, data: db.byKey[input.requestKey] }) + "\n");
        process.exit(0);
      }
      let record;
      if (input.parentId) {
        db.seq += 1;
        record = {
          recordType: "activity",
          id: "act-child-" + db.seq,
          schemaVersion: 1,
          source: input.source,
          parentId: input.parentId,
          rootId: input.parentId,
          title: input.title,
          status: "running",
          startedAt: "2026-12-28T00:00:00.000Z",
          updatedAt: "2026-12-28T00:00:00.000Z",
          version: 1,
          references: [],
          supportedActions: [],
        };
        db.children.push(record);
      } else {
        record = {
          recordType: "activity",
          id: "act-root-1",
          schemaVersion: 1,
          source: input.source,
          rootId: "act-root-1",
          title: input.title,
          status: "running",
          startedAt: "2026-12-28T00:00:00.000Z",
          updatedAt: "2026-12-28T00:00:00.000Z",
          version: 1,
          references: [],
          supportedActions: [],
        };
      }
      db.byKey[input.requestKey] = record;
      fs.writeFileSync(dbPath, JSON.stringify(db));
      process.stdout.write(JSON.stringify({ ok: true, data: record }) + "\n");
    ' "$STATE" "$INPUT"
    ;;
  "activity children")
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const stateDir = process.argv[1];
      const input = JSON.parse(process.argv[2]);
      if (!input.parentId) {
        process.stderr.write(JSON.stringify({ ok: false, error: { code: "KB_ACTIVITY_INVALID_INPUT", message: "missing parentId" } }) + "\n");
        process.exit(1);
      }
      const dbPath = path.join(stateDir, "activities.json");
      const db = fs.existsSync(dbPath) ? JSON.parse(fs.readFileSync(dbPath, "utf8")) : { children: [] };
      const records = db.children.filter(c => c.parentId === input.parentId);
      process.stdout.write(JSON.stringify({ ok: true, data: { records, count: records.length } }) + "\n");
    ' "$STATE" "$INPUT"
    ;;
  "activity read")
    if [ "$(pwd)" = "` + dirB + `" ]; then
      echo '{"ok":false,"error":{"code":"KB_ACTIVITY_NOT_FOUND"}}' >&2
      exit 1
    fi
    echo '{"ok":true,"data":{"record":{"id":"act-root-1","source":"release","status":"running","startedAt":"2026-12-28T00:00:00.000Z","version":1}}}'
    ;;
  "activity update")
    case "$INPUT" in
      *'"unauthorized-source"'*)
        echo '{"ok":false,"error":{"code":"KB_ACTIVITY_FORBIDDEN"}}' >&2
        exit 1
        ;;
      *)
        node -e '
          const input = JSON.parse(process.argv[1]);
          if (!input.id || typeof input.expectedVersion !== "number" || !input.requestKey || !input.patch || typeof input.patch !== "object" || "status" in input) {
            process.stderr.write(JSON.stringify({ ok: false, error: { code: "KB_ACTIVITY_INVALID_INPUT", message: "update requires id, expectedVersion, patch, requestKey" } }) + "\n");
            process.exit(1);
          }
          process.stdout.write(JSON.stringify({ ok: true, data: { id: input.id, status: input.patch.status, version: input.expectedVersion + 1 } }) + "\n");
        ' "$INPUT"
        ;;
    esac
    ;;
  "activity control")
    echo '{"ok":true,"data":{"id":"rcpt-retry-1"}}'
    ;;
  "activity snapshot")
    node -e '
      const input = JSON.parse(process.argv[1]);
      if (!["live", "inbox", "history"].includes(input.view)) {
        process.stderr.write(JSON.stringify({ ok: false, error: { code: "KB_ACTIVITY_INVALID_INPUT", message: "snapshot requires valid view" } }) + "\n");
        process.exit(1);
      }
      if ("limit" in input) {
        process.stderr.write(JSON.stringify({ ok: false, error: { code: "KB_ACTIVITY_INVALID_INPUT", message: "snapshot uses pageSize, not limit" } }) + "\n");
        process.exit(1);
      }
      process.stdout.write(JSON.stringify({ ok: true, data: { records: [], cursor: "cur-1" } }) + "\n");
    ' "$INPUT"
    ;;
  "activity changes")
    case "$INPUT" in
      *'"expired-cursor"'*)
        echo '{"ok":false,"error":{"code":"KB_ACTIVITY_CURSOR_EXPIRED"}}' >&2
        exit 1
        ;;
      *)
        node -e '
          const input = JSON.parse(process.argv[1]);
          if (!input.cursor || "limit" in input) {
            process.stderr.write(JSON.stringify({ ok: false, error: { code: "KB_ACTIVITY_INVALID_INPUT", message: "changes requires cursor and uses pageSize" } }) + "\n");
            process.exit(1);
          }
          process.stdout.write(JSON.stringify({ ok: true, data: { transitions: [], cursor: "cur-2", more: false } }) + "\n");
        ' "$INPUT"
        ;;
    esac
    ;;
  "activity interaction-answer")
    case "$4" in
      *'"int-empty"'*)
        case "$4" in
          *'"text":""'*) echo '{"ok":false,"error":{"code":"KB_VALIDATION_FAILED","hint":"Provide non-empty text."}}' >&2; exit 1 ;;
          *) echo '{"ok":true,"data":{"answered":true}}' ;;
        esac
        ;;
      *'"int-human-only"'*)
        echo '{"ok":false,"error":{"code":"KB_AUTH_FORBIDDEN"}}' >&2
        exit 1
        ;;
      *'"int-race-1"'*)
        case "$4" in
          *'"reject"'*) echo '{"ok":false,"error":{"code":"KB_ACTIVITY_ALREADY_RESOLVED"}}' >&2; exit 1 ;;
          *) echo '{"ok":true,"data":{"answered":true}}' ;;
        esac
        ;;
      *)
        echo '{"ok":true,"data":{"answered":true}}'
        ;;
    esac
    ;;
  "activity-fixture publish")
    echo '{"ok":true,"data":{"id":"act-plugin-1"}}'
    ;;
  "activity-fixture ask")
    echo '{"ok":true,"data":{"interactionId":"int-plugin-1"}}'
    ;;
  "activity-fixture read-only"|"activity-fixture scope-own"|"activity-fixture scope-granted")
    echo '{"ok":true,"data":{"ok":true}}'
    ;;
  *)
    echo "unexpected args: $*" >&2
    exit 1
    ;;
esac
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
