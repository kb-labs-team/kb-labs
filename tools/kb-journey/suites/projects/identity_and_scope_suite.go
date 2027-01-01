// Package projects implements binary-backed Go Journey suites for project
// identity redaction, credential-missing error passthrough, command scope
// resolution, and corrupt project registry isolation.
package projects

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	defaultCLITimeout     = 120 * time.Second
	defaultRestartTimeout = 300 * time.Second
	defaultHTTPTimeout    = 30 * time.Second
)

// Config configures the project identity and scope Go Journey suite.
type Config struct {
	CLIBin         string
	KBCreateBin    string
	PlatformRoot   string
	KBHome         string
	HomeDir        string
	ProjectDir     string
	ValidProjectID string
	BaseURL        string
	ServiceToken   string
	RepoRoot       string
	Env            map[string]string
	HTTPClient     *http.Client
	CLITimeout     time.Duration
}

type cliResult struct {
	exitCode int
	stdout   string
	stderr   string
}

type catalogEntry struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Hint    string `json:"hint"`
}

// NewIdentityAndScopeSuite returns a Go Journey suite claiming S-051.1,
// S-051.5, S-124.10, and S-124.12.
func NewIdentityAndScopeSuite(cfg Config) *cases.Suite {
	resolved := normalizeConfig(cfg)
	suite := cases.NewSuite("projects-identity-scope")

	suite.Step("show an initialized unregistered project in human mode", []string{"S-051.1"}, func(ctx *cases.Context) error {
		return runHomeSymlinkRedaction(ctx, resolved)
	})

	suite.Step("missing LLM credentials pass through commit plugin handler", []string{"S-051.5"}, func(ctx *cases.Context) error {
		return runMissingLLMCredentialsPassthrough(ctx, resolved)
	})

	suite.Step("resolve declared command scopes outside registered projects", []string{"S-124.10"}, func(ctx *cases.Context) error {
		return runCommandScopeResolution(ctx, resolved)
	})

	suite.Step("isolate one corrupt registry record from valid projects", []string{"S-124.12"}, func(ctx *cases.Context) error {
		return runCorruptRegistryIsolation(ctx, resolved)
	})

	return suite
}

func lookupEnv(env map[string]string, key string) string {
	if env != nil {
		if v := strings.TrimSpace(env[key]); v != "" {
			return v
		}
	}
	return strings.TrimSpace(os.Getenv(key))
}

func normalizeConfig(cfg Config) Config {
	out := cfg
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = lookupEnv(out.Env, "KB_JOURNEY_CLI_PATH")
	}
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = "kb"
	}
	if strings.TrimSpace(out.KBCreateBin) == "" {
		out.KBCreateBin = lookupEnv(out.Env, "KB_CREATE_BIN")
	}
	if strings.TrimSpace(out.KBCreateBin) == "" {
		out.KBCreateBin = "kb-create"
	}
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupEnv(out.Env, "KB_JOURNEY_PLATFORM_ROOT")
	}
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupEnv(out.Env, "KB_PLATFORM_ROOT")
	}
	if strings.TrimSpace(out.KBHome) == "" {
		out.KBHome = lookupEnv(out.Env, "KB_HOME")
	}
	if strings.TrimSpace(out.HomeDir) == "" {
		out.HomeDir = lookupEnv(out.Env, "HOME")
	}
	if strings.TrimSpace(out.ProjectDir) == "" {
		out.ProjectDir = lookupEnv(out.Env, "KB_JOURNEY_PROJECT_DIR")
	}
	if strings.TrimSpace(out.ProjectDir) == "" {
		out.ProjectDir = lookupEnv(out.Env, "KB_PROJECT_ROOT")
	}
	if strings.TrimSpace(out.ValidProjectID) == "" {
		out.ValidProjectID = lookupEnv(out.Env, "KB_PROJECT_ID")
	}
	if strings.TrimSpace(out.BaseURL) == "" {
		out.BaseURL = lookupEnv(out.Env, "KB_GATEWAY_URL")
	}
	if strings.TrimSpace(out.ServiceToken) == "" {
		out.ServiceToken = lookupEnv(out.Env, "KB_JOURNEY_ADMIN_TOKEN")
	}
	if strings.TrimSpace(out.RepoRoot) == "" {
		out.RepoRoot = lookupEnv(out.Env, "KB_JOURNEY_REPO_ROOT")
	}
	if out.HTTPClient == nil {
		out.HTTPClient = &http.Client{Timeout: defaultHTTPTimeout}
	}
	if out.CLITimeout <= 0 {
		out.CLITimeout = defaultCLITimeout
	}
	return out
}

