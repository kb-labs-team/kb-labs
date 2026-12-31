package cases

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/kb-journey/internal/diag"
)

// StepFunc executes a single Journey step.
type StepFunc func(ctx *Context) error

// StepDef defines a step registered on a Suite.
type StepDef struct {
	Name       string
	ClaimIDs   []string
	Kind       string
	Capability string
	Requires   []string
	Provides   []string
	Fn         StepFunc
}

// FlowBuilder configures a step with Require/Provide dependencies cleanly.
type FlowBuilder struct {
	suite *Suite
	def   StepDef
}

// Require declares state keys that an earlier step must Provide.
func (b *FlowBuilder) Require(keys ...string) *FlowBuilder {
	b.def.Requires = append(b.def.Requires, keys...)
	return b
}

// Provide declares state keys this step publishes for downstream steps.
func (b *FlowBuilder) Provide(keys ...string) *FlowBuilder {
	b.def.Provides = append(b.def.Provides, keys...)
	return b
}

// Kind overrides the default claim kind ("journey").
func (b *FlowBuilder) Kind(kind string) *FlowBuilder {
	b.def.Kind = kind
	return b
}

// Capability sets the capability tag reported in kb.service-journey/v1.
func (b *FlowBuilder) Capability(cap string) *FlowBuilder {
	b.def.Capability = cap
	return b
}

// Run registers the step implementation on the suite.
func (b *FlowBuilder) Run(fn StepFunc) *Suite {
	b.def.Fn = fn
	b.suite.steps = append(b.suite.steps, b.def)
	return b.suite
}

// RunConfig configures Suite execution and report generation.
type RunConfig struct {
	RunID        string
	Mode         string
	CandidateID  string
	Profile      map[string]string
	Selection    []string
	ReportDir    string
	HostStateDir string
	ConfigPath   string
	Env          map[string]string
	ExtraSecrets []string
	// StopOnFailure halts execution after the first failing step.
	StopOnFailure bool
}

// SidecarArtifact records a sanitized sidecar artifact (such as a PTY screen
// snapshot or redacted asciinema v2 recording) in a step log manifest while
// preserving strict kb.qa-case-run/v3 additionalProperties: false.
type SidecarArtifact struct {
	Type   string `json:"type"`
	Kind   string `json:"kind"`
	Ref    string `json:"ref"`
	Digest string `json:"digest"`
}

// Context is passed to every step function.
type Context struct {
	Ctx context.Context

	mu          sync.Mutex
	state       map[string]any
	provided    map[string]bool
	invocations []diag.InvocationRecord
	sidecars    []SidecarArtifact
	configText  string
	configPath  string
	stepName    string
	claimIDs    []string
	runID       string
	reportDir   string
	env         map[string]string
	secrets     []string
	cleanups    []func()
}

// Defer registers a cleanup callback executed in LIFO order when Suite.Run exits,
// regardless of step failure, cancellation, or partial selection.
func (c *Context) Defer(fn func()) {
	if fn == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.cleanups = append(c.cleanups, fn)
}

func (c *Context) runCleanups() {
	c.mu.Lock()
	fns := append([]func(){}, c.cleanups...)
	c.cleanups = nil
	c.mu.Unlock()
	for i := len(fns) - 1; i >= 0; i-- {
		fns[i]()
	}
}

// Provide stores a value under key for downstream steps that Require it.
func (c *Context) Provide(key string, value any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state[key] = value
	c.provided[key] = true
}

// Require retrieves a value stored by an earlier step via Provide.
func (c *Context) Require(key string) (any, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.provided[key] {
		return nil, false
	}
	return c.state[key], true
}

// MustRequireString retrieves a required string value or returns an error.
func (c *Context) MustRequireString(key string) (string, error) {
	val, ok := c.Require(key)
	if !ok {
		return "", fmt.Errorf("required step value %q was not provided", key)
	}
	s, ok := val.(string)
	if !ok {
		return "", fmt.Errorf("required step value %q is %T, want string", key, val)
	}
	return s, nil
}

