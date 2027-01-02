package diag

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRedactTextThreeLayers(t *testing.T) {
	const longSecret = "sk-live-very-long-secret-value-998877"
	env := map[string]string{
		"KB_API_KEY":    longSecret,
		"SHORT_SECRET":  "abc123",
		"ORDINARY_WORD": "do-not-redact-this-value",
	}

	cases := []struct {
		name      string
		input     string
		mustHide  []string
		mustKeep  []string
	}{
		{
			name:     "exact secret value >= 12 chars redacted",
			input:    "calling service with " + longSecret + " and id abc123",
			mustHide: []string{longSecret},
			mustKeep: []string{"abc123", "[REDACTED]"},
		},
		{
			name:     "cli flags inline and separate",
			input:    "cmd --password mypass --token=tok123 --secret s456 --api-key k789 --private-key pk000 --verbose",
			mustHide: []string{"mypass", "tok123", "s456", "k789", "pk000"},
			mustKeep: []string{"--password [REDACTED]", "--token=[REDACTED]", "--secret [REDACTED]", "--api-key [REDACTED]", "--private-key [REDACTED]", "--verbose"},
		},
		{
			name:     "env assignments preserve query siblings",
			input:    "https://api.local/cb?state=ok&ACCESS_TOKEN=xyz987&next=home",
			mustHide: []string{"xyz987"},
			mustKeep: []string{"state=ok", "ACCESS_TOKEN=[REDACTED]", "&next=home"},
		},
		{
			name:     "json and jsonc secret fields",
			input:    `{"password": "pw\"esc", "token": 'sqtok', "apiKey": bareval, "name": "alice"}`,
			mustHide: []string{`pw\"esc`, "sqtok", "bareval"},
			mustKeep: []string{`"name": "alice"`, `"[REDACTED]"`},
		},
		{
			name:     "one-time auth path tokens",
			input:    "visit https://studio.local/activate/one-time-tok-123?foo=1 and /reset-password/rst-456#top",
			mustHide: []string{"one-time-tok-123", "rst-456"},
			mustKeep: []string{"/activate/[REDACTED]?foo=1", "/reset-password/[REDACTED]#top"},
		},
		{
			name:     "url userinfo across schemes",
			input:    "db=postgres://admin:hunter2@db.local:5432/kb http=https://u:p@example.com/path",
			mustHide: []string{"admin:hunter2", "u:p@"},
			mustKeep: []string{"postgres://[REDACTED]@db.local:5432/kb", "https://[REDACTED]@example.com/path"},
		},
		{
			name:     "very long line with url userinfo",
			input:    strings.Repeat("a", 50000) + " postgres://alice:superpass@host:5432/db " + strings.Repeat("b", 1000),
			mustHide: []string{"alice:superpass"},
			mustKeep: []string{"postgres://[REDACTED]@host:5432/db"},
		},
		{
			name:     "compact json url before scoped package and non-secret keys",
			input:    `{"registry":"https://registry.npmjs.org","flow":"platform","pluginId":"@kb-labs/release","key":"platform.adapters.llm","scopeKey":"tenant:alpha","secret":true,"password":false,"token":null,"apiKey":"sk-real-secret-value-1234","url":"https://user:pass@host/path"}`,
			mustHide: []string{"sk-real-secret-value-1234", "user:pass@"},
			mustKeep: []string{
				`"registry":"https://registry.npmjs.org"`,
				`"flow":"platform"`,
				`"pluginId":"@kb-labs/release"`,
				`"key":"platform.adapters.llm"`,
				`"scopeKey":"tenant:alpha"`,
				`"secret":true`,
				`"password":false`,
				`"token":null`,
				`"apiKey":"[REDACTED]"`,
				`"url":"https://[REDACTED]@host/path"`,
			},
		},
		{
			name:     "compact json url without slash stops at quote and comma delimiters",
			input:    `{"a":"https://u:p@host","b":"https://example.org","c":"@kb-labs/commit"}`,
			mustHide: []string{"u:p@"},
			mustKeep: []string{
				`"a":"https://[REDACTED]@host"`,
				`"b":"https://example.org"`,
				`"c":"@kb-labs/commit"`,
			},
		},
		{
			name:     "specific secret key variants are redacted",
			input:    `{"privateKey":"p1","access_key":"a1","secret-key":"s1","signingKey":"sg1","client_secret":"c1","access_token":"t1"}`,
			mustHide: []string{`"p1"`, `"a1"`, `"s1"`, `"sg1"`, `"c1"`, `"t1"`},
			mustKeep: []string{`"[REDACTED]"`},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := RedactText(tc.input, env)
			for _, h := range tc.mustHide {
				if strings.Contains(got, h) {
					t.Errorf("expected %q to be redacted in %q", h, got)
				}
			}
			for _, k := range tc.mustKeep {
				if !strings.Contains(got, k) {
					t.Errorf("expected %q to be preserved in %q", k, got)
				}
			}
		})
	}
}

