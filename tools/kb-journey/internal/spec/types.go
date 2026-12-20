// Package spec implements the strict declarative YAML Journey spec runner,
// GitHub Actions-style composite reusable steps, and hard anti-Turing-complete
// guardrails for kb-journey.
package spec

import (
	"context"
	"fmt"
	"strings"

	"github.com/kb-labs/kb-journey/internal/cases"
)

const (
	// JourneySpecSchema is the schema identifier for *.journey.yaml files.
	JourneySpecSchema = "kb.journey-spec/v1"

	// CompositeStepSchema is the schema identifier for steps/*.step.yaml files.
	CompositeStepSchema = "kb.journey-step/v1"

	// MaxUsesDepth is the hard maximum nesting depth for composite step calls.
	// A .journey.yaml scenario may call `uses: steps/<name>` (depth 1).
	// A .step.yaml file may NEVER contain `uses:` (depth > 1 is rejected).
	MaxUsesDepth = 1
)

// PrimitiveNames is the closed vocabulary of executable primitive actions.
var PrimitiveNames = []string{
	"cli",
	"http",
	"mcp",
	"pty",
	"auth",
	"host",
	"git",
	"fs",
	"logs",
	"playwright",
}

// AllowedPrimitives is the lookup set for the closed primitive vocabulary.
var AllowedPrimitives = map[string]bool{
	"cli":        true,
	"http":       true,
	"mcp":        true,
	"pty":        true,
	"auth":       true,
	"host":       true,
	"git":        true,
	"fs":         true,
	"logs":       true,
	"playwright": true,
}

// AllowedActionKeys is the closed set of step action keys (primitives + uses).
var AllowedActionKeys = map[string]bool{
	"cli":        true,
	"http":       true,
	"mcp":        true,
	"pty":        true,
	"auth":       true,
	"host":       true,
	"git":        true,
	"fs":         true,
	"logs":       true,
	"playwright": true,
	"uses":       true,
}

// ForbiddenKeys are logic, loop, branching, shell, and timing keys rejected
// at EVERY nesting depth in both *.journey.yaml and *.step.yaml ASTs.
// Note: `cases` (plural, mandatory claim IDs) is intentionally allowed; only
// singular `case` (switch branch) is forbidden.
var ForbiddenKeys = map[string]bool{
	"if":          true,
	"else":        true,
	"elif":        true,
	"for":         true,
	"foreach":     true,
	"while":       true,
	"loop":        true,
	"switch":      true,
	"case":        true,
	"match":       true,
	"eval":        true,
	"exec":        true,
	"script":      true,
	"expr":        true,
	"shell":       true,
	"bash":        true,
	"sh":          true,
	"sleep":       true,
	"delay":       true,
	"wait_ms":     true,
	"goto":        true,
	"return":      true,
	"function":    true,
	"fn":          true,
	"macro":       true,
	"template":    true,
	"matrix_expr": true,
}

// ForbiddenShellBinaries are raw shell executables rejected inside `cli` argv.
var ForbiddenShellBinaries = map[string]bool{
	"sh":         true,
	"bash":       true,
	"zsh":        true,
	"dash":       true,
	"fish":       true,
	"powershell": true,
	"cmd":        true,
}

// AllowedAuthFields is the closed set of fields accessible via ${{ auth.<field> }}.
var AllowedAuthFields = map[string]bool{
	"role":             true,
	"mode":             true,
	"token":            true,
	"cookie":           true,
	"email":            true,
	"tenantId":         true,
	"origin":           true,
	"storageStatePath": true,
}

// AllowedInputTypes is the closed set of typed input declarations for composite steps.
var AllowedInputTypes = map[string]bool{
	"string": true,
	"int":    true,
	"bool":   true,
	"list":   true,
}

// AuthSpec defines declarative role/mode authentication context for a scenario or step.
type AuthSpec struct {
	Role string `yaml:"role,omitempty" json:"role,omitempty"`
	Mode string `yaml:"mode,omitempty" json:"mode,omitempty"`
}

