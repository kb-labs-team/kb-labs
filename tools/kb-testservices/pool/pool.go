package pool

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

var (
	// ErrNotFound indicates the requested instance does not exist.
	ErrNotFound = errors.New("instance not found")
	// ErrUnsupported indicates the requested operation is not supported by this service kind.
	ErrUnsupported = errors.New("operation not supported by service")

	registryMu sync.RWMutex
	factories  = make(map[ServiceKind]Factory)
)

// RegisterFactory registers a Service constructor for a ServiceKind.
func RegisterFactory(kind ServiceKind, factory Factory) {
	registryMu.Lock()
	defer registryMu.Unlock()
	factories[kind] = factory
}

// GetFactory retrieves a registered Service constructor.
func GetFactory(kind ServiceKind) (Factory, bool) {
	registryMu.RLock()
	defer registryMu.RUnlock()
	f, ok := factories[kind]
	return f, ok
}

type managedInstance struct {
	info    InstanceInfo
	service Service
	faults  *FaultEngine
	journal *EventJournal
	server  *http.Server
	ln      net.Listener
	done    chan struct{}
}

// Pool manages live loopback HTTP protocol service instances.
type Pool struct {
	mu        sync.RWMutex
	instances map[string]*managedInstance
}

// New returns an empty Pool.
func New() *Pool {
	return &Pool{
		instances: make(map[string]*managedInstance),
	}
}

// Acquire starts a new instance of spec.Kind on an ephemeral 127.0.0.1:0 port.
func (p *Pool) Acquire(_ context.Context, spec InstanceSpec) (InstanceInfo, error) {
	factory, ok := GetFactory(spec.Kind)
	if !ok {
		return InstanceInfo{}, fmt.Errorf("unknown service kind %q", spec.Kind)
	}
	svc, err := factory(spec.Config)
	if err != nil {
		return InstanceInfo{}, fmt.Errorf("create %s service: %w", spec.Kind, err)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return InstanceInfo{}, fmt.Errorf("listen on loopback: %w", err)
	}

	faults := NewFaultEngine()
	journal := NewEventJournal()
	wrapped := WrapDynamic(svc.Handler(), faults, journal, svc.Secrets)

	srv := &http.Server{
		Handler:           wrapped,
		ReadHeaderTimeout: 10 * time.Second,
	}

	id := newInstanceID(spec.Kind)
	baseURL := "http://" + ln.Addr().String()
	env := svc.Env(baseURL)
	if env == nil {
		env = map[string]string{}
	} else {
		cp := make(map[string]string, len(env))
		maps.Copy(cp, env)
		env = cp
	}

	info := InstanceInfo{
		ID:        id,
		Kind:      spec.Kind,
		Name:      spec.Name,
		URL:       baseURL,
		Env:       env,
		CreatedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}

	mi := &managedInstance{
		info:    info,
		service: svc,
		faults:  faults,
		journal: journal,
		server:  srv,
		ln:      ln,
		done:    make(chan struct{}),
	}

	p.mu.Lock()
	p.instances[id] = mi
	p.mu.Unlock()

	go func() {
		defer close(mi.done)
		_ = srv.Serve(ln)
	}()

	return cloneInstanceInfo(info), nil
}

// List returns metadata for all active instances sorted by creation order / ID.
func (p *Pool) List() []InstanceInfo {
	p.mu.RLock()
	out := make([]InstanceInfo, 0, len(p.instances))
	for _, mi := range p.instances {
		out = append(out, cloneInstanceInfo(mi.info))
	}
	p.mu.RUnlock()

	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt == out[j].CreatedAt {
			return out[i].ID < out[j].ID
		}
		return out[i].CreatedAt < out[j].CreatedAt
	})
	return out
}

// Count returns the number of active instances.
func (p *Pool) Count() int {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return len(p.instances)
}

// Get returns metadata for a single active instance.
func (p *Pool) Get(id string) (InstanceInfo, bool) {
	p.mu.RLock()
	mi, ok := p.instances[id]
	p.mu.RUnlock()
	if !ok {
		return InstanceInfo{}, false
	}
	return cloneInstanceInfo(mi.info), true
}

// Events returns recorded events for an instance matching filter.
func (p *Pool) Events(id string, filter EventFilter) ([]RecordedEvent, error) {
	mi, ok := p.lookup(id)
	if !ok {
		return nil, ErrNotFound
	}
	return mi.journal.List(filter), nil
}

// ClearEvents clears recorded events for an instance.
func (p *Pool) ClearEvents(id string) error {
	mi, ok := p.lookup(id)
	if !ok {
		return ErrNotFound
	}
	mi.journal.Clear()
	return nil
}

