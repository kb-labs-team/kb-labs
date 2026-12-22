package record

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRecorderSplitSecretRedactionAndHeader(t *testing.T) {
	dir := t.TempDir()
	secret := "SUPER-SECRET-TOKEN-99"
	rec, err := New(dir, 80, 24, Policy{
		Redact: func(s string) string {
			return strings.ReplaceAll(s, secret, "[REDACTED]")
		},
		MaxSecretLen: func() int { return len(secret) },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	// Split the secret across 3 separate chunks.
	if err := rec.RecordOutput("before " + secret[:6]); err != nil {
		t.Fatal(err)
	}
	if err := rec.RecordOutput(secret[6:14]); err != nil {
		t.Fatal(err)
	}
	if err := rec.RecordOutput(secret[14:] + " after\n"); err != nil {
		t.Fatal(err)
	}
	if err := rec.Close(); err != nil {
		t.Fatal(err)
	}

	raw, err := os.ReadFile(filepath.Join(dir, "session.cast"))
	if err != nil {
		t.Fatal(err)
	}
	content := string(raw)
	if strings.Contains(content, secret) || strings.Contains(content, secret[:6]) {
		t.Fatalf("cast leaked secret or prefix: %s", content)
	}
	if !strings.Contains(content, "[REDACTED]") {
		t.Fatalf("cast missing [REDACTED] marker: %s", content)
	}

	lines := strings.Split(strings.TrimSpace(content), "\n")
	if len(lines) < 2 {
		t.Fatalf("expected header + event lines, got %d", len(lines))
	}
	var hdr map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &hdr); err != nil {
		t.Fatalf("invalid header JSON: %v", err)
	}
	if hdr["version"] != float64(2) || hdr["width"] != float64(80) || hdr["height"] != float64(24) {
		t.Fatalf("unexpected header: %+v", hdr)
	}
	var joined strings.Builder
	for _, line := range lines[1:] {
		var evt []any
		if err := json.Unmarshal([]byte(line), &evt); err != nil {
			t.Fatalf("invalid event JSON %q: %v", line, err)
		}
		if len(evt) != 3 || evt[1] != "o" {
			t.Fatalf("expected output-only event [t, \"o\", data], got %+v", evt)
		}
		joined.WriteString(evt[2].(string))
	}
	if !strings.Contains(joined.String(), "before [REDACTED] after") {
		t.Fatalf("reconstructed output = %q, want before [REDACTED] after", joined.String())
	}
}

func TestRecorderSnapshotAndSuppressed(t *testing.T) {
	dir := t.TempDir()
	secret := "MY-PRIVATE-KEY"
	rec, err := New(dir, 80, 24, Policy{
		Redact: func(s string) string {
			return strings.ReplaceAll(s, secret, "[REDACTED]")
		},
		MaxSecretLen: func() int { return len(secret) },
	})
	if err != nil {
		t.Fatal(err)
	}
	rec.SetSuppressed(true)
	if err := rec.RecordOutput("should not appear " + secret); err != nil {
		t.Fatal(err)
	}
	rec.SetSuppressed(false)
	if err := rec.RecordOutput("visible line\n"); err != nil {
		t.Fatal(err)
	}
	rel, err := rec.WriteSnapshot("../weird name/1", "token="+secret)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(rel, "/") || strings.Contains(rel, "..") {
		t.Fatalf("snapshot filename not sanitized: %q", rel)
	}
	snap, err := os.ReadFile(filepath.Join(dir, rel))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(snap), secret) || string(snap) != "token=[REDACTED]" {
		t.Fatalf("unexpected snapshot content: %q", string(snap))
	}
	if err := rec.Close(); err != nil {
		t.Fatal(err)
	}
	cast, err := os.ReadFile(filepath.Join(dir, "session.cast"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(cast), "should not appear") || !strings.Contains(string(cast), "visible line") {
		t.Fatalf("suppressed frame handling failed: %s", string(cast))
	}
}

func TestRecorderHoldbackPreservesNonSecretTextAcrossChunks(t *testing.T) {
	dir := t.TempDir()
	secret := "XYZ12345"
	rec, err := New(dir, 80, 24, Policy{
		Redact: func(s string) string {
			return strings.ReplaceAll(s, secret, "[REDACTED]")
		},
		MaxSecretLen: func() int { return len(secret) },
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = rec.RecordOutput("abc")
	_ = rec.RecordOutput("defghijklmnopqrstuvwxyz")
	_ = rec.Close()
	cast, err := os.ReadFile(filepath.Join(dir, "session.cast"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(cast)), "\n")
	var joined strings.Builder
	for _, line := range lines[1:] {
		var evt []any
		if err := json.Unmarshal([]byte(line), &evt); err != nil {
			t.Fatalf("invalid event JSON %q: %v", line, err)
		}
		joined.WriteString(evt[2].(string))
	}
	if !strings.Contains(joined.String(), "abcdefghijklmnopqrstuvwxyz") {
		t.Fatalf("holdback corrupted text: %q (raw=%s)", joined.String(), string(cast))
	}
}
