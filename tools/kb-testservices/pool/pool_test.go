package pool

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type echoTestService struct {
	secret string
}

func (e *echoTestService) Kind() ServiceKind { return "echo-test" }
func (e *echoTestService) Secrets() []string { return []string{e.secret} }
func (e *echoTestService) Env(baseURL string) map[string]string {
	return map[string]string{"ECHO_URL": baseURL}
}
func (e *echoTestService) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(append([]byte("ok:"), body...))
	})
}

func TestFaultEngineOnceCountAndMatch(t *testing.T) {
	fe := NewFaultEngine()
	fe.SetRules([]FaultRule{
		{Name: "once-429", Method: "POST", PathExact: "/a", Status: 429, RetryAfterMs: 1200, Once: true},
		{Name: "count-503", PathPrefix: "/b", Status: 503, Count: 2},
	})

	reqA, _ := http.NewRequest(http.MethodPost, "http://x/a", nil)
	if rule, ok := fe.Match(reqA); !ok || rule.Name != "once-429" {
		t.Fatalf("expected once-429 match, got ok=%v rule=%+v", ok, rule)
	}
	if _, ok := fe.Match(reqA); ok {
		t.Fatalf("expected once-429 to be exhausted on second hit")
	}

	reqAGet, _ := http.NewRequest(http.MethodGet, "http://x/a", nil)
	if _, ok := fe.Match(reqAGet); ok {
		t.Fatalf("expected method mismatch on GET /a")
	}

	reqB, _ := http.NewRequest(http.MethodGet, "http://x/b/sub", nil)
	for i := range 2 {
		if rule, ok := fe.Match(reqB); !ok || rule.Name != "count-503" {
			t.Fatalf("hit %d: expected count-503, got ok=%v rule=%+v", i, ok, rule)
		}
	}
	if _, ok := fe.Match(reqB); ok {
		t.Fatalf("expected count-503 exhausted after 2 hits")
	}
}

func TestWrapRetryAfterDelayDropAndRedaction(t *testing.T) {
	fe := NewFaultEngine()
	journal := NewEventJournal()
	secret := "SUPER_SECRET_VALUE_123"
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte("echo:" + string(b)))
	})
	h := Wrap(inner, fe, journal, secret)

	// 1. 429 Retry-After ceiling (1100ms -> 2s) + Once.
	fe.SetRules([]FaultRule{
		{Name: "rl", Status: 429, RetryAfterMs: 1100, Headers: map[string]string{"X-Fault": "yes"}, Body: "slow down", Once: true},
	})
	srv := httptest.NewServer(h)
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/bot"+secret+"/send?k="+secret, strings.NewReader("payload "+secret))
	req.Header.Set("Authorization", "Bearer "+secret)
	req.Header.Set("X-Api-Key", secret)
	req.Header.Set("Cookie", "sid="+secret)
	req.Header.Set("X-Amz-Security-Token", secret)
	req.Header.Set("X-Custom", "has-"+secret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 429 {
		t.Fatalf("expected 429, got %d", resp.StatusCode)
	}
	if resp.Header.Get("Retry-After") != "2" {
		t.Fatalf("expected Retry-After: 2, got %q", resp.Header.Get("Retry-After"))
	}
	if resp.Header.Get("X-Fault") != "yes" {
		t.Fatalf("expected X-Fault header, got %q", resp.Header.Get("X-Fault"))
	}

	events := journal.List(EventFilter{})
	if len(events) != 1 {
		t.Fatalf("expected 1 event, got %d", len(events))
	}
	ev := events[0]
	if ev.FaultApplied != "rl" {
		t.Fatalf("expected faultApplied=rl, got %q", ev.FaultApplied)
	}
	if strings.Contains(ev.Path, secret) || ev.Path != "/bot[REDACTED]/send" {
		t.Fatalf("path not redacted properly: %q", ev.Path)
	}
	if strings.Contains(ev.Query, secret) || strings.Contains(ev.RequestBody, secret) || strings.Contains(ev.Headers["x-custom"], secret) {
		t.Fatalf("secret leaked in event: %+v", ev)
	}
	for _, k := range []string{"authorization", "x-api-key", "cookie", "x-amz-security-token"} {
		if ev.Headers[k] != "[REDACTED]" {
			t.Fatalf("header %s not redacted: %q", k, ev.Headers[k])
		}
	}

	// 2. Delay pass-through.
	fe.SetRules([]FaultRule{{Name: "slow", DelayMs: 60, Once: true}})
	start := time.Now()
	resp2, err := http.Post(srv.URL+"/ok", "text/plain", strings.NewReader("hi"))
	if err != nil {
		t.Fatalf("delay request failed: %v", err)
	}
	body2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if time.Since(start) < 50*time.Millisecond {
		t.Fatalf("expected delay >= 50ms, got %v", time.Since(start))
	}
	if resp2.StatusCode != 201 || string(body2) != "echo:hi" {
		t.Fatalf("expected 201 echo:hi, got %d %q", resp2.StatusCode, string(body2))
	}

	// 3. Drop connection via hijacker (use POST so Go Transport does not silently retry an idempotent GET).
	fe.SetRules([]FaultRule{{Name: "drop-it", Drop: true, Once: true}})
	resp3, err := http.Post(srv.URL+"/drop", "text/plain", strings.NewReader("drop"))
	if err == nil {
		_ = resp3.Body.Close()
		t.Fatalf("expected connection drop error, got status %d", resp3.StatusCode)
	}
	events = journal.List(EventFilter{})
	if len(events) != 3 || events[2].FaultApplied != "drop-it" {
		t.Fatalf("expected drop-it recorded as 3rd event, got %+v", events)
	}
}

