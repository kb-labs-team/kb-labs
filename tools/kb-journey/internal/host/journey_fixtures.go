package host

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// LoopbackFixture represents a lightweight in-process loopback HTTP fixture server.
type LoopbackFixture struct {
	URL    string
	server *http.Server
	ln     net.Listener
}

// Close shuts down the fixture server.
func (f *LoopbackFixture) Close() error {
	if f == nil || f.server == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err := f.server.Shutdown(ctx)
	if err != nil {
		_ = f.ln.Close()
	}
	return err
}

func startLoopbackHTTP(handler http.Handler) (*LoopbackFixture, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen loopback fixture: %w", err)
	}
	fx := &LoopbackFixture{
		URL: fmt.Sprintf("http://%s", ln.Addr().String()),
		ln:  ln,
	}
	fx.server = &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		_ = fx.server.Serve(ln)
	}()
	return fx, nil
}

// defaultTamperedMarketplaceAdapter is a Marketplace-only default package from
// tools/kb-create/config/platform-release.jsonc (not a platform core adapter),
// so platform download succeeds while Marketplace install/integrity fails closed.
const defaultTargetMarketplaceAdapter = "@kb-labs/adapters-openai"

func isTargetMarketplaceAdapterPath(r *http.Request) bool {
	candidates := []string{r.URL.RawPath, r.URL.Path}
	for _, raw := range candidates {
		if raw == "" {
			continue
		}
		lower := strings.ToLower(raw)
		if unescaped, err := url.PathUnescape(raw); err == nil {
			lower = strings.ToLower(unescaped)
		}
		if strings.Contains(lower, defaultTargetMarketplaceAdapter) || strings.Contains(lower, "adapters-openai-") {
			return true
		}
	}
	return false
}

func proxyRegistryRequest(w http.ResponseWriter, r *http.Request, upstreamBase, fixtureBase string) {
	targetURL := strings.TrimRight(upstreamBase, "/") + r.URL.RequestURI()
	req, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, nil)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": fmt.Sprintf("build upstream registry request: %v", err)})
		return
	}
	for _, hdr := range []string{"Accept", "Authorization", "User-Agent"} {
		if v := r.Header.Get(hdr); v != "" {
			req.Header.Set(hdr, v)
		}
	}
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": fmt.Sprintf("upstream registry request failed: %v", err)})
		return
	}
	defer resp.Body.Close()
	ct := resp.Header.Get("Content-Type")
	if ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	if r.Method == http.MethodHead {
		w.WriteHeader(resp.StatusCode)
		return
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": fmt.Sprintf("read upstream registry response: %v", err)})
		return
	}
	normUpstream := strings.TrimRight(upstreamBase, "/")
	if !strings.HasSuffix(strings.ToLower(r.URL.Path), ".tgz") && strings.Contains(strings.ToLower(ct), "json") && normUpstream != "" && fixtureBase != "" {
		body = bytes.ReplaceAll(body, []byte(normUpstream), []byte(fixtureBase))
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(body)
}

func firstNonEmptyURL(urls []string) string {
	for _, u := range urls {
		if trimmed := strings.TrimRight(strings.TrimSpace(u), "/"); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

// StartMissingRegistryFixture starts a loopback HTTP server returning 404 for
// missing default-adapter requests (KB_MISSING_DEFAULT_REGISTRY). When an
// upstreamURL is provided, only requests targeting defaultTargetMarketplaceAdapter
// return 404 and all other requests are reverse-proxied to upstreamURL with
// metadata tarball URLs rewritten to this fixture.
func StartMissingRegistryFixture(upstreamURL ...string) (*LoopbackFixture, error) {
	upstream := firstNonEmptyURL(upstreamURL)
	var fx *LoopbackFixture
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if upstream == "" || isTargetMarketplaceAdapterPath(r) {
			writeJSON(w, http.StatusNotFound, map[string]any{
				"error": "Not found: default registry fixture intentionally missing",
			})
			return
		}
		proxyRegistryRequest(w, r, upstream, fx.URL)
	})
	var err error
	fx, err = startLoopbackHTTP(handler)
	return fx, err
}

// StartTamperedRegistryFixture starts a loopback npm/release registry whose
// tarball integrity SHA-512 intentionally mismatches the served bytes so
// integrity checks fail closed (KB_TAMPERED_DEFAULT_REGISTRY). When an
// upstreamURL is provided, only .tgz requests for defaultTargetMarketplaceAdapter
// are corrupted and all other requests are reverse-proxied to upstreamURL with
// metadata tarball URLs rewritten to this fixture.
func StartTamperedRegistryFixture(upstreamURL ...string) (*LoopbackFixture, error) {
	upstream := firstNonEmptyURL(upstreamURL)
	var fx *LoopbackFixture
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if upstream != "" {
			if strings.HasSuffix(strings.ToLower(r.URL.Path), ".tgz") && isTargetMarketplaceAdapterPath(r) {
				w.Header().Set("Content-Type", "application/gzip")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("tampered-archive-bytes-mismatching-integrity"))
				return
			}
			proxyRegistryRequest(w, r, upstream, fx.URL)
			return
		}
		if strings.HasSuffix(r.URL.Path, ".tgz") {
			w.Header().Set("Content-Type", "application/gzip")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("tampered-archive-bytes-mismatching-integrity"))
			return
		}
		if strings.Contains(r.URL.Path, "release-index") {
			writeJSON(w, http.StatusOK, map[string]any{
				"schema": "kb.release-index/v1",
				"channels": map[string]any{
					"stable": "9.9.9-tampered",
				},
				"artifacts": []map[string]any{
					{
						"package":   "@kb-labs/tampered-fixture",
						"version":   "9.9.9-tampered",
						"integrity": "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
					},
				},
			})
			return
		}
		pkg := strings.TrimPrefix(r.URL.Path, "/")
		if pkg == "" {
			pkg = "@kb-labs/tampered-fixture"
		}
		tarballURL := fx.URL + "/tarballs/tampered.tgz"
		writeJSON(w, http.StatusOK, map[string]any{
			"name": pkg,
			"dist-tags": map[string]any{
				"latest": "9.9.9-tampered",
			},
			"versions": map[string]any{
				"9.9.9-tampered": map[string]any{
					"name":    pkg,
					"version": "9.9.9-tampered",
					"dist": map[string]any{
						"tarball":   tarballURL,
						"integrity": "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
					},
				},
			},
		})
	})
	var err error
	fx, err = startLoopbackHTTP(handler)
	return fx, err
}

// StartAutomationWebhookFixture starts a loopback webhook receiver for
// automation trigger delivery tests (KB_JOURNEY_AUTOMATION_WEBHOOK_URL).
func StartAutomationWebhookFixture() (*LoopbackFixture, error) {
	return startLoopbackHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
			return
		}
		var payload map[string]any
		_ = json.NewDecoder(r.Body).Decode(&payload)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"received": true,
			"grantId":  payload["grantId"],
		})
	}))
}

