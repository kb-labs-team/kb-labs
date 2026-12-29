package github

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/kb-labs/kb-testservices/pool"
)

func makeFakeJWT() string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(`{"iss":"12345"}`))
	sig := base64.RawURLEncoding.EncodeToString([]byte("sigbytes"))
	return hdr + "." + pay + "." + sig
}

func ghReq(t *testing.T, h http.Handler, method, path, authHeader string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, r)
	if authHeader != "" {
		req.Header.Set("Authorization", authHeader)
	}
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestGitHubAuthJWTAndState(t *testing.T) {
	svc, err := New(map[string]any{"webhookSecret": "whsec_abc"})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	h := svc.Handler()

	// Auth rejections.
	if rec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/releases", "", nil); rec.Code != 401 {
		t.Fatalf("expected 401 without auth, got %d", rec.Code)
	}
	if rec := ghReq(t, h, http.MethodPost, "/app/installations/42/access_tokens", "Bearer not-a-jwt", nil); rec.Code != 401 {
		t.Fatalf("expected 401 invalid JWT, got %d", rec.Code)
	}

	// JWT exchange issues installation token accepted on API routes.
	tokRec := ghReq(t, h, http.MethodPost, "/app/installations/42/access_tokens", "Bearer "+makeFakeJWT(), nil)
	if tokRec.Code != 201 {
		t.Fatalf("expected 201 token exchange, got %d %s", tokRec.Code, tokRec.Body.String())
	}
	var tokResp struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(tokRec.Body.Bytes(), &tokResp)
	auth := "token " + tokResp.Token

	// Pre-seeded heads/main ref.
	refRec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/git/ref/heads/main", auth, nil)
	if refRec.Code != 200 {
		t.Fatalf("expected pre-seeded heads/main 200, got %d %s", refRec.Code, refRec.Body.String())
	}
	if rec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/git/ref/heads/missing", auth, nil); rec.Code != 404 {
		t.Fatalf("expected 404 missing ref, got %d", rec.Code)
	}
	if rec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/git/refs", auth, map[string]string{"ref": "refs/heads/main", "sha": "abc"}); rec.Code != 422 {
		t.Fatalf("expected 422 duplicate ref, got %d", rec.Code)
	}
	if rec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/git/tags", auth, map[string]any{"tag": "v1.0.0", "object": defaultMainSHA, "type": "commit"}); rec.Code != 201 {
		t.Fatalf("expected 201 create tag, got %d", rec.Code)
	}

	// Workflows dispatch -> list -> get -> jobs -> rerun.
	if rec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/actions/workflows/ci.yml/dispatches", auth, map[string]any{"ref": "main"}); rec.Code != 204 {
		t.Fatalf("expected 204 dispatch, got %d", rec.Code)
	}
	runsRec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/actions/workflows/ci.yml/runs", auth, nil)
	var runsResp struct {
		TotalCount   int `json:"total_count"`
		WorkflowRuns []struct {
			ID         int64 `json:"id"`
			RunAttempt int   `json:"run_attempt"`
		} `json:"workflow_runs"`
	}
	_ = json.Unmarshal(runsRec.Body.Bytes(), &runsResp)
	if runsResp.TotalCount != 1 || runsResp.WorkflowRuns[0].RunAttempt != 1 {
		t.Fatalf("unexpected runs: %s", runsRec.Body.String())
	}
	runID := runsResp.WorkflowRuns[0].ID
	if rec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/actions/runs/999999", auth, nil); rec.Code != 404 {
		t.Fatalf("expected 404 unknown run, got %d", rec.Code)
	}
	if rec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/actions/runs/"+itoa(runID)+"/attempts/1/jobs", auth, nil); rec.Code != 200 {
		t.Fatalf("expected 200 jobs, got %d", rec.Code)
	}
	if rec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/actions/runs/"+itoa(runID)+"/rerun-failed-jobs", auth, nil); rec.Code != 201 {
		t.Fatalf("expected 201 rerun, got %d", rec.Code)
	}
	runAfter := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/actions/runs/"+itoa(runID), auth, nil)
	var runObj struct {
		RunAttempt int `json:"run_attempt"`
	}
	_ = json.Unmarshal(runAfter.Body.Bytes(), &runObj)
	if runObj.RunAttempt != 2 {
		t.Fatalf("expected run_attempt=2 after rerun, got %d", runObj.RunAttempt)
	}

	// Releases CRUD.
	relRec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/releases", auth, map[string]any{"tag_name": "v1.0.0", "name": "v1"})
	if relRec.Code != 201 {
		t.Fatalf("expected 201 create release, got %d", relRec.Code)
	}
	var relObj struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(relRec.Body.Bytes(), &relObj)
	if dup := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/releases", auth, map[string]any{"tag_name": "v1.0.0"}); dup.Code != 422 {
		t.Fatalf("expected 422 dup release, got %d", dup.Code)
	}
	if byTag := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/releases/tags/v1.0.0", auth, nil); byTag.Code != 200 {
		t.Fatalf("expected 200 release by tag, got %d", byTag.Code)
	}
	if patched := ghReq(t, h, http.MethodPatch, "/repos/kb-labs/test-repo/releases/"+itoa(relObj.ID), auth, map[string]any{"name": "v1-updated"}); patched.Code != 200 {
		t.Fatalf("expected 200 patch release, got %d", patched.Code)
	}
	if del := ghReq(t, h, http.MethodDelete, "/repos/kb-labs/test-repo/releases/"+itoa(relObj.ID), auth, nil); del.Code != 204 {
		t.Fatalf("expected 204 delete release, got %d", del.Code)
	}
	if missing := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/releases/tags/v1.0.0", auth, nil); missing.Code != 404 {
		t.Fatalf("expected 404 deleted release, got %d", missing.Code)
	}

	// Pulls, Issues, Comments, Labels, GraphQL.
	if rec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/issues/99", auth, nil); rec.Code != 404 {
		t.Fatalf("expected 404 missing issue, got %d", rec.Code)
	}
	if rec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/issues/99/comments", auth, map[string]any{"body": "ghost"}); rec.Code != 404 {
		t.Fatalf("expected 404 comment on missing issue, got %d", rec.Code)
	}
	if rec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/issues/99/labels", auth, map[string]any{"labels": []string{"bug"}}); rec.Code != 404 {
		t.Fatalf("expected 404 labels on missing issue, got %d", rec.Code)
	}

	issRec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/issues", auth, map[string]any{
		"title":  "real issue",
		"body":   "details",
		"labels": []string{"bug"},
	})
	if issRec.Code != 201 {
		t.Fatalf("expected 201 create issue, got %d %s", issRec.Code, issRec.Body.String())
	}
	var issObj struct {
		Number   int              `json:"number"`
		Title    string           `json:"title"`
		Body     string           `json:"body"`
		State    string           `json:"state"`
		HTMLURL  string           `json:"html_url"`
		NodeID   string           `json:"node_id"`
		Labels   []map[string]any `json:"labels"`
		Comments int              `json:"comments"`
	}
	if err := json.Unmarshal(issRec.Body.Bytes(), &issObj); err != nil {
		t.Fatalf("unmarshal issue: %v", err)
	}
	if issObj.Number != 1 || issObj.Title != "real issue" || issObj.State != "open" || issObj.HTMLURL == "" || issObj.NodeID == "" || len(issObj.Labels) != 1 || issObj.Comments != 0 {
		t.Fatalf("unexpected issue payload: %+v", issObj)
	}
	if rec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/issues/1/comments", auth, map[string]any{"body": "first comment"}); rec.Code != 201 {
		t.Fatalf("expected 201 comment on issue, got %d", rec.Code)
	}
	issGet := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/issues/1", auth, nil)
	_ = json.Unmarshal(issGet.Body.Bytes(), &issObj)
	if issObj.Comments != 1 {
		t.Fatalf("expected comments count 1 on issue, got %d", issObj.Comments)
	}
	commentsRec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/issues/1/comments", auth, nil)
	if commentsRec.Code != 200 || !strings.Contains(commentsRec.Body.String(), "first comment") {
		t.Fatalf("expected persisted comment, got %d %s", commentsRec.Code, commentsRec.Body.String())
	}

	prRec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/pulls", auth, map[string]any{"title": "test pr", "head": "feat", "base": "main"})
	if prRec.Code != 201 {
		t.Fatalf("expected 201 create pr, got %d", prRec.Code)
	}
	var prObj struct {
		Number           int    `json:"number"`
		NodeID           string `json:"node_id"`
		HTMLURL          string `json:"html_url"`
		AutoMergeEnabled bool   `json:"autoMergeEnabled"`
	}
	_ = json.Unmarshal(prRec.Body.Bytes(), &prObj)
	if prObj.Number != 2 || prObj.NodeID == "" || prObj.HTMLURL == "" {
		t.Fatalf("expected PR number=2 with node_id and html_url, got %+v", prObj)
	}
	if rec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/pulls/2", auth, nil); rec.Code != 200 {
		t.Fatalf("expected 200 get pr, got %d", rec.Code)
	}
	if rec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/issues/2/comments", auth, map[string]any{"body": "lgtm"}); rec.Code != 201 {
		t.Fatalf("expected 201 comment on pr, got %d", rec.Code)
	}
	if rec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/issues/2/labels", auth, map[string]any{"labels": []string{"ready"}}); rec.Code != 200 {
		t.Fatalf("expected 200 labels on pr, got %d", rec.Code)
	}

	// Repo-wide and workflow-scoped actions/runs with filtering and pagination.
	_ = ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/actions/workflows/deploy.yml/dispatches", auth, map[string]any{"ref": "release"})
	_ = ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/actions/workflows/deploy.yml/dispatches", auth, map[string]any{"ref": "main"})
	allRunsRec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/actions/runs?per_page=2&page=1", auth, nil)
	var pagedResp struct {
		TotalCount   int              `json:"total_count"`
		WorkflowRuns []map[string]any `json:"workflow_runs"`
	}
	_ = json.Unmarshal(allRunsRec.Body.Bytes(), &pagedResp)
	if pagedResp.TotalCount != 3 || len(pagedResp.WorkflowRuns) != 2 {
		t.Fatalf("expected total=3 page len=2, got %+v", pagedResp)
	}
	branchFiltered := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/actions/runs?branch=release&event=workflow_dispatch&status=completed", auth, nil)
	pagedResp = struct {
		TotalCount   int              `json:"total_count"`
		WorkflowRuns []map[string]any `json:"workflow_runs"`
	}{}
	_ = json.Unmarshal(branchFiltered.Body.Bytes(), &pagedResp)
	if pagedResp.TotalCount != 1 || pagedResp.WorkflowRuns[0]["head_branch"] != "release" {
		t.Fatalf("unexpected branch filtered runs: %s", branchFiltered.Body.String())
	}

	// GraphQL validation & auto-merge mutation.
	gqlUnknown := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{"query": "{ viewer { login } }"})
	if gqlUnknown.Code != 200 || !strings.Contains(gqlUnknown.Body.String(), `"errors"`) {
		t.Fatalf("expected GraphQL errors for unsupported query, got %d %s", gqlUnknown.Code, gqlUnknown.Body.String())
	}
	gqlBadPR := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
		"query":     "mutation($pullRequestId: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { pullRequest { number } } }",
		"variables": map[string]any{"pullRequestId": "PR_UNKNOWN"},
	})
	if gqlBadPR.Code != 200 || !strings.Contains(gqlBadPR.Body.String(), `"errors"`) {
		t.Fatalf("expected GraphQL errors for unknown PR node_id, got %d %s", gqlBadPR.Code, gqlBadPR.Body.String())
	}
	gqlOK := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
		"query": "mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) { pullRequest { number autoMergeRequest { mergeMethod } } } }",
		"variables": map[string]any{
			"pullRequestId": prObj.NodeID,
			"mergeMethod":   "SQUASH",
		},
	})
	if gqlOK.Code != 200 || strings.Contains(gqlOK.Body.String(), `"errors"`) || !strings.Contains(gqlOK.Body.String(), `"mergeMethod":"SQUASH"`) {
		t.Fatalf("expected auto-merge success, got %d %s", gqlOK.Code, gqlOK.Body.String())
	}
	prAfter := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/pulls/2", auth, nil)
	_ = json.Unmarshal(prAfter.Body.Bytes(), &prObj)
	if !prObj.AutoMergeEnabled {
		t.Fatalf("expected PR autoMergeEnabled=true after GraphQL mutation, got %s", prAfter.Body.String())
	}

	// Verify installation token is exposed via Secrets() for dynamic redaction.
	foundSecret := false
	for _, sec := range svc.Secrets() {
		if sec == tokResp.Token {
			foundSecret = true
			break
		}
	}
	if !foundSecret {
		t.Fatalf("expected issued installation token in Secrets()")
	}
}

