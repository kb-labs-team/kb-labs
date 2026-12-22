package clitest

import (
	"sort"
	"strings"
	"sync"
)

const redactedMarker = "[REDACTED]"

type secretTracker struct {
	mu          sync.RWMutex
	secrets     []string // unique non-empty secrets sorted longest-first
	seen        map[string]struct{}
	maxLen      int
	extraRedact func(string) string
}

func newSecretTracker(initial []string, extraRedact func(string) string) *secretTracker {
	t := &secretTracker{
		seen:        make(map[string]struct{}, len(initial)),
		extraRedact: extraRedact,
	}
	for _, s := range initial {
		t.add(s)
	}
	return t
}

func (t *secretTracker) add(secret string) {
	if secret == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.seen[secret]; ok {
		return
	}
	t.seen[secret] = struct{}{}
	t.secrets = append(t.secrets, secret)
	sort.Slice(t.secrets, func(i, j int) bool {
		if len(t.secrets[i]) != len(t.secrets[j]) {
			return len(t.secrets[i]) > len(t.secrets[j])
		}
		return t.secrets[i] < t.secrets[j]
	})
	if len(secret) > t.maxLen {
		t.maxLen = len(secret)
	}
}

func (t *secretTracker) maxSecretLen() int {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.maxLen
}

func (t *secretTracker) redact(s string) string {
	if s == "" {
		return ""
	}
	t.mu.RLock()
	secrets := append([]string(nil), t.secrets...)
	extra := t.extraRedact
	t.mu.RUnlock()

	out := s
	for _, secret := range secrets {
		if secret != "" {
			out = strings.ReplaceAll(out, secret, redactedMarker)
		}
	}
	if extra != nil {
		out = extra(out)
	}
	return out
}

func (t *secretTracker) findLeak(raw string) (index int, length int, leaked bool) {
	if raw == "" {
		return 0, 0, false
	}
	t.mu.RLock()
	secrets := append([]string(nil), t.secrets...)
	t.mu.RUnlock()

	for i, secret := range secrets {
		if secret != "" && strings.Contains(raw, secret) {
			return i, len(secret), true
		}
	}
	return 0, 0, false
}