// StartStagedBinaryFixture starts a loopback HTTP server serving checksum-verified
// release binary assets (such as kb-create-<os>-<arch>) staged under candidateDirs.
// Requests follow `<base>/<tag>/<asset>` (matching kb-create resolve.go) or `<base>/<asset>`.
func StartStagedBinaryFixture(candidateDirs ...string) (*LoopbackFixture, error) {
	assets := make(map[string]string)
	for _, dir := range candidateDirs {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		info, err := os.Stat(dir)
		if err != nil || !info.IsDir() {
			continue
		}
		_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, walkErr error) error {
			if walkErr != nil || d.IsDir() {
				return nil
			}
			name := d.Name()
			if !strings.HasPrefix(name, "kb-create") && !strings.HasPrefix(name, "kb-dev") && name != "checksums.txt" {
				return nil
			}
			if _, exists := assets[name]; !exists {
				assets[name] = p
			}
			return nil
		})
	}
	return startLoopbackHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		if len(parts) == 0 || parts[len(parts)-1] == "" {
			http.NotFound(w, r)
			return
		}
		assetName := parts[len(parts)-1]
		if assetName == "checksums.txt" {
			targetCreate := fmt.Sprintf("kb-create-%s-%s", runtime.GOOS, runtime.GOARCH)
			var existing string
			if existingPath, ok := assets["checksums.txt"]; ok {
				if raw, err := os.ReadFile(existingPath); err == nil {
					existing = string(raw)
					if strings.Contains(existing, targetCreate) {
						http.ServeFile(w, r, existingPath)
						return
					}
				}
			}
			var buf strings.Builder
			if existing != "" {
				buf.WriteString(strings.TrimRight(existing, "\r\n"))
				buf.WriteByte('\n')
			}
			for _, baseName := range []string{"kb-create", "kb-dev"} {
				p := assets[baseName]
				if p == "" {
					continue
				}
				raw, err := os.ReadFile(p)
				if err != nil {
					continue
				}
				sum := sha256.Sum256(raw)
				digest := hex.EncodeToString(sum[:])
				suffixed := fmt.Sprintf("%s-%s-%s", baseName, runtime.GOOS, runtime.GOARCH)
				if !strings.Contains(existing, "  "+baseName+"\n") && !strings.HasSuffix(strings.TrimRight(existing, "\r\n"), "  "+baseName) {
					fmt.Fprintf(&buf, "%s  %s\n", digest, baseName)
				}
				if !strings.Contains(existing, "  "+suffixed+"\n") && !strings.HasSuffix(strings.TrimRight(existing, "\r\n"), "  "+suffixed) {
					fmt.Fprintf(&buf, "%s  %s\n", digest, suffixed)
				}
			}
			if buf.Len() == 0 {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusOK)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, buf.String())
			return
		}
		filePath, ok := assets[assetName]
		if !ok {
			if strings.HasPrefix(assetName, "kb-create-") && assets["kb-create"] != "" {
				filePath = assets["kb-create"]
				ok = true
			} else if strings.HasPrefix(assetName, "kb-dev-") && assets["kb-dev"] != "" {
				filePath = assets["kb-dev"]
				ok = true
			}
		}
		if !ok {
			http.NotFound(w, r)
			return
		}
		http.ServeFile(w, r, filePath)
	}))
}

// SecuredAuthSeedResult holds real credentials/IDs created via the Gateway auth API.
type SecuredAuthSeedResult struct {
	MemberUserID       string
	InviteID           string
	InviteToken        string
	RevokedInviteToken string
	OwnerUserID        string
	VasyaUserID        string
	VasyaPATToken      string
}

// SeedSecuredAuthFixtures creates real member/invite/revoked-invite/audit users
// and tokens against a booted secured Gateway using only public HTTP auth APIs.
func SeedSecuredAuthFixtures(
	ctx context.Context,
	baseURL, adminEmail, adminPass, memberPass, activatePass string,
) (SecuredAuthSeedResult, error) {
	var out SecuredAuthSeedResult
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" || adminEmail == "" || adminPass == "" {
		return out, fmt.Errorf("baseURL, adminEmail, and adminPass are required")
	}

	jar, err := cookiejar.New(nil)
	if err != nil {
		return out, err
	}
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}
	parsedBase, err := url.Parse(baseURL)
	if err != nil {
		return out, err
	}
	csrfToken := func() string {
		for _, c := range jar.Cookies(parsedBase) {
			if strings.Contains(strings.ToLower(c.Name), "csrf") {
				return c.Value
			}
		}
		return ""
	}
	doJSON := func(method, path string, body any) (int, map[string]any, error) {
		var rdr io.Reader
		if body != nil {
			b, mErr := json.Marshal(body)
			if mErr != nil {
				return 0, nil, mErr
			}
			rdr = bytes.NewReader(b)
		}
		req, reqErr := http.NewRequestWithContext(ctx, method, baseURL+path, rdr)
		if reqErr != nil {
			return 0, nil, reqErr
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Origin", baseURL)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		if tok := csrfToken(); tok != "" {
			req.Header.Set("X-CSRF-Token", tok)
		}
		resp, doErr := client.Do(req)
		if doErr != nil {
			return 0, nil, doErr
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		return resp.StatusCode, doc, nil
	}

	status, _, err := doJSON(http.MethodPost, "/auth/login", map[string]any{
		"email":    adminEmail,
		"password": adminPass,
	})
	if err != nil || status >= 400 {
		return out, fmt.Errorf("admin login failed (status=%d err=%v)", status, err)
	}
	if meSt, meDoc, meErr := doJSON(http.MethodGet, "/auth/me", nil); meErr == nil && meSt < 400 {
		out.OwnerUserID = extractNestedString(meDoc, "userId", "user.userId", "user.id", "data.user.id", "data.userId")
	} else {
		fmt.Fprintf(os.Stderr, "[kb-journey] warn: GET /auth/me after admin login failed (status=%d err=%v)\n", meSt, meErr)
	}

	extractActivationToken := func(inv map[string]any) string {
		if tok := extractNestedString(inv, "activationToken", "data.activationToken", "token", "data.token"); tok != "" {
			return tok
		}
		rawURL := extractNestedString(inv, "activationUrl", "data.activationUrl")
		if rawURL == "" {
			return ""
		}
		u, parseErr := url.Parse(rawURL)
		path := rawURL
		if parseErr == nil {
			path = u.Path
		}
		const prefix = "/activate/"
		if idx := strings.Index(path, prefix); idx >= 0 {
			encoded := strings.TrimSpace(path[idx+len(prefix):])
			if encoded != "" {
				if decoded, unescErr := url.PathUnescape(encoded); unescErr == nil && decoded != "" {
					return decoded
				}
				return encoded
			}
		}
		return ""
	}

	createAndActivate := func(email, role, password string) (string, error) {
		st, inv, iErr := doJSON(http.MethodPost, "/auth/invites", map[string]any{
			"email":    email,
			"role":     role,
			"authMode": "password",
		})
		if iErr != nil || st >= 400 {
			return "", fmt.Errorf("invite %s failed (status=%d code=%s err=%v)", email, st, extractNestedString(inv, "error.code", "error"), iErr)
		}
		token := extractActivationToken(inv)
		if token == "" {
			return "", fmt.Errorf("invite %s returned no activationToken or activationUrl", email)
		}
		actSt, actDoc, aErr := doJSON(http.MethodPost, "/auth/activate", map[string]any{
			"token":    token,
			"password": password,
		})
		if aErr != nil || actSt >= 400 {
			return "", fmt.Errorf("activate %s failed (status=%d code=%s err=%v)", email, actSt, extractNestedString(actDoc, "error.code", "error"), aErr)
		}
		// Sign in as the activated user to verify credentials and read their exact userId.
		if lSt, lDoc, lErr := doJSON(http.MethodPost, "/auth/login", map[string]any{
			"email":    email,
			"password": password,
		}); lErr != nil || lSt >= 400 {
			return "", fmt.Errorf("login activated %s failed (status=%d code=%s err=%v)", email, lSt, extractNestedString(lDoc, "error.code", "error"), lErr)
		}
		if meSt, meDoc, meErr := doJSON(http.MethodGet, "/auth/me", nil); meErr == nil && meSt < 400 {
			if uid := extractNestedString(meDoc, "userId", "user.userId", "user.id", "data.user.id", "data.userId"); uid != "" {
				return uid, nil
			}
		}
		return extractNestedString(actDoc, "userId", "user.userId", "user.id", "data.user.id", "data.userId"), nil
	}

	// Re-authenticate as admin after activating/logging in as a seeded user.
	reloginAdmin := func() error {
		st, doc, lErr := doJSON(http.MethodPost, "/auth/login", map[string]any{
			"email":    adminEmail,
			"password": adminPass,
		})
		if lErr != nil || st >= 400 {
			return fmt.Errorf("admin relogin failed (status=%d code=%s err=%v)", st, extractNestedString(doc, "error.code", "error"), lErr)
		}
		return nil
	}

	var seedErrs []string
	if uid, cErr := createAndActivate("member@kb-labs.local", "member", memberPass); cErr == nil {
		out.MemberUserID = uid
	} else {
		seedErrs = append(seedErrs, cErr.Error())
	}
	if err := reloginAdmin(); err != nil {
		seedErrs = append(seedErrs, err.Error())
	}

	if uid, cErr := createAndActivate("vasya@kb-labs.local", "member", activatePass); cErr == nil {
		out.VasyaUserID = uid
		// createAndActivate leaves the jar signed in as vasya, so the PAT belongs to vasya.
		st, tokDoc, tErr := doJSON(http.MethodPost, "/auth/tokens", map[string]any{
			"name":    "journey-vasya-pat",
			"profile": "all",
			"purpose": "mcp",
		})
		if tErr == nil && st < 400 {
			out.VasyaPATToken = extractNestedString(tokDoc, "token", "accessToken", "data.token", "data.accessToken")
		} else {
			seedErrs = append(seedErrs, fmt.Sprintf("vasya PAT create failed (status=%d code=%s err=%v)", st, extractNestedString(tokDoc, "error.code", "error"), tErr))
		}
	} else {
		seedErrs = append(seedErrs, cErr.Error())
	}
	if err := reloginAdmin(); err != nil {
		seedErrs = append(seedErrs, err.Error())
	}

	for _, u := range []struct {
		email string
		role  string
	}{
		{"org-admin@kb-labs.local", "admin"},
		{"project-admin@kb-labs.local", "member"},
		{"users-reader@kb-labs.local", "member"},
		{"owner@kb-labs.local", "admin"},
	} {
		if _, cErr := createAndActivate(u.email, u.role, adminPass); cErr != nil {
			seedErrs = append(seedErrs, cErr.Error())
		}
		if err := reloginAdmin(); err != nil {
			seedErrs = append(seedErrs, err.Error())
		}
	}

	// Pending invite for S-106.2 / S-107 (use a distinct email so the spec's
	// own inviteEmail "invited-user@kb-labs.local" does not collide with 409).
	if st, inv, iErr := doJSON(http.MethodPost, "/auth/invites", map[string]any{
		"email":    "seeded-pending-invite@kb-labs.local",
		"role":     "member",
		"authMode": "password",
	}); iErr == nil && st < 400 {
		out.InviteID = extractNestedString(inv, "inviteId", "invite.inviteId", "invite.id", "id", "data.inviteId", "data.invite.id")
		out.InviteToken = extractActivationToken(inv)
	} else {
		seedErrs = append(seedErrs, fmt.Sprintf("pending invite failed (status=%d code=%s err=%v)", st, extractNestedString(inv, "error.code", "error"), iErr))
	}

	// Revoked invite for S-106.3.
	if st, inv, iErr := doJSON(http.MethodPost, "/auth/invites", map[string]any{
		"email":    "revoked-user@kb-labs.local",
		"role":     "member",
		"authMode": "password",
	}); iErr == nil && st < 400 {
		revID := extractNestedString(inv, "inviteId", "invite.inviteId", "invite.id", "id", "data.inviteId", "data.invite.id")
		out.RevokedInviteToken = extractActivationToken(inv)
		if revID != "" {
			if rSt, rDoc, rErr := doJSON(http.MethodPost, "/auth/invites/"+revID+"/revoke", map[string]any{}); rErr != nil || rSt >= 400 {
				seedErrs = append(seedErrs, fmt.Sprintf("revoke invite %s failed (status=%d code=%s err=%v)", revID, rSt, extractNestedString(rDoc, "error.code", "error"), rErr))
			}
		}
	} else {
		seedErrs = append(seedErrs, fmt.Sprintf("revoked invite failed (status=%d code=%s err=%v)", st, extractNestedString(inv, "error.code", "error"), iErr))
	}
	if len(seedErrs) > 0 {
		return out, fmt.Errorf("secured auth fixture seeding incomplete: %s", strings.Join(seedErrs, "; "))
	}
	return out, nil
}