// RecordInvocation attaches a subprocess invocation record to the current step
// for inclusion in both claim logs and failure diagnostic bundles.
func (c *Context) RecordInvocation(rec diag.InvocationRecord) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.invocations = append(c.invocations, rec)
}

// EvidenceDir returns <reportDir>/qa-evidence/<sha256(runID)[:16]> for the
// active run, or "" if reportDir or runID is unset.
func (c *Context) EvidenceDir() string {
	c.mu.Lock()
	reportDir := c.reportDir
	runID := c.runID
	c.mu.Unlock()
	if strings.TrimSpace(reportDir) == "" || strings.TrimSpace(runID) == "" {
		return ""
	}
	return EvidenceDirForRun(reportDir, runID)
}

// RecordSidecarFile registers an existing sanitized sidecar file located inside
// reportDir in the current step's log manifest, recording its relative POSIX
// path and SHA-256 digest.
func (c *Context) RecordSidecarFile(kind, absPath string) error {
	kind = strings.TrimSpace(kind)
	absPath = strings.TrimSpace(absPath)
	if kind == "" || absPath == "" {
		return nil
	}
	c.mu.Lock()
	reportDir := c.reportDir
	c.mu.Unlock()
	if strings.TrimSpace(reportDir) == "" {
		return nil
	}
	art, err := SidecarForFile(reportDir, absPath)
	if err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, existing := range c.sidecars {
		if existing.Kind == kind && existing.Ref == art.Ref && existing.Digest == art.Digest {
			return nil
		}
	}
	c.sidecars = append(c.sidecars, SidecarArtifact{
		Type:   "sidecar",
		Kind:   kind,
		Ref:    art.Ref,
		Digest: art.Digest,
	})
	return nil
}

// CaptureConfig registers raw configuration content for the current step's
// redacted configRef/configDigest evidence artifact.
func (c *Context) CaptureConfig(content string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.configText = content
}

// Suite holds an ordered collection of Journey steps.
type Suite struct {
	Name  string
	steps []StepDef
}

// NewSuite creates an empty Suite.
func NewSuite(name string) *Suite {
	return &Suite{Name: name}
}

// Step registers a Journey step with its claimed step IDs.
func (s *Suite) Step(name string, claimIDs []string, fn StepFunc) *Suite {
	s.steps = append(s.steps, StepDef{
		Name:     name,
		ClaimIDs: append([]string(nil), claimIDs...),
		Kind:     "journey",
		Fn:       fn,
	})
	return s
}

// Flow starts a fluent StepDef builder with Require/Provide support.
func (s *Suite) Flow(name string, claimIDs []string) *FlowBuilder {
	return &FlowBuilder{
		suite: s,
		def: StepDef{
			Name:     name,
			ClaimIDs: append([]string(nil), claimIDs...),
			Kind:     "journey",
		},
	}
}

// Steps returns a copy of the registered step definitions.
func (s *Suite) Steps() []StepDef {
	out := make([]StepDef, len(s.steps))
	copy(out, s.steps)
	return out
}

// Validate checks that every Require key is provided by an earlier step,
// preventing unsatisfied dependencies or cycles.
func (s *Suite) Validate() error {
	available := make(map[string]string)
	for _, step := range s.steps {
		if strings.TrimSpace(step.Name) == "" {
			return errors.New("step name is required")
		}
		if step.Fn == nil {
			return fmt.Errorf("step %q has nil handler", step.Name)
		}
		for _, cid := range step.ClaimIDs {
			if !claimIDRe.MatchString(cid) {
				return fmt.Errorf("step %q has invalid claimId %q", step.Name, cid)
			}
		}
		for _, req := range step.Requires {
			if _, ok := available[req]; !ok {
				return fmt.Errorf("step %q requires %q, which is not provided by any earlier step", step.Name, req)
			}
		}
		for _, prov := range step.Provides {
			available[prov] = step.Name
		}
	}
	return nil
}

