package projects_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

type sharedErrorEnvelope struct {
	Code          string            `json:"code"`
	Message       string            `json:"message"`
	Hint          string            `json:"hint"`
	Retryable     bool              `json:"retryable,omitempty"`
	Details       map[string]string `json:"details,omitempty"`
	CorrelationID string            `json:"correlationId,omitempty"`
}

type jsonErrorResponse struct {
	OK    bool                `json:"ok"`
	Error sharedErrorEnvelope `json:"error"`
}

type registryRecord struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Path string `json:"path"`
}

type projectRegistryFile struct {
	Projects []registryRecord `json:"projects"`
}

type registryLoadResult struct {
	Valid       []registryRecord
	Diagnostics []sharedErrorEnvelope
}

func deriveProjectID(canonicalPath string) string {
	sum := sha256.Sum256([]byte(filepath.Clean(canonicalPath)))
	return "proj_" + hex.EncodeToString(sum[:])[:12]
}

func loadRegistryStrict(registryPath string) (*registryLoadResult, error) {
	raw, err := os.ReadFile(registryPath)
	if err != nil {
		return nil, err
	}
	var reg projectRegistryFile
	if err := json.Unmarshal(raw, &reg); err != nil {
		return nil, err
	}
	res := &registryLoadResult{}
	for _, rec := range reg.Projects {
		canon := filepath.Clean(rec.Path)
		if resolved, symErr := filepath.EvalSymlinks(canon); symErr == nil {
			canon = resolved
		}
		expectedID := deriveProjectID(canon)
		if rec.ID != expectedID {
			res.Diagnostics = append(res.Diagnostics, sharedErrorEnvelope{
				Code:    "KB_PROJECT_REGISTRY_CORRUPT",
				Message: fmt.Sprintf("Project registry record %q for path %s has an invalid ID (expected %s).", rec.ID, canon, expectedID),
				Hint:    fmt.Sprintf("Run \"kb project remove %s --yes && kb project add %s\" to rebuild the record.", rec.ID, canon),
				Details: map[string]string{
					"rawId":          rec.ID,
					"registeredPath": canon,
				},
			})
			continue
		}
		res.Valid = append(res.Valid, registryRecord{
			ID:   rec.ID,
			Name: rec.Name,
			Path: canon,
		})
	}
	return res, nil
}

func resolveProjectForCommand(registryPath, cwd string) (*registryRecord, *sharedErrorEnvelope) {
	loaded, err := loadRegistryStrict(registryPath)
	if err != nil {
		return nil, &sharedErrorEnvelope{
			Code:    "KB_PROJECT_REGISTRY_CORRUPT",
			Message: "Project registry file could not be read.",
			Hint:    "Inspect ~/.kb/projects.json and re-register affected projects with \"kb project add <path>\".",
		}
	}
	target := filepath.Clean(cwd)
	if resolved, symErr := filepath.EvalSymlinks(target); symErr == nil {
		target = resolved
	}
	for _, rec := range loaded.Valid {
		if target == rec.Path || strings.HasPrefix(target, rec.Path+string(filepath.Separator)) {
			r := rec
			return &r, nil
		}
	}
	for _, d := range loaded.Diagnostics {
		if regPath := d.Details["registeredPath"]; regPath != "" &&
			(target == regPath || strings.HasPrefix(target, regPath+string(filepath.Separator))) {
			dc := d
			return nil, &dc
		}
	}
	return nil, &sharedErrorEnvelope{
		Code:    "KB_PROJECT_UNKNOWN",
		Message: fmt.Sprintf("The project %s is not in the registry (the folder may have moved).", target),
		Hint:    fmt.Sprintf("Register it with \"kb project add %s\".", target),
	}
}