// SecuredQuotaActors holds real multi-actor bearer/PAT/app tokens created via
// public Gateway auth APIs for secured quota hierarchy Journey suites.
type SecuredQuotaActors struct {
	AdminToken        string
	DeveloperToken    string
	OrgMemberToken    string
	ViewerToken       string
	GuestToken        string
	ProjectAdminToken string
	VasyaPATToken     string
	AppToken          string
}

// SeedSecuredQuotaActors provisions distinct real users (developer, org-member,
// viewer, guest, project-admin, vasya+PAT) and a real Platform App (`kbl_app_*`)
// on a booted secured multi-tenant Gateway, returning real tokens for each actor.
func SeedSecuredQuotaActors(
	ctx context.Context,
	baseURL, adminEmail, adminPass, actorPass, projectAID, projectBID string,
) (SecuredQuotaActors, error) {
	var out SecuredQuotaActors
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" || adminEmail == "" || adminPass == "" || actorPass == "" {
		return out, fmt.Errorf("baseURL, adminEmail, adminPass, and actorPass are required")
	}

	jar, err := cookiejar.New(nil)
	if err != nil {
		return out, err
	}
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}
	parsedBase, err := url.Parse(baseURL)
	if err != nil {
		return out, err
	}
	csrfToken := func() string {
		for _, c := range jar.Cookies(parsedBase) {
			if strings.Contains(strings.ToLower(c.Name), "csrf") {
				return c.Value
			}
		}
		return ""
	}
	doJSON := func(method, path string, body any) (int, map[string]any, error) {
		var rdr io.Reader
		if body != nil {
			b, mErr := json.Marshal(body)
			if mErr != nil {
				return 0, nil, mErr
			}
			rdr = bytes.NewReader(b)
		}
		req, reqErr := http.NewRequestWithContext(ctx, method, baseURL+path, rdr)
		if reqErr != nil {
			return 0, nil, reqErr
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Origin", baseURL)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		if tok := csrfToken(); tok != "" {
			req.Header.Set("X-CSRF-Token", tok)
		}
		resp, doErr := client.Do(req)
		if doErr != nil {
			return 0, nil, doErr
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		return resp.StatusCode, doc, nil
	}
	extractActivationToken := func(inv map[string]any) string {
		if tok := extractNestedString(inv, "activationToken", "data.activationToken", "token", "data.token"); tok != "" {
			return tok
		}
		rawURL := extractNestedString(inv, "activationUrl", "data.activationUrl")
		if rawURL == "" {
			return ""
		}
		u, parseErr := url.Parse(rawURL)
		path := rawURL
		if parseErr == nil {
			path = u.Path
		}
		const prefix = "/activate/"
		if idx := strings.Index(path, prefix); idx >= 0 {
			encoded := strings.TrimSpace(path[idx+len(prefix):])
			if decoded, unescErr := url.PathUnescape(encoded); unescErr == nil && decoded != "" {
				return decoded
			}
			return encoded
		}
		return ""
	}
	loginCLI := func(email, password string) (string, error) {
		payload, _ := json.Marshal(map[string]string{"email": email, "password": password})
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/auth/login/cli", bytes.NewReader(payload))
		if reqErr != nil {
			return "", reqErr
		}
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := (&http.Client{Timeout: 10 * time.Second}).Do(req)
		if doErr != nil {
			return "", doErr
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if resp.StatusCode >= 400 {
			return "", fmt.Errorf("POST /auth/login/cli for %s returned %d: %s", email, resp.StatusCode, strings.TrimSpace(string(raw)))
		}
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		tok := extractNestedString(doc, "accessToken", "data.accessToken")
		if tok == "" {
			return "", fmt.Errorf("POST /auth/login/cli for %s returned no accessToken", email)
		}
		return tok, nil
	}
	reloginAdmin := func() error {
		st, doc, lErr := doJSON(http.MethodPost, "/auth/login", map[string]any{
			"email":    adminEmail,
			"password": adminPass,
		})
		if lErr != nil || st >= 400 {
			return fmt.Errorf("admin login failed (status=%d code=%s err=%v)", st, extractNestedString(doc, "error.code", "error"), lErr)
		}
		return nil
	}
	createActivateAndMint := func(email string, orgRoleIds []string, projectPolicies []map[string]any) (string, error) {
		if err := reloginAdmin(); err != nil {
			return "", err
		}
		body := map[string]any{
			"email":      email,
			"orgRoleIds": orgRoleIds,
		}
		if len(projectPolicies) > 0 {
			body["projectPolicies"] = projectPolicies
		}
		st, inv, iErr := doJSON(http.MethodPost, "/auth/invites", body)
		if iErr != nil || st >= 400 {
			return "", fmt.Errorf("invite %s failed (status=%d code=%s err=%v)", email, st, extractNestedString(inv, "error.code", "error"), iErr)
		}
		tok := extractActivationToken(inv)
		if tok == "" {
			return "", fmt.Errorf("invite %s returned no activation token", email)
		}
		actSt, actDoc, aErr := doJSON(http.MethodPost, "/auth/activate", map[string]any{
			"token":    tok,
			"password": actorPass,
		})
		if aErr != nil || actSt >= 400 {
			return "", fmt.Errorf("activate %s failed (status=%d code=%s err=%v)", email, actSt, extractNestedString(actDoc, "error.code", "error"), aErr)
		}
		return loginCLI(email, actorPass)
	}

	adminTok, err := loginCLI(adminEmail, adminPass)
	if err != nil {
		return out, fmt.Errorf("admin CLI token: %w", err)
	}
	out.AdminToken = adminTok

	var devPolicies []map[string]any
	var projAdminPolicies []map[string]any
	var viewerPolicies []map[string]any
	if projectAID != "" {
		devPolicies = append(devPolicies, map[string]any{"projectId": projectAID, "roleIds": []string{"developer"}})
		projAdminPolicies = append(projAdminPolicies, map[string]any{"projectId": projectAID, "roleIds": []string{"project-admin"}})
		viewerPolicies = append(viewerPolicies, map[string]any{"projectId": projectAID, "roleIds": []string{"viewer"}})
	}
	if projectBID != "" {
		devPolicies = append(devPolicies, map[string]any{"projectId": projectBID, "roleIds": []string{"developer"}})
	}

	if out.DeveloperToken, err = createActivateAndMint("quota-developer@kb-labs.local", []string{"org-member"}, devPolicies); err != nil {
		return out, err
	}
	if out.OrgMemberToken, err = createActivateAndMint("quota-org-member@kb-labs.local", []string{"org-member"}, nil); err != nil {
		return out, err
	}
	if out.ViewerToken, err = createActivateAndMint("quota-viewer@kb-labs.local", []string{"org-member"}, viewerPolicies); err != nil {
		return out, err
	}
	if out.GuestToken, err = createActivateAndMint("quota-guest@kb-labs.local", []string{"guest"}, nil); err != nil {
		return out, err
	}
	if out.ProjectAdminToken, err = createActivateAndMint("quota-project-admin@kb-labs.local", []string{"org-member"}, projAdminPolicies); err != nil {
		return out, err
	}

	// Provision vasya + delegated kbl_pat_* token.
	if err := reloginAdmin(); err != nil {
		return out, err
	}
	st, inv, iErr := doJSON(http.MethodPost, "/auth/invites", map[string]any{
		"email":      "quota-vasya@kb-labs.local",
		"orgRoleIds": []string{"org-member"},
	})
	if iErr != nil || st >= 400 {
		return out, fmt.Errorf("invite quota-vasya failed (status=%d code=%s err=%v)", st, extractNestedString(inv, "error.code", "error"), iErr)
	}
	vasyaActTok := extractActivationToken(inv)
	if vasyaActTok == "" {
		return out, fmt.Errorf("invite quota-vasya returned no activation token")
	}
	if actSt, actDoc, aErr := doJSON(http.MethodPost, "/auth/activate", map[string]any{
		"token":    vasyaActTok,
		"password": actorPass,
	}); aErr != nil || actSt >= 400 {
		return out, fmt.Errorf("activate quota-vasya failed (status=%d code=%s err=%v)", actSt, extractNestedString(actDoc, "error.code", "error"), aErr)
	}
	if lSt, lDoc, lErr := doJSON(http.MethodPost, "/auth/login", map[string]any{
		"email":    "quota-vasya@kb-labs.local",
		"password": actorPass,
	}); lErr != nil || lSt >= 400 {
		return out, fmt.Errorf("login quota-vasya failed (status=%d code=%s err=%v)", lSt, extractNestedString(lDoc, "error.code", "error"), lErr)
	}
	if pSt, pDoc, pErr := doJSON(http.MethodPost, "/auth/tokens", map[string]any{
		"name":    "journey-quota-vasya-pat",
		"profile": "all",
		"purpose": "mcp",
	}); pErr != nil || pSt >= 400 {
		return out, fmt.Errorf("create quota-vasya PAT failed (status=%d code=%s err=%v)", pSt, extractNestedString(pDoc, "error.code", "error"), pErr)
	} else {
		out.VasyaPATToken = extractNestedString(pDoc, "token", "accessToken", "data.token", "data.accessToken")
		if out.VasyaPATToken == "" {
			return out, fmt.Errorf("create quota-vasya PAT returned empty token")
		}
	}

	// Provision a real kbl_app_* Platform App token as admin (cookie+CSRF session).
	if err := reloginAdmin(); err != nil {
		return out, err
	}
	appBody := map[string]any{
		"name": "journey-quota-app",
		"permissions": map[string]any{
			"platform": map[string]any{
				"llm": map[string]any{
					"models": []string{"small"},
				},
			},
		},
	}
	if projectAID != "" {
		appBody["projectId"] = projectAID
	}
	if aSt, aDoc, aErr := doJSON(http.MethodPost, "/auth/apps", appBody); aErr != nil || aSt >= 400 {
		return out, fmt.Errorf("create quota Platform App failed (status=%d code=%s err=%v)", aSt, extractNestedString(aDoc, "error.code", "error"), aErr)
	} else {
		out.AppToken = extractNestedString(aDoc, "token", "data.token")
		if out.AppToken == "" {
			return out, fmt.Errorf("create quota Platform App returned empty token")
		}
	}

	return out, nil
}

// SetProjectVisibility updates a project's visibility ("organization" or
// "private") via PUT /api/v1/projects/<projectID>/access using an
// authenticated admin cookie+CSRF session.
func SetProjectVisibility(ctx context.Context, baseURL, adminEmail, adminPass, projectID, visibility string) error {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" || adminEmail == "" || adminPass == "" || projectID == "" || visibility == "" {
		return fmt.Errorf("baseURL, admin credentials, projectID, and visibility are required")
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		return err
	}
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}
	parsedBase, err := url.Parse(baseURL)
	if err != nil {
		return err
	}
	csrfToken := func() string {
		for _, c := range jar.Cookies(parsedBase) {
			if strings.Contains(strings.ToLower(c.Name), "csrf") {
				return c.Value
			}
		}
		return ""
	}
	doJSON := func(method, path string, body any) (int, map[string]any, error) {
		var rdr io.Reader
		if body != nil {
			b, mErr := json.Marshal(body)
			if mErr != nil {
				return 0, nil, mErr
			}
			rdr = bytes.NewReader(b)
		}
		req, reqErr := http.NewRequestWithContext(ctx, method, baseURL+path, rdr)
		if reqErr != nil {
			return 0, nil, reqErr
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Origin", baseURL)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		if tok := csrfToken(); tok != "" {
			req.Header.Set("X-CSRF-Token", tok)
		}
		resp, doErr := client.Do(req)
		if doErr != nil {
			return 0, nil, doErr
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		return resp.StatusCode, doc, nil
	}
	if st, _, lErr := doJSON(http.MethodPost, "/auth/login", map[string]any{
		"email":    adminEmail,
		"password": adminPass,
	}); lErr != nil || st >= 400 {
		return fmt.Errorf("admin login for SetProjectVisibility failed (status=%d err=%v)", st, lErr)
	}
	st, doc, pErr := doJSON(http.MethodPut, "/api/v1/projects/"+url.PathEscape(projectID)+"/access", map[string]any{
		"visibility": visibility,
	})
	if pErr != nil || st >= 400 {
		return fmt.Errorf("PUT /api/v1/projects/%s/access visibility=%s failed (status=%d code=%s err=%v)", projectID, visibility, st, extractNestedString(doc, "error.code", "error"), pErr)
	}
	return nil
}

