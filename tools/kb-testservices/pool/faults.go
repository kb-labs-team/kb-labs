package pool

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"maps"
	"math"
	"net"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// MaxEvents is the bounded ring capacity of an EventJournal.
	MaxEvents = 500
	// MaxBodyBytes caps captured request and response bodies per event.
	MaxBodyBytes = 64 * 1024
)

var (
	sensitiveHeaders = map[string]struct{}{
		"authorization":        {},
		"x-api-key":            {},
		"cookie":               {},
		"set-cookie":           {},
		"x-amz-security-token": {},
	}
	telegramBotPathRe    = regexp.MustCompile(`/bot[^/]+`)
	sensitiveJSONFieldRe = regexp.MustCompile(`(?i)("?\b(?:token|access_token|refresh_token|password|secret|apiKey|api_key)\b"?\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*\\?)("?)`)
)

type activeFaultRule struct {
	rule      FaultRule
	hasLimit  bool
	remaining int
}

// FaultEngine evaluates and consumes fault injection rules in a thread-safe manner.
type FaultEngine struct {
	mu    sync.Mutex
	rules []activeFaultRule
}

// NewFaultEngine returns an empty FaultEngine.
func NewFaultEngine() *FaultEngine {
	return &FaultEngine{}
}

// SetRules replaces the active fault rule set.
func (fe *FaultEngine) SetRules(rules []FaultRule) {
	fe.mu.Lock()
	defer fe.mu.Unlock()

	fe.rules = make([]activeFaultRule, 0, len(rules))
	for _, r := range rules {
		cp := cloneFaultRule(r)
		ar := activeFaultRule{rule: cp}
		if cp.Once {
			ar.hasLimit = true
			ar.remaining = 1
		} else if cp.Count > 0 {
			ar.hasLimit = true
			ar.remaining = cp.Count
		}
		fe.rules = append(fe.rules, ar)
	}
}

// Rules returns a copy of all configured fault rules.
func (fe *FaultEngine) Rules() []FaultRule {
	fe.mu.Lock()
	defer fe.mu.Unlock()

	out := make([]FaultRule, len(fe.rules))
	for i, ar := range fe.rules {
		out[i] = cloneFaultRule(ar.rule)
	}
	return out
}

// Match returns the first matching active fault rule and consumes one hit if limited.
func (fe *FaultEngine) Match(r *http.Request) (FaultRule, bool) {
	fe.mu.Lock()
	defer fe.mu.Unlock()

	for i := range fe.rules {
		ar := &fe.rules[i]
		if ar.hasLimit && ar.remaining <= 0 {
			continue
		}
		if ar.rule.Method != "" && !strings.EqualFold(ar.rule.Method, r.Method) {
			continue
		}
		if ar.rule.PathExact != "" && r.URL.Path != ar.rule.PathExact {
			continue
		}
		if ar.rule.PathPrefix != "" && !strings.HasPrefix(r.URL.Path, ar.rule.PathPrefix) {
			continue
		}
		if ar.hasLimit {
			ar.remaining--
		}
		return cloneFaultRule(ar.rule), true
	}
	return FaultRule{}, false
}

func cloneFaultRule(r FaultRule) FaultRule {
	if r.Headers != nil {
		cp := make(map[string]string, len(r.Headers))
		maps.Copy(cp, r.Headers)
		r.Headers = cp
	}
	return r
}

func faultLabel(rule FaultRule) string {
	if rule.Name != "" {
		return rule.Name
	}
	if rule.Drop {
		return "drop"
	}
	if rule.Status > 0 {
		return "status-" + strconv.Itoa(rule.Status)
	}
	if rule.DelayMs > 0 {
		return "delay-" + strconv.Itoa(rule.DelayMs) + "ms"
	}
	return "fault"
}