func runHomeSymlinkRedaction(ctx *cases.Context, cfg Config) error {
	catalog, err := loadErrorCatalog(cfg.RepoRoot)
	if err != nil {
		return err
	}
	base, err := os.MkdirTemp("", "kb-s051-1-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(base) }()

	realHome := filepath.Join(base, "real-home")
	sibling := filepath.Join(base, "real-home-other")
	aliasHome := filepath.Join(base, "home-link")
	for _, d := range []string{realHome, sibling} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return err
		}
	}
	if err := os.Symlink(realHome, aliasHome); err != nil {
		return fmt.Errorf("create HOME symlink alias: %w", err)
	}
	movedProject := filepath.Join(realHome, "moved-project")
	if err := os.MkdirAll(movedProject, 0o700); err != nil {
		return err
	}
	gitInit := exec.CommandContext(baseContext(ctx.Ctx), "git", "init", "--quiet", movedProject)
	if out, err := gitInit.CombinedOutput(); err != nil {
		return fmt.Errorf("git init unregistered project fixture: %w (%s)", err, string(out))
	}

	env := cloneMap(cfg.Env)
	env["HOME"] = aliasHome
	if cfg.KBHome != "" {
		env["KB_HOME"] = cfg.KBHome
	} else {
		kbHome := filepath.Join(base, "kb-home")
		_ = os.MkdirAll(kbHome, 0o700)
		env["KB_HOME"] = kbHome
	}
	delete(env, "KB_PROJECT_ROOT")

	// 1. JSON mode returns KB_PROJECT_UNKNOWN.
	jsonRes, err := runCmd(ctx, cfg.CLIBin, movedProject, env, cfg.CLITimeout, "project", "show", "--json")
	if err != nil {
		return err
	}
	errObj, err := decodeCLIError(jsonRes)
	if err != nil {
		return fmt.Errorf("JSON project show invalid UX result: %w", err)
	}
	if jsonRes.exitCode == 0 || errObj["code"] != "KB_PROJECT_UNKNOWN" {
		return fmt.Errorf("JSON project show expected non-zero KB_PROJECT_UNKNOWN, got exit=%d code=%v", jsonRes.exitCode, errObj["code"])
	}

	// 2. Human mode matches exact catalogue output with tilde redaction across HOME symlink alias.
	humanRes, err := runCmd(ctx, cfg.CLIBin, movedProject, env, cfg.CLITimeout, "project", "show")
	if err != nil {
		return err
	}
	realResolved, _ := filepath.EvalSymlinks(movedProject)
	homeResolved, _ := filepath.EvalSymlinks(aliasHome)
	redactedPath := redactHomePath(realResolved, homeResolved)
	if err := assertHumanUnknownProjectOutput(humanRes.exitCode, humanRes.stdout+humanRes.stderr, redactedPath, catalog); err != nil {
		return err
	}

	// 3. Also verify path-boundary redaction does not rewrite `$HOME-other`.
	siblingRedacted := redactHomePath(sibling, homeResolved)
	if strings.HasPrefix(siblingRedacted, "~") {
		return fmt.Errorf("HOME redaction crossed path boundary: %q -> %q", sibling, siblingRedacted)
	}
	return nil
}

func runMissingLLMCredentialsPassthrough(ctx *cases.Context, cfg Config) error {
	if strings.TrimSpace(cfg.ProjectDir) == "" {
		return errors.New("project directory is required (configure ProjectDir or KB_JOURNEY_PROJECT_DIR / KB_PROJECT_ROOT)")
	}
	configPath := filepath.Join(cfg.ProjectDir, ".kb", "kb.config.json")
	origConfig, configExisted := readOptionalFile(configPath)
	defer func() {
		if !configExisted {
			_ = os.Remove(configPath)
		} else {
			_ = os.WriteFile(configPath, origConfig, 0o600)
		}
	}()

	trackedCmd := exec.CommandContext(baseContext(ctx.Ctx), "git", "ls-files", "-z")
	trackedCmd.Dir = cfg.ProjectDir
	trackedOut, err := trackedCmd.Output()
	if err != nil {
		return fmt.Errorf("list tracked files for missing-LLM check: %w", err)
	}
	target := findTrackedTextFile(cfg.ProjectDir, trackedOut)
	if target == "" {
		return errors.New("project has no tracked .md or .txt file to exercise commit plan generation")
	}
	origBytes, err := os.ReadFile(target)
	if err != nil {
		return fmt.Errorf("read tracked file %q: %w", target, err)
	}
	defer func() {
		_ = os.WriteFile(target, origBytes, 0o600)
	}()

	if err := os.WriteFile(target, append(append([]byte(nil), origBytes...), []byte("\n<!-- adapter-default-case -->\n")...), 0o600); err != nil {
		return err
	}

	env := cloneMap(cfg.Env)
	regURL := lookupEnv(env, "KB_TEST_REGISTRY_URL")
	if regURL == "" {
		regURL = lookupEnv(env, "NPM_CONFIG_REGISTRY")
	}
	if regURL != "" {
		env["KB_TEST_REGISTRY_URL"] = regURL
		env["NPM_CONFIG_REGISTRY"] = regURL
	}
	commitSpec := "@kb-labs/commit"
	if candVer := lookupEnv(env, "KB_CANDIDATE_COMMIT_VERSION"); candVer != "" {
		commitSpec = "@kb-labs/commit@" + candVer
	}
	if installRes, installErr := runCmd(ctx, cfg.CLIBin, cfg.ProjectDir, env, 300*time.Second, "marketplace", "install", commitSpec, "--scope", "project", "--json"); installErr != nil {
		return fmt.Errorf("install %s for S-051.5: %w", commitSpec, installErr)
	} else if installRes.exitCode != 0 {
		return fmt.Errorf("install %s for S-051.5 exited %d: %s", commitSpec, installRes.exitCode, strings.TrimSpace(installRes.stdout+"\n"+installRes.stderr))
	}
	env["OPENAI_API_KEY"] = ""
	delete(env, "OPENAI_API_KEY")
	res, err := runCmdWithoutKeys(ctx, cfg.CLIBin, cfg.ProjectDir, env, []string{"OPENAI_API_KEY"}, 300*time.Second, "commit", "plan", "create", "--json")
	if err != nil {
		return err
	}
	return assertMissingLLMCredentialsError(res)
}