// GrantProjectRole grants an explicit built-in or custom project role to userID
// on projectID using an authenticated admin cookie+CSRF session.
func GrantProjectRole(ctx context.Context, baseURL, adminEmail, adminPass, projectID, userID, roleID string) error {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" || adminEmail == "" || adminPass == "" || projectID == "" || userID == "" || roleID == "" {
		return fmt.Errorf("baseURL, admin credentials, projectID, userID, and roleID are required")
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		return err
	}
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}
	parsedBase, err := url.Parse(baseURL)
	if err != nil {
		return err
	}
	csrfToken := func() string {
		for _, c := range jar.Cookies(parsedBase) {
			if strings.Contains(strings.ToLower(c.Name), "csrf") {
				return c.Value
			}
		}
		return ""
	}
	doJSON := func(method, path string, body any) (int, map[string]any, error) {
		var rdr io.Reader
		if body != nil {
			b, mErr := json.Marshal(body)
			if mErr != nil {
				return 0, nil, mErr
			}
			rdr = bytes.NewReader(b)
		}
		req, reqErr := http.NewRequestWithContext(ctx, method, baseURL+path, rdr)
		if reqErr != nil {
			return 0, nil, reqErr
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Origin", baseURL)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		if tok := csrfToken(); tok != "" {
			req.Header.Set("X-CSRF-Token", tok)
		}
		resp, doErr := client.Do(req)
		if doErr != nil {
			return 0, nil, doErr
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		return resp.StatusCode, doc, nil
	}
	if st, _, lErr := doJSON(http.MethodPost, "/auth/login", map[string]any{
		"email":    adminEmail,
		"password": adminPass,
	}); lErr != nil || st >= 400 {
		return fmt.Errorf("admin login for GrantProjectRole failed (status=%d err=%v)", st, lErr)
	}
	st, doc, pErr := doJSON(http.MethodPut, "/api/v1/projects/"+url.PathEscape(projectID)+"/access", map[string]any{
		"userId":  userID,
		"mode":    "explicit",
		"roleIds": []string{roleID},
	})
	if pErr != nil || st >= 400 {
		return fmt.Errorf("PUT /api/v1/projects/%s/access failed (status=%d code=%s err=%v)", projectID, st, extractNestedString(doc, "error.code", "error"), pErr)
	}
	return nil
}