func TestGitHubConcurrentReleasesNoRace(t *testing.T) {
	svc, err := New(map[string]any{})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	h := svc.Handler()
	auth := "token " + defaultToken

	rec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/releases", auth, map[string]any{
		"tag_name": "v1.0.0",
		"name":     "initial",
	})
	if rec.Code != 201 {
		t.Fatalf("create release failed: %d %s", rec.Code, rec.Body.String())
	}
	var rel struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &rel)
	relPath := "/repos/kb-labs/test-repo/releases/" + itoa(rel.ID)

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for range 25 {
				r := ghReq(t, h, http.MethodGet, relPath, auth, nil)
				if r.Code != 200 {
					t.Errorf("GET release failed: %d", r.Code)
				}
				rAll := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/releases", auth, nil)
				if rAll.Code != 200 {
					t.Errorf("GET releases failed: %d", rAll.Code)
				}
			}
		}()
		go func(id int) {
			defer wg.Done()
			for j := range 25 {
				r := ghReq(t, h, http.MethodPatch, relPath, auth, map[string]any{
					"name": "updated-" + itoa(int64(id*100+j)),
					"body": "notes-" + itoa(int64(j)),
				})
				if r.Code != 200 {
					t.Errorf("PATCH release failed: %d", r.Code)
				}
			}
		}(i)
	}
	wg.Wait()
}

