package github

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/kb-testservices/pool"
)

const (
	defaultToken         = "ghs_test_token"
	defaultWebhookSecret = "whsec_test_secret"
	defaultOwner         = "kb-labs"
	defaultRepo          = "test-repo"
	defaultMainSHA       = "0123456789abcdef0123456789abcdef01234567"
)

type workflowRun struct {
	ID         int64  `json:"id"`
	Name       string `json:"name"`
	Workflow   string `json:"workflow_id"`
	Event      string `json:"event"`
	Owner      string `json:"-"`
	Repo       string `json:"-"`
	HeadBranch string `json:"head_branch"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion,omitempty"`
	RunAttempt int    `json:"run_attempt"`
	CreatedAt  string `json:"created_at"`
	UpdatedAt  string `json:"updated_at"`
	HTMLURL    string `json:"html_url"`
	Jobs       map[int][]map[string]any
}

type releaseRecord struct {
	ID          int64  `json:"id"`
	TagName     string `json:"tag_name"`
	Name        string `json:"name"`
	Body        string `json:"body"`
	Draft       bool   `json:"draft"`
	Prerelease  bool   `json:"prerelease"`
	Target      string `json:"target_commitish,omitempty"`
	CreatedAt   string `json:"created_at"`
	PublishedAt string `json:"published_at,omitempty"`
}

type refRecord struct {
	Ref    string `json:"ref"`
	SHA    string `json:"sha"`
	ObjTyp string `json:"type"`
}

type issueRecord struct {
	Number   int              `json:"number"`
	NodeID   string           `json:"node_id"`
	HTMLURL  string           `json:"html_url"`
	Title    string           `json:"title"`
	Body     string           `json:"body"`
	State    string           `json:"state"`
	Labels   []map[string]any `json:"labels"`
	Comments []map[string]any `json:"-"`
}

type issueView struct {
	Number   int              `json:"number"`
	NodeID   string           `json:"node_id"`
	HTMLURL  string           `json:"html_url"`
	Title    string           `json:"title"`
	Body     string           `json:"body"`
	State    string           `json:"state"`
	Labels   []map[string]any `json:"labels"`
	Comments int              `json:"comments"`
}

type pullRecord struct {
	Number           int    `json:"number"`
	NodeID           string `json:"node_id"`
	HTMLURL          string `json:"html_url"`
	Title            string `json:"title"`
	Body             string `json:"body"`
	Head             string `json:"head"`
	Base             string `json:"base"`
	State            string `json:"state"`
	AutoMergeEnabled bool   `json:"autoMergeEnabled,omitempty"`
	MergeMethod      string `json:"-"`
}

type repoState struct {
	refs     map[string]*refRecord
	tags     map[string]map[string]any
	releases map[int64]*releaseRecord
	runs     map[int64]*workflowRun
	issues   map[int]*issueRecord
	pulls    map[int]*pullRecord
}

func newRepoState() *repoState {
	return &repoState{
		refs:     make(map[string]*refRecord),
		tags:     make(map[string]map[string]any),
		releases: make(map[int64]*releaseRecord),
		runs:     make(map[int64]*workflowRun),
		issues:   make(map[int]*issueRecord),
		pulls:    make(map[int]*pullRecord),
	}
}

// Service implements a stateful GitHub REST/GraphQL/App/Webhook mock server.
type Service struct {
	token         string
	webhookSecret string
	defaultOwner  string
	defaultRepo   string
	client        *http.Client

	mu                 sync.Mutex
	installationTokens map[string]struct{}
	repos              map[string]*repoState
	nextID             int64
	nextIssue          int
}

// New constructs a GitHub protocol service from config.
func New(cfg map[string]any) (pool.Service, error) {
	token := getString(cfg, "token", defaultToken)
	webhookSecret := getString(cfg, "webhookSecret", defaultWebhookSecret)
	owner := getString(cfg, "owner", defaultOwner)
	repo := getString(cfg, "repo", defaultRepo)

	s := &Service{
		token:              token,
		webhookSecret:      webhookSecret,
		defaultOwner:       owner,
		defaultRepo:        repo,
		client:             &http.Client{Timeout: 10 * time.Second},
		installationTokens: make(map[string]struct{}),
		repos:              make(map[string]*repoState),
		nextID:             100,
		nextIssue:          1,
	}

	rs := s.ensureRepoLocked(owner, repo)
	rs.refs["heads/main"] = &refRecord{
		Ref:    "refs/heads/main",
		SHA:    defaultMainSHA,
		ObjTyp: "commit",
	}

	return s, nil
}

func (s *Service) Kind() pool.ServiceKind { return pool.KindGitHub }
func (s *Service) Handler() http.Handler  { return http.HandlerFunc(s.serveHTTP) }
func (s *Service) Secrets() []string {
	s.mu.Lock()
	out := make([]string, 0, 2+len(s.installationTokens))
	out = append(out, s.token, s.webhookSecret)
	for tok := range s.installationTokens {
		out = append(out, tok)
	}
	s.mu.Unlock()
	return out
}

func (s *Service) Env(baseURL string) map[string]string {
	return map[string]string{
		"GITHUB_API_URL":        baseURL,
		"GITHUB_TOKEN":          s.token,
		"GITHUB_WEBHOOK_SECRET": s.webhookSecret,
	}
}

func (s *Service) ensureRepoLocked(owner, repo string) *repoState {
	key := owner + "/" + repo
	rs, ok := s.repos[key]
	if !ok {
		rs = newRepoState()
		s.repos[key] = rs
	}
	return rs
}

func (s *Service) isAuthorizedToken(tok string) bool {
	if subtle.ConstantTimeCompare([]byte(tok), []byte(s.token)) == 1 {
		return true
	}
	s.mu.Lock()
	_, ok := s.installationTokens[tok]
	s.mu.Unlock()
	return ok
}

func extractAuthToken(r *http.Request) (scheme, token string, ok bool) {
	raw := strings.TrimSpace(r.Header.Get("Authorization"))
	if raw == "" {
		return "", "", false
	}
	parts := strings.SplitN(raw, " ", 2)
	if len(parts) != 2 || strings.TrimSpace(parts[1]) == "" {
		return "", "", false
	}
	return strings.ToLower(parts[0]), strings.TrimSpace(parts[1]), true
}

func isValidJWT(tok string) bool {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return false
	}
	if !strings.HasPrefix(parts[0], "eyJ") {
		return false
	}
	for i, part := range parts {
		if part == "" {
			return false
		}
		decoded, err := base64.RawURLEncoding.DecodeString(part)
		if err != nil || len(decoded) == 0 {
			return false
		}
		if i < 2 {
			var obj map[string]any
			if err := json.Unmarshal(decoded, &obj); err != nil {
				return false
			}
		}
	}
	return true
}