func TestRedactArgvAndJSON(t *testing.T) {
	argv := []string{"kb", "login", "--password", "pw-secret", "--token=inline-tok", "--user", "alice"}
	got := RedactArgv(argv, nil)
	want := []string{"kb", "login", "--password", "[REDACTED]", "--token=[REDACTED]", "--user", "alice"}
	if len(got) != len(want) {
		t.Fatalf("len=%d want %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("argv[%d]=%q want %q", i, got[i], want[i])
		}
	}

	val := map[string]any{
		"ok":    true,
		"token": "secret-tok",
		"argv":  []string{"cmd", "--secret", "s1"},
		"nested": map[string]any{
			"apiKey": "k1",
			"safe":   "https://u:p@host/x",
		},
	}
	red := RedactReportValue(val, nil).(map[string]any)
	if red["token"] != Redacted {
		t.Errorf("expected token redacted, got %v", red["token"])
	}
	nested := red["nested"].(map[string]any)
	if nested["apiKey"] != Redacted {
		t.Errorf("expected apiKey redacted, got %v", nested["apiKey"])
	}
	if nested["safe"] != "https://[REDACTED]@host/x" {
		t.Errorf("unexpected safe field: %v", nested["safe"])
	}
	redArgv := red["argv"].([]string)
	if redArgv[2] != Redacted {
		t.Errorf("expected argv[2] redacted, got %v", redArgv)
	}
}