func runCommandScopeResolution(ctx *cases.Context, cfg Config) error {
	base, err := os.MkdirTemp("", "kb-s124-10-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(base) }()

	kbHome := filepath.Join(base, "kb-home")
	cwd := filepath.Join(base, "outside-cwd")
	project := filepath.Join(base, "sample-project")
	for _, d := range []string{kbHome, cwd, project} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return err
		}
	}

	env := cloneMap(cfg.Env)
	env["KB_HOME"] = kbHome
	delete(env, "KB_PROJECT_ROOT")

	// Platform-scoped commands succeed outside every registered project.
	addRes, err := runCmd(ctx, cfg.CLIBin, cwd, env, cfg.CLITimeout, "project", "add", project, "--json")
	if err != nil {
		return err
	}
	addData, err := decodeCLISuccess(addRes)
	if err != nil {
		return fmt.Errorf("platform-scoped project add failed outside registry: %w", err)
	}
	projObj, _ := addData["project"].(map[string]any)
	projID, _ := projObj["id"].(string)
	if projID == "" {
		return errors.New("project add did not return project.id")
	}

	listRes, err := runCmd(ctx, cfg.CLIBin, cwd, env, cfg.CLITimeout, "project", "list", "--json")
	if err != nil {
		return err
	}
	listData, err := decodeCLISuccess(listRes)
	if err != nil {
		return fmt.Errorf("platform-scoped project list failed outside registry: %w", err)
	}
	if !containsProjectID(listData["projects"], projID) {
		return fmt.Errorf("project list omitted newly registered project %q", projID)
	}

	showRes, err := runCmd(ctx, cfg.CLIBin, cwd, env, cfg.CLITimeout, "project", "show", projID, "--json")
	if err != nil {
		return err
	}
	showData, err := decodeCLISuccess(showRes)
	if err != nil {
		return fmt.Errorf("platform-scoped project show failed outside registry: %w", err)
	}
	shownProj, _ := showData["project"].(map[string]any)
	if shownProj["id"] != projID {
		return fmt.Errorf("project show resolved wrong project ID: got=%v want=%q", shownProj["id"], projID)
	}

	// Project-scoped command fails before execution with KB_PROJECT_UNKNOWN and actionable hint.
	scopedRes, err := runCmd(ctx, cfg.CLIBin, cwd, env, cfg.CLITimeout, "config", "show", "--json")
	if err != nil {
		return err
	}
	errObj, err := decodeCLIError(scopedRes)
	if err != nil {
		return fmt.Errorf("project-scoped config show returned invalid UX result: %w", err)
	}
	hint, _ := errObj["hint"].(string)
	if scopedRes.exitCode == 0 || errObj["code"] != "KB_PROJECT_UNKNOWN" || !strings.Contains(hint, "kb project add") {
		return fmt.Errorf("project-scoped command did not return KB_PROJECT_UNKNOWN with kb project add hint: exit=%d code=%v hint=%q",
			scopedRes.exitCode, errObj["code"], hint)
	}
	return nil
}