func waitFaultDelay(ctx context.Context, delayMs int) error {
	if delayMs <= 0 {
		return nil
	}
	timer := time.NewTimer(time.Duration(delayMs) * time.Millisecond)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// ApplyFault applies a matched FaultRule to the HTTP response.
// Returns (handled=true) if the rule terminated the response (status/body/retry-after/drop/cancel).
// If only DelayMs (and optional headers) were configured, ApplyFault returns (handled=false)
// so the caller can proceed to the wrapped handler.
func ApplyFault(w http.ResponseWriter, r *http.Request, rule FaultRule) (status int, body string, dropped bool, handled bool, err error) {
	if delayErr := waitFaultDelay(r.Context(), rule.DelayMs); delayErr != nil {
		return 0, "", true, true, delayErr
	}

	if rule.Drop {
		if hj, ok := w.(http.Hijacker); ok {
			conn, _, hijackErr := hj.Hijack()
			if hijackErr == nil {
				_ = conn.Close()
				return 0, "", true, true, nil
			}
		}
		return 0, "", true, true, http.ErrAbortHandler
	}

	for k, v := range rule.Headers {
		w.Header().Set(k, v)
	}
	if rule.RetryAfterMs > 0 {
		secs := int(math.Ceil(float64(rule.RetryAfterMs) / 1000.0))
		if secs < 1 {
			secs = 1
		}
		w.Header().Set("Retry-After", strconv.Itoa(secs))
	}

	if rule.Status == 0 && rule.Body == "" && rule.RetryAfterMs == 0 {
		return 0, "", false, false, nil
	}

	status = rule.Status
	if status == 0 {
		status = http.StatusInternalServerError
	}
	w.WriteHeader(status)
	if rule.Body != "" {
		_, _ = io.WriteString(w, rule.Body)
	}
	return status, rule.Body, false, true, nil
}

// EventJournal stores a bounded list of redacted HTTP events.
type EventJournal struct {
	mu           sync.Mutex
	max          int
	nextSeq      int64
	evictedCount int
	events       []RecordedEvent
}

// NewEventJournal returns an EventJournal bounded to MaxEvents.
func NewEventJournal() *EventJournal {
	return &EventJournal{
		max:     MaxEvents,
		nextSeq: 1,
		events:  make([]RecordedEvent, 0, 64),
	}
}

// Record appends an event, assigning a monotonic sequence number.
func (j *EventJournal) Record(ev RecordedEvent) RecordedEvent {
	j.mu.Lock()
	defer j.mu.Unlock()

	ev.Seq = j.nextSeq
	j.nextSeq++
	if ev.Timestamp == "" {
		ev.Timestamp = time.Now().UTC().Format(time.RFC3339Nano)
	}
	if ev.Headers != nil {
		cp := make(map[string]string, len(ev.Headers))
		maps.Copy(cp, ev.Headers)
		ev.Headers = cp
	}
	if len(j.events) >= j.max {
		copy(j.events, j.events[1:])
		j.events[len(j.events)-1] = ev
		j.evictedCount++
	} else {
		j.events = append(j.events, ev)
	}
	return ev
}

// EvictedCount returns how many earlier events were dropped from the ring since the last Clear.
func (j *EventJournal) EvictedCount() int {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.evictedCount
}

// List returns events matching the optional filter.
func (j *EventJournal) List(filter EventFilter) []RecordedEvent {
	j.mu.Lock()
	defer j.mu.Unlock()

	out := make([]RecordedEvent, 0, len(j.events))
	for _, ev := range j.events {
		if filter.SinceSeq > 0 && ev.Seq <= filter.SinceSeq {
			continue
		}
		if filter.Method != "" && !strings.EqualFold(ev.Method, filter.Method) {
			continue
		}
		if filter.PathPrefix != "" && !strings.HasPrefix(ev.Path, filter.PathPrefix) {
			continue
		}
		cp := ev
		if ev.Headers != nil {
			h := make(map[string]string, len(ev.Headers))
			maps.Copy(h, ev.Headers)
			cp.Headers = h
		}
		out = append(out, cp)
	}
	return out
}

// Clear removes all stored events while keeping sequence numbers monotonic.
func (j *EventJournal) Clear() {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.events = j.events[:0]
	j.evictedCount = 0
}

// Wrap returns an http.Handler that applies fault injection and records every request/response.
func Wrap(handler http.Handler, faults *FaultEngine, journal *EventJournal, secretValues ...string) http.Handler {
	secrets := prepareSecrets(secretValues)
	return WrapDynamic(handler, faults, journal, func() []string { return secrets })
}

// WrapDynamic returns an http.Handler like Wrap, calling secretsFn on each request
// so dynamically issued credentials (e.g. GitHub installation tokens) are redacted.
func WrapDynamic(handler http.Handler, faults *FaultEngine, journal *EventJournal, secretsFn func() []string) http.Handler {
	getSecrets := func() []string {
		if secretsFn == nil {
			return nil
		}
		return prepareSecrets(secretsFn())
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()

		reqBody, reqTrunc := peekRequestBody(r, MaxBodyBytes)
		rec := &capturingResponseWriter{
			ResponseWriter: w,
			maxBytes:       MaxBodyBytes,
		}

		var faultApplied string
		if faults != nil {
			if rule, ok := faults.Match(r); ok {
				faultApplied = faultLabel(rule)
				if rule.Drop {
					delayErr := waitFaultDelay(r.Context(), rule.DelayMs)
					if journal != nil {
						secrets := getSecrets()
						journal.Record(RecordedEvent{
							Method:       r.Method,
							Path:         redactPath(r.URL.Path, secrets),
							Query:        redactSecrets(r.URL.RawQuery, secrets),
							Status:       0,
							DurationMs:   time.Since(start).Milliseconds(),
							FaultApplied: faultApplied,
							Headers:      redactHeaders(r.Header, secrets),
							RequestBody:  redactBody(reqBody, secrets),
							ResponseBody: "",
							Truncated:    reqTrunc,
						})
					}
					if delayErr != nil {
						return
					}
					_, _, _, _, err := ApplyFault(rec, r, FaultRule{Drop: true})
					if errors.Is(err, http.ErrAbortHandler) {
						panic(http.ErrAbortHandler)
					}
					return
				}
				status, body, _, handled, err := ApplyFault(rec, r, rule)
				if handled {
					respBody := body
					respTrunc := false
					if len(respBody) > MaxBodyBytes {
						respBody = respBody[:MaxBodyBytes]
						respTrunc = true
					}
					if journal != nil {
						secrets := getSecrets()
						journal.Record(RecordedEvent{
							Method:       r.Method,
							Path:         redactPath(r.URL.Path, secrets),
							Query:        redactSecrets(r.URL.RawQuery, secrets),
							Status:       status,
							DurationMs:   time.Since(start).Milliseconds(),
							FaultApplied: faultApplied,
							Headers:      redactHeaders(r.Header, secrets),
							RequestBody:  redactBody(reqBody, secrets),
							ResponseBody: redactBody(respBody, secrets),
							Truncated:    reqTrunc || respTrunc,
						})
					}
					if errors.Is(err, http.ErrAbortHandler) {
						panic(http.ErrAbortHandler)
					}
					return
				}
			}
		}

		handler.ServeHTTP(rec, r)

		status := rec.status
		if status == 0 {
			status = http.StatusOK
		}
		if journal != nil {
			secrets := getSecrets()
			journal.Record(RecordedEvent{
				Method:       r.Method,
				Path:         redactPath(r.URL.Path, secrets),
				Query:        redactSecrets(r.URL.RawQuery, secrets),
				Status:       status,
				DurationMs:   time.Since(start).Milliseconds(),
				FaultApplied: faultApplied,
				Headers:      redactHeaders(r.Header, secrets),
				RequestBody:  redactBody(reqBody, secrets),
				ResponseBody: redactBody(rec.bodyString(), secrets),
				Truncated:    reqTrunc || rec.truncated,
			})
		}
	})
}