func TestWrapDelayedDropCancellation(t *testing.T) {
	fe := NewFaultEngine()
	fe.SetRules([]FaultRule{{Name: "slow-drop", DelayMs: 2000, Drop: true, Once: true}})
	journal := NewEventJournal()

	handler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("upstream handler must not run on delayed drop")
		w.WriteHeader(http.StatusOK)
	}), fe, journal)

	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodPost, "/slow-drop", strings.NewReader("payload")).WithContext(ctx)
	rec := httptest.NewRecorder()

	done := make(chan struct{})
	var panicked any
	go func() {
		defer func() {
			panicked = recover()
			close(done)
		}()
		handler.ServeHTTP(rec, req)
	}()

	time.Sleep(25 * time.Millisecond)
	cancel()

	select {
	case <-done:
	case <-time.After(1 * time.Second):
		t.Fatal("handler did not exit promptly after context cancellation")
	}
	if panicked != nil {
		t.Fatalf("expected clean return on cancelled delayed drop, got panic: %v", panicked)
	}
	events := journal.List(EventFilter{})
	if len(events) != 1 || events[0].FaultApplied != "slow-drop" || events[0].Status != 0 {
		t.Fatalf("expected 1 slow-drop event with status 0, got %+v", events)
	}
}

func TestEventJournalBoundsAndTruncation(t *testing.T) {
	j := NewEventJournal()
	for i := range MaxEvents + 25 {
		j.Record(RecordedEvent{Method: "GET", Path: "/p", Status: 200, RequestBody: strings.Repeat("a", 1)})
		_ = i
	}
	evs := j.List(EventFilter{})
	if len(evs) != MaxEvents {
		t.Fatalf("expected bounded %d events, got %d", MaxEvents, len(evs))
	}
	if evs[0].Seq != 26 {
		t.Fatalf("expected oldest seq=26, got %d", evs[0].Seq)
	}

	bigBody := bytes.Repeat([]byte("z"), MaxBodyBytes+100)
	h := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(b)
	}), NewFaultEngine(), j)
	req := httptest.NewRequest(http.MethodPost, "/big", bytes.NewReader(bigBody))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Body.Len() != len(bigBody) {
		t.Fatalf("handler should receive full body (%d), got %d", len(bigBody), rec.Body.Len())
	}
	last := j.List(EventFilter{SinceSeq: int64(MaxEvents + 25)})
	if len(last) != 1 || !last[0].Truncated || len(last[0].RequestBody) != MaxBodyBytes || len(last[0].ResponseBody) != MaxBodyBytes {
		t.Fatalf("expected truncated event with %d byte cap, got len=%d truncated=%v req=%d resp=%d",
			MaxBodyBytes, len(last), last[0].Truncated, len(last[0].RequestBody), len(last[0].ResponseBody))
	}
}

func TestPoolLifecycleAndVerify(t *testing.T) {
	RegisterFactory("echo-test", func(cfg map[string]any) (Service, error) {
		return &echoTestService{secret: "s3cr3t"}, nil
	})
	p := New()
	ctx := context.Background()
	info, err := p.Acquire(ctx, InstanceSpec{Kind: "echo-test", Name: "e1"})
	if err != nil {
		t.Fatalf("acquire failed: %v", err)
	}
	if !strings.HasPrefix(info.URL, "http://127.0.0.1:") {
		t.Fatalf("expected loopback URL, got %q", info.URL)
	}
	if _, ok := p.Get(info.ID); !ok {
		t.Fatalf("expected instance in Get")
	}

	resp, err := http.Post(info.URL+"/hello", "text/plain", strings.NewReader("world"))
	if err != nil {
		t.Fatalf("post failed: %v", err)
	}
	_ = resp.Body.Close()

	minReq, maxReq := 1, 2
	vr, err := p.Verify(info.ID, VerifyRequest{MinRequests: &minReq, MaxRequests: &maxReq, Method: "POST", PathPrefix: "/hel", ForbidStatus5xx: true})
	if err != nil || !vr.OK || vr.Matched != 1 {
		t.Fatalf("verify failed: err=%v res=%+v", err, vr)
	}

	if err := p.SetFaults(info.ID, []FaultRule{{Status: 500, Once: true}}); err != nil {
		t.Fatalf("set faults: %v", err)
	}
	resp2, err := http.Get(info.URL + "/boom")
	if err != nil {
		t.Fatalf("get boom failed: %v", err)
	}
	_ = resp2.Body.Close()
	vr2, _ := p.Verify(info.ID, VerifyRequest{ForbidStatus5xx: true})
	if vr2.OK || len(vr2.Violations) != 1 {
		t.Fatalf("expected 5xx violation, got %+v", vr2)
	}

	if err := p.ClearEvents(info.ID); err != nil {
		t.Fatalf("clear events: %v", err)
	}
	if evs, _ := p.Events(info.ID, EventFilter{}); len(evs) != 0 {
		t.Fatalf("expected 0 events after clear, got %d", len(evs))
	}

	if err := p.Release(ctx, info.ID); err != nil {
		t.Fatalf("release failed: %v", err)
	}
	if _, ok := p.Get(info.ID); ok {
		t.Fatalf("expected instance removed after release")
	}
	if err := p.CloseAll(ctx); err != nil {
		t.Fatalf("closeall failed: %v", err)
	}
}