// JourneySpec represents a declarative *.journey.yaml specification.
type JourneySpec struct {
	Schema      string         `yaml:"schema" json:"schema"`
	Name        string         `yaml:"name" json:"name"`
	Description string         `yaml:"description,omitempty" json:"description,omitempty"`
	Cases       []string       `yaml:"cases,omitempty" json:"cases,omitempty"`
	Vars        map[string]any `yaml:"vars,omitempty" json:"vars,omitempty"`
	Scenarios   []ScenarioSpec `yaml:"scenarios" json:"scenarios"`

	// FilePath records the source path loaded from disk (not decoded from YAML).
	FilePath string `yaml:"-" json:"filePath,omitempty"`
}

// ScenarioSpec defines a single linear scenario within a JourneySpec.
type ScenarioSpec struct {
	ID    string     `yaml:"id" json:"id"`
	Name  string     `yaml:"name" json:"name"`
	Cases []string   `yaml:"cases" json:"cases"`
	Auth  *AuthSpec  `yaml:"auth,omitempty" json:"auth,omitempty"`
	Steps []StepSpec `yaml:"steps" json:"steps"`
}

// CompositeStepSpec represents a reusable steps/<name>.step.yaml composite step.
type CompositeStepSpec struct {
	Schema      string               `yaml:"schema" json:"schema"`
	Name        string               `yaml:"name" json:"name"`
	Description string               `yaml:"description,omitempty" json:"description,omitempty"`
	Inputs      map[string]InputDef  `yaml:"inputs,omitempty" json:"inputs,omitempty"`
	Outputs     map[string]OutputDef `yaml:"outputs,omitempty" json:"outputs,omitempty"`
	Steps       []StepSpec           `yaml:"steps" json:"steps"`

	// FilePath records the source path loaded from disk (not decoded from YAML).
	FilePath string `yaml:"-" json:"filePath,omitempty"`
}

// InputDef defines a typed input parameter accepted by a composite step.
type InputDef struct {
	Type        string `yaml:"type" json:"type"`
	Required    bool   `yaml:"required,omitempty" json:"required,omitempty"`
	Default     any    `yaml:"default,omitempty" json:"default,omitempty"`
	Description string `yaml:"description,omitempty" json:"description,omitempty"`

	// HasDefault tracks whether `default:` was explicitly present in YAML
	// (distinguishing an explicit zero/false/empty default from omission).
	HasDefault bool `yaml:"-" json:"-"`
}

// OutputDef defines a declarative output exported by a composite step.
type OutputDef struct {
	Value       string `yaml:"value" json:"value"`
	Description string `yaml:"description,omitempty" json:"description,omitempty"`
}

// ExpectSpec defines typed declarative assertions attached to a step.
type ExpectSpec struct {
	ExitCode    *int           `yaml:"exitCode,omitempty" json:"exitCode,omitempty"`
	Status      *int           `yaml:"status,omitempty" json:"status,omitempty"`
	Contains    []string       `yaml:"contains,omitempty" json:"contains,omitempty"`
	NotContains []string       `yaml:"notContains,omitempty" json:"notContains,omitempty"`
	Equals      map[string]any `yaml:"equals,omitempty" json:"equals,omitempty"`
	JSONPath    map[string]any `yaml:"jsonPath,omitempty" json:"jsonPath,omitempty"`
	NoSecret    *bool          `yaml:"noSecret,omitempty" json:"noSecret,omitempty"`
}