func prepareSecrets(values []string) []string {
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, v := range values {
		if v == "" {
			continue
		}
		if _, exists := seen[v]; exists {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool {
		return len(out[i]) > len(out[j])
	})
	return out
}

func redactSecrets(s string, secrets []string) string {
	if s == "" || len(secrets) == 0 {
		return s
	}
	for _, secret := range secrets {
		if strings.Contains(s, secret) {
			s = strings.ReplaceAll(s, secret, "[REDACTED]")
		}
	}
	return s
}

func redactBody(s string, secrets []string) string {
	if s == "" {
		return s
	}
	s = sensitiveJSONFieldRe.ReplaceAllString(s, "${1}[REDACTED]${3}")
	return redactSecrets(s, secrets)
}

func redactPath(p string, secrets []string) string {
	if strings.Contains(p, "/bot") {
		p = telegramBotPathRe.ReplaceAllString(p, "/bot[REDACTED]")
	}
	return redactSecrets(p, secrets)
}

func redactHeaders(h http.Header, secrets []string) map[string]string {
	if len(h) == 0 {
		return nil
	}
	out := make(map[string]string, len(h))
	for k, vals := range h {
		lk := strings.ToLower(k)
		if _, sensitive := sensitiveHeaders[lk]; sensitive {
			out[lk] = "[REDACTED]"
			continue
		}
		joined := strings.Join(vals, ", ")
		out[lk] = redactSecrets(joined, secrets)
	}
	return out
}

func peekRequestBody(r *http.Request, limit int) (string, bool) {
	if r.Body == nil || r.Body == http.NoBody {
		return "", false
	}
	buf, err := io.ReadAll(io.LimitReader(r.Body, int64(limit)+1))
	if err != nil {
		return "", false
	}
	r.Body = &restoredReadCloser{
		Reader: io.MultiReader(bytes.NewReader(buf), r.Body),
		Closer: r.Body,
	}
	if len(buf) > limit {
		return string(buf[:limit]), true
	}
	return string(buf), false
}

type restoredReadCloser struct {
	io.Reader
	io.Closer
}

type capturingResponseWriter struct {
	http.ResponseWriter
	status    int
	wroteHdr  bool
	buf       bytes.Buffer
	maxBytes  int
	truncated bool
}

func (w *capturingResponseWriter) WriteHeader(code int) {
	if w.wroteHdr {
		return
	}
	w.status = code
	w.wroteHdr = true
	w.ResponseWriter.WriteHeader(code)
}

func (w *capturingResponseWriter) Write(p []byte) (int, error) {
	if !w.wroteHdr {
		w.WriteHeader(http.StatusOK)
	}
	if w.buf.Len() < w.maxBytes {
		rem := w.maxBytes - w.buf.Len()
		if len(p) > rem {
			w.buf.Write(p[:rem])
			w.truncated = true
		} else {
			w.buf.Write(p)
		}
	} else if len(p) > 0 {
		w.truncated = true
	}
	return w.ResponseWriter.Write(p)
}

func (w *capturingResponseWriter) Flush() {
	if fl, ok := w.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

func (w *capturingResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("underlying ResponseWriter does not support hijacking")
	}
	return hj.Hijack()
}

func (w *capturingResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *capturingResponseWriter) bodyString() string {
	return w.buf.String()
}