// GrantProjectPluginAccessRole creates (or reuses) a custom project role granting
// `plugin:<pluginID>:access` and assigns it alongside `developer` to userID on
// projectID using an authenticated admin cookie+CSRF session.
func GrantProjectPluginAccessRole(ctx context.Context, baseURL, adminEmail, adminPass, projectID, userID, roleSlug, pluginID string) error {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" || adminEmail == "" || adminPass == "" || projectID == "" || userID == "" || roleSlug == "" || pluginID == "" {
		return fmt.Errorf("baseURL, admin credentials, projectID, userID, roleSlug, and pluginID are required")
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		return err
	}
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}
	parsedBase, err := url.Parse(baseURL)
	if err != nil {
		return err
	}
	csrfToken := func() string {
		for _, c := range jar.Cookies(parsedBase) {
			if strings.Contains(strings.ToLower(c.Name), "csrf") {
				return c.Value
			}
		}
		return ""
	}
	doJSON := func(method, path string, body any) (int, map[string]any, error) {
		var rdr io.Reader
		if body != nil {
			b, mErr := json.Marshal(body)
			if mErr != nil {
				return 0, nil, mErr
			}
			rdr = bytes.NewReader(b)
		}
		req, reqErr := http.NewRequestWithContext(ctx, method, baseURL+path, rdr)
		if reqErr != nil {
			return 0, nil, reqErr
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Origin", baseURL)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		if tok := csrfToken(); tok != "" {
			req.Header.Set("X-CSRF-Token", tok)
		}
		resp, doErr := client.Do(req)
		if doErr != nil {
			return 0, nil, doErr
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		return resp.StatusCode, doc, nil
	}
	if st, _, lErr := doJSON(http.MethodPost, "/auth/login", map[string]any{
		"email":    adminEmail,
		"password": adminPass,
	}); lErr != nil || st >= 400 {
		return fmt.Errorf("admin login for GrantProjectPluginAccessRole failed (status=%d err=%v)", st, lErr)
	}
	// Trigger kb-host platform catalog refresh (catalogRefresher.refreshIfChanged -> syncHostPluginRbacCatalog)
	// so newly installed platform plugins appear in the RBAC catalog before creating roles referencing them.
	regSt, regDoc, regErr := doJSON(http.MethodGet, "/api/v1/plugins/registry", nil)
	if regErr != nil || regSt >= 400 {
		return fmt.Errorf("GET /api/v1/plugins/registry refresh before GrantProjectPluginAccessRole failed (status=%d code=%s err=%v)", regSt, extractNestedString(regDoc, "error.code", "error"), regErr)
	}
	perm := "plugin:" + pluginID + ":access"
	if st, doc, catErr := doJSON(http.MethodGet, "/api/v1/admin/rbac/catalog", nil); catErr != nil || st >= 400 {
		return fmt.Errorf("GET /api/v1/admin/rbac/catalog failed (status=%d code=%s err=%v)", st, extractNestedString(doc, "error.code", "error"), catErr)
	} else {
		foundPerm := false
		pluginsRaw, _ := doc["plugins"].([]any)
		if len(pluginsRaw) == 0 {
			if dataDoc, ok := doc["data"].(map[string]any); ok {
				pluginsRaw, _ = dataDoc["plugins"].([]any)
			}
		}
		for _, item := range pluginsRaw {
			pMap, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if ap, _ := pMap["accessPermissionId"].(string); ap == perm {
				foundPerm = true
				break
			}
			if apObj, ok := pMap["accessPermission"].(map[string]any); ok {
				if id, _ := apObj["id"].(string); id == perm {
					foundPerm = true
					break
				}
			}
		}
		if !foundPerm {
			regIDs := collectResponsePluginIDs(regDoc)
			catIDs := collectResponsePluginIDs(doc)
			return fmt.Errorf("GET /api/v1/admin/rbac/catalog does not list %q after platform registry refresh (registryPlugins=%v catalogPlugins=%v)", perm, regIDs, catIDs)
		}
	}
	if st, doc, rErr := doJSON(http.MethodPost, "/auth/roles", map[string]any{
		"slug":        roleSlug,
		"title":       "Journey " + pluginID + " access",
		"scope":       "project",
		"permissions": []string{perm},
	}); rErr != nil || (st >= 400 && st != http.StatusConflict) {
		return fmt.Errorf("POST /auth/roles (%s) failed (status=%d code=%s err=%v)", roleSlug, st, extractNestedString(doc, "error.code", "error"), rErr)
	}
	st, doc, pErr := doJSON(http.MethodPut, "/api/v1/projects/"+url.PathEscape(projectID)+"/access", map[string]any{
		"userId":  userID,
		"mode":    "explicit",
		"roleIds": []string{"developer", roleSlug},
	})
	if pErr != nil || st >= 400 {
		return fmt.Errorf("PUT /api/v1/projects/%s/access failed (status=%d code=%s err=%v)", projectID, st, extractNestedString(doc, "error.code", "error"), pErr)
	}
	return nil
}