func TestGitHubEmitWebhookHMAC(t *testing.T) {
	var gotBody []byte
	var gotSig, gotEvent, gotDelivery string
	recv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotBody, _ = io.ReadAll(r.Body)
		gotSig = r.Header.Get("X-Hub-Signature-256")
		gotEvent = r.Header.Get("X-GitHub-Event")
		gotDelivery = r.Header.Get("X-GitHub-Delivery")
		w.WriteHeader(http.StatusAccepted)
	}))
	defer recv.Close()

	svc, _ := New(map[string]any{"webhookSecret": "whsec_verify_me"})
	emitter := svc.(pool.WebhookEmitter)
	res, err := emitter.EmitWebhook(context.Background(), pool.EmitWebhookRequest{
		TargetURL:  recv.URL,
		Event:      "push",
		DeliveryID: "deliv-1",
		Payload:    map[string]any{"ref": "refs/heads/main"},
	})
	if err != nil {
		t.Fatalf("emit webhook: %v", err)
	}
	if res.Status != 202 || res.DeliveryID != "deliv-1" || gotEvent != "push" || gotDelivery != "deliv-1" {
		t.Fatalf("unexpected webhook result/headers: res=%+v event=%q deliv=%q", res, gotEvent, gotDelivery)
	}
	mac := hmac.New(sha256.New, []byte("whsec_verify_me"))
	mac.Write(gotBody)
	wantSig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	if gotSig != wantSig || res.Signature != wantSig {
		t.Fatalf("signature mismatch: got=%q res=%q want=%q", gotSig, res.Signature, wantSig)
	}
}