func (s *Service) serveHTTP(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path

	// GitHub App installation access token exchange uses JWT auth.
	if strings.HasPrefix(p, "/app/installations/") && strings.HasSuffix(p, "/access_tokens") {
		s.handleInstallationToken(w, r)
		return
	}

	scheme, tok, ok := extractAuthToken(r)
	if !ok || (scheme != "bearer" && scheme != "token") || !s.isAuthorizedToken(tok) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "Bad credentials"})
		return
	}

	if p == "/graphql" && r.Method == http.MethodPost {
		s.handleGraphQL(w, r)
		return
	}

	if !strings.HasPrefix(p, "/repos/") {
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
		return
	}

	rest := strings.TrimPrefix(p, "/repos/")
	segs := strings.SplitN(rest, "/", 3)
	if len(segs) < 3 || segs[0] == "" || segs[1] == "" {
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
		return
	}
	owner, repo, sub := segs[0], segs[1], segs[2]

	switch {
	case strings.HasPrefix(sub, "actions/"):
		s.handleActions(w, r, owner, repo, strings.TrimPrefix(sub, "actions/"))
	case sub == "releases" || strings.HasPrefix(sub, "releases/"):
		s.handleReleases(w, r, owner, repo, strings.TrimPrefix(sub, "releases"))
	case strings.HasPrefix(sub, "git/"):
		s.handleGit(w, r, owner, repo, strings.TrimPrefix(sub, "git/"))
	case sub == "issues" || strings.HasPrefix(sub, "issues/"):
		s.handleIssues(w, r, owner, repo, strings.TrimPrefix(sub, "issues"))
	case sub == "pulls" || strings.HasPrefix(sub, "pulls/"):
		s.handlePulls(w, r, owner, repo, strings.TrimPrefix(sub, "pulls"))
	default:
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
	}
}

func (s *Service) handleInstallationToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"message": "Method Not Allowed"})
		return
	}
	scheme, jwtTok, ok := extractAuthToken(r)
	if !ok || scheme != "bearer" || !isValidJWT(jwtTok) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "A JSON web token could not be decoded"})
		return
	}

	var b [12]byte
	_, _ = rand.Read(b[:])
	instToken := "ghs_inst_" + hex.EncodeToString(b[:])
	expiresAt := time.Now().UTC().Add(time.Hour).Format(time.RFC3339)

	s.mu.Lock()
	s.installationTokens[instToken] = struct{}{}
	s.mu.Unlock()

	writeJSON(w, http.StatusCreated, map[string]any{
		"token":      instToken,
		"expires_at": expiresAt,
	})
}