func TestDynamicSecretRedactionAndJSONFields(t *testing.T) {
	issued := []string{"initial_secret"}
	journal := NewEventJournal()
	h := WrapDynamic(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/mint" {
			dyn := "ghs_inst_DYNAMIC_987654"
			issued = append(issued, dyn)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"token":"` + dyn + `","access_token":"at_123","refresh_token":"rt_456","password":"pw","secret":"sec","apiKey":"ak1","api_key":"ak2"}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("echo:ok"))
	}), NewFaultEngine(), journal, func() []string { return issued })

	req1 := httptest.NewRequest(http.MethodPost, "/mint", nil)
	rec1 := httptest.NewRecorder()
	h.ServeHTTP(rec1, req1)

	req2 := httptest.NewRequest(http.MethodPost, "/use", strings.NewReader(`{"note":"ghs_inst_DYNAMIC_987654"}`))
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)

	evs := journal.List(EventFilter{})
	if len(evs) != 2 {
		t.Fatalf("expected 2 events, got %d", len(evs))
	}
	for _, leak := range []string{"ghs_inst_DYNAMIC_987654", "at_123", "rt_456", `"pw"`, `"sec"`, "ak1", "ak2"} {
		if strings.Contains(evs[0].ResponseBody, leak) {
			t.Fatalf("leaked %q in response body: %s", leak, evs[0].ResponseBody)
		}
	}
	if strings.Contains(evs[1].RequestBody, "ghs_inst_DYNAMIC_987654") {
		t.Fatalf("dynamic secret leaked in subsequent request body: %s", evs[1].RequestBody)
	}
}

func TestVerifyFailsClosedAfterEviction(t *testing.T) {
	RegisterFactory("echo-evict-test", func(cfg map[string]any) (Service, error) {
		return &echoTestService{secret: "s3cr3t"}, nil
	})
	p := New()
	ctx := context.Background()
	info, err := p.Acquire(ctx, InstanceSpec{Kind: "echo-evict-test", Name: "evict"})
	if err != nil {
		t.Fatalf("acquire failed: %v", err)
	}
	defer func() { _ = p.CloseAll(ctx) }()

	mi, _ := p.lookup(info.ID)
	for range MaxEvents + 10 {
		mi.journal.Record(RecordedEvent{Method: "GET", Path: "/ping", Status: 200})
	}
	if got := mi.journal.EvictedCount(); got != 10 {
		t.Fatalf("expected evictedCount=10, got %d", got)
	}

	vr, err := p.Verify(info.ID, VerifyRequest{ForbidStatus5xx: true})
	if err != nil {
		t.Fatalf("verify failed: %v", err)
	}
	if vr.OK || !vr.Truncated || len(vr.Violations) == 0 || !strings.Contains(vr.Violations[0], "evicted 10") {
		t.Fatalf("expected fail-closed truncated verify result, got %+v", vr)
	}

	if err := p.ClearEvents(info.ID); err != nil {
		t.Fatalf("clear events failed: %v", err)
	}
	vrAfter, err := p.Verify(info.ID, VerifyRequest{ForbidStatus5xx: true})
	if err != nil || !vrAfter.OK || vrAfter.Truncated {
		t.Fatalf("expected clean verify after clear, got err=%v res=%+v", err, vrAfter)
	}
}

func TestRedactBodyTruncatedJSONCredential(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "truncated_access_token",
			in:   `{"access_token":"secret-prefix-cut-off`,
			want: `{"access_token":"[REDACTED]`,
		},
		{
			name: "truncated_trailing_escape",
			in:   `{"access_token":"secret-prefix\`,
			want: `{"access_token":"[REDACTED]`,
		},
		{
			name: "closed_quote_preserved",
			in:   `{"access_token":"secret-value","ok":true}`,
			want: `{"access_token":"[REDACTED]","ok":true}`,
		},
		{
			name: "case_insensitive_key",
			in:   `{"API_KEY":"top-secret-cut`,
			want: `{"API_KEY":"[REDACTED]`,
		},
		{
			name: "non_credential_suffix_untouched",
			in:   `{"my_token":"keep-me"}`,
			want: `{"my_token":"keep-me"}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := redactBody(tc.in, nil); got != tc.want {
				t.Fatalf("redactBody(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}