func TestGitHubCreatedFilterAndGraphQLValidation(t *testing.T) {
	svc, err := New(map[string]any{})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	gh := svc.(*Service)
	h := svc.Handler()
	auth := "token " + defaultToken

	// Seed workflow runs across distinct dates.
	gh.mu.Lock()
	rs := gh.ensureRepoLocked(defaultOwner, defaultRepo)
	for _, r := range []*workflowRun{
		{ID: 1, Name: "ci.yml", Workflow: "ci.yml", Event: "push", HeadBranch: "main", Status: "completed", Conclusion: "success", RunAttempt: 1, CreatedAt: "2026-10-01T10:00:00Z", UpdatedAt: "2026-10-01T10:05:00Z"},
		{ID: 2, Name: "ci.yml", Workflow: "ci.yml", Event: "push", HeadBranch: "main", Status: "completed", Conclusion: "success", RunAttempt: 1, CreatedAt: "2026-10-15T12:00:00Z", UpdatedAt: "2026-10-15T12:05:00Z"},
		{ID: 3, Name: "ci.yml", Workflow: "ci.yml", Event: "push", HeadBranch: "main", Status: "completed", Conclusion: "success", RunAttempt: 1, CreatedAt: "2026-11-01T08:00:00Z", UpdatedAt: "2026-11-01T08:05:00Z"},
	} {
		rs.runs[r.ID] = r
	}
	gh.mu.Unlock()

	checkCount := func(created string, wantTotal int, wantIDs ...int64) {
		t.Helper()
		rec := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/actions/runs?created="+created, auth, nil)
		if rec.Code != 200 {
			t.Fatalf("created=%q: expected 200, got %d %s", created, rec.Code, rec.Body.String())
		}
		var resp struct {
			TotalCount   int `json:"total_count"`
			WorkflowRuns []struct {
				ID int64 `json:"id"`
			} `json:"workflow_runs"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("created=%q: unmarshal: %v", created, err)
		}
		if resp.TotalCount != wantTotal || len(resp.WorkflowRuns) != len(wantIDs) {
			t.Fatalf("created=%q: got total=%d runs=%+v, want total=%d ids=%v", created, resp.TotalCount, resp.WorkflowRuns, wantTotal, wantIDs)
		}
		for i, wantID := range wantIDs {
			if resp.WorkflowRuns[i].ID != wantID {
				t.Fatalf("created=%q: run[%d].id=%d, want %d", created, i, resp.WorkflowRuns[i].ID, wantID)
			}
		}
	}

	checkCount(">=2026-10-15", 2, 3, 2)
	checkCount(">2026-10-15", 1, 3)
	checkCount("2026-10-01..2026-10-20", 2, 2, 1)
	checkCount("<2026-10-15", 1, 1)
	checkCount("<=2026-10-15", 2, 2, 1)
	checkCount("2026-10-15", 1, 2)
	checkCount("not-a-date", 0)
	checkCount(">=2026-99-99", 0)
	checkCount("2026-10-01..bad", 0)

	// Create a real PR for GraphQL mutation tests.
	prRec := ghReq(t, h, http.MethodPost, "/repos/kb-labs/test-repo/pulls", auth, map[string]any{"title": "gql pr", "head": "feat", "base": "main"})
	if prRec.Code != 201 {
		t.Fatalf("create pr failed: %d %s", prRec.Code, prRec.Body.String())
	}
	var pr struct {
		NodeID string `json:"node_id"`
	}
	_ = json.Unmarshal(prRec.Body.Bytes(), &pr)

	// Reject non-mutation queries containing enablePullRequestAutoMerge.
	for _, q := range []string{
		`query { enablePullRequestAutoMerge(input: { pullRequestId: "` + pr.NodeID + `" }) { pullRequest { number } } }`,
		`{ enablePullRequestAutoMerge(input: { pullRequestId: "` + pr.NodeID + `" }) { pullRequest { number } } }`,
		`# mutation comment` + "\n" + `query { enablePullRequestAutoMerge(input: {}) { pullRequest { number } } }`,
	} {
		rec := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
			"query":     q,
			"variables": map[string]any{"pullRequestId": pr.NodeID},
		})
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"errors"`) {
			t.Fatalf("expected GraphQL error for non-mutation %q, got %d %s", q, rec.Code, rec.Body.String())
		}
	}

	// Reject spoofed/loose mutations where enablePullRequestAutoMerge appears only in alias, string, comment, extra field, or with hardcoded ID.
	for _, tc := range []struct {
		name  string
		query string
		vars  map[string]any
	}{
		{
			name:  "alias_on_other_root_field",
			query: `mutation($pullRequestId: ID!) { enablePullRequestAutoMerge: noop(id: $pullRequestId) { id } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "alias_on_auto_merge_field",
			query: `mutation($pullRequestId: ID!) { aliased: enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "string_literal_mention",
			query: `mutation($pullRequestId: ID!) { otherMutation(note: "enablePullRequestAutoMerge", id: $pullRequestId) { ok } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "comment_mention",
			query: "# enablePullRequestAutoMerge\n" + `mutation($pullRequestId: ID!) { otherMutation(id: $pullRequestId) { ok } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "multiple_root_fields",
			query: `mutation($pullRequestId: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { pullRequest { id } } otherMutation { ok } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "hardcoded_literal_id",
			query: `mutation { enablePullRequestAutoMerge(input: { pullRequestId: "` + pr.NodeID + `" }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "wrong_input_variable",
			query: `mutation($payload: EnablePullRequestAutoMergeInput!) { enablePullRequestAutoMerge(input: $payload) { pullRequest { id } } }`,
			vars:  map[string]any{"input": map[string]any{"pullRequestId": pr.NodeID}},
		},
		{
			name:  "wrong_pr_id_variable",
			query: `mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "missing_pr_id_in_input",
			query: `mutation($mergeMethod: PullRequestMergeMethod) { enablePullRequestAutoMerge(input: { mergeMethod: $mergeMethod }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "trailing_second_operation",
			query: `mutation($pullRequestId: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { pullRequest { id } } } mutation { extra { ok } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "input_query_with_toplevel_vars_only",
			query: `mutation($input: EnablePullRequestAutoMergeInput!) { enablePullRequestAutoMerge(input: $input) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": "MERGE"},
		},
		{
			name:  "inline_query_with_input_object_only",
			query: `mutation($pullRequestId: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { pullRequest { id } } }`,
			vars:  map[string]any{"input": map[string]any{"pullRequestId": pr.NodeID}},
		},
		{
			name:  "required_merge_method_missing",
			query: `mutation EnableAutoMerge($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "required_merge_method_null",
			query: `mutation EnableAutoMerge($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": nil},
		},
		{
			name:  "different_merge_method_var_missing",
			query: `mutation($pullRequestId: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $method }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": "REBASE"},
		},
		{
			name:  "invalid_inline_merge_method_literal",
			query: `mutation($pullRequestId: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: FAST_FORWARD }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "unsupported_inline_field",
			query: `mutation($pullRequestId: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, expectedHeadOid: "abc" }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "undeclared_merge_method_var",
			query: `mutation($pullRequestId: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": "MERGE"},
		},
		{
			name:  "undeclared_var_no_var_defs_block",
			query: `mutation { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
		{
			name:  "variable_default_value_unsupported",
			query: `mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod = MERGE) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) { pullRequest { id } } }`,
			vars:  map[string]any{"pullRequestId": pr.NodeID},
		},
	} {
		rec := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
			"query":     tc.query,
			"variables": tc.vars,
		})
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"errors"`) {
			t.Fatalf("%s: expected GraphQL error, got %d %s", tc.name, rec.Code, rec.Body.String())
		}
		prCheck := ghReq(t, h, http.MethodGet, "/repos/kb-labs/test-repo/pulls/1", auth, nil)
		if prCheck.Code != http.StatusOK {
			t.Fatalf("%s: expected PR readback 200, got %d %s", tc.name, prCheck.Code, prCheck.Body.String())
		}
		var prState struct {
			NodeID           string `json:"node_id"`
			AutoMergeEnabled bool   `json:"autoMergeEnabled"`
		}
		if err := json.Unmarshal(prCheck.Body.Bytes(), &prState); err != nil {
			t.Fatalf("%s: decode PR readback: %v body=%s", tc.name, err, prCheck.Body.String())
		}
		if prState.NodeID != pr.NodeID {
			t.Fatalf("%s: PR readback node_id=%q, want %q", tc.name, prState.NodeID, pr.NodeID)
		}
		if prState.AutoMergeEnabled {
			t.Fatalf("%s: expected PR autoMergeEnabled to remain false, got %s", tc.name, prCheck.Body.String())
		}
	}

	// Inline query omitting mergeMethod ignores unrelated variables.mergeMethod and defaults to SQUASH.
	omitMethodQuery := `mutation($pullRequestId: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { pullRequest { id autoMergeRequest { mergeMethod } } } }`
	recOmit := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
		"query":     omitMethodQuery,
		"variables": map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": "REBASE"},
	})
	if recOmit.Code != 200 || strings.Contains(recOmit.Body.String(), `"errors"`) || !strings.Contains(recOmit.Body.String(), `"mergeMethod":"SQUASH"`) {
		t.Fatalf("omit mergeMethod should ignore unrelated variable and default to SQUASH, got %d %s", recOmit.Code, recOmit.Body.String())
	}

	// Inline literal mergeMethod: MERGE ignores unrelated variables.mergeMethod.
	literalMethodQuery := `mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: MERGE }) { pullRequest { id autoMergeRequest { mergeMethod } } } }`
	recLit := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
		"query":     literalMethodQuery,
		"variables": map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": "REBASE"},
	})
	if recLit.Code != 200 || strings.Contains(recLit.Body.String(), `"errors"`) || !strings.Contains(recLit.Body.String(), `"mergeMethod":"MERGE"`) {
		t.Fatalf("inline literal mergeMethod should use MERGE and ignore unrelated variable, got %d %s", recLit.Code, recLit.Body.String())
	}

	// Inline differently named variable binds strictly from that variable.
	aliasedVarQuery := `mutation($pullRequestId: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $method }) { pullRequest { id autoMergeRequest { mergeMethod } } } }`
	recAliasedVar := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
		"query":     aliasedVarQuery,
		"variables": map[string]any{"pullRequestId": pr.NodeID, "method": "REBASE", "mergeMethod": "MERGE"},
	})
	if recAliasedVar.Code != 200 || strings.Contains(recAliasedVar.Body.String(), `"errors"`) || !strings.Contains(recAliasedVar.Body.String(), `"mergeMethod":"REBASE"`) {
		t.Fatalf("inline $method variable should resolve REBASE and ignore unrelated $mergeMethod, got %d %s", recAliasedVar.Code, recAliasedVar.Body.String())
	}

	// Valid $input binding mutation succeeds.
	inputMutQuery := "mutation($input: EnablePullRequestAutoMergeInput!) { enablePullRequestAutoMerge(input: $input) { pullRequest { id } } }"
	recInput := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
		"query":     inputMutQuery,
		"variables": map[string]any{"input": map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": "REBASE"}},
	})
	if recInput.Code != 200 || strings.Contains(recInput.Body.String(), `"errors"`) || !strings.Contains(recInput.Body.String(), `"mergeMethod":"REBASE"`) {
		t.Fatalf("input variable mutation: expected REBASE without errors, got %d %s", recInput.Code, recInput.Body.String())
	}

	// Valid $pullRequestId + $mergeMethod mutation with leading comments succeeds.
	mutQuery := "mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) { pullRequest { number autoMergeRequest { mergeMethod } } } }"
	recCommented := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
		"query":     "# enable auto-merge\n" + mutQuery,
		"variables": map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": "SQUASH"},
	})
	if recCommented.Code != 200 || strings.Contains(recCommented.Body.String(), `"errors"`) || !strings.Contains(recCommented.Body.String(), `"mergeMethod":"SQUASH"`) {
		t.Fatalf("commented valid mutation: expected SQUASH without errors, got %d %s", recCommented.Code, recCommented.Body.String())
	}

	// Reject invalid mergeMethod values.
	for _, vars := range []map[string]any{
		{"pullRequestId": pr.NodeID, "mergeMethod": "INVALID"},
		{"input": map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": "FAST_FORWARD"}},
		{"pullRequestId": pr.NodeID, "mergeMethod": ""},
		{"pullRequestId": pr.NodeID, "mergeMethod": 42},
	} {
		rec := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
			"query":     mutQuery,
			"variables": vars,
		})
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"errors"`) {
			t.Fatalf("expected GraphQL error for invalid mergeMethod vars=%+v, got %d %s", vars, rec.Code, rec.Body.String())
		}
	}

	// Valid MERGE via $input binding and SQUASH via inline top-level variables.
	for _, tc := range []struct {
		name  string
		query string
		vars  map[string]any
		want  string
	}{
		{"default_squash", mutQuery, map[string]any{"pullRequestId": pr.NodeID}, `"mergeMethod":"SQUASH"`},
		{"explicit_squash", mutQuery, map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": "SQUASH"}, `"mergeMethod":"SQUASH"`},
		{"explicit_merge", inputMutQuery, map[string]any{"input": map[string]any{"pullRequestId": pr.NodeID, "mergeMethod": "MERGE"}}, `"mergeMethod":"MERGE"`},
	} {
		rec := ghReq(t, h, http.MethodPost, "/graphql", auth, map[string]any{
			"query":     tc.query,
			"variables": tc.vars,
		})
		if rec.Code != 200 || strings.Contains(rec.Body.String(), `"errors"`) || !strings.Contains(rec.Body.String(), tc.want) {
			t.Fatalf("%s: expected %s without errors, got %d %s", tc.name, tc.want, rec.Code, rec.Body.String())
		}
	}
}

func itoa(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}