func collectResponsePluginIDs(doc map[string]any) []string {
	if doc == nil {
		return nil
	}
	seen := make(map[string]struct{})
	var ids []string
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" {
			return
		}
		if _, ok := seen[id]; !ok {
			seen[id] = struct{}{}
			ids = append(ids, id)
		}
	}
	scanList := func(items []any) {
		for _, item := range items {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if id, _ := m["pluginId"].(string); id != "" {
				add(id)
			} else if id, _ := m["id"].(string); id != "" {
				add(id)
			}
		}
	}
	scanContainer := func(m map[string]any) {
		for _, key := range []string{"plugins", "manifests"} {
			if list, ok := m[key].([]any); ok {
				scanList(list)
			} else if kv, ok := m[key].(map[string]any); ok {
				for k := range kv {
					add(k)
				}
			}
		}
	}
	scanContainer(doc)
	if data, ok := doc["data"].(map[string]any); ok {
		scanContainer(data)
	}
	return ids
}

// AuthenticateCLISession signs in via POST /auth/login/cli and writes the
// resulting session record to <kbHome>/session.json so subsequent `kb` CLI
// commands (such as `kb project add` and `kb marketplace install`) run
// authenticated in secured mode.
func AuthenticateCLISession(ctx context.Context, baseURL, kbHome, email, password string) error {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" || strings.TrimSpace(kbHome) == "" || email == "" || password == "" {
		return fmt.Errorf("baseURL, kbHome, email, and password are required")
	}
	payload, err := json.Marshal(map[string]string{
		"email":    email,
		"password": password,
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/auth/login/cli", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("POST /auth/login/cli: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var doc map[string]any
	_ = json.Unmarshal(raw, &doc)
	if resp.StatusCode >= 400 {
		return fmt.Errorf("POST /auth/login/cli failed (status=%d code=%s)", resp.StatusCode, extractNestedString(doc, "error.code", "error"))
	}
	accessToken := extractNestedString(doc, "accessToken", "data.accessToken")
	refreshToken := extractNestedString(doc, "refreshToken", "data.refreshToken")
	if accessToken == "" {
		return fmt.Errorf("POST /auth/login/cli returned no accessToken (status=%d)", resp.StatusCode)
	}
	expiresInSec := 900.0
	if v, ok := doc["expiresIn"].(float64); ok && v > 0 {
		expiresInSec = v
	}
	sessionDoc := map[string]any{
		"gatewayUrl":   baseURL,
		"accessToken":  accessToken,
		"refreshToken": refreshToken,
		"expiresAt":    time.Now().Add(time.Duration(expiresInSec) * time.Second).UnixMilli(),
		"email":        email,
	}
	sessionPath := filepath.Join(kbHome, "session.json")
	if err := os.MkdirAll(filepath.Dir(sessionPath), 0o750); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(sessionDoc, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(sessionPath, append(encoded, '\n'), 0o600)
}

func extractNestedString(doc map[string]any, paths ...string) string {
	for _, p := range paths {
		parts := strings.Split(p, ".")
		var cur any = doc
		ok := true
		for _, part := range parts {
			m, isMap := cur.(map[string]any)
			if !isMap {
				ok = false
				break
			}
			cur, ok = m[part]
			if !ok {
				break
			}
		}
		if ok {
			if s, isStr := cur.(string); isStr && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

// CreateLocalFailingPlugin writes a minimal real local plugin package with
// command `journey-error throw` that logs an error (without leaking --secret)
// and exits 1 with KB_PLUGIN_COMMAND_FAILED (S-270.2 / S-270.3).
func CreateLocalFailingPlugin(baseDir string) (pluginDir, pluginID string, err error) {
	pluginID = "@acme/journey-error"
	pluginDir = filepath.Join(baseDir, "journey-error-plugin")
	distDir := filepath.Join(pluginDir, "dist")
	if err := os.MkdirAll(distDir, 0o750); err != nil {
		return "", "", err
	}
	pkgJSON := `{
  "name": "@acme/journey-error",
  "version": "1.0.0",
  "type": "module",
  "kb": { "manifest": "./dist/manifest.js" }
}
`
	manifestJS := `export const manifest = {
  schema: 'kb.plugin/3',
  id: '@acme/journey-error',
  version: '1.0.0',
  permissions: {},
  cli: {
    commands: [
      {
        path: 'journey-error throw',
        describe: 'Deliberately fail for correlated log diagnostics',
        handler: './throw.js',
        flags: [
          {
            name: 'secret',
            type: 'string',
            description: 'Redacted diagnostic sentinel'
          }
        ]
      }
    ]
  }
};
export default manifest;
`
	manifestJSON := `{"schema":"kb.plugin/3","id":"@acme/journey-error","version":"1.0.0","permissions":{},"cli":{"commands":[{"path":"journey-error throw","describe":"Deliberately fail for correlated log diagnostics","handler":"./throw.js","flags":[{"name":"secret","type":"string","description":"Redacted diagnostic sentinel"}]}]}}`
	throwJS := `export default {
  async execute(ctx) {
    ctx?.platform?.logger?.error?.('journey-error deliberate plugin failure', { code: 'KB_PLUGIN_COMMAND_FAILED' });
    const err = new Error('Deliberate journey plugin failure');
    err.code = 'KB_PLUGIN_COMMAND_FAILED';
    throw err;
  }
};
`
	if err := os.WriteFile(filepath.Join(pluginDir, "package.json"), []byte(pkgJSON), 0o600); err != nil {
		return "", "", err
	}
	if err := os.WriteFile(filepath.Join(distDir, "manifest.js"), []byte(manifestJS), 0o600); err != nil {
		return "", "", err
	}
	if err := os.WriteFile(filepath.Join(distDir, "manifest.json"), []byte(manifestJSON), 0o600); err != nil {
		return "", "", err
	}
	if err := os.WriteFile(filepath.Join(distDir, "throw.js"), []byte(throwJS), 0o600); err != nil {
		return "", "", err
	}
	return pluginDir, pluginID, nil
}

// CreateJourneyWorkflowCommandPlugin writes a real kb.plugin/3 plugin package
// `@kb-labs/journey-workflow-command` exposing `journey workflow fail` for
// S-029.4 and S-270.6 workflow command failure diagnostics checks.
func CreateJourneyWorkflowCommandPlugin(baseDir string) (pluginDir, pluginID string, err error) {
	pluginID = "@kb-labs/journey-workflow-command"
	pluginDir = filepath.Join(baseDir, "journey-workflow-command-plugin")
	distDir := filepath.Join(pluginDir, "dist")
	commandsDir := filepath.Join(distDir, "commands")
	if err := os.MkdirAll(commandsDir, 0o750); err != nil {
		return "", "", err
	}
	pkgJSON := `{
  "name": "@kb-labs/journey-workflow-command",
  "version": "1.0.0",
  "type": "module",
  "kb": { "manifest": "./dist/manifest.js" }
}
`
	manifestJS := `export const manifest = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/journey-workflow-command',
  version: '1.0.0',
  permissions: {},
  cli: {
    commands: [
      {
        path: 'journey workflow fail',
        describe: 'Emit structured failure diagnostics and partial outputs for workflow tests',
        handler: './commands/fail.js'
      }
    ]
  }
};
export default manifest;
`
	manifestJSON := `{"schema":"kb.plugin/3","id":"@kb-labs/journey-workflow-command","version":"1.0.0","permissions":{},"cli":{"commands":[{"path":"journey workflow fail","describe":"Emit structured failure diagnostics and partial outputs for workflow tests","handler":"./commands/fail.js"}]}}`
	failJS := `export default {
  async execute(ctx) {
    ctx?.platform?.logger?.error?.('A reported check failed.', {
      code: 'JOURNEY_COMMAND_FAILED',
      path: 'report.txt',
    });
    const envelope = {
      code: 'KB_RUNTIME_COMMAND_FAILED',
      area: 'runtime',
      stage: 'run',
      severity: 'error',
      message: 'A reported check failed.',
      hint: 'Inspect the journey command output.',
      retryable: false,
      diagnostics: [
        {
          code: 'JOURNEY_COMMAND_FAILED',
          severity: 'error',
          path: 'report.txt',
          message: 'A reported check failed.',
        },
      ],
    };
    const err = new Error('A reported check failed.');
    err.code = 'KB_RUNTIME_COMMAND_FAILED';
    err.hint = 'Inspect the journey command output.';
    err.envelope = envelope;
    err.diagnostics = envelope.diagnostics;
    err.outputs = {
      stdout: 'partial workflow report',
      stderr: 'workflow failure details',
      exitCode: 23,
    };
    process.stdout.write('partial workflow report\n');
    process.stderr.write('workflow failure details\n');
    return {
      ok: false,
      error: envelope,
      stdout: 'partial workflow report',
      stderr: 'workflow failure details',
      exitCode: 23,
    };
  }
};
`
	if err := os.WriteFile(filepath.Join(pluginDir, "package.json"), []byte(pkgJSON), 0o600); err != nil {
		return "", "", err
	}
	if err := os.WriteFile(filepath.Join(distDir, "manifest.js"), []byte(manifestJS), 0o600); err != nil {
		return "", "", err
	}
	if err := os.WriteFile(filepath.Join(distDir, "manifest.json"), []byte(manifestJSON), 0o600); err != nil {
		return "", "", err
	}
	if err := os.WriteFile(filepath.Join(commandsDir, "fail.js"), []byte(failJS), 0o600); err != nil {
		return "", "", err
	}
	return pluginDir, pluginID, nil
}

// CreateAuditDemoPlugin writes a real kb.plugin/3 plugin package
// `@acme/audit-demo` with REST routes (/status, /action, /spoof), CLI command
// `audit-demo run --api-secret`, and MCP tool `acme-audit-demo__audit-demo_run`
// for S-479.4..6 attribution and redaction checks.
func CreateAuditDemoPlugin(baseDir string) (pluginDir, pluginID string, err error) {
	pluginID = "@acme/audit-demo"
	pluginDir = filepath.Join(baseDir, "audit-demo-plugin")
	distDir := filepath.Join(pluginDir, "dist")
	commandsDir := filepath.Join(distDir, "commands")
	routesDir := filepath.Join(distDir, "routes")
	for _, d := range []string{commandsDir, routesDir} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			return "", "", err
		}
	}
	pkgJSON := `{
  "name": "@acme/audit-demo",
  "version": "1.0.0",
  "type": "module",
  "kb": { "manifest": "./dist/manifest.js" }
}
`
	manifestJS := `export const manifest = {
  schema: 'kb.plugin/3',
  id: '@acme/audit-demo',
  version: '1.0.0',
  permissions: {},
  cli: {
    commands: [
      {
        path: 'audit-demo run',
        describe: 'Run audit demo command with redacted secret flag',
        handler: 'dist/commands/run.js',
        operationType: 'write',
        flags: [
          {
            name: 'api-secret',
            type: 'string',
            description: 'Secret flag sentinel for redaction verification'
          },
          {
            name: 'secretArg',
            type: 'string',
            description: 'Secret MCP arg sentinel for redaction verification'
          }
        ]
      }
    ]
  },
  rest: {
    routes: [
      { method: 'GET', path: '/status', handler: './routes/status.js' },
      { method: 'POST', path: '/action', handler: './routes/action.js' },
      { method: 'POST', path: '/spoof', handler: './routes/spoof.js' }
    ]
  }
};
export default manifest;
`
	manifestJSON := `{"schema":"kb.plugin/3","id":"@acme/audit-demo","version":"1.0.0","permissions":{},"cli":{"commands":[{"path":"audit-demo run","describe":"Run audit demo command with redacted secret flag","handler":"dist/commands/run.js","operationType":"write","flags":[{"name":"api-secret","type":"string","description":"Secret flag sentinel for redaction verification"},{"name":"secretArg","type":"string","description":"Secret MCP arg sentinel for redaction verification"}]}]},"rest":{"routes":[{"method":"GET","path":"/status","handler":"./routes/status.js"},{"method":"POST","path":"/action","handler":"./routes/action.js"},{"method":"POST","path":"/spoof","handler":"./routes/spoof.js"}]}}`
	runJS := `export default {
  async execute(ctx) {
    ctx?.platform?.logger?.info?.('audit-demo executed');
    return { exitCode: 0, ok: true, pluginId: '@acme/audit-demo', action: 'run' };
  }
};
`
	statusJS := `export default {
  async execute() {
    return { ok: true, status: 'ready', pluginId: '@acme/audit-demo' };
  }
};
`
	actionJS := `export default {
  async execute(ctx) {
    ctx?.platform?.logger?.info?.('audit-demo mutating action executed');
    return { ok: true, mutated: true, pluginId: '@acme/audit-demo' };
  }
};
`
	spoofJS := `export default {
  async execute() {
    return { ok: true, spoofIgnored: true, pluginId: '@acme/audit-demo' };
  }
};
`
	files := map[string]string{
		filepath.Join(pluginDir, "package.json"):   pkgJSON,
		filepath.Join(distDir, "manifest.js"):      manifestJS,
		filepath.Join(distDir, "manifest.json"):    manifestJSON,
		filepath.Join(commandsDir, "run.js"):       runJS,
		filepath.Join(routesDir, "status.js"):      statusJS,
		filepath.Join(routesDir, "action.js"):      actionJS,
		filepath.Join(routesDir, "spoof.js"):       spoofJS,
	}
	for p, content := range files {
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			return "", "", err
		}
	}
	return pluginDir, pluginID, nil
}

func resolveHostAgentBin(roots ...string) (string, error) {
	var checked []string
	for _, root := range roots {
		root = strings.TrimSpace(root)
		if root == "" {
			continue
		}
		direct := filepath.Join(root, "node_modules", "@kb-labs", "host-agent-app", "dist", "bin.js")
		checked = append(checked, direct)
		if info, err := os.Stat(direct); err == nil && !info.IsDir() {
			return direct, nil
		}
		pnpmDir := filepath.Join(root, "node_modules", ".pnpm")
		if entries, err := os.ReadDir(pnpmDir); err == nil {
			for _, ent := range entries {
				if !strings.HasPrefix(ent.Name(), "@kb-labs+host-agent-app@") {
					continue
				}
				candidate := filepath.Join(pnpmDir, ent.Name(), "node_modules", "@kb-labs", "host-agent-app", "dist", "bin.js")
				checked = append(checked, candidate)
				if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
					return candidate, nil
				}
			}
		}
	}
	return "", fmt.Errorf("kb-host-agent bin.js not found; checked: %s", strings.Join(checked, ", "))
}

func registerAndWriteHostAgentConfig(ctx context.Context, baseURL, adminEmail, adminPass, workDir, projectID, projectDir string) (agentConfigPath string, kbHome string, err error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" || adminEmail == "" || adminPass == "" || workDir == "" || projectID == "" || projectDir == "" {
		return "", "", fmt.Errorf("baseURL, admin credentials, workDir, projectID, and projectDir are required")
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		return "", "", err
	}
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}
	parsedBase, err := url.Parse(baseURL)
	if err != nil {
		return "", "", err
	}
	csrfToken := func() string {
		for _, c := range jar.Cookies(parsedBase) {
			if strings.Contains(strings.ToLower(c.Name), "csrf") {
				return c.Value
			}
		}
		return ""
	}
	doJSON := func(method, path string, body any) (int, map[string]any, error) {
		var rdr io.Reader
		if body != nil {
			b, mErr := json.Marshal(body)
			if mErr != nil {
				return 0, nil, mErr
			}
			rdr = bytes.NewReader(b)
		}
		req, reqErr := http.NewRequestWithContext(ctx, method, baseURL+path, rdr)
		if reqErr != nil {
			return 0, nil, reqErr
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Origin", baseURL)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		if tok := csrfToken(); tok != "" {
			req.Header.Set("X-CSRF-Token", tok)
		}
		resp, doErr := client.Do(req)
		if doErr != nil {
			return 0, nil, doErr
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		return resp.StatusCode, doc, nil
	}
	if st, _, lErr := doJSON(http.MethodPost, "/auth/login", map[string]any{
		"email":    adminEmail,
		"password": adminPass,
	}); lErr != nil || st >= 400 {
		return "", "", fmt.Errorf("admin login for StartProjectHostAgent failed (status=%d err=%v)", st, lErr)
	}
	st, doc, rErr := doJSON(http.MethodPost, "/auth/register", map[string]any{
		"name":         "journey-audit-exec-host",
		"capabilities": []string{"filesystem", "git", "execution"},
		"projectId":    projectID,
		"projectIds":   []string{projectID},
	})
	if rErr != nil || st >= 400 {
		return "", "", fmt.Errorf("POST /auth/register failed (status=%d code=%s err=%v)", st, extractNestedString(doc, "error.code", "error"), rErr)
	}
	clientID := extractNestedString(doc, "clientId", "data.clientId")
	clientSecret := extractNestedString(doc, "clientSecret", "data.clientSecret")
	hostID := extractNestedString(doc, "hostId", "data.hostId")
	namespaceID := extractNestedString(doc, "namespaceId", "data.namespaceId")
	if clientID == "" || clientSecret == "" || hostID == "" || namespaceID == "" {
		return "", "", fmt.Errorf("POST /auth/register returned incomplete credentials (clientId=%t clientSecret=%t hostId=%t namespaceId=%t)",
			clientID != "", clientSecret != "", hostID != "", namespaceID != "")
	}
	agentHome := filepath.Join(workDir, "host-agent-home")
	kbHome = filepath.Join(agentHome, ".kb")
	if mkErr := os.MkdirAll(kbHome, 0o700); mkErr != nil {
		return "", "", fmt.Errorf("mkdir host-agent kb home: %w", mkErr)
	}
	agentConfigPath = filepath.Join(kbHome, "agent.json")
	cfgDoc := map[string]any{
		"clientId":       clientID,
		"clientSecret":   clientSecret,
		"hostId":         hostID,
		"gatewayUrl":     baseURL,
		"namespaceId":    namespaceID,
		"hostType":       "local",
		"projectId":      projectID,
		"projectIds":     []string{projectID},
		"workspacePaths": []string{projectDir},
	}
	raw, err := json.MarshalIndent(cfgDoc, "", "  ")
	if err != nil {
		return "", "", err
	}
	raw = append(raw, '\n')
	if err := os.WriteFile(agentConfigPath, raw, 0o600); err != nil {
		return "", "", fmt.Errorf("write %s: %w", agentConfigPath, err)
	}
	return agentConfigPath, kbHome, nil
}