func (s *Service) handleGraphQL(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Query     string         `json:"query"`
		Variables map[string]any `json:"variables"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Invalid JSON"})
		return
	}

	binding, err := parseEnableAutoMergeMutation(body.Query)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"errors": []map[string]string{{"message": err.Error()}},
		})
		return
	}

	var pullRequestID, mergeMethod string
	mergeMethodProvided := false
	switch binding.kind {
	case autoMergeBindingInputObject:
		inp, ok := body.Variables["input"].(map[string]any)
		if body.Variables == nil || !ok || inp == nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"errors": []map[string]string{{"message": "Variable $input object is required"}},
			})
			return
		}
		if v, ok := inp["pullRequestId"].(string); ok {
			pullRequestID = v
		}
		if raw, exists := inp["mergeMethod"]; exists && raw != nil {
			mergeMethodProvided = true
			v, ok := raw.(string)
			if !ok {
				writeJSON(w, http.StatusOK, map[string]any{
					"errors": []map[string]string{{"message": "Invalid mergeMethod: must be one of MERGE, SQUASH, REBASE"}},
				})
				return
			}
			mergeMethod = v
		}
	case autoMergeBindingInlineFields:
		if body.Variables != nil {
			if v, ok := body.Variables["pullRequestId"].(string); ok {
				pullRequestID = v
			}
		}
		switch binding.mergeMethodMode {
		case mergeMethodOmitted:
			mergeMethodProvided = false
		case mergeMethodLiteral:
			mergeMethodProvided = true
			mergeMethod = binding.mergeMethodLiteral
		case mergeMethodFromVar:
			var raw any
			var exists bool
			if body.Variables != nil {
				raw, exists = body.Variables[binding.mergeMethodVar]
			}
			if !exists || raw == nil {
				if binding.mergeMethodRequired {
					writeJSON(w, http.StatusOK, map[string]any{
						"errors": []map[string]string{
							{"message": fmt.Sprintf("Variable $%s of required type PullRequestMergeMethod! was not provided", binding.mergeMethodVar)},
						},
					})
					return
				}
			} else {
				mergeMethodProvided = true
				v, ok := raw.(string)
				if !ok {
					writeJSON(w, http.StatusOK, map[string]any{
						"errors": []map[string]string{{"message": "Invalid mergeMethod: must be one of MERGE, SQUASH, REBASE"}},
					})
					return
				}
				mergeMethod = v
			}
		}
	}
	if !mergeMethodProvided {
		mergeMethod = "SQUASH"
	}
	switch mergeMethod {
	case "MERGE", "SQUASH", "REBASE":
	default:
		writeJSON(w, http.StatusOK, map[string]any{
			"errors": []map[string]string{
				{"message": fmt.Sprintf("Invalid mergeMethod %q: expected MERGE, SQUASH, or REBASE", mergeMethod)},
			},
		})
		return
	}
	if pullRequestID == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"errors": []map[string]string{{"message": "Variable $pullRequestId is required"}},
		})
		return
	}

	s.mu.Lock()
	var matchedPR *pullRecord
	for _, rs := range s.repos {
		for _, pr := range rs.pulls {
			if pr.NodeID == pullRequestID {
				matchedPR = pr
				break
			}
		}
		if matchedPR != nil {
			break
		}
	}
	if matchedPR == nil {
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{
			"errors": []map[string]string{
				{"message": fmt.Sprintf("Could not resolve to a node with the global id of '%s'.", pullRequestID)},
			},
		})
		return
	}
	matchedPR.AutoMergeEnabled = true
	matchedPR.MergeMethod = mergeMethod
	prNum := matchedPR.Number
	nodeID := matchedPR.NodeID
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"data": map[string]any{
			"enablePullRequestAutoMerge": map[string]any{
				"pullRequest": map[string]any{
					"id":     nodeID,
					"number": prNum,
					"autoMergeRequest": map[string]any{
						"mergeMethod": mergeMethod,
					},
				},
			},
		},
	})
}

func (s *Service) handleActions(w http.ResponseWriter, r *http.Request, owner, repo, sub string) {
	// repo-wide GET /actions/runs
	if sub == "runs" && r.Method == http.MethodGet {
		s.mu.Lock()
		rs := s.ensureRepoLocked(owner, repo)
		all := make([]*workflowRun, 0, len(rs.runs))
		for _, run := range rs.runs {
			all = append(all, cloneRunHeader(run))
		}
		s.mu.Unlock()

		total, page := filterAndPaginateRuns(all, r.URL.Query())
		writeJSON(w, http.StatusOK, map[string]any{
			"total_count":   total,
			"workflow_runs": page,
		})
		return
	}

	// workflows/{workflow}/dispatches or workflows/{workflow}/runs
	if strings.HasPrefix(sub, "workflows/") {
		parts := strings.Split(strings.TrimPrefix(sub, "workflows/"), "/")
		if len(parts) == 2 && parts[1] == "dispatches" && r.Method == http.MethodPost {
			var payload struct {
				Ref string `json:"ref"`
			}
			raw, _ := io.ReadAll(r.Body)
			if len(bytes.TrimSpace(raw)) > 0 {
				if err := json.Unmarshal(raw, &payload); err != nil {
					writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Problems parsing JSON"})
					return
				}
			}
			if payload.Ref == "" {
				payload.Ref = "main"
			}
			workflow := parts[0]
			now := time.Now().UTC().Format(time.RFC3339)

			s.mu.Lock()
			s.nextID++
			id := s.nextID
			rs := s.ensureRepoLocked(owner, repo)
			run := &workflowRun{
				ID:         id,
				Name:       workflow,
				Workflow:   workflow,
				Event:      "workflow_dispatch",
				Owner:      owner,
				Repo:       repo,
				HeadBranch: payload.Ref,
				Status:     "completed",
				Conclusion: "success",
				RunAttempt: 1,
				CreatedAt:  now,
				UpdatedAt:  now,
				HTMLURL:    fmt.Sprintf("https://github.com/%s/%s/actions/runs/%d", owner, repo, id),
				Jobs: map[int][]map[string]any{
					1: {
						{
							"id":          id*10 + 1,
							"run_id":      id,
							"run_attempt": 1,
							"name":        "build",
							"status":      "completed",
							"conclusion":  "success",
						},
					},
				},
			}
			rs.runs[id] = run
			s.mu.Unlock()

			w.WriteHeader(http.StatusNoContent)
			return
		}
		if len(parts) == 2 && parts[1] == "runs" && r.Method == http.MethodGet {
			workflow := parts[0]
			s.mu.Lock()
			rs := s.ensureRepoLocked(owner, repo)
			all := make([]*workflowRun, 0)
			for _, run := range rs.runs {
				if run.Workflow == workflow {
					all = append(all, cloneRunHeader(run))
				}
			}
			s.mu.Unlock()

			total, page := filterAndPaginateRuns(all, r.URL.Query())
			writeJSON(w, http.StatusOK, map[string]any{
				"total_count":   total,
				"workflow_runs": page,
			})
			return
		}
	}

	// runs/{runId}, runs/{runId}/rerun-failed-jobs, runs/{runId}/attempts/{attempt}/jobs
	if strings.HasPrefix(sub, "runs/") {
		parts := strings.Split(strings.TrimPrefix(sub, "runs/"), "/")
		runID, err := strconv.ParseInt(parts[0], 10, 64)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
			return
		}

		s.mu.Lock()
		rs := s.ensureRepoLocked(owner, repo)
		run, ok := rs.runs[runID]
		if !ok {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
			return
		}

		if len(parts) == 1 && r.Method == http.MethodGet {
			out := serializeRun(run)
			s.mu.Unlock()
			writeJSON(w, http.StatusOK, out)
			return
		}
		if len(parts) == 2 && parts[1] == "rerun-failed-jobs" && r.Method == http.MethodPost {
			run.RunAttempt++
			run.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
			run.Jobs[run.RunAttempt] = []map[string]any{
				{
					"id":          run.ID*10 + int64(run.RunAttempt),
					"run_id":      run.ID,
					"run_attempt": run.RunAttempt,
					"name":        "build",
					"status":      "completed",
					"conclusion":  "success",
				},
			}
			s.mu.Unlock()
			writeJSON(w, http.StatusCreated, map[string]any{})
			return
		}
		if len(parts) == 4 && parts[1] == "attempts" && parts[3] == "jobs" && r.Method == http.MethodGet {
			attempt, err := strconv.Atoi(parts[2])
			if err != nil {
				s.mu.Unlock()
				writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
				return
			}
			jobs := cloneMapSlice(run.Jobs[attempt])
			s.mu.Unlock()
			writeJSON(w, http.StatusOK, map[string]any{
				"total_count": len(jobs),
				"jobs":        jobs,
			})
			return
		}
		s.mu.Unlock()
	}

	writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
}

func cloneRunHeader(run *workflowRun) *workflowRun {
	cp := *run
	cp.Jobs = nil
	return &cp
}

type gqlTokenKind int

const (
	gqlTokEOF gqlTokenKind = iota
	gqlTokName
	gqlTokString
	gqlTokNumber
	gqlTokPunct
)

type gqlToken struct {
	kind gqlTokenKind
	val  string
}

func tokenizeGraphQL(src string) ([]gqlToken, error) {
	var toks []gqlToken
	n := len(src)
	i := 0

	skipIgnored := func() {
		for i < n {
			switch src[i] {
			case ' ', '\t', '\r', '\n', ',':
				i++
			case '#':
				for i < n && src[i] != '\n' {
					i++
				}
			default:
				if i+3 <= n && src[i] == 0xEF && src[i+1] == 0xBB && src[i+2] == 0xBF {
					i += 3
					continue
				}
				return
			}
		}
	}

	isNameStart := func(b byte) bool {
		return b == '_' || (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
	}
	isNameCont := func(b byte) bool {
		return isNameStart(b) || (b >= '0' && b <= '9')
	}

	for {
		skipIgnored()
		if i >= n {
			toks = append(toks, gqlToken{kind: gqlTokEOF})
			return toks, nil
		}
		ch := src[i]

		// Block string """...""" or single-line string "...".
		if ch == '"' {
			if i+3 <= n && src[i:i+3] == `"""` {
				i += 3
				start := i
				closed := false
				for i < n {
					if src[i] == '\\' && i+4 <= n && src[i+1:i+4] == `"""` {
						i += 4
						continue
					}
					if i+3 <= n && src[i:i+3] == `"""` {
						toks = append(toks, gqlToken{kind: gqlTokString, val: src[start:i]})
						i += 3
						closed = true
						break
					}
					i++
				}
				if !closed {
					return nil, fmt.Errorf("unterminated GraphQL block string")
				}
				continue
			}
			i++
			start := i
			closed := false
			for i < n {
				if src[i] == '\\' {
					i += 2
					if i > n {
						return nil, fmt.Errorf("unterminated GraphQL string escape")
					}
					continue
				}
				if src[i] == '\n' || src[i] == '\r' {
					return nil, fmt.Errorf("unterminated GraphQL string")
				}
				if src[i] == '"' {
					toks = append(toks, gqlToken{kind: gqlTokString, val: src[start:i]})
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return nil, fmt.Errorf("unterminated GraphQL string")
			}
			continue
		}

		if isNameStart(ch) {
			start := i
			i++
			for i < n && isNameCont(src[i]) {
				i++
			}
			toks = append(toks, gqlToken{kind: gqlTokName, val: src[start:i]})
			continue
		}

		if ch == '-' || (ch >= '0' && ch <= '9') {
			start := i
			if ch == '-' {
				i++
			}
			if i >= n || src[i] < '0' || src[i] > '9' {
				return nil, fmt.Errorf("invalid GraphQL number literal")
			}
			for i < n && src[i] >= '0' && src[i] <= '9' {
				i++
			}
			if i < n && src[i] == '.' {
				i++
				if i >= n || src[i] < '0' || src[i] > '9' {
					return nil, fmt.Errorf("invalid GraphQL float literal")
				}
				for i < n && src[i] >= '0' && src[i] <= '9' {
					i++
				}
			}
			if i < n && (src[i] == 'e' || src[i] == 'E') {
				i++
				if i < n && (src[i] == '+' || src[i] == '-') {
					i++
				}
				if i >= n || src[i] < '0' || src[i] > '9' {
					return nil, fmt.Errorf("invalid GraphQL exponent literal")
				}
				for i < n && src[i] >= '0' && src[i] <= '9' {
					i++
				}
			}
			toks = append(toks, gqlToken{kind: gqlTokNumber, val: src[start:i]})
			continue
		}

		if i+3 <= n && src[i:i+3] == "..." {
			toks = append(toks, gqlToken{kind: gqlTokPunct, val: "..."})
			i += 3
			continue
		}

		switch ch {
		case '(', ')', '{', '}', '[', ']', ':', '!', '=', '$', '@', '&', '|':
			toks = append(toks, gqlToken{kind: gqlTokPunct, val: string(ch)})
			i++
		default:
			return nil, fmt.Errorf("unexpected character %q in GraphQL query", ch)
		}
	}
}

type gqlParser struct {
	toks []gqlToken
	pos  int
}

func (p *gqlParser) peek() gqlToken {
	if p.pos >= len(p.toks) {
		return gqlToken{kind: gqlTokEOF}
	}
	return p.toks[p.pos]
}

func (p *gqlParser) next() gqlToken {
	tok := p.peek()
	if p.pos < len(p.toks) {
		p.pos++
	}
	return tok
}

func (p *gqlParser) consumeBalanced(open, close string) error {
	tok := p.next()
	if tok.kind != gqlTokPunct || tok.val != open {
		return fmt.Errorf("expected %q", open)
	}
	depth := 1
	for depth > 0 {
		t := p.next()
		if t.kind == gqlTokEOF {
			return fmt.Errorf("unterminated %q block", open)
		}
		if t.kind == gqlTokPunct {
			switch t.val {
			case open:
				depth++
			case close:
				depth--
			}
		}
	}
	return nil
}

func (p *gqlParser) skipValue() error {
	t := p.peek()
	switch t.kind {
	case gqlTokString, gqlTokNumber, gqlTokName:
		p.next()
		return nil
	case gqlTokPunct:
		switch t.val {
		case "$":
			p.next()
			if p.next().kind != gqlTokName {
				return fmt.Errorf("expected variable name after '$'")
			}
			return nil
		case "[":
			return p.consumeBalanced("[", "]")
		case "{":
			p.next()
			for {
				if p.peek().kind == gqlTokPunct && p.peek().val == "}" {
					p.next()
					return nil
				}
				if p.peek().kind != gqlTokName {
					return fmt.Errorf("expected field name in input object")
				}
				p.next()
				if col := p.next(); col.kind != gqlTokPunct || col.val != ":" {
					return fmt.Errorf("expected ':' after input object field name")
				}
				if err := p.skipValue(); err != nil {
					return err
				}
			}
		}
	}
	return fmt.Errorf("unexpected token %q in GraphQL value", t.val)
}

type autoMergeBindingKind int

const (
	autoMergeBindingInputObject autoMergeBindingKind = iota + 1
	autoMergeBindingInlineFields
)

type mergeMethodMode int

const (
	mergeMethodOmitted mergeMethodMode = iota
	mergeMethodFromVar
	mergeMethodLiteral
)

type autoMergeBinding struct {
	kind                autoMergeBindingKind
	inputRequired       bool
	mergeMethodMode     mergeMethodMode
	mergeMethodVar      string
	mergeMethodRequired bool
	mergeMethodLiteral  string
}

func (p *gqlParser) parseTypeRequired() (bool, error) {
	t := p.peek()
	switch {
	case t.kind == gqlTokName:
		p.next()
	case t.kind == gqlTokPunct && t.val == "[":
		p.next()
		if _, err := p.parseTypeRequired(); err != nil {
			return false, err
		}
		if cl := p.next(); cl.kind != gqlTokPunct || cl.val != "]" {
			return false, fmt.Errorf("expected ']' in GraphQL list type")
		}
	default:
		return false, fmt.Errorf("expected GraphQL type name, got %q", t.val)
	}
	if p.peek().kind == gqlTokPunct && p.peek().val == "!" {
		p.next()
		return true, nil
	}
	return false, nil
}

func (p *gqlParser) parseVarDefs() (map[string]bool, error) {
	if t := p.next(); t.kind != gqlTokPunct || t.val != "(" {
		return nil, fmt.Errorf("expected '(' to start variable definitions")
	}
	defs := make(map[string]bool)
	for {
		if p.peek().kind == gqlTokEOF {
			return nil, fmt.Errorf("unterminated variable definitions")
		}
		if p.peek().kind == gqlTokPunct && p.peek().val == ")" {
			p.next()
			return defs, nil
		}
		if dv := p.next(); dv.kind != gqlTokPunct || dv.val != "$" {
			return nil, fmt.Errorf("expected '$' in variable definition")
		}
		nameTok := p.next()
		if nameTok.kind != gqlTokName {
			return nil, fmt.Errorf("expected variable name after '$'")
		}
		if _, dup := defs[nameTok.val]; dup {
			return nil, fmt.Errorf("duplicate variable definition $%s", nameTok.val)
		}
		if col := p.next(); col.kind != gqlTokPunct || col.val != ":" {
			return nil, fmt.Errorf("expected ':' after variable $%s", nameTok.val)
		}
		required, err := p.parseTypeRequired()
		if err != nil {
			return nil, fmt.Errorf("variable $%s: %w", nameTok.val, err)
		}
		if p.peek().kind == gqlTokPunct && p.peek().val == "=" {
			return nil, fmt.Errorf("variable default values are not supported on enablePullRequestAutoMerge")
		}
		defs[nameTok.val] = required
	}
}

func parseEnableAutoMergeMutation(query string) (autoMergeBinding, error) {
	toks, err := tokenizeGraphQL(query)
	if err != nil {
		return autoMergeBinding{}, err
	}
	p := &gqlParser{toks: toks}

	// Operation header must start with `mutation`.
	op := p.next()
	if op.kind != gqlTokName || op.val != "mutation" {
		return autoMergeBinding{}, fmt.Errorf("enablePullRequestAutoMerge must be executed as a mutation")
	}

	// Optional operation name.
	if p.peek().kind == gqlTokName {
		p.next()
	}

	// Optional variable definitions block `($var: Type, ...)`.
	// Always initialize varDefs so referencing any undeclared variable is rejected.
	varDefs := map[string]bool{}
	if p.peek().kind == gqlTokPunct && p.peek().val == "(" {
		varDefs, err = p.parseVarDefs()
		if err != nil {
			return autoMergeBinding{}, fmt.Errorf("invalid variable definitions: %w", err)
		}
	}

	// Root selection set `{ ... }`.
	if t := p.next(); t.kind != gqlTokPunct || t.val != "{" {
		return autoMergeBinding{}, fmt.Errorf("expected '{' to start mutation selection set")
	}
	if p.peek().kind == gqlTokPunct && p.peek().val == "}" {
		return autoMergeBinding{}, fmt.Errorf("mutation selection set must not be empty")
	}

	// Exactly one top-level root field: `enablePullRequestAutoMerge`.
	nameTok := p.next()
	if nameTok.kind != gqlTokName {
		return autoMergeBinding{}, fmt.Errorf("expected root field name enablePullRequestAutoMerge")
	}
	if p.peek().kind == gqlTokPunct && p.peek().val == ":" {
		p.next()
		actualTok := p.next()
		if actualTok.kind != gqlTokName {
			return autoMergeBinding{}, fmt.Errorf("expected field name after alias %q", nameTok.val)
		}
		if actualTok.val != "enablePullRequestAutoMerge" {
			return autoMergeBinding{}, fmt.Errorf("unexpected root field %q: expected enablePullRequestAutoMerge", actualTok.val)
		}
		return autoMergeBinding{}, fmt.Errorf("field alias %q is not supported for enablePullRequestAutoMerge", nameTok.val)
	}
	if nameTok.val != "enablePullRequestAutoMerge" {
		return autoMergeBinding{}, fmt.Errorf("unexpected root field %q: expected enablePullRequestAutoMerge", nameTok.val)
	}

	// Arguments list: must bind `input: $input` or `input: { pullRequestId: $pullRequestId [, mergeMethod: $var | ENUM] }`.
	if t := p.next(); t.kind != gqlTokPunct || t.val != "(" {
		return autoMergeBinding{}, fmt.Errorf("enablePullRequestAutoMerge requires an input argument")
	}
	var binding autoMergeBinding
	foundInput := false
	for {
		if p.peek().kind == gqlTokEOF {
			return autoMergeBinding{}, fmt.Errorf("unterminated argument list for enablePullRequestAutoMerge")
		}
		if p.peek().kind == gqlTokPunct && p.peek().val == ")" {
			p.next()
			break
		}
		argName := p.next()
		if argName.kind != gqlTokName {
			return autoMergeBinding{}, fmt.Errorf("expected argument name in enablePullRequestAutoMerge")
		}
		if col := p.next(); col.kind != gqlTokPunct || col.val != ":" {
			return autoMergeBinding{}, fmt.Errorf("expected ':' after argument %q", argName.val)
		}
		if argName.val != "input" {
			return autoMergeBinding{}, fmt.Errorf("unexpected argument %q for enablePullRequestAutoMerge", argName.val)
		}
		if foundInput {
			return autoMergeBinding{}, fmt.Errorf("duplicate input argument for enablePullRequestAutoMerge")
		}
		foundInput = true

		valTok := p.peek()
		switch {
		case valTok.kind == gqlTokPunct && valTok.val == "$":
			p.next()
			varTok := p.next()
			if varTok.kind != gqlTokName || varTok.val != "input" {
				return autoMergeBinding{}, fmt.Errorf("enablePullRequestAutoMerge input must be bound to $input")
			}
			req, declared := varDefs["input"]
			if !declared {
				return autoMergeBinding{}, fmt.Errorf("variable $input is not defined on mutation")
			}
			binding = autoMergeBinding{
				kind:          autoMergeBindingInputObject,
				inputRequired: req,
			}
		case valTok.kind == gqlTokPunct && valTok.val == "{":
			p.next()
			foundPRID := false
			foundMergeMethod := false
			binding = autoMergeBinding{kind: autoMergeBindingInlineFields}
			for {
				if p.peek().kind == gqlTokEOF {
					return autoMergeBinding{}, fmt.Errorf("unterminated input object for enablePullRequestAutoMerge")
				}
				if p.peek().kind == gqlTokPunct && p.peek().val == "}" {
					p.next()
					break
				}
				fieldTok := p.next()
				if fieldTok.kind != gqlTokName {
					return autoMergeBinding{}, fmt.Errorf("expected field name in enablePullRequestAutoMerge input object")
				}
				if col := p.next(); col.kind != gqlTokPunct || col.val != ":" {
					return autoMergeBinding{}, fmt.Errorf("expected ':' after input field %q", fieldTok.val)
				}
				switch fieldTok.val {
				case "pullRequestId":
					if foundPRID {
						return autoMergeBinding{}, fmt.Errorf("duplicate pullRequestId field in enablePullRequestAutoMerge input")
					}
					if dv := p.next(); dv.kind != gqlTokPunct || dv.val != "$" {
						return autoMergeBinding{}, fmt.Errorf("pullRequestId must be bound to $pullRequestId variable")
					}
					vn := p.next()
					if vn.kind != gqlTokName || vn.val != "pullRequestId" {
						return autoMergeBinding{}, fmt.Errorf("pullRequestId must be bound to $pullRequestId variable")
					}
					if _, declared := varDefs["pullRequestId"]; !declared {
						return autoMergeBinding{}, fmt.Errorf("variable $pullRequestId is not defined on mutation")
					}
					foundPRID = true
				case "mergeMethod":
					if foundMergeMethod {
						return autoMergeBinding{}, fmt.Errorf("duplicate mergeMethod field in enablePullRequestAutoMerge input")
					}
					foundMergeMethod = true
					mt := p.peek()
					switch {
					case mt.kind == gqlTokPunct && mt.val == "$":
						p.next()
						vn := p.next()
						if vn.kind != gqlTokName {
							return autoMergeBinding{}, fmt.Errorf("expected variable name after '$' for mergeMethod")
						}
						req, declared := varDefs[vn.val]
						if !declared {
							return autoMergeBinding{}, fmt.Errorf("variable $%s is not defined on mutation", vn.val)
						}
						binding.mergeMethodMode = mergeMethodFromVar
						binding.mergeMethodVar = vn.val
						binding.mergeMethodRequired = req
					case mt.kind == gqlTokName:
						p.next()
						switch mt.val {
						case "MERGE", "SQUASH", "REBASE":
						default:
							return autoMergeBinding{}, fmt.Errorf("invalid mergeMethod literal %q: expected MERGE, SQUASH, or REBASE", mt.val)
						}
						binding.mergeMethodMode = mergeMethodLiteral
						binding.mergeMethodLiteral = mt.val
					default:
						return autoMergeBinding{}, fmt.Errorf("mergeMethod must be a MERGE, SQUASH, or REBASE enum literal or variable binding")
					}
				default:
					return autoMergeBinding{}, fmt.Errorf("unsupported input field %q in enablePullRequestAutoMerge", fieldTok.val)
				}
			}
			if !foundPRID {
				return autoMergeBinding{}, fmt.Errorf("enablePullRequestAutoMerge input must bind pullRequestId: $pullRequestId")
			}
		default:
			return autoMergeBinding{}, fmt.Errorf("enablePullRequestAutoMerge input must be $input or an object binding pullRequestId: $pullRequestId")
		}
	}
	if !foundInput {
		return autoMergeBinding{}, fmt.Errorf("enablePullRequestAutoMerge requires an input argument")
	}

	// Optional nested selection set for the payload (if present, must be balanced).
	if p.peek().kind == gqlTokPunct && p.peek().val == "{" {
		if err := p.consumeBalanced("{", "}"); err != nil {
			return autoMergeBinding{}, fmt.Errorf("invalid enablePullRequestAutoMerge selection set: %w", err)
		}
	}

	// Must close root selection set immediately (exactly 1 root field).
	if t := p.next(); t.kind != gqlTokPunct || t.val != "}" {
		return autoMergeBinding{}, fmt.Errorf("mutation must select exactly one root field: enablePullRequestAutoMerge")
	}

	// Reject any trailing tokens/operations after the root selection set.
	if t := p.peek(); t.kind != gqlTokEOF {
		return autoMergeBinding{}, fmt.Errorf("unexpected trailing token %q after mutation", t.val)
	}

	return binding, nil
}

func matchesCreatedFilter(createdAt, filter string) bool {
	filter = strings.TrimSpace(filter)
	if filter == "" {
		return true
	}
	if len(createdAt) < 10 {
		return false
	}
	day := createdAt[:10]
	if _, err := time.Parse("2006-01-02", day); err != nil {
		return false
	}

	switch {
	case strings.HasPrefix(filter, ">="):
		target := strings.TrimSpace(filter[2:])
		if !isValidDate(target) {
			return false
		}
		return day >= target
	case strings.HasPrefix(filter, "<="):
		target := strings.TrimSpace(filter[2:])
		if !isValidDate(target) {
			return false
		}
		return day <= target
	case strings.HasPrefix(filter, ">"):
		target := strings.TrimSpace(filter[1:])
		if !isValidDate(target) {
			return false
		}
		return day > target
	case strings.HasPrefix(filter, "<"):
		target := strings.TrimSpace(filter[1:])
		if !isValidDate(target) {
			return false
		}
		return day < target
	case strings.Contains(filter, ".."):
		start, end, ok := strings.Cut(filter, "..")
		if !ok || strings.Contains(end, "..") {
			return false
		}
		start = strings.TrimSpace(start)
		end = strings.TrimSpace(end)
		if !isValidDate(start) || !isValidDate(end) {
			return false
		}
		return day >= start && day <= end
	default:
		if !isValidDate(filter) {
			return false
		}
		return day == filter
	}
}

func isValidDate(s string) bool {
	if len(s) != 10 {
		return false
	}
	_, err := time.Parse("2006-01-02", s)
	return err == nil
}

func filterAndPaginateRuns(runs []*workflowRun, q url.Values) (int, []map[string]any) {
	branch := q.Get("branch")
	event := q.Get("event")
	status := q.Get("status")
	created := q.Get("created")

	filtered := make([]*workflowRun, 0, len(runs))
	for _, run := range runs {
		if branch != "" && run.HeadBranch != branch {
			continue
		}
		if event != "" && run.Event != event {
			continue
		}
		if status != "" && run.Status != status && run.Conclusion != status {
			continue
		}
		if created != "" && !matchesCreatedFilter(run.CreatedAt, created) {
			continue
		}
		filtered = append(filtered, run)
	}

	sort.Slice(filtered, func(i, j int) bool {
		return filtered[i].ID > filtered[j].ID
	})

	total := len(filtered)
	perPage := 30
	if raw := q.Get("per_page"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			if n > 100 {
				n = 100
			}
			perPage = n
		}
	}
	page := 1
	if raw := q.Get("page"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			page = n
		}
	}

	start := (page - 1) * perPage
	if start >= total {
		return total, []map[string]any{}
	}
	end := min(start+perPage, total)

	out := make([]map[string]any, 0, end-start)
	for _, run := range filtered[start:end] {
		out = append(out, serializeRun(run))
	}
	return total, out
}

func serializeRun(run *workflowRun) map[string]any {
	return map[string]any{
		"id":          run.ID,
		"name":        run.Name,
		"workflow_id": run.Workflow,
		"event":       run.Event,
		"head_branch": run.HeadBranch,
		"status":      run.Status,
		"conclusion":  run.Conclusion,
		"run_attempt": run.RunAttempt,
		"created_at":  run.CreatedAt,
		"updated_at":  run.UpdatedAt,
		"html_url":    run.HTMLURL,
	}
}

func (s *Service) handleReleases(w http.ResponseWriter, r *http.Request, owner, repo, sub string) {
	if sub == "" {
		switch r.Method {
		case http.MethodGet:
			s.mu.Lock()
			rs := s.ensureRepoLocked(owner, repo)
			out := make([]releaseRecord, 0, len(rs.releases))
			for _, rel := range rs.releases {
				out = append(out, *rel)
			}
			s.mu.Unlock()
			sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
			writeJSON(w, http.StatusOK, out)
		case http.MethodPost:
			var req struct {
				TagName    string `json:"tag_name"`
				Name       string `json:"name"`
				Body       string `json:"body"`
				Draft      bool   `json:"draft"`
				Prerelease bool   `json:"prerelease"`
				Target     string `json:"target_commitish"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Problems parsing JSON"})
				return
			}
			if req.TagName == "" {
				writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"message": "tag_name is required"})
				return
			}
			s.mu.Lock()
			rs := s.ensureRepoLocked(owner, repo)
			for _, existing := range rs.releases {
				if existing.TagName == req.TagName {
					s.mu.Unlock()
					writeJSON(w, http.StatusUnprocessableEntity, map[string]any{
						"message": "Validation Failed",
						"errors":  []map[string]string{{"resource": "Release", "code": "already_exists", "field": "tag_name"}},
					})
					return
				}
			}
			s.nextID++
			now := time.Now().UTC().Format(time.RFC3339)
			rel := &releaseRecord{
				ID:          s.nextID,
				TagName:     req.TagName,
				Name:        req.Name,
				Body:        req.Body,
				Draft:       req.Draft,
				Prerelease:  req.Prerelease,
				Target:      req.Target,
				CreatedAt:   now,
				PublishedAt: now,
			}
			if rel.Draft {
				rel.PublishedAt = ""
			}
			rs.releases[rel.ID] = rel
			cp := *rel
			s.mu.Unlock()
			writeJSON(w, http.StatusCreated, cp)
		default:
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"message": "Method Not Allowed"})
		}
		return
	}

	sub = strings.TrimPrefix(sub, "/")
	if strings.HasPrefix(sub, "tags/") && r.Method == http.MethodGet {
		tag := strings.TrimPrefix(sub, "tags/")
		if unescaped, err := url.PathUnescape(tag); err == nil {
			tag = unescaped
		}
		s.mu.Lock()
		rs := s.ensureRepoLocked(owner, repo)
		for _, rel := range rs.releases {
			if rel.TagName == tag {
				cp := *rel
				s.mu.Unlock()
				writeJSON(w, http.StatusOK, cp)
				return
			}
		}
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
		return
	}

	id, err := strconv.ParseInt(sub, 10, 64)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
		return
	}

	s.mu.Lock()
	rs := s.ensureRepoLocked(owner, repo)
	rel, ok := rs.releases[id]
	if !ok {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
		return
	}

	switch r.Method {
	case http.MethodGet:
		cp := *rel
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, cp)
	case http.MethodPatch:
		var patch map[string]any
		if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Problems parsing JSON"})
			return
		}
		if v, ok := patch["tag_name"].(string); ok {
			rel.TagName = v
		}
		if v, ok := patch["name"].(string); ok {
			rel.Name = v
		}
		if v, ok := patch["body"].(string); ok {
			rel.Body = v
		}
		if v, ok := patch["draft"].(bool); ok {
			rel.Draft = v
			if !v && rel.PublishedAt == "" {
				rel.PublishedAt = time.Now().UTC().Format(time.RFC3339)
			}
		}
		if v, ok := patch["prerelease"].(bool); ok {
			rel.Prerelease = v
		}
		cp := *rel
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, cp)
	case http.MethodDelete:
		delete(rs.releases, id)
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	default:
		s.mu.Unlock()
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"message": "Method Not Allowed"})
	}
}

func (s *Service) handleGit(w http.ResponseWriter, r *http.Request, owner, repo, sub string) {
	if strings.HasPrefix(sub, "ref/") && r.Method == http.MethodGet {
		refKey := strings.TrimPrefix(sub, "ref/")
		s.mu.Lock()
		rs := s.ensureRepoLocked(owner, repo)
		rec, ok := rs.refs[refKey]
		var cp refRecord
		if ok {
			cp = *rec
		}
		s.mu.Unlock()
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ref": cp.Ref,
			"object": map[string]string{
				"sha":  cp.SHA,
				"type": cp.ObjTyp,
			},
		})
		return
	}

	if sub == "refs" && r.Method == http.MethodPost {
		var req struct {
			Ref string `json:"ref"`
			SHA string `json:"sha"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Problems parsing JSON"})
			return
		}
		if req.Ref == "" || req.SHA == "" {
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"message": "ref and sha are required"})
			return
		}
		key := strings.TrimPrefix(req.Ref, "refs/")
		fullRef := "refs/" + key

		s.mu.Lock()
		rs := s.ensureRepoLocked(owner, repo)
		if _, exists := rs.refs[key]; exists {
			s.mu.Unlock()
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"message": "Reference already exists"})
			return
		}
		rec := &refRecord{Ref: fullRef, SHA: req.SHA, ObjTyp: "commit"}
		rs.refs[key] = rec
		cp := *rec
		s.mu.Unlock()
		writeJSON(w, http.StatusCreated, map[string]any{
			"ref": cp.Ref,
			"object": map[string]string{
				"sha":  cp.SHA,
				"type": cp.ObjTyp,
			},
		})
		return
	}

	if sub == "tags" && r.Method == http.MethodPost {
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Problems parsing JSON"})
			return
		}
		tagName, _ := req["tag"].(string)
		objSHA, _ := req["object"].(string)
		sum := sha256.Sum256([]byte(tagName + ":" + objSHA))
		tagSHA := hex.EncodeToString(sum[:20])
		tagObj := map[string]any{
			"tag":     tagName,
			"sha":     tagSHA,
			"message": req["message"],
			"object": map[string]any{
				"sha":  objSHA,
				"type": req["type"],
			},
		}
		out := cloneMap(tagObj)
		s.mu.Lock()
		rs := s.ensureRepoLocked(owner, repo)
		rs.tags[tagSHA] = tagObj
		s.mu.Unlock()
		writeJSON(w, http.StatusCreated, out)
		return
	}

	writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
}

func (s *Service) handleIssues(w http.ResponseWriter, r *http.Request, owner, repo, sub string) {
	if sub == "" {
		if r.Method == http.MethodPost {
			var req struct {
				Title  string   `json:"title"`
				Body   string   `json:"body"`
				Labels []string `json:"labels"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Problems parsing JSON"})
				return
			}
			if strings.TrimSpace(req.Title) == "" {
				writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"message": "title is required"})
				return
			}
			labels := make([]map[string]any, 0, len(req.Labels))
			for _, name := range req.Labels {
				labels = append(labels, map[string]any{"name": name})
			}

			s.mu.Lock()
			rs := s.ensureRepoLocked(owner, repo)
			num := s.nextIssue
			s.nextIssue++
			s.nextID++
			iss := &issueRecord{
				Number:   num,
				NodeID:   fmt.Sprintf("I_kwDO_%d", s.nextID),
				HTMLURL:  fmt.Sprintf("https://github.com/%s/%s/issues/%d", owner, repo, num),
				Title:    req.Title,
				Body:     req.Body,
				State:    "open",
				Labels:   labels,
				Comments: []map[string]any{},
			}
			rs.issues[num] = iss
			view := snapshotIssue(iss)
			s.mu.Unlock()
			writeJSON(w, http.StatusCreated, view)
			return
		}
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"message": "Method Not Allowed"})
		return
	}

	sub = strings.TrimPrefix(sub, "/")
	parts := strings.Split(sub, "/")
	num, err := strconv.Atoi(parts[0])
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
		return
	}

	s.mu.Lock()
	rs := s.ensureRepoLocked(owner, repo)
	iss, exists := rs.issues[num]

	if len(parts) == 1 && r.Method == http.MethodGet {
		if !exists {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
			return
		}
		view := snapshotIssue(iss)
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, view)
		return
	}

	if len(parts) == 2 && parts[1] == "comments" && r.Method == http.MethodGet {
		if !exists {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
			return
		}
		comments := cloneMapSlice(iss.Comments)
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, comments)
		return
	}

	if len(parts) == 2 && parts[1] == "comments" && r.Method == http.MethodPost {
		if !exists {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
			return
		}
		var req struct {
			Body string `json:"body"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Problems parsing JSON"})
			return
		}
		s.nextID++
		comment := map[string]any{
			"id":         s.nextID,
			"body":       req.Body,
			"html_url":   fmt.Sprintf("https://github.com/%s/%s/issues/%d#issuecomment-%d", owner, repo, num, s.nextID),
			"created_at": time.Now().UTC().Format(time.RFC3339),
		}
		iss.Comments = append(iss.Comments, comment)
		cp := cloneMap(comment)
		s.mu.Unlock()
		writeJSON(w, http.StatusCreated, cp)
		return
	}

	if len(parts) == 2 && parts[1] == "labels" && r.Method == http.MethodPost {
		if !exists {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
			return
		}
		raw, err := io.ReadAll(r.Body)
		if err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Problems parsing JSON"})
			return
		}
		var labelNames []string
		var obj struct {
			Labels []string `json:"labels"`
		}
		if err := json.Unmarshal(raw, &obj); err == nil && obj.Labels != nil {
			labelNames = obj.Labels
		} else if err := json.Unmarshal(raw, &labelNames); err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Problems parsing JSON"})
			return
		}
		labels := make([]map[string]any, 0, len(labelNames))
		for _, name := range labelNames {
			labels = append(labels, map[string]any{"name": name})
		}
		iss.Labels = append(iss.Labels, labels...)
		out := cloneMapSlice(iss.Labels)
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, out)
		return
	}

	s.mu.Unlock()
	writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
}

func (s *Service) handlePulls(w http.ResponseWriter, r *http.Request, owner, repo, sub string) {
	if sub == "" && r.Method == http.MethodPost {
		var req struct {
			Title string `json:"title"`
			Body  string `json:"body"`
			Head  string `json:"head"`
			Base  string `json:"base"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"message": "Problems parsing JSON"})
			return
		}
		s.mu.Lock()
		rs := s.ensureRepoLocked(owner, repo)
		num := s.nextIssue
		s.nextIssue++
		s.nextID++
		nodeID := fmt.Sprintf("PR_kwDO_%d", s.nextID)
		htmlURL := fmt.Sprintf("https://github.com/%s/%s/pull/%d", owner, repo, num)
		pr := &pullRecord{
			Number:  num,
			NodeID:  nodeID,
			HTMLURL: htmlURL,
			Title:   req.Title,
			Body:    req.Body,
			Head:    req.Head,
			Base:    req.Base,
			State:   "open",
		}
		rs.pulls[num] = pr
		rs.issues[num] = &issueRecord{
			Number:   num,
			NodeID:   nodeID,
			HTMLURL:  htmlURL,
			Title:    req.Title,
			Body:     req.Body,
			State:    "open",
			Labels:   []map[string]any{},
			Comments: []map[string]any{},
		}
		cp := *pr
		s.mu.Unlock()
		writeJSON(w, http.StatusCreated, cp)
		return
	}

	sub = strings.TrimPrefix(sub, "/")
	num, err := strconv.Atoi(sub)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
		return
	}
	if r.Method == http.MethodGet {
		s.mu.Lock()
		rs := s.ensureRepoLocked(owner, repo)
		pr, ok := rs.pulls[num]
		var cp pullRecord
		if ok {
			cp = *pr
		}
		s.mu.Unlock()
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
			return
		}
		writeJSON(w, http.StatusOK, cp)
		return
	}
	writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
}

func snapshotIssue(iss *issueRecord) issueView {
	return issueView{
		Number:   iss.Number,
		NodeID:   iss.NodeID,
		HTMLURL:  iss.HTMLURL,
		Title:    iss.Title,
		Body:     iss.Body,
		State:    iss.State,
		Labels:   cloneMapSlice(iss.Labels),
		Comments: len(iss.Comments),
	}
}

func cloneMap(src map[string]any) map[string]any {
	if src == nil {
		return nil
	}
	cp := make(map[string]any, len(src))
	maps.Copy(cp, src)
	return cp
}

func cloneMapSlice(src []map[string]any) []map[string]any {
	if src == nil {
		return []map[string]any{}
	}
	out := make([]map[string]any, len(src))
	for i, m := range src {
		out[i] = cloneMap(m)
	}
	return out
}

// EmitWebhook signs the exact JSON payload with HMAC-SHA256 and POSTs it to TargetURL.
func (s *Service) EmitWebhook(ctx context.Context, req pool.EmitWebhookRequest) (pool.EmitWebhookResult, error) {
	u, err := url.Parse(req.TargetURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return pool.EmitWebhookResult{}, fmt.Errorf("invalid targetUrl %q", req.TargetURL)
	}
	if req.Event == "" {
		return pool.EmitWebhookResult{}, fmt.Errorf("event is required")
	}
	payload := req.Payload
	if payload == nil {
		payload = map[string]any{}
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return pool.EmitWebhookResult{}, fmt.Errorf("marshal payload: %w", err)
	}

	mac := hmac.New(sha256.New, []byte(s.webhookSecret))
	_, _ = mac.Write(body)
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))

	deliveryID := req.DeliveryID
	if deliveryID == "" {
		var b [16]byte
		_, _ = rand.Read(b[:])
		deliveryID = hex.EncodeToString(b[:])
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, req.TargetURL, bytes.NewReader(body))
	if err != nil {
		return pool.EmitWebhookResult{}, fmt.Errorf("build webhook request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("X-GitHub-Event", req.Event)
	httpReq.Header.Set("X-GitHub-Delivery", deliveryID)
	httpReq.Header.Set("X-Hub-Signature-256", sig)

	resp, err := s.client.Do(httpReq)
	if err != nil {
		return pool.EmitWebhookResult{}, fmt.Errorf("deliver webhook: %w", err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
	}()

	return pool.EmitWebhookResult{
		Status:     resp.StatusCode,
		DeliveryID: deliveryID,
		Signature:  sig,
	}, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func getString(cfg map[string]any, key, fallback string) string {
	if cfg == nil {
		return fallback
	}
	if v, ok := cfg[key].(string); ok && v != "" {
		return v
	}
	return fallback
}
