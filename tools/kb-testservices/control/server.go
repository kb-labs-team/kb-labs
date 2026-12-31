package control

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/kb-labs/kb-testservices/pool"
)

// Server exposes the authenticated loopback control plane for a Pool.
type Server struct {
	pool       *pool.Pool
	adminToken string
	httpServer *http.Server
	ln         net.Listener
	url        string
	done       chan struct{}
}

// ValidateLoopbackAddr checks that addr specifies an explicit loopback host and valid port.
func ValidateLoopbackAddr(addr string) error {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("invalid listen address %q: %w", addr, err)
	}
	if portStr == "" {
		return fmt.Errorf("listen address %q missing port", addr)
	}
	if port, err := strconv.Atoi(portStr); err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("invalid listen port %q", portStr)
	}
	if host == "" {
		return fmt.Errorf("listen address %q must specify an explicit loopback host", addr)
	}
	if strings.EqualFold(host, "localhost") {
		return nil
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("refusing to bind non-loopback host %q (allowed: 127.0.0.1, ::1, localhost)", host)
	}
	return nil
}

// NewServer constructs a control Server bound to a Pool.
// If adminToken is empty, a random 32-byte hex token is generated.
func NewServer(p *pool.Pool, adminToken string) (*Server, error) {
	if adminToken == "" {
		var b [32]byte
		if _, err := rand.Read(b[:]); err != nil {
			return nil, fmt.Errorf("generate admin token: %w", err)
		}
		adminToken = hex.EncodeToString(b[:])
	}

	s := &Server{
		pool:       p,
		adminToken: adminToken,
	}
	s.httpServer = &http.Server{
		Handler:           s.routes(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	return s, nil
}

// Start binds the control server on addr (must be loopback) and begins serving.
func (s *Server) Start(addr string) error {
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	if err := ValidateLoopbackAddr(addr); err != nil {
		return err
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen control server on %s: %w", addr, err)
	}
	s.ln = ln
	s.url = "http://" + ln.Addr().String()
	s.done = make(chan struct{})
	go func() {
		defer close(s.done)
		_ = s.httpServer.Serve(ln)
	}()
	return nil
}

// URL returns the bound base URL of the control server.
func (s *Server) URL() string { return s.url }

// AdminToken returns the Bearer token required for /v1/* routes.
func (s *Server) AdminToken() string { return s.adminToken }

// Handler returns the underlying HTTP handler (useful for unit tests).
func (s *Server) Handler() http.Handler { return s.httpServer.Handler }

// Shutdown gracefully stops the control server.
func (s *Server) Shutdown(ctx context.Context) error {
	if s.httpServer == nil {
		return nil
	}
	err := s.httpServer.Shutdown(ctx)
	if err != nil {
		_ = s.httpServer.Close()
	}
	if s.done != nil {
		select {
		case <-s.done:
		case <-ctx.Done():
			_ = s.httpServer.Close()
		}
	}
	return err
}

func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.handleHealth)

	authed := func(fn http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if !s.checkAdminAuth(r) {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
				return
			}
			fn(w, r)
		}
	}

	mux.HandleFunc("POST /v1/instances", authed(s.handleCreateInstance))
	mux.HandleFunc("GET /v1/instances", authed(s.handleListInstances))
	mux.HandleFunc("GET /v1/instances/{id}", authed(s.handleGetInstance))
	mux.HandleFunc("DELETE /v1/instances/{id}", authed(s.handleDeleteInstance))
	mux.HandleFunc("GET /v1/instances/{id}/events", authed(s.handleGetEvents))
	mux.HandleFunc("DELETE /v1/instances/{id}/events", authed(s.handleClearEvents))
	mux.HandleFunc("GET /v1/instances/{id}/faults", authed(s.handleGetFaults))
	mux.HandleFunc("POST /v1/instances/{id}/faults", authed(s.handleSetFaults))
	mux.HandleFunc("POST /v1/instances/{id}/verify", authed(s.handleVerify))
	mux.HandleFunc("POST /v1/instances/{id}/github/emit-webhook", authed(s.handleEmitWebhook))
	mux.HandleFunc("POST /v1/instances/{id}/releases/index", authed(s.handleSetReleasesIndex))

	return mux
}

func (s *Server) checkAdminAuth(r *http.Request) bool {
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "Bearer ") {
		return false
	}
	tok := strings.TrimPrefix(auth, "Bearer ")
	return subtle.ConstantTimeCompare([]byte(tok), []byte(s.adminToken)) == 1
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"schema":    pool.SchemaV1,
		"instances": s.pool.Count(),
	})
}

func (s *Server) handleCreateInstance(w http.ResponseWriter, r *http.Request) {
	var spec pool.InstanceSpec
	if err := json.NewDecoder(r.Body).Decode(&spec); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if spec.Kind == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "kind is required"})
		return
	}
	info, err := s.pool.Acquire(r.Context(), spec)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusCreated, info)
}

func (s *Server) handleListInstances(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"instances": s.pool.List(),
	})
}

func (s *Server) handleGetInstance(w http.ResponseWriter, r *http.Request) {
	info, ok := s.pool.Get(r.PathValue("id"))
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "instance not found"})
		return
	}
	writeJSON(w, http.StatusOK, info)
}

func (s *Server) handleDeleteInstance(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.pool.Release(r.Context(), id); err != nil {
		if errors.Is(err, pool.ErrNotFound) {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"deleted": true,
		"id":      id,
	})
}

func (s *Server) handleGetEvents(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var filter pool.EventFilter
	if raw := q.Get("sinceSeq"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid sinceSeq"})
			return
		}
		filter.SinceSeq = n
	}
	filter.Method = q.Get("method")
	filter.PathPrefix = q.Get("pathPrefix")

	events, err := s.pool.Events(r.PathValue("id"), filter)
	if err != nil {
		writePoolError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"events": events,
	})
}

func (s *Server) handleClearEvents(w http.ResponseWriter, r *http.Request) {
	if err := s.pool.ClearEvents(r.PathValue("id")); err != nil {
		writePoolError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"cleared": true})
}

func (s *Server) handleGetFaults(w http.ResponseWriter, r *http.Request) {
	rules, err := s.pool.GetFaults(r.PathValue("id"))
	if err != nil {
		writePoolError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rules": rules})
}

func (s *Server) handleSetFaults(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Rules []pool.FaultRule `json:"rules"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	id := r.PathValue("id")
	if err := s.pool.SetFaults(id, body.Rules); err != nil {
		writePoolError(w, err)
		return
	}
	rules, err := s.pool.GetFaults(id)
	if err != nil {
		writePoolError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rules": rules})
}

func (s *Server) handleVerify(w http.ResponseWriter, r *http.Request) {
	var req pool.VerifyRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	res, err := s.pool.Verify(r.PathValue("id"), req)
	if err != nil {
		writePoolError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleEmitWebhook(w http.ResponseWriter, r *http.Request) {
	var req pool.EmitWebhookRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	res, err := s.pool.EmitWebhook(r.Context(), r.PathValue("id"), req)
	if err != nil {
		writePoolError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSetReleasesIndex(w http.ResponseWriter, r *http.Request) {
	var body json.RawMessage
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if err := s.pool.SetReleasesIndex(r.PathValue("id"), body); err != nil {
		writePoolError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func writePoolError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, pool.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.Is(err, pool.ErrUnsupported):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