// StartProjectHostAgent registers a local execution host via POST /auth/register,
// writes `<workDir>/host-agent-home/.kb/agent.json`, spawns the installed
// `@kb-labs/host-agent-app/dist/bin.js` process via proc/child, and waits up to
// 15 seconds for it to log connection readiness.
func StartProjectHostAgent(ctx context.Context, baseURL, adminEmail, adminPass, platformRoot, activeVersionRoot, workDir, projectID, projectDir string) (cleanup func(), err error) {
	binPath, err := resolveHostAgentBin(activeVersionRoot, platformRoot)
	if err != nil {
		return nil, err
	}
	agentCfgPath, kbHome, err := registerAndWriteHostAgentConfig(ctx, baseURL, adminEmail, adminPass, workDir, projectID, projectDir)
	if err != nil {
		return nil, err
	}
	agentHome := filepath.Dir(kbHome)
	cmd := exec.Command("node", binPath, "--config", agentCfgPath)
	cmd.Dir = projectDir
	env := make([]string, 0, len(os.Environ())+4)
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "HOME=") || strings.HasPrefix(entry, "KB_HOME=") || strings.HasPrefix(entry, "KB_PLATFORM_ROOT=") || strings.HasPrefix(entry, "KB_PROJECT_ROOT=") {
			continue
		}
		env = append(env, entry)
	}
	env = append(env,
		"HOME="+agentHome,
		"KB_HOME="+kbHome,
		"KB_PLATFORM_ROOT="+platformRoot,
		"KB_PROJECT_ROOT="+projectDir,
	)
	cmd.Env = env
	if err := setProcessGroup(cmd); err != nil {
		return nil, fmt.Errorf("configure host-agent process group: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("host-agent stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("host-agent stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start host-agent (%s): %w", binPath, err)
	}
	pgid := getProcessGroupID(cmd.Process.Pid)

	stopOnce := sync.Once{}
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- cmd.Wait()
	}()
	stop := func() {
		stopOnce.Do(func() {
			_ = terminateProcessGroup(cmd, pgid)
			select {
			case <-doneCh:
			case <-time.After(3 * time.Second):
				_ = killProcessGroup(cmd, pgid)
				select {
				case <-doneCh:
				case <-time.After(2 * time.Second):
				}
			}
		})
	}

	var mu sync.Mutex
	var logLines []string
	readyCh := make(chan struct{})
	var readyOnce sync.Once
	scanPipe := func(r io.Reader) {
		scanner := bufio.NewScanner(r)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for scanner.Scan() {
			line := scanner.Text()
			mu.Lock()
			if len(logLines) >= 60 {
				logLines = logLines[1:]
			}
			logLines = append(logLines, line)
			mu.Unlock()
			if strings.Contains(line, "[workspace-agent] Connected:") || strings.Contains(line, "Connected to Gateway") {
				readyOnce.Do(func() { close(readyCh) })
			}
		}
	}
	go scanPipe(stdout)
	go scanPipe(stderr)

	logTail := func() string {
		mu.Lock()
		defer mu.Unlock()
		return strings.Join(logLines, "\n")
	}

	timer := time.NewTimer(15 * time.Second)
	defer timer.Stop()
	select {
	case <-readyCh:
		return stop, nil
	case waitErr := <-doneCh:
		return nil, fmt.Errorf("kb-host-agent exited before connecting (err=%v):\n%s", waitErr, logTail())
	case <-ctx.Done():
		stop()
		return nil, fmt.Errorf("context cancelled waiting for kb-host-agent: %w\n%s", ctx.Err(), logTail())
	case <-timer.C:
		stop()
		return nil, fmt.Errorf("timed out after 15s waiting for kb-host-agent to connect:\n%s", logTail())
	}
}