// StepSpec defines a single declarative step in a scenario or composite step.
//
// Note on `auth`:
// When a step specifies another action key (`uses`, `cli`, `http`, `mcp`, `pty`,
// `host`, `git`, `fs`, `logs`, `playwright`), `auth` is interpreted as the step's
// AuthSpec override (`{role, mode}`).
// When no other action key is present and `auth` is present, `auth` is the
// step's primitive action.
type StepSpec struct {
	ID     string         `yaml:"id,omitempty" json:"id,omitempty"`
	Name   string         `yaml:"name" json:"name"`
	Cases  []string       `yaml:"cases,omitempty" json:"cases,omitempty"`
	Uses   string         `yaml:"uses,omitempty" json:"uses,omitempty"`
	With   map[string]any `yaml:"with,omitempty" json:"with,omitempty"`
	Expect *ExpectSpec    `yaml:"expect,omitempty" json:"expect,omitempty"`

	// Closed vocabulary of primitive actions.
	CLI        map[string]any `yaml:"cli,omitempty" json:"cli,omitempty"`
	HTTP       map[string]any `yaml:"http,omitempty" json:"http,omitempty"`
	MCP        map[string]any `yaml:"mcp,omitempty" json:"mcp,omitempty"`
	PTY        map[string]any `yaml:"pty,omitempty" json:"pty,omitempty"`
	Auth       map[string]any `yaml:"auth,omitempty" json:"auth,omitempty"`
	Host       map[string]any `yaml:"host,omitempty" json:"host,omitempty"`
	Git        map[string]any `yaml:"git,omitempty" json:"git,omitempty"`
	FS         map[string]any `yaml:"fs,omitempty" json:"fs,omitempty"`
	Logs       map[string]any `yaml:"logs,omitempty" json:"logs,omitempty"`
	Playwright map[string]any `yaml:"playwright,omitempty" json:"playwright,omitempty"`

	// Resolved metadata populated during validation (not decoded from YAML).
	action     string
	authConfig *AuthSpec
	hasWith    bool
	line       int
}

// Action returns the resolved single action key for the step
// (one of PrimitiveNames or "uses").
func (s *StepSpec) Action() string {
	return s.action
}

// AuthOverride returns the resolved step-level auth override ({role, mode}),
// or nil if the step inherits scenario auth (or uses `auth` as its primitive action).
func (s *StepSpec) AuthOverride() *AuthSpec {
	return s.authConfig
}

// ActionInput returns the raw input map for a primitive step action.
// Returns nil when the step uses a composite step (`uses:`).
func (s *StepSpec) ActionInput() map[string]any {
	switch s.action {
	case "cli":
		return s.CLI
	case "http":
		return s.HTTP
	case "mcp":
		return s.MCP
	case "pty":
		return s.PTY
	case "auth":
		return s.Auth
	case "host":
		return s.Host
	case "git":
		return s.Git
	case "fs":
		return s.FS
	case "logs":
		return s.Logs
	case "playwright":
		return s.Playwright
	default:
		return nil
	}
}

// PrimitiveExecutor executes a single primitive action for a declarative step.
// Implementations live outside internal/spec so spec compilation and testing
// remain completely decoupled from concrete runtime adapters.
type PrimitiveExecutor interface {
	Execute(ctx context.Context, primitive string, input map[string]any, authCfg *AuthSpec) (map[string]any, error)
}

// Executor runs validated JourneySpec definitions via a PrimitiveExecutor,
// emitting strict kb.qa-case-run/v3 claims and failure bundles through
// internal/cases.Suite.
type Executor struct {
	Primitives  PrimitiveExecutor
	StepsDir    string
	Steps       map[string]*CompositeStepSpec
	RunConfig   cases.RunConfig
	DefaultAuth map[string]string
	ScenarioIDs []string
}

// ValidationError carries precise source file, line, field, and rule context
// for every spec validation failure.
type ValidationError struct {
	File    string
	Line    int
	Column  int
	Field   string
	Message string
}

func (e *ValidationError) Error() string {
	var loc strings.Builder
	if e.File != "" {
		loc.WriteString(e.File)
	} else {
		loc.WriteString("<spec>")
	}
	if e.Line > 0 {
		fmt.Fprintf(&loc, ":%d", e.Line)
		if e.Column > 0 {
			fmt.Fprintf(&loc, ":%d", e.Column)
		}
	}
	if e.Field != "" {
		fmt.Fprintf(&loc, " (%s)", e.Field)
	}
	return fmt.Sprintf("%s: %s", loc.String(), e.Message)
}

// ValidationSummary summarizes a validated *.journey.yaml or *.step.yaml file
// for CLI output.
type ValidationSummary struct {
	File      string `json:"file"`
	Kind      string `json:"kind"`
	Schema    string `json:"schema"`
	Name      string `json:"name"`
	Scenarios int    `json:"scenarios,omitempty"`
	Steps     int    `json:"steps"`
}
