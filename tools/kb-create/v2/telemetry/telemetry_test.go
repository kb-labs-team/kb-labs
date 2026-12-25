package telemetry

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSendRequiresExplicitConsent(t *testing.T) {
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls++ }))
	defer server.Close()
	Send(server.URL, false, New("apply", "success", "", "stable", "registry", 3, time.Second))
	if calls != 0 {
		t.Fatalf("calls = %d", calls)
	}
}

func TestSendDoesNotIncludeSensitiveFields(t *testing.T) {
	var body string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		body = string(data)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	Send(server.URL, true, New("apply", "failure", "KB_INSTALL_INPUT_REQUIRED", "stable", "offline", 2, time.Millisecond))
	if !strings.Contains(body, `"operation":"apply"`) || strings.Contains(body, "token") || strings.Contains(body, "path") {
		t.Fatalf("body = %s", body)
	}
}

// case: S-409.5
func TestSendRespectsDoNotTrackAndKBTelemetryEnv(t *testing.T) {
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()

	t.Setenv("DO_NOT_TRACK", "1")
	t.Setenv("KB_TELEMETRY", "")
	Send(server.URL, true, New("apply", "success", "", "stable", "registry", 3, time.Second))
	if calls != 0 {
		t.Fatalf("expected DO_NOT_TRACK=1 to suppress telemetry, got %d calls", calls)
	}

	t.Setenv("DO_NOT_TRACK", "")
	t.Setenv("KB_TELEMETRY", "0")
	Send(server.URL, true, New("apply", "success", "", "stable", "registry", 3, time.Second))
	if calls != 0 {
		t.Fatalf("expected KB_TELEMETRY=0 to suppress telemetry, got %d calls", calls)
	}
}

// case: S-409.5
func TestSendIncludesPresetAndEntryFields(t *testing.T) {
	t.Setenv("DO_NOT_TRACK", "")
	t.Setenv("KB_TELEMETRY", "")
	var body string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		body = string(data)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	event := New("apply", "success", "", "stable", "registry", 3, time.Millisecond)
	event.Preset = "ai-control-plane"
	event.Entry = "cli"
	Send(server.URL, true, event)
	if !strings.Contains(body, `"preset":"ai-control-plane"`) || !strings.Contains(body, `"entry":"cli"`) {
		t.Fatalf("body = %s", body)
	}
}