// RunResult returns both the strict kb.qa-case-run/v3 record and the legacy
// kb.service-journey/v1 wrapper.
type RunResult struct {
	CaseRun *CaseRun
	Report  *ServiceJourneyReport
	Passed  bool
}

// Run validates dependencies and executes every selected step, capturing
// redacted evidence artifacts and building diag bundles on failure.
func (s *Suite) Run(ctx context.Context, cfg RunConfig) (*RunResult, error) {
	if err := s.Validate(); err != nil {
		return nil, err
	}
	if cfg.Mode == "" {
		cfg.Mode = "local"
	}
	if cfg.RunID == "" {
		cfg.RunID = fmt.Sprintf("%s-%d", diag.SanitizeSlug(s.Name), time.Now().UTC().UnixNano())
	}

	selectedSet := make(map[string]bool, len(cfg.Selection))
	for _, sel := range cfg.Selection {
		selectedSet[sel] = true
	}

	startedAll := time.Now().UTC()
	stepCtx := &Context{
		Ctx:        ctx,
		state:      make(map[string]any),
		provided:   make(map[string]bool),
		configPath: cfg.ConfigPath,
		runID:      cfg.RunID,
		reportDir:  cfg.ReportDir,
		env:        cfg.Env,
		secrets:    cfg.ExtraSecrets,
	}
	defer stepCtx.runCleanups()

	claims := make([]Claim, 0)
	serviceSteps := make([]ServiceStep, 0, len(s.steps))
	allPassed := true
	halted := false

	for _, step := range s.steps {
		if len(selectedSet) > 0 && !stepSelected(step, selectedSet) {
			continue
		}
		if halted {
			continue
		}

		// Ensure all required keys were actually provided at runtime.
		var missingReq string
		for _, req := range step.Requires {
			if _, ok := stepCtx.Require(req); !ok {
				missingReq = req
				break
			}
		}

		kind := step.Kind
		if kind == "" {
			kind = "journey"
		}

		stepCtx.mu.Lock()
		stepCtx.invocations = nil
		stepCtx.sidecars = nil
		stepCtx.configText = ""
		stepCtx.stepName = step.Name
		stepCtx.claimIDs = append([]string(nil), step.ClaimIDs...)
		stepCtx.mu.Unlock()

		stepStart := time.Now().UTC()
		var stepErr error
		if missingReq != "" {
			stepErr = fmt.Errorf("missing runtime dependency %q", missingReq)
		} else {
			stepErr = step.Fn(stepCtx)
		}
		stepEnd := time.Now().UTC()

		status := "PASS"
		errMsg := ""
		if stepErr != nil {
			status = "FAIL"
			errMsg = diag.RedactText(stepErr.Error(), cfg.Env, cfg.ExtraSecrets...)
			allPassed = false
		}

		stepCtx.mu.Lock()
		stepInv := append([]diag.InvocationRecord(nil), stepCtx.invocations...)
		stepSidecars := append([]SidecarArtifact(nil), stepCtx.sidecars...)
		cfgText := stepCtx.configText
		stepCtx.mu.Unlock()

		if cfgText == "" && cfg.ConfigPath != "" {
			if raw, readErr := os.ReadFile(cfg.ConfigPath); readErr == nil {
				cfgText = string(raw)
			}
		}

		var cfgArt, logArt EvidenceArtifact
		if cfg.ReportDir != "" {
			slug := diag.SanitizeSlug(step.Name)
			if cfgText != "" {
				if art, artErr := WriteEvidenceArtifact(cfg.ReportDir, cfg.RunID, slug+"-config.jsonc", cfgText, cfg.Env, cfg.ExtraSecrets...); artErr == nil {
					cfgArt = art
				}
			}
			logPayload := formatStepLog(step.Name, status, errMsg, stepInv, stepSidecars)
			if logPayload != "" {
				if art, artErr := WriteEvidenceArtifact(cfg.ReportDir, cfg.RunID, slug+".log", logPayload, cfg.Env, cfg.ExtraSecrets...); artErr == nil {
					logArt = art
				}
			}
		}

		diagBundleDir := ""
		if status == "FAIL" && cfg.ReportDir != "" {
			if bdir, _, bErr := diag.WriteBundle(diag.BundleInput{
				ReportDir:    cfg.ReportDir,
				RunID:        cfg.RunID,
				StepName:     step.Name,
				StepSlug:     diag.SanitizeSlug(step.Name),
				ClaimIDs:     step.ClaimIDs,
				Status:       status,
				ErrorMessage: errMsg,
				StartedAt:    stepStart,
				FinishedAt:   stepEnd,
				HostStateDir: cfg.HostStateDir,
				ConfigPath:   cfg.ConfigPath,
				Invocations:  stepInv,
				Env:          cfg.Env,
				ExtraSecrets: cfg.ExtraSecrets,
			}); bErr == nil {
				diagBundleDir = bdir
			}
		}

		for _, cid := range step.ClaimIDs {
			claims = append(claims, Claim{
				ClaimID:      cid,
				Kind:         kind,
				Status:       status,
				ConfigRef:    cfgArt.Ref,
				ConfigDigest: cfgArt.Digest,
				LogRef:       logArt.Ref,
				LogDigest:    logArt.Digest,
			})
		}

		serviceSteps = append(serviceSteps, ServiceStep{
			Name:            step.Name,
			Capability:      step.Capability,
			Mode:            cfg.Mode,
			Cases:           append([]string(nil), step.ClaimIDs...),
			Status:          status,
			DurationSeconds: stepEnd.Sub(stepStart).Seconds(),
			Message:         errMsg,
			DiagBundle:      diagBundleDir,
		})

		if status == "FAIL" && cfg.StopOnFailure {
			halted = true
		}
	}

	finishedAll := time.Now().UTC()
	overall := "PASS"
	if !allPassed {
		overall = "FAIL"
	}

	caseRun := &CaseRun{
		Schema:      CaseRunSchema,
		RunID:       cfg.RunID,
		Mode:        cfg.Mode,
		CandidateID: cfg.CandidateID,
		Profile:     cfg.Profile,
		Selection:   append([]string(nil), cfg.Selection...),
		Claims:      claims,
	}
	report := &ServiceJourneyReport{
		Schema:     ServiceJourneySchema,
		RunID:      cfg.RunID,
		Status:     overall,
		StartedAt:  startedAll,
		FinishedAt: finishedAll,
		Steps:      serviceSteps,
		CaseRun:    caseRun,
	}
	return &RunResult{
		CaseRun: caseRun,
		Report:  report,
		Passed:  allPassed,
	}, nil
}

func stepSelected(step StepDef, selected map[string]bool) bool {
	if selected[step.Name] {
		return true
	}
	for _, cid := range step.ClaimIDs {
		if selected[cid] {
			return true
		}
		if dot := strings.IndexByte(cid, '.'); dot > 0 && selected[cid[:dot]] {
			return true
		}
	}
	return false
}

func formatStepLog(name, status, errMsg string, inv []diag.InvocationRecord, sidecars []SidecarArtifact) string {
	var b strings.Builder
	fmt.Fprintf(&b, "step=%s status=%s\n", name, status)
	if errMsg != "" {
		fmt.Fprintf(&b, "error=%s\n", errMsg)
	}
	for _, rec := range inv {
		if line, err := json.Marshal(rec); err == nil {
			b.Write(line)
			b.WriteByte('\n')
		}
	}
	for _, sc := range sidecars {
		if sc.Type == "" {
			sc.Type = "sidecar"
		}
		if line, err := json.Marshal(sc); err == nil {
			b.Write(line)
			b.WriteByte('\n')
		}
	}
	return b.String()
}