func TestWriteBundleWithRotatedLogsAndRedaction(t *testing.T) {
	tmp := t.TempDir()
	hostState := filepath.Join(tmp, "host-state")
	if err := os.MkdirAll(hostState, 0o755); err != nil {
		t.Fatal(err)
	}
	t0 := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	tBefore := t0.Add(-10 * time.Second)
	tIn1 := t0.Add(1 * time.Second)
	tIn2 := t0.Add(3 * time.Second)
	tAfter := t0.Add(20 * time.Second)

	// host.jsonl.1 holds older records (one out of window, one in window with secret).
	rot1 := strings.Join([]string{
		`{"level":30,"time":` + jsonTime(tBefore) + `,"msg":"too old"}`,
		`{"level":40,"time":` + jsonTime(tIn1) + `,"msg":"rotated warn token=supersecret123"}`,
		`not-json-at-all`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(hostState, "host.jsonl.1"), []byte(rot1), 0o600); err != nil {
		t.Fatal(err)
	}
	// host.jsonl holds newer records including RFC3339 timestamp.
	active := strings.Join([]string{
		`{"level":50,"timestamp":"` + tIn2.Format(time.RFC3339Nano) + `","msg":"boom postgres://u:pw@db/app"}`,
		`{"level":30,"time":` + jsonTime(tAfter) + `,"msg":"too late"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(hostState, "host.jsonl"), []byte(active), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostState, "host.log"), []byte("stderr --token rawtok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(tmp, "kb.config.jsonc")
	if err := os.WriteFile(cfgPath, []byte(`{"apiKey": "cfgsecret999"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	reportDir := filepath.Join(tmp, "reports")
	bdir, summary, err := WriteBundle(BundleInput{
		ReportDir:    reportDir,
		RunID:        "run/01",
		StepName:     "start host",
		ClaimIDs:     []string{"S-016.1"},
		Status:       "FAIL",
		ErrorMessage: "failed with --password pw-abc",
		StartedAt:    t0,
		FinishedAt:   t0.Add(5 * time.Second),
		WindowSkew:   2 * time.Second,
		HostStateDir: hostState,
		ConfigPath:   cfgPath,
		Invocations: []InvocationRecord{{
			Command:    "kb",
			Argv:       []string{"kb", "login", "--password", "invpw"},
			StartedAt:  t0,
			FinishedAt: t0.Add(time.Second),
			ExitCode:   1,
			Stderr:     "bad token=errtok",
		}},
	})
	if err != nil {
		t.Fatalf("WriteBundle: %v", err)
	}
	if !strings.Contains(bdir, filepath.Join("diag", "run-01", "start-host")) {
		t.Errorf("unexpected bundle dir: %s", bdir)
	}
	if strings.Contains(summary.Error, "pw-abc") {
		t.Errorf("summary error not redacted: %s", summary.Error)
	}

	winBytes, err := os.ReadFile(filepath.Join(bdir, "host-window.jsonl"))
	if err != nil {
		t.Fatalf("read host-window.jsonl: %v", err)
	}
	win := string(winBytes)
	if strings.Contains(win, "too old") || strings.Contains(win, "too late") {
		t.Errorf("out-of-window lines leaked:\n%s", win)
	}
	if strings.Contains(win, "supersecret123") || strings.Contains(win, "u:pw@") {
		t.Errorf("secrets leaked in host-window.jsonl:\n%s", win)
	}
	rotIdx := strings.Index(win, "rotated warn")
	boomIdx := strings.Index(win, "boom postgres://[REDACTED]@db/app")
	if rotIdx < 0 || boomIdx < 0 || rotIdx >= boomIdx {
		t.Errorf("expected rotated line before active line:\n%s", win)
	}

	resBytes, err := os.ReadFile(filepath.Join(bdir, "host-residue.log"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(resBytes), "rawtok") {
		t.Errorf("residue secret leaked: %s", resBytes)
	}
	cfgBytes, err := os.ReadFile(filepath.Join(bdir, "redacted-config.jsonc"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(cfgBytes), "cfgsecret999") {
		t.Errorf("config secret leaked: %s", cfgBytes)
	}
	invBytes, err := os.ReadFile(filepath.Join(bdir, "invocations.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(invBytes), "invpw") || strings.Contains(string(invBytes), "errtok") {
		t.Errorf("invocation secret leaked: %s", invBytes)
	}
	var sumCheck Summary
	rawSum, err := os.ReadFile(filepath.Join(bdir, "summary.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(rawSum, &sumCheck); err != nil {
		t.Fatal(err)
	}
	if len(sumCheck.Artifacts) != 5 {
		t.Errorf("expected 5 artifacts in summary, got %v", sumCheck.Artifacts)
	}
}

func TestSanitizeSlugAndCopyArtifact(t *testing.T) {
	if got := SanitizeSlug("../../etc/passwd"); strings.Contains(got, "..") || strings.Contains(got, "/") {
		t.Errorf("unsafe slug: %q", got)
	}
	tmp := t.TempDir()
	bundle := filepath.Join(tmp, "bundle")
	mdSrc := filepath.Join(tmp, "error-context.md")
	zipSrc := filepath.Join(tmp, "trace.zip")
	_ = os.WriteFile(mdSrc, []byte("context --token md-secret\n"), 0o600)
	rawZip := []byte("PK\x03\x04binary-zip-bytes")
	_ = os.WriteFile(zipSrc, rawZip, 0o600)

	if _, err := CopyArtifact(bundle, "error-context.md", mdSrc, nil); err != nil {
		t.Fatal(err)
	}
	mdGot, _ := os.ReadFile(filepath.Join(bundle, "error-context.md"))
	if strings.Contains(string(mdGot), "md-secret") {
		t.Errorf("error-context.md not redacted: %s", mdGot)
	}
	if _, err := CopyArtifact(bundle, "trace.zip", zipSrc, nil); err != nil {
		t.Fatal(err)
	}
	zipGot, _ := os.ReadFile(filepath.Join(bundle, "trace.zip"))
	if string(zipGot) != string(rawZip) {
		t.Errorf("trace.zip modified during copy")
	}
	if _, err := CopyArtifact(bundle, "../escape.txt", mdSrc, nil); err == nil {
		t.Errorf("expected error for escaping destName")
	}
}

func TestRedactPreservesBooleansAndEnvPlaceholders(t *testing.T) {
	input := map[string]any{
		"hasSecret":   true,
		"tokenCount":  3,
		"secretValue": "super-secret-value-12345",
		"nested": map[string]any{
			"authHeader": "Bearer ${KB_MCP_TOKEN}",
			"realBearer": "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.real.token",
		},
	}
	redacted := RedactReportValue(input, nil).(map[string]any)
	if v, ok := redacted["hasSecret"].(bool); !ok || !v {
		t.Fatalf("expected hasSecret bool true preserved, got %#v (%T)", redacted["hasSecret"], redacted["hasSecret"])
	}
	if v, ok := redacted["tokenCount"].(int); !ok || v != 3 {
		t.Fatalf("expected tokenCount int 3 preserved, got %#v (%T)", redacted["tokenCount"], redacted["tokenCount"])
	}
	if redacted["secretValue"] != Redacted {
		t.Fatalf("expected secretValue redacted, got %#v", redacted["secretValue"])
	}
	nested := redacted["nested"].(map[string]any)
	if nested["authHeader"] != "Bearer ${KB_MCP_TOKEN}" {
		t.Fatalf("expected env placeholder preserved, got %q", nested["authHeader"])
	}
	if strings.Contains(nested["realBearer"].(string), "eyJhbGciOi") {
		t.Fatalf("expected real bearer token redacted, got %q", nested["realBearer"])
	}
}

func jsonTime(ts time.Time) string {
	b, _ := json.Marshal(ts.UnixMilli())
	return string(b)
}

func TestExtractUnexpectedCorrelationID(t *testing.T) {
	if got := extractUnexpectedCorrelationID("Correlation ID: req-123", nil); got != "" {
		t.Fatalf("expected empty without KB_RUNTIME_UNEXPECTED, got %q", got)
	}
	if got := extractUnexpectedCorrelationID("KB_RUNTIME_UNEXPECTED failed; Correlation ID: corr-abc-1.", nil); got != "corr-abc-1" {
		t.Fatalf("prose correlation ID = %q, want corr-abc-1", got)
	}
	invs := []InvocationRecord{{
		Stdout: `{"ok":false,"error":{"code":"KB_RUNTIME_UNEXPECTED","correlationId":"json-corr-99"}}`,
	}}
	if got := extractUnexpectedCorrelationID("step failed", invs); got != "json-corr-99" {
		t.Fatalf("json correlation ID = %q, want json-corr-99", got)
	}
	if got := extractUnexpectedCorrelationID(`KB_RUNTIME_UNEXPECTED Correlation ID: --evil`, nil); got != "" {
		t.Fatalf("expected flag-like correlation ID rejected, got %q", got)
	}
}

func TestWriteBundleCapturesCorrelationLogsAndWorkerLogs(t *testing.T) {
	tmp := t.TempDir()
	hostState := filepath.Join(tmp, "host-state")
	workerDir := filepath.Join(hostState, "prj_abcdef0123456789", "logs")
	if err := os.MkdirAll(workerDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workerDir, "runtime.log"), []byte("worker boot --token workertok123\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostState, "kb-project-runtime-1.log"), []byte("pid=1 apiKey=rtsecret456\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	fakeKB := filepath.Join(tmp, "fake-kb")
	script := `#!/bin/sh
if [ "$1" = "logs" ] && [ "$2" = "query" ] && [ "$3" = "--correlation-id" ] && [ "$4" = "corr-test-42" ] && [ "$5" = "--json" ]; then
  printf '{"ok":true,"data":{"correlationId":"corr-test-42","entries":[{"msg":"boom token=corrsecret789"}]}}\n'
  exit 0
fi
printf 'unexpected args: %s\n' "$*" >&2
exit 2
`
	if err := os.WriteFile(fakeKB, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	t0 := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	reportDir := filepath.Join(tmp, "reports")
	bdir, summary, err := WriteBundle(BundleInput{
		ReportDir:    reportDir,
		RunID:        "run-corr",
		StepName:     "unexpected error step",
		Status:       "FAIL",
		ErrorMessage: "step failed with KB_RUNTIME_UNEXPECTED (Correlation ID: corr-test-42)",
		StartedAt:    t0,
		FinishedAt:   t0.Add(2 * time.Second),
		HostStateDir: hostState,
		KBBin:        fakeKB,
		Invocations: []InvocationRecord{{
			Command:    "kb",
			Argv:       []string{"kb", "workflow", "run"},
			StartedAt:  t0,
			FinishedAt: t0.Add(time.Second),
			ExitCode:   1,
			Stdout:     `{"ok":false,"error":{"code":"KB_RUNTIME_UNEXPECTED","correlationId":"corr-test-42"}}`,
		}},
	})
	if err != nil {
		t.Fatalf("WriteBundle: %v", err)
	}

	corrBytes, err := os.ReadFile(filepath.Join(bdir, "correlation-logs.json"))
	if err != nil {
		t.Fatalf("expected correlation-logs.json: %v (artifacts=%v)", err, summary.Artifacts)
	}
	if strings.Contains(string(corrBytes), "corrsecret789") {
		t.Fatalf("secret leaked in correlation-logs.json: %s", corrBytes)
	}
	if !strings.Contains(string(corrBytes), "corr-test-42") {
		t.Fatalf("expected correlation ID in correlation-logs.json: %s", corrBytes)
	}

	var sawWorkerProj, sawWorkerRT, sawCorr bool
	for _, art := range summary.Artifacts {
		if art == "correlation-logs.json" {
			sawCorr = true
		}
		if strings.Contains(art, "prj_abcdef0123456789") && strings.HasSuffix(art, ".log") {
			sawWorkerProj = true
			data, err := os.ReadFile(filepath.Join(bdir, art))
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(data), "workertok123") {
				t.Fatalf("secret leaked in %s: %s", art, data)
			}
		}
		if strings.Contains(art, "kb-project-runtime-1") && strings.HasSuffix(art, ".log") {
			sawWorkerRT = true
			data, err := os.ReadFile(filepath.Join(bdir, art))
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(data), "rtsecret456") {
				t.Fatalf("secret leaked in %s: %s", art, data)
			}
		}
	}
	if !sawCorr || !sawWorkerProj || !sawWorkerRT {
		t.Fatalf("missing expected artifacts (corr=%v proj=%v rt=%v): %v", sawCorr, sawWorkerProj, sawWorkerRT, summary.Artifacts)
	}

	// Non-KB_RUNTIME_UNEXPECTED failures must not create correlation-logs.json.
	bdir2, _, err := WriteBundle(BundleInput{
		ReportDir:    reportDir,
		RunID:        "run-corr",
		StepName:     "ordinary error step",
		Status:       "FAIL",
		ErrorMessage: "failed with KB_AUTH_FORBIDDEN (Correlation ID: corr-skip-1)",
		StartedAt:    t0,
		FinishedAt:   t0.Add(time.Second),
		KBBin:        fakeKB,
	})
	if err != nil {
		t.Fatalf("WriteBundle ordinary: %v", err)
	}
	if _, err := os.Stat(filepath.Join(bdir2, "correlation-logs.json")); !os.IsNotExist(err) {
		t.Fatalf("expected no correlation-logs.json for non-KB_RUNTIME_UNEXPECTED error, stat err=%v", err)
	}
}