func runCorruptRegistryIsolation(ctx *cases.Context, cfg Config) (stepErr error) {
	if strings.TrimSpace(cfg.KBHome) == "" || strings.TrimSpace(cfg.HomeDir) == "" || strings.TrimSpace(cfg.PlatformRoot) == "" {
		return errors.New("KBHome, HomeDir, and PlatformRoot are required for corrupt registry isolation")
	}
	if strings.TrimSpace(cfg.ValidProjectID) == "" || strings.TrimSpace(cfg.BaseURL) == "" {
		return errors.New("ValidProjectID and BaseURL are required for corrupt registry isolation")
	}
	catalog, err := loadErrorCatalog(cfg.RepoRoot)
	if err != nil {
		return err
	}

	registryFile := filepath.Join(cfg.KBHome, "projects.json")
	origBytes, origExisted := readOptionalFile(registryFile)
	env := cloneMap(cfg.Env)
	env["KB_HOME"] = cfg.KBHome
	env["HOME"] = cfg.HomeDir

	defer func() {
		if !origExisted {
			_ = os.Remove(registryFile)
		} else {
			_ = os.WriteFile(registryFile, origBytes, 0o600)
		}
		restartCtx, cancel := context.WithTimeout(context.Background(), defaultRestartTimeout)
		defer cancel()
		restartRes, err := runCmdWithContext(restartCtx, ctx, cfg.KBCreateBin, cfg.HomeDir, env, "restart", "--platform-root", cfg.PlatformRoot, "--json")
		if (err != nil || restartRes.exitCode != 0) && stepErr == nil {
			stepErr = errors.New("host restart failed after restoring the project registry")
		}
	}()

	fixture, err := os.MkdirTemp(cfg.HomeDir, "kb-corrupt-project-registry-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(fixture) }()

	corruptProject := filepath.Join(fixture, "corrupt-project")
	if err := os.MkdirAll(corruptProject, 0o700); err != nil {
		return err
	}
	addRes, err := runCmd(ctx, cfg.CLIBin, fixture, env, cfg.CLITimeout, "project", "add", corruptProject, "--json")
	if err != nil {
		return err
	}
	addData, err := decodeCLISuccess(addRes)
	if err != nil {
		return fmt.Errorf("register corruption fixture: %w", err)
	}
	addedProj, _ := addData["project"].(map[string]any)
	registeredID, _ := addedProj["id"].(string)
	if registeredID == "" {
		return errors.New("registry fixture registration omitted its project ID")
	}

	beforeRes, err := runCmd(ctx, cfg.CLIBin, fixture, env, cfg.CLITimeout, "project", "list", "--json")
	if err != nil {
		return err
	}
	beforeData, err := decodeCLISuccess(beforeRes)
	if err != nil {
		return fmt.Errorf("snapshot valid projects before corruption: %w", err)
	}
	validIDs := collectOtherProjectIDs(beforeData["projects"], registeredID)
	if len(validIDs) == 0 || !validIDs[cfg.ValidProjectID] {
		return errors.New("pre-corruption registry listing omitted its valid projects")
	}

	rawReg, err := os.ReadFile(registryFile)
	if err != nil {
		return fmt.Errorf("read project registry: %w", err)
	}
	var regDoc map[string]any
	if err := json.Unmarshal(rawReg, &regDoc); err != nil {
		return fmt.Errorf("parse project registry: %w", err)
	}
	projectsSlice, ok := regDoc["projects"].([]any)
	if !ok {
		return errors.New("project registry missing projects array")
	}
	recIdx, corruptID, recPath := corruptRecordID(projectsSlice, registeredID)
	if recIdx < 0 {
		return errors.New("registry fixture record was not persisted")
	}
	corruptedBytes, err := json.Marshal(regDoc)
	if err != nil {
		return err
	}
	if err := os.WriteFile(registryFile, corruptedBytes, 0o600); err != nil {
		return err
	}

	homeResolved, _ := filepath.EvalSymlinks(cfg.HomeDir)
	recPathResolved, _ := filepath.EvalSymlinks(recPath)
	regFileResolved, _ := filepath.EvalSymlinks(registryFile)
	redactedRecordPath := redactHomePath(recPathResolved, homeResolved)
	redactedRegFile := redactHomePath(regFileResolved, homeResolved)
	reason := fmt.Sprintf("projects[%d].id %s does not match registered path %s", recIdx, corruptID, redactedRecordPath)
	expectedDiagMsg := formatCatalogMessage(catalog, "KB_PROJECT_REGISTRY_CORRUPT", map[string]string{
		"file":   redactedRegFile,
		"reason": reason,
	})
	expectedDiagHint := formatCatalogHint(catalog, "KB_PROJECT_REGISTRY_CORRUPT", map[string]string{
		"file": redactedRegFile,
	})

	// 1. project list --json preserves valid set and emits exact catalogue diagnostic.
	listRes, err := runCmd(ctx, cfg.CLIBin, fixture, env, cfg.CLITimeout, "project", "list", "--json")
	if err != nil {
		return err
	}
	listData, err := decodeCLISuccess(listRes)
	if err != nil {
		return fmt.Errorf("project list failed with corrupt registry: %w", err)
	}
	if err := assertCorruptListJSON(listData, validIDs, corruptID, recPath, expectedDiagMsg, expectedDiagHint); err != nil {
		return err
	}

	// 2. Human project list shows warning block with corrupt ID, path, message, hint.
	humanList, err := runCmd(ctx, cfg.CLIBin, fixture, env, cfg.CLITimeout, "project", "list")
	if err != nil {
		return err
	}
	normalizedHuman := strings.Join(strings.Fields(humanList.stdout+humanList.stderr), " ")
	if humanList.exitCode != 0 ||
		!strings.Contains(normalizedHuman, "Project registry warnings") ||
		!strings.Contains(normalizedHuman, corruptID) ||
		!strings.Contains(normalizedHuman, recPath) ||
		!strings.Contains(normalizedHuman, expectedDiagMsg) ||
		!strings.Contains(normalizedHuman, expectedDiagHint) {
		return errors.New("human project list omitted catalogue warning block, record identity, message, or hint")
	}

	// 3. Project-scoped command from corrupt dir surfaces KB_PROJECT_REGISTRY_CORRUPT, never KB_PROJECT_UNKNOWN.
	scopedRes, err := runCmd(ctx, cfg.CLIBin, corruptProject, env, cfg.CLITimeout, "config", "show", "--json")
	if err != nil {
		return err
	}
	scopedErr, err := decodeCLIError(scopedRes)
	if err != nil {
		return fmt.Errorf("project-scoped command returned invalid corruption output: %w", err)
	}
	scopedDetails, _ := scopedErr["details"].(map[string]any)
	scopedFile, _ := scopedDetails["file"].(string)
	wantScopedHint := formatCatalogHint(catalog, "KB_PROJECT_REGISTRY_CORRUPT", map[string]string{"file": scopedFile})
	if scopedRes.exitCode == 0 || scopedErr["code"] != "KB_PROJECT_REGISTRY_CORRUPT" || scopedErr["hint"] != wantScopedHint {
		return fmt.Errorf("project-scoped command hid registry corruption: code=%v", scopedErr["code"])
	}

	// 4. project show <corruptId> in JSON and human mode.
	showRes, err := runCmd(ctx, cfg.CLIBin, fixture, env, cfg.CLITimeout, "project", "show", corruptID, "--json")
	if err != nil {
		return err
	}
	showErr, err := decodeCLIError(showRes)
	if err != nil {
		return fmt.Errorf("project show returned invalid corruption output: %w", err)
	}
	showDetails, _ := showErr["details"].(map[string]any)
	showFile, _ := showDetails["file"].(string)
	wantShowHint := formatCatalogHint(catalog, "KB_PROJECT_REGISTRY_CORRUPT", map[string]string{"file": showFile})
	if showRes.exitCode == 0 || showErr["code"] != "KB_PROJECT_REGISTRY_CORRUPT" || showErr["hint"] != wantShowHint || !strings.Contains(wantShowHint, "kb project add") {
		return errors.New("project show omitted catalogued registry recovery error")
	}
	humanShow, err := runCmd(ctx, cfg.CLIBin, fixture, env, cfg.CLITimeout, "project", "show", corruptID)
	if err != nil {
		return err
	}
	humanShowOut := strings.TrimSpace(humanShow.stdout + humanShow.stderr)
	if humanShow.exitCode == 0 || !strings.Contains(humanShowOut, "KB_PROJECT_REGISTRY_CORRUPT") ||
		!strings.Contains(humanShowOut, wantShowHint) || strings.HasPrefix(humanShowOut, "{") ||
		strings.Contains(humanShowOut, "Traceback") || strings.Contains(humanShowOut, " at ") {
		return errors.New("human project show omitted typed error or printed a stack trace")
	}

	// 5. Restart host and verify valid projects stay healthy while corrupt project returns clean 500 error.
	restartRes, err := runCmd(ctx, cfg.KBCreateBin, cfg.HomeDir, env, defaultRestartTimeout, "restart", "--platform-root", cfg.PlatformRoot, "--json")
	if err != nil || restartRes.exitCode != 0 {
		return errors.New("host restart failed with corrupt registry")
	}
	if err := assertHostCorruptRegistryIsolation(baseContext(ctx.Ctx), cfg, validIDs, corruptID, registryFile, reason, catalog); err != nil {
		return err
	}

	// 6. Error log query contains KB_PROJECT_REGISTRY_CORRUPT without stack traces (allow async SQLite flush).
	var lastLogsErr error
	deadline := time.Now().Add(5 * time.Second)
	for {
		logsRes, qErr := runCmd(ctx, cfg.CLIBin, fixture, env, cfg.CLITimeout, "logs", "query", "--level", "error", "--limit", "100", "--json")
		if qErr != nil {
			lastLogsErr = qErr
		} else if logsData, dErr := decodeCLISuccess(logsRes); dErr != nil {
			lastLogsErr = fmt.Errorf("host error log query failed: %w", dErr)
		} else if aErr := assertCorruptRegistryLogs(logsData); aErr == nil {
			lastLogsErr = nil
			break
		} else {
			lastLogsErr = aErr
		}
		if time.Now().After(deadline) {
			return lastLogsErr
		}
		time.Sleep(250 * time.Millisecond)
	}

	// 7. Corrupt registry file must not be silently rewritten.
	afterBytes, err := os.ReadFile(registryFile)
	if err != nil {
		return err
	}
	if !bytes.Equal(afterBytes, corruptedBytes) {
		return errors.New("CLI or host observation silently rewrote corrupted project registry bytes")
	}
	return stepErr
}

func assertHostCorruptRegistryIsolation(ctx context.Context, cfg Config, validIDs map[string]bool, corruptID, registryFile, reason string, catalog map[string]catalogEntry) error {
	status, projectsBody, err := gatewayGet(ctx, cfg, "/api/v1/projects")
	if err != nil || status != http.StatusOK {
		return fmt.Errorf("host GET /api/v1/projects returned HTTP %d", status)
	}
	hostIDs := extractProjectIDSet(projectsBody)
	if !equalBoolSets(hostIDs, validIDs) {
		return errors.New("host did not list the complete valid project set after restart")
	}

	sortedIDs := make([]string, 0, len(validIDs))
	for id := range validIDs {
		sortedIDs = append(sortedIDs, id)
	}
	sort.Strings(sortedIDs)
	for _, id := range sortedIDs {
		hStatus, hBody, err := gatewayGet(ctx, cfg, "/api/v1/projects/"+url.PathEscape(id)+"/rest/health")
		if err != nil || hStatus != http.StatusOK {
			return fmt.Errorf("host did not serve valid project %q health (HTTP %d)", id, hStatus)
		}
		hMap, _ := hBody.(map[string]any)
		st, _ := hMap["status"].(string)
		if st != "healthy" && st != "degraded" {
			return fmt.Errorf("host returned unexpected health status %q for valid project %q", st, id)
		}
	}

	badStatus, badBody, err := gatewayGet(ctx, cfg, "/api/v1/projects/"+url.PathEscape(corruptID)+"/rest/health")
	if err != nil {
		return err
	}
	badErr, _ := badBody.(map[string]any)
	if nested, ok := badErr["error"].(map[string]any); ok {
		badErr = nested
	}
	badDetails, _ := badErr["details"].(map[string]any)
	detailStrings := make(map[string]string, len(badDetails))
	for k, v := range badDetails {
		detailStrings[k] = fmt.Sprint(v)
	}
	wantMsg := formatCatalogMessage(catalog, "KB_PROJECT_REGISTRY_CORRUPT", detailStrings)
	wantHint := formatCatalogHint(catalog, "KB_PROJECT_REGISTRY_CORRUPT", detailStrings)
	rawJSON, _ := json.Marshal(badErr)
	rawStr := string(rawJSON)
	rawException := fmt.Sprintf("Project registry %s is invalid: %s", registryFile, reason)
	_, hasStack := badErr["stack"]
	_, hasCause := badErr["cause"]
	if badStatus != http.StatusInternalServerError ||
		badErr["code"] != "KB_PROJECT_REGISTRY_CORRUPT" ||
		badErr["message"] != wantMsg ||
		badErr["hint"] != wantHint ||
		hasStack || hasCause ||
		strings.Contains(strings.ToLower(rawStr), "stack") ||
		strings.Contains(rawStr, rawException) ||
		strings.Contains(rawStr, "Error:") ||
		strings.Contains(rawStr, " at ") {
		return fmt.Errorf("host did not return clean catalogued KB_PROJECT_REGISTRY_CORRUPT error (HTTP %d)", badStatus)
	}
	return nil
}

func assertCorruptListJSON(listData map[string]any, validIDs map[string]bool, corruptID, recPath, wantMsg, wantHint string) error {
	listedIDs := extractProjectIDSet(listData["projects"])
	if !equalBoolSets(listedIDs, validIDs) || listedIDs[corruptID] {
		return errors.New("project list did not preserve the complete valid project set")
	}
	diags, ok := listData["diagnostics"].([]any)
	if !ok || len(diags) != 1 {
		return fmt.Errorf("project list expected exactly 1 diagnostic, got %T", listData["diagnostics"])
	}
	d, ok := diags[0].(map[string]any)
	if !ok {
		return errors.New("project list diagnostic is not an object")
	}
	_, hasID := d["id"]
	if d["path"] != recPath || d["code"] != "KB_PROJECT_REGISTRY_CORRUPT" || d["severity"] != "warning" ||
		d["message"] != wantMsg || d["hint"] != wantHint || hasID {
		return errors.New("project list omitted the catalogue-owned diagnostic for the corrupt record")
	}
	return nil
}

func assertCorruptRegistryLogs(logsData map[string]any) error {
	var rows []any
	if nested, ok := logsData["data"].(map[string]any); ok {
		rows, _ = nested["logs"].([]any)
	}
	if rows == nil {
		rows, _ = logsData["logs"].([]any)
	}
	found := false
	for _, raw := range rows {
		encoded, err := json.Marshal(raw)
		if err != nil {
			continue
		}
		line := string(encoded)
		isRegistryRow := strings.Contains(line, "KB_PROJECT_REGISTRY_CORRUPT") ||
			strings.Contains(line, "Project registry") ||
			strings.Contains(line, "projects.json")
		if !isRegistryRow {
			continue
		}
		if strings.Contains(line, "KB_PROJECT_REGISTRY_CORRUPT") {
			found = true
		}
		if strings.Contains(line, "Traceback") || strings.Contains(line, "Error:") || strings.Contains(line, " at ") {
			return errors.New("host log exposed a raw stack trace for registry corruption")
		}
	}
	if !found {
		return errors.New("host log query omitted the registry corruption diagnostic")
	}
	return nil
}

func assertHumanUnknownProjectOutput(exitCode int, rawOutput, redactedPath string, catalog map[string]catalogEntry) error {
	output := strings.TrimSpace(rawOutput)
	wantMsg := formatCatalogMessage(catalog, "KB_PROJECT_UNKNOWN", map[string]string{"path": redactedPath})
	wantHint := formatCatalogHint(catalog, "KB_PROJECT_UNKNOWN", map[string]string{"path": redactedPath})
	expected := fmt.Sprintf("◆  Error\n│\n│  %s [KB_PROJECT_UNKNOWN]\n│  Hint: %s\n│\n└  ✗", wantMsg, wantHint)
	if exitCode == 0 || output != expected {
		return fmt.Errorf("project show human output mismatch (exit=%d):\ngot:\n%s\nwant:\n%s", exitCode, output, expected)
	}
	if strings.HasPrefix(output, "{") || strings.Contains(output, "Traceback") || strings.Contains(output, " at ") {
		return errors.New("project show printed JSON or a stack trace for KB_PROJECT_UNKNOWN")
	}
	return nil
}

func assertMissingLLMCredentialsError(res cliResult) error {
	if res.exitCode == 0 {
		return errors.New("commit plan create unexpectedly succeeded without LLM credentials")
	}
	errObj, err := decodeCLIError(res)
	if err != nil {
		return fmt.Errorf("missing LLM credentials returned invalid UX JSON: %w", err)
	}
	if errObj["code"] != "KB_ADAPTER_CREDENTIALS_MISSING" {
		return fmt.Errorf("expected KB_ADAPTER_CREDENTIALS_MISSING, got %v", errObj["code"])
	}
	msg, _ := errObj["message"].(string)
	hint, _ := errObj["hint"].(string)
	corrID, _ := errObj["correlationId"].(string)
	retryable, hasRetryable := errObj["retryable"].(bool)
	if msg == "" || hint == "" || corrID == "" || !hasRetryable || retryable {
		return errors.New("missing-credential platform error lost message, hint, correlationId, or retryable=false")
	}
	if _, hasStack := errObj["stack"]; hasStack {
		return errors.New("missing-credential error leaked stack field")
	}
	if details, ok := errObj["details"].(map[string]any); ok {
		for k, v := range details {
			switch v.(type) {
			case map[string]any, []any:
				return fmt.Errorf("missing-credential error details.%s is not flat", k)
			}
		}
	}
	combined := res.stdout + res.stderr
	if strings.Contains(combined, "Traceback") || strings.Contains(combined, "\n    at ") {
		return errors.New("missing-credential output leaked a raw exception stack trace")
	}
	return nil
}

func redactHomePath(path, home string) string {
	cleanPath := filepath.Clean(path)
	cleanHome := strings.TrimRight(filepath.Clean(home), string(filepath.Separator))
	if cleanHome == "" {
		return cleanPath
	}
	if cleanPath == cleanHome {
		return "~"
	}
	if strings.HasPrefix(cleanPath, cleanHome) {
		rest := cleanPath[len(cleanHome):]
		if len(rest) > 0 && isPathBoundary(rest[0]) {
			return "~" + rest
		}
	}
	return cleanPath
}

func isPathBoundary(b byte) bool {
	switch b {
	case '/', '\\', ':', ';', ',', '.', ')', ']', '}', '"', '\'', ' ', '\t', '\n', '\r':
		return true
	default:
		return false
	}
}

func loadErrorCatalog(repoRoot string) (map[string]catalogEntry, error) {
	if repoRoot == "" {
		dir, err := os.Getwd()
		if err != nil {
			return nil, err
		}
		for {
			candidate := filepath.Join(dir, "core", "platform", "src", "error-envelope", "errors.catalog.json")
			if _, err := os.Stat(candidate); err == nil {
				repoRoot = dir
				break
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				return nil, errors.New("could not locate core/platform/src/error-envelope/errors.catalog.json")
			}
			dir = parent
		}
	}
	raw, err := os.ReadFile(filepath.Join(repoRoot, "core", "platform", "src", "error-envelope", "errors.catalog.json"))
	if err != nil {
		return nil, err
	}
	var doc struct {
		Codes []catalogEntry `json:"codes"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	out := make(map[string]catalogEntry, len(doc.Codes))
	for _, entry := range doc.Codes {
		out[entry.Code] = entry
	}
	return out, nil
}

func formatCatalogMessage(catalog map[string]catalogEntry, code string, values map[string]string) string {
	tmpl := catalog[code].Message
	for k, v := range values {
		tmpl = strings.ReplaceAll(tmpl, "{"+k+"}", v)
	}
	return tmpl
}

func formatCatalogHint(catalog map[string]catalogEntry, code string, values map[string]string) string {
	tmpl := catalog[code].Hint
	for k, v := range values {
		tmpl = strings.ReplaceAll(tmpl, "{"+k+"}", v)
	}
	return tmpl
}

func corruptRecordID(projects []any, targetID string) (int, string, string) {
	existing := make(map[string]bool, len(projects))
	targetIdx := -1
	var targetMap map[string]any
	for i, raw := range projects {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if id, ok := m["id"].(string); ok {
			existing[id] = true
			if id == targetID {
				targetIdx = i
				targetMap = m
			}
		}
	}
	if targetIdx < 0 {
		return -1, "", ""
	}
	seq := 0
	corruptID := fmt.Sprintf("prj_%016x", seq)
	for existing[corruptID] {
		seq++
		corruptID = fmt.Sprintf("prj_%016x", seq)
	}
	targetMap["id"] = corruptID
	recPath, _ := targetMap["path"].(string)
	return targetIdx, corruptID, recPath
}

func findTrackedTextFile(projectDir string, nulList []byte) string {
	for _, raw := range bytes.Split(nulList, []byte{0}) {
		if len(raw) == 0 {
			continue
		}
		ext := strings.ToLower(filepath.Ext(string(raw)))
		if ext != ".md" && ext != ".txt" {
			continue
		}
		full := filepath.Join(projectDir, string(raw))
		if info, err := os.Stat(full); err == nil && !info.IsDir() {
			return full
		}
	}
	return ""
}

func decodeCLISuccess(res cliResult) (map[string]any, error) {
	if res.exitCode != 0 {
		return nil, fmt.Errorf("command exited %d: %s", res.exitCode, truncateOutput(res.stdout+" "+res.stderr))
	}
	var env map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(res.stdout)), &env); err != nil {
		return nil, err
	}
	if ok, _ := env["ok"].(bool); !ok {
		return nil, fmt.Errorf("expected ok=true, got %s", truncateOutput(res.stdout))
	}
	data, _ := env["data"].(map[string]any)
	return data, nil
}

func decodeCLIError(res cliResult) (map[string]any, error) {
	var env map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(res.stdout)), &env); err != nil {
		return nil, err
	}
	if ok, _ := env["ok"].(bool); ok {
		return nil, errors.New("expected ok=false error envelope")
	}
	errObj, ok := env["error"].(map[string]any)
	if !ok {
		return nil, errors.New("missing error object")
	}
	return errObj, nil
}

func gatewayGet(ctx context.Context, cfg Config, path string) (int, any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(cfg.BaseURL, "/")+path, nil)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Accept", "application/json")
	if cfg.ServiceToken != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.ServiceToken)
	}
	resp, err := cfg.HTTPClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, err
	}
	var env map[string]any
	if err := json.Unmarshal(raw, &env); err == nil {
		if ok, _ := env["ok"].(bool); ok {
			return resp.StatusCode, env["data"], nil
		}
		if errObj, ok := env["error"]; ok {
			return resp.StatusCode, errObj, nil
		}
		return resp.StatusCode, env, nil
	}
	return resp.StatusCode, nil, nil
}

func extractProjectIDSet(v any) map[string]bool {
	set := make(map[string]bool)
	rows, _ := v.([]any)
	for _, raw := range rows {
		if m, ok := raw.(map[string]any); ok {
			if id, ok := m["id"].(string); ok && id != "" {
				set[id] = true
			}
		}
	}
	return set
}

func containsProjectID(v any, id string) bool {
	return extractProjectIDSet(v)[id]
}

func collectOtherProjectIDs(v any, excludeID string) map[string]bool {
	set := extractProjectIDSet(v)
	delete(set, excludeID)
	return set
}

func equalBoolSets(a, b map[string]bool) bool {
	if len(a) != len(b) {
		return false
	}
	for k := range a {
		if !b[k] {
			return false
		}
	}
	return true
}

func readOptionalFile(path string) ([]byte, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	return data, true
}

func runCmd(ctx *cases.Context, bin, dir string, env map[string]string, timeout time.Duration, args ...string) (cliResult, error) {
	cmdCtx, cancel := context.WithTimeout(baseContext(ctx.Ctx), timeout)
	defer cancel()
	return runCmdWithContext(cmdCtx, ctx, bin, dir, env, args...)
}

func runCmdWithoutKeys(ctx *cases.Context, bin, dir string, env map[string]string, dropKeys []string, timeout time.Duration, args ...string) (cliResult, error) {
	cmdCtx, cancel := context.WithTimeout(baseContext(ctx.Ctx), timeout)
	defer cancel()
	var cmd *exec.Cmd
	if strings.HasSuffix(bin, ".js") || strings.HasSuffix(bin, ".mjs") || strings.HasSuffix(bin, ".cjs") {
		cmd = exec.CommandContext(cmdCtx, "node", append([]string{bin}, args...)...)
	} else {
		cmd = exec.CommandContext(cmdCtx, bin, args...)
	}
	cmd.Dir = dir
	cmd.Env = mergeEnvWithout(os.Environ(), env, dropKeys)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	started := time.Now().UTC()
	err := cmd.Run()
	finished := time.Now().UTC()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return cliResult{}, err
		}
	}
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    bin,
		Argv:       append([]string(nil), args...),
		Cwd:        dir,
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     truncateOutput(stdout.String()),
		Stderr:     truncateOutput(stderr.String()),
	})
	return cliResult{exitCode: exitCode, stdout: stdout.String(), stderr: stderr.String()}, nil
}

func runCmdWithContext(cmdCtx context.Context, ctx *cases.Context, bin, dir string, env map[string]string, args ...string) (cliResult, error) {
	var cmd *exec.Cmd
	if strings.HasSuffix(bin, ".js") || strings.HasSuffix(bin, ".mjs") || strings.HasSuffix(bin, ".cjs") {
		cmd = exec.CommandContext(cmdCtx, "node", append([]string{bin}, args...)...)
	} else {
		cmd = exec.CommandContext(cmdCtx, bin, args...)
	}
	cmd.Dir = dir
	cmd.Env = mergeEnvWithout(os.Environ(), env, nil)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	started := time.Now().UTC()
	err := cmd.Run()
	finished := time.Now().UTC()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return cliResult{}, err
		}
	}
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    bin,
		Argv:       append([]string(nil), args...),
		Cwd:        dir,
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     truncateOutput(stdout.String()),
		Stderr:     truncateOutput(stderr.String()),
	})
	return cliResult{exitCode: exitCode, stdout: stdout.String(), stderr: stderr.String()}, nil
}

func cloneMap(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func mergeEnvWithout(base []string, overrides map[string]string, dropKeys []string) []string {
	m := make(map[string]string, len(base)+len(overrides))
	for _, entry := range base {
		if k, v, ok := strings.Cut(entry, "="); ok {
			m[k] = v
		}
	}
	for k, v := range overrides {
		m[k] = v
	}
	for _, k := range dropKeys {
		delete(m, k)
	}
	out := make([]string, 0, len(m))
	for k, v := range m {
		out = append(out, k+"="+v)
	}
	return out
}

func truncateOutput(s string) string {
	trimmed := strings.TrimSpace(s)
	if len(trimmed) > 500 {
		return trimmed[len(trimmed)-500:]
	}
	return trimmed
}

func baseContext(ctx context.Context) context.Context {
	if ctx == nil {
		return context.Background()
	}
	return ctx
}