// SetFaults replaces the active fault injection rules for an instance.
func (p *Pool) SetFaults(id string, rules []FaultRule) error {
	mi, ok := p.lookup(id)
	if !ok {
		return ErrNotFound
	}
	mi.faults.SetRules(rules)
	return nil
}

// GetFaults returns the active fault injection rules for an instance.
func (p *Pool) GetFaults(id string) ([]FaultRule, error) {
	mi, ok := p.lookup(id)
	if !ok {
		return nil, ErrNotFound
	}
	return mi.faults.Rules(), nil
}

// Verify checks an instance's recorded events against the requested assertions.
func (p *Pool) Verify(id string, req VerifyRequest) (VerifyResult, error) {
	mi, ok := p.lookup(id)
	if !ok {
		return VerifyResult{}, ErrNotFound
	}

	events := mi.journal.List(EventFilter{
		Method:     req.Method,
		PathPrefix: req.PathPrefix,
	})
	matched := len(events)
	violations := make([]string, 0)
	truncated := false
	if evicted := mi.journal.EvictedCount(); evicted > 0 {
		truncated = true
		violations = append(violations, fmt.Sprintf("event journal evicted %d earlier events; verification incomplete", evicted))
	}

	if req.MinRequests != nil && matched < *req.MinRequests {
		violations = append(violations, fmt.Sprintf("matched %d requests, expected at least %d", matched, *req.MinRequests))
	}
	if req.MaxRequests != nil && matched > *req.MaxRequests {
		violations = append(violations, fmt.Sprintf("matched %d requests, expected at most %d", matched, *req.MaxRequests))
	}
	if req.ForbidStatus5xx {
		for _, ev := range events {
			if ev.Status >= 500 && ev.Status <= 599 {
				violations = append(violations, fmt.Sprintf("event seq=%d %s %s returned %d", ev.Seq, ev.Method, ev.Path, ev.Status))
			}
		}
	}

	return VerifyResult{
		OK:         len(violations) == 0,
		Matched:    matched,
		Violations: violations,
		Truncated:  truncated,
	}, nil
}

// EmitWebhook invokes WebhookEmitter on the specified instance.
func (p *Pool) EmitWebhook(ctx context.Context, id string, req EmitWebhookRequest) (EmitWebhookResult, error) {
	mi, ok := p.lookup(id)
	if !ok {
		return EmitWebhookResult{}, ErrNotFound
	}
	emitter, ok := mi.service.(WebhookEmitter)
	if !ok {
		return EmitWebhookResult{}, fmt.Errorf("%w: %s", ErrUnsupported, mi.info.Kind)
	}
	return emitter.EmitWebhook(ctx, req)
}

// SetReleasesIndex updates the served release-index.json on a releases instance.
func (p *Pool) SetReleasesIndex(id string, index any) error {
	mi, ok := p.lookup(id)
	if !ok {
		return ErrNotFound
	}
	updater, ok := mi.service.(ReleasesIndexUpdater)
	if !ok {
		return fmt.Errorf("%w: %s", ErrUnsupported, mi.info.Kind)
	}
	return updater.SetIndex(index)
}

// Release stops and removes an active instance.
func (p *Pool) Release(ctx context.Context, id string) error {
	p.mu.Lock()
	mi, ok := p.instances[id]
	if ok {
		delete(p.instances, id)
	}
	p.mu.Unlock()
	if !ok {
		return ErrNotFound
	}
	return shutdownInstance(ctx, mi)
}

// CloseAll stops and removes all active instances.
func (p *Pool) CloseAll(ctx context.Context) error {
	p.mu.Lock()
	list := make([]*managedInstance, 0, len(p.instances))
	for id, mi := range p.instances {
		list = append(list, mi)
		delete(p.instances, id)
	}
	p.mu.Unlock()

	var firstErr error
	for _, mi := range list {
		if err := shutdownInstance(ctx, mi); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (p *Pool) lookup(id string) (*managedInstance, bool) {
	p.mu.RLock()
	mi, ok := p.instances[id]
	p.mu.RUnlock()
	return mi, ok
}

func shutdownInstance(ctx context.Context, mi *managedInstance) error {
	err := mi.server.Shutdown(ctx)
	if err != nil {
		_ = mi.server.Close()
	}
	select {
	case <-mi.done:
	case <-ctx.Done():
		_ = mi.server.Close()
	}
	return err
}

func cloneInstanceInfo(info InstanceInfo) InstanceInfo {
	if info.Env != nil {
		cp := make(map[string]string, len(info.Env))
		maps.Copy(cp, info.Env)
		info.Env = cp
	}
	return info
}

func newInstanceID(kind ServiceKind) string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%s-%d", kind, time.Now().UnixNano())
	}
	return fmt.Sprintf("%s-%s", strings.ToLower(string(kind)), hex.EncodeToString(b[:]))
}