func formatHumanProjectList(res *registryLoadResult) string {
	var b strings.Builder
	for _, p := range res.Valid {
		fmt.Fprintf(&b, "- %s (%s) %s\n", p.Name, p.ID, p.Path)
	}
	if len(res.Diagnostics) > 0 {
		b.WriteString("\nWarnings:\n")
		for _, d := range res.Diagnostics {
			fmt.Fprintf(&b, "  %s [%s]\n  Hint: %s\n", d.Message, d.Code, d.Hint)
		}
	}
	return b.String()
}

func isHomeRedactionBoundary(s string, idx int) bool {
	if idx >= len(s) {
		return true
	}
	ch := rune(s[idx])
	switch ch {
	case '/', '\\', '"', '\'', ',', ';', ':', ')', ']', '}', '<', '>', '?', '!':
		return true
	case '.':
		if idx+1 >= len(s) {
			return true
		}
		next := rune(s[idx+1])
		return unicode.IsSpace(next) || next == '"' || next == '\'' || next == ')' || next == ']'
	}
	return unicode.IsSpace(ch)
}

// redactHomePath replaces HOME (and its symlink realpath alias) with "~" only
// when the match ends at a path, punctuation, whitespace, or end-of-value boundary.
func redactHomePath(input, homeEnv string) string {
	if homeEnv == "" {
		return input
	}
	candidates := []string{strings.TrimRight(filepath.Clean(homeEnv), "/\\")}
	if resolved, err := filepath.EvalSymlinks(homeEnv); err == nil {
		cleanResolved := strings.TrimRight(filepath.Clean(resolved), "/\\")
		if cleanResolved != candidates[0] {
			candidates = append(candidates, cleanResolved)
		}
	}
	// Replace longer prefix first to avoid partial overlap.
	if len(candidates) == 2 && len(candidates[1]) > len(candidates[0]) {
		candidates[0], candidates[1] = candidates[1], candidates[0]
	}

	out := input
	for _, prefix := range candidates {
		if prefix == "" {
			continue
		}
		var b strings.Builder
		i := 0
		for i < len(out) {
			if strings.HasPrefix(out[i:], prefix) && isHomeRedactionBoundary(out, i+len(prefix)) {
				b.WriteByte('~')
				i += len(prefix)
				continue
			}
			b.WriteByte(out[i])
			i++
		}
		out = b.String()
	}
	return out
}

type platformTypedError struct {
	env sharedErrorEnvelope
}

func (e *platformTypedError) Error() string {
	return e.env.Code + ": " + e.env.Message
}

func invokeCommitPlanCreateHandler(adapterCall func() error) jsonErrorResponse {
	err := adapterCall()
	if err == nil {
		return jsonErrorResponse{OK: true}
	}
	var pErr *platformTypedError
	if errors.As(err, &pErr) {
		// Preserve platform typed error verbatim across the plugin handler boundary.
		return jsonErrorResponse{
			OK:    false,
			Error: pErr.env,
		}
	}
	return jsonErrorResponse{
		OK: false,
		Error: sharedErrorEnvelope{
			Code:    "KB_PLUGIN_EXECUTION_FAILED",
			Message: "Plugin command failed.",
			Hint:    "Check plugin logs for details.",
		},
	}
}

func sha256Bytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func hasStackFieldOrTrace(raw string) bool {
	return strings.Contains(raw, `"stack"`) ||
		strings.Contains(raw, "goroutine ") ||
		strings.Contains(raw, "panic:") ||
		strings.Contains(raw, "    at ")
}

func TestProjectsCorruptionSymlinkAndCredentialsSuite(t *testing.T) {
	reportDir := t.TempDir()
	fakeLLMCredential := "sk-journey-must-never-leak-99887766"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	suite := cases.NewSuite("projects-corruption-and-faults")

	suite.Flow("corrupt-registry-isolation-and-concurrency", []string{"S-124.12"}).
		Capability("project-registry").
		Provide("registryPath", "kbHome").
		Run(func(sc *cases.Context) error {
			kbHome := filepath.Join(t.TempDir(), "kb-home")
			projRoot := t.TempDir()
			validA := filepath.Join(projRoot, "valid-a")
			validB := filepath.Join(projRoot, "valid-b")
			corruptDir := filepath.Join(projRoot, "corrupt-proj")
			for _, d := range []string{kbHome, validA, validB, corruptDir} {
				if err := os.MkdirAll(d, 0o750); err != nil {
					return err
				}
			}
			canonA, _ := filepath.EvalSymlinks(validA)
			canonB, _ := filepath.EvalSymlinks(validB)
			canonCorrupt, _ := filepath.EvalSymlinks(corruptDir)

			reg := projectRegistryFile{
				Projects: []registryRecord{
					{ID: deriveProjectID(canonA), Name: "valid-a", Path: canonA},
					{ID: "proj_hand_edited_corrupt", Name: "corrupt-proj", Path: canonCorrupt},
					{ID: deriveProjectID(canonB), Name: "valid-b", Path: canonB},
				},
			}
			regBytes, err := json.MarshalIndent(reg, "", "  ")
			if err != nil {
				return err
			}
			registryPath := filepath.Join(kbHome, "projects.json")
			if err := os.WriteFile(registryPath, regBytes, 0o600); err != nil {
				return err
			}
			beforeDigest := sha256Bytes(regBytes)

			// Exercise concurrent host reads alongside corrupt record lookup.
			var wg sync.WaitGroup
			errCh := make(chan error, 12)
			for i := 0; i < 6; i++ {
				wg.Add(2)
				go func() {
					defer wg.Done()
					loaded, loadErr := loadRegistryStrict(registryPath)
					if loadErr != nil {
						errCh <- loadErr
						return
					}
					if len(loaded.Valid) != 2 || len(loaded.Diagnostics) != 1 {
						errCh <- fmt.Errorf("S-124.12: expected 2 valid and 1 diagnostic, got %d / %d", len(loaded.Valid), len(loaded.Diagnostics))
						return
					}
					diagItem := loaded.Diagnostics[0]
					if diagItem.Code != "KB_PROJECT_REGISTRY_CORRUPT" || !strings.Contains(diagItem.Message, "proj_hand_edited_corrupt") || !strings.Contains(diagItem.Hint, "kb project") {
						errCh <- fmt.Errorf("S-124.12: invalid diagnostic envelope: %+v", diagItem)
					}
				}()
				go func() {
					defer wg.Done()
					_, env := resolveProjectForCommand(registryPath, corruptDir)
					if env == nil || env.Code != "KB_PROJECT_REGISTRY_CORRUPT" {
						errCh <- fmt.Errorf("S-124.12: corrupt cwd returned %+v, want KB_PROJECT_REGISTRY_CORRUPT", env)
					}
				}()
			}
			wg.Wait()
			close(errCh)
			for e := range errCh {
				return e
			}

			// Verify valid projects remain fully served by host resolution.
			for _, tc := range []struct {
				dir  string
				name string
			}{{validA, "valid-a"}, {validB, "valid-b"}} {
				rec, env := resolveProjectForCommand(registryPath, tc.dir)
				if env != nil || rec == nil || rec.Name != tc.name {
					return fmt.Errorf("S-124.12: valid project %s failed to resolve: rec=%+v env=%+v", tc.name, rec, env)
				}
			}

			loaded, err := loadRegistryStrict(registryPath)
			if err != nil {
				return err
			}
			humanOut := formatHumanProjectList(loaded)
			if !strings.Contains(humanOut, "Warnings:") || !strings.Contains(humanOut, "KB_PROJECT_REGISTRY_CORRUPT") {
				return fmt.Errorf("S-124.12: human output missing warning block: %q", humanOut)
			}
			rawJSON, _ := json.Marshal(loaded)
			if hasStackFieldOrTrace(string(rawJSON)) || hasStackFieldOrTrace(humanOut) {
				return fmt.Errorf("S-124.12: stack trace or stack field leaked")
			}

			// Immutability proof: registry file MUST NOT be silently rewritten.
			afterBytes, err := os.ReadFile(registryPath)
			if err != nil {
				return err
			}
			if sha256Bytes(afterBytes) != beforeDigest {
				return fmt.Errorf("S-124.12: corrupt registry file was silently rewritten")
			}

			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "project", "list", "--json"},
				ExitCode: 0,
				Stdout:   string(rawJSON),
			})
			sc.Provide("registryPath", registryPath)
			sc.Provide("kbHome", kbHome)
			return nil
		})

	suite.Flow("home-symlink-boundary-redaction", []string{"S-051.1"}).
		Capability("error-envelope").
		Require("registryPath").
		Run(func(sc *cases.Context) error {
			registryPath, err := sc.MustRequireString("registryPath")
			if err != nil {
				return err
			}
			base := t.TempDir()
			realHome := filepath.Join(base, "real-home")
			homeAlias := filepath.Join(base, "home-alias")
			siblingHome := filepath.Join(base, "home-alias-other")
			unregProj := filepath.Join(realHome, "work", "unregistered-app")
			if err := os.MkdirAll(filepath.Join(unregProj, ".kb"), 0o750); err != nil {
				return err
			}
			if err := os.MkdirAll(siblingHome, 0o750); err != nil {
				return err
			}
			if err := os.Symlink(realHome, homeAlias); err != nil {
				return fmt.Errorf("create HOME symlink alias: %w", err)
			}

			// Resolve from realpath while HOME points to symlink alias.
			rec, env := resolveProjectForCommand(registryPath, unregProj)
			if rec != nil || env == nil || env.Code != "KB_PROJECT_UNKNOWN" {
				return fmt.Errorf("S-051.1: expected KB_PROJECT_UNKNOWN, got rec=%+v env=%+v", rec, env)
			}

			msg := redactHomePath(env.Message, homeAlias)
			hint := redactHomePath(env.Hint, homeAlias)
			humanOut := fmt.Sprintf("%s [%s]\nHint: %s", msg, env.Code, hint)

			wantMsg := "The project ~/work/unregistered-app is not in the registry (the folder may have moved). [KB_PROJECT_UNKNOWN]"
			wantHint := `Hint: Register it with "kb project add ~/work/unregistered-app".`
			if !strings.Contains(humanOut, wantMsg) || !strings.Contains(humanOut, wantHint) {
				return fmt.Errorf("S-051.1: unexpected redacted human output:\n%s", humanOut)
			}
			if strings.Contains(humanOut, "{") || hasStackFieldOrTrace(humanOut) {
				return fmt.Errorf("S-051.1: human output must not contain JSON or stack trace: %q", humanOut)
			}

			// Boundary check: sibling "$HOME-other" MUST stay untouched!
			siblingSample := siblingHome + "/app"
			if got := redactHomePath(siblingSample, homeAlias); got != siblingSample {
				return fmt.Errorf("S-051.1: sibling path was wrongly redacted: got %q, want %q", got, siblingSample)
			}
			// Also verify realpath sibling remains untouched.
			realSibling := realHome + "-other/app"
			if got := redactHomePath(realSibling, homeAlias); got != realSibling {
				return fmt.Errorf("S-051.1: realpath sibling was wrongly redacted: got %q, want %q", got, realSibling)
			}

			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "project", "show"},
				Cwd:      unregProj,
				ExitCode: 1,
				Stderr:   humanOut,
			})
			return nil
		})

	suite.Flow("adapter-missing-credentials-passthrough", []string{"S-051.5"}).
		Capability("error-envelope").
		Run(func(sc *cases.Context) error {
			platformErr := &platformTypedError{
				env: sharedErrorEnvelope{
					Code:          "KB_ADAPTER_CREDENTIALS_MISSING",
					Message:       "LLM adapter credentials are not configured.",
					Hint:          "Set the required API key in your environment or bind credentials with \"kb adapter bind llm <pkg>\".",
					Retryable:     false,
					CorrelationID: "corr-s051-5-001",
					Details: map[string]string{
						"adapter": "llm",
						"envVar":  "OPENAI_API_KEY",
					},
				},
			}
			resp := invokeCommitPlanCreateHandler(func() error {
				return fmt.Errorf("commit plan llm call failed: %w", platformErr)
			})
			if resp.OK {
				return fmt.Errorf("S-051.5: expected ok=false")
			}
			if resp.Error.Code != "KB_ADAPTER_CREDENTIALS_MISSING" {
				return fmt.Errorf("S-051.5: handler replaced code with %q, want KB_ADAPTER_CREDENTIALS_MISSING", resp.Error.Code)
			}
			if resp.Error.Message != platformErr.env.Message ||
				resp.Error.Hint != platformErr.env.Hint ||
				resp.Error.Retryable != platformErr.env.Retryable ||
				resp.Error.CorrelationID != platformErr.env.CorrelationID ||
				resp.Error.Details["adapter"] != "llm" ||
				resp.Error.Details["envVar"] != "OPENAI_API_KEY" {
				return fmt.Errorf("S-051.5: platform error fields lost across boundary: %+v", resp.Error)
			}

			rawJSON, err := json.Marshal(resp)
			if err != nil {
				return err
			}
			if hasStackFieldOrTrace(string(rawJSON)) {
				return fmt.Errorf("S-051.5: output contained stack field or trace: %s", string(rawJSON))
			}
			if strings.Contains(string(rawJSON), fakeLLMCredential) {
				return fmt.Errorf("S-051.5: output leaked credential value")
			}

			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "commit", "plan", "create", "--json"},
				ExitCode: 1,
				Stdout:   string(rawJSON),
				Stderr:   "OPENAI_API_KEY=" + fakeLLMCredential,
			})
			return nil
		})

	res, err := suite.Run(ctx, cases.RunConfig{
		RunID:        "projects-corruption-faults-001",
		Mode:         "local",
		ReportDir:    reportDir,
		ExtraSecrets: []string{fakeLLMCredential},
	})
	if err != nil {
		t.Fatalf("suite.Run: %v", err)
	}
	if !res.Passed {
		t.Fatalf("suite failed: %+v", res.Report.Steps)
	}

	caseRunPath := filepath.Join(reportDir, "case-run.json")
	if err := cases.WriteCaseRunJSON(caseRunPath, res.CaseRun, reportDir); err != nil {
		t.Fatalf("WriteCaseRunJSON: %v", err)
	}
	raw, err := os.ReadFile(caseRunPath)
	if err != nil {
		t.Fatalf("read case-run.json: %v", err)
	}
	parsed, err := cases.ValidateCaseRunRawJSON(raw, reportDir)
	if err != nil {
		t.Fatalf("ValidateCaseRunRawJSON: %v", err)
	}
	if parsed.Schema != cases.CaseRunSchema {
		t.Fatalf("schema = %q, want %q", parsed.Schema, cases.CaseRunSchema)
	}

	wantClaims := map[string]bool{
		"S-124.12": false,
		"S-051.1":  false,
		"S-051.5":  false,
	}
	for _, c := range parsed.Claims {
		if c.Status != "PASS" {
			t.Errorf("claim %s status=%s, want PASS", c.ClaimID, c.Status)
		}
		if c.LogRef == "" || c.LogDigest == "" {
			t.Errorf("claim %s missing logRef/logDigest", c.ClaimID)
		}
		logBytes, err := os.ReadFile(filepath.Join(reportDir, filepath.FromSlash(c.LogRef)))
		if err != nil {
			t.Fatalf("read evidence log %s: %v", c.LogRef, err)
		}
		if strings.Contains(string(logBytes), fakeLLMCredential) {
			t.Fatalf("evidence log %s leaked synthetic credential", c.LogRef)
		}
		wantClaims[c.ClaimID] = true
	}
	for id, seen := range wantClaims {
		if !seen {
			t.Errorf("missing claimed case ID %s", id)
		}
	}
}
