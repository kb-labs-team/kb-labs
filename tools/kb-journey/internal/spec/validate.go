package spec

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

var (
	caseIDRe   = regexp.MustCompile(`^(S|PC)-\d+(\.\d+)?$`)
	stepIDRe   = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_-]*$`)
	identRe    = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	usesRefRe  = regexp.MustCompile(`^steps/[a-zA-Z0-9][a-zA-Z0-9_-]*$`)
	varRefRe   = regexp.MustCompile(`^vars\.[A-Za-z_][A-Za-z0-9_]*$`)
	inputRefRe = regexp.MustCompile(`^inputs\.[A-Za-z_][A-Za-z0-9_]*$`)
	stepOutRe  = regexp.MustCompile(`^steps\.([a-zA-Z][a-zA-Z0-9_-]*)\.out\.([A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*)$`)
	authRefRe  = regexp.MustCompile(`^auth\.([A-Za-z_][A-Za-z0-9_]*)$`)
	envRefRe   = regexp.MustCompile(`^env\.[A-Za-z_][A-Za-z0-9_]*$`)
)

// forbiddenExprTokens lists disallowed operators/syntax inside ${{ ... }}
// for producing explicit, actionable error messages.
var forbiddenExprTokens = []string{
	"&&", "||", "==", "!=", "$(",
	"<", ">", "+", "?", ":", "|", "!", "(", ")", "[", "]", ";", "`",
}

// nonAuthActionKeys are all action keys excluding `auth`, which doubles as a
// step-level auth context override when paired with another action key.
var nonAuthActionKeys = []string{
	"uses", "cli", "http", "mcp", "pty", "host", "git", "fs", "logs", "playwright",
}

// LoadAndValidateStep reads, strictly parses, and validates a *.step.yaml file.
func LoadAndValidateStep(path string) (*CompositeStepSpec, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, &ValidationError{File: path, Message: fmt.Sprintf("read step file: %v", err)}
	}
	return ParseAndValidateStep(path, raw)
}

// ParseAndValidateStep parses raw YAML bytes for a composite step with
// KnownFields(true), full AST forbidden-key checks, anti-nesting checks,
// typed input checks, and strict ${{ ... }} interpolation validation.
func ParseAndValidateStep(filePath string, raw []byte) (*CompositeStepSpec, error) {
	doc, err := parseASTAndGuard(filePath, raw)
	if err != nil {
		return nil, err
	}
	if doc.Kind != yaml.MappingNode {
		return nil, &ValidationError{File: filePath, Line: doc.Line, Message: "composite step root must be a YAML mapping"}
	}

	var st CompositeStepSpec
	if err := decodeStrict(filePath, raw, &st); err != nil {
		return nil, err
	}
	st.FilePath = filePath

	if st.Schema != CompositeStepSchema {
		return nil, &ValidationError{
			File:    filePath,
			Line:    mappingValueLine(doc, "schema"),
			Field:   "schema",
			Message: fmt.Sprintf("invalid schema %q (expected %q)", st.Schema, CompositeStepSchema),
		}
	}
	if strings.TrimSpace(st.Name) == "" {
		return nil, &ValidationError{
			File:    filePath,
			Field:   "name",
			Message: "composite step name is required",
		}
	}

	// Mark explicit default presence and validate input definitions.
	inputsNode := mappingValue(doc, "inputs")
	inputNames := make([]string, 0, len(st.Inputs))
	for name := range st.Inputs {
		inputNames = append(inputNames, name)
	}
	sort.Strings(inputNames)
	for _, name := range inputNames {
		def := st.Inputs[name]
		if !identRe.MatchString(name) {
			return nil, &ValidationError{
				File:    filePath,
				Field:   "inputs." + name,
				Message: fmt.Sprintf("invalid input identifier %q (must match ^[A-Za-z_][A-Za-z0-9_]*$)", name),
			}
		}
		if !AllowedInputTypes[def.Type] {
			return nil, &ValidationError{
				File:    filePath,
				Field:   "inputs." + name + ".type",
				Message: fmt.Sprintf("invalid input type %q (allowed: string, int, bool, list)", def.Type),
			}
		}
		if inputsNode != nil {
			if defNode := mappingValue(inputsNode, name); defNode != nil {
				if mappingHasKey(defNode, "default") {
					def.HasDefault = true
					st.Inputs[name] = def
				}
			}
		}
		if def.HasDefault {
			if err := validateValueType(def.Default, def.Type); err != nil {
				return nil, &ValidationError{
					File:    filePath,
					Field:   "inputs." + name + ".default",
					Message: err.Error(),
				}
			}
		}
	}

	if len(st.Steps) == 0 {
		return nil, &ValidationError{
			File:    filePath,
			Field:   "steps",
			Message: "composite step must contain at least one primitive step",
		}
	}

	stepsNode := mappingValue(doc, "steps")
	seenIDs := make(map[string]bool)
	for i := range st.Steps {
		var sNode *yaml.Node
		if stepsNode != nil && stepsNode.Kind == yaml.SequenceNode && i < len(stepsNode.Content) {
			sNode = stepsNode.Content[i]
		}
		fieldPrefix := fmt.Sprintf("steps[%d]", i)
		if err := validateStep(filePath, fieldPrefix, &st.Steps[i], sNode, true, seenIDs); err != nil {
			return nil, err
		}
		if st.Steps[i].ID != "" {
			seenIDs[st.Steps[i].ID] = true
		}
	}

	// Validate outputs: each value must be a single exact ${{ steps.<id>.out.<k> }}
	// referencing an existing step ID in this composite step.
	outNames := make([]string, 0, len(st.Outputs))
	for name := range st.Outputs {
		outNames = append(outNames, name)
	}
	sort.Strings(outNames)
	for _, name := range outNames {
		if !identRe.MatchString(name) {
			return nil, &ValidationError{
				File:    filePath,
				Field:   "outputs." + name,
				Message: fmt.Sprintf("invalid output identifier %q (must match ^[A-Za-z_][A-Za-z0-9_]*$)", name),
			}
		}
		out := st.Outputs[name]
		ref, err := ParseExactStepOutputRef(out.Value)
		if err != nil {
			return nil, &ValidationError{
				File:    filePath,
				Field:   "outputs." + name + ".value",
				Message: err.Error(),
			}
		}
		if !seenIDs[ref.StepID] {
			return nil, &ValidationError{
				File:    filePath,
				Field:   "outputs." + name + ".value",
				Message: fmt.Sprintf("output %q references unknown step id %q", name, ref.StepID),
			}
		}
	}

	return &st, nil
}

// LoadAndValidateSpec reads, strictly parses, and validates a *.journey.yaml file,
// resolving and validating all referenced composite steps from stepsDir.
// If stepsDir is empty, ResolveStepsDir is used.
func LoadAndValidateSpec(path, stepsDir string) (*JourneySpec, map[string]*CompositeStepSpec, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, &ValidationError{File: path, Message: fmt.Sprintf("read journey spec: %v", err)}
	}
	if stepsDir == "" {
		stepsDir = ResolveStepsDir(path)
	}
	return ParseAndValidateSpec(path, raw, stepsDir, nil)
}

// ParseAndValidateSpec parses raw YAML bytes for a JourneySpec and validates
// all scenarios, steps, anti-Turing-complete rules, interpolations, and
// referenced composite steps (using preloadedSteps if provided, otherwise
// loading from stepsDir).
func ParseAndValidateSpec(filePath string, raw []byte, stepsDir string, preloadedSteps map[string]*CompositeStepSpec) (*JourneySpec, map[string]*CompositeStepSpec, error) {
	doc, err := parseASTAndGuard(filePath, raw)
	if err != nil {
		return nil, nil, err
	}
	if doc.Kind != yaml.MappingNode {
		return nil, nil, &ValidationError{File: filePath, Line: doc.Line, Message: "journey spec root must be a YAML mapping"}
	}

	var sp JourneySpec
	if err := decodeStrict(filePath, raw, &sp); err != nil {
		return nil, nil, err
	}
	sp.FilePath = filePath

	if sp.Schema != JourneySpecSchema {
		return nil, nil, &ValidationError{
			File:    filePath,
			Line:    mappingValueLine(doc, "schema"),
			Field:   "schema",
			Message: fmt.Sprintf("invalid schema %q (expected %q)", sp.Schema, JourneySpecSchema),
		}
	}
	if strings.TrimSpace(sp.Name) == "" {
		return nil, nil, &ValidationError{
			File:    filePath,
			Field:   "name",
			Message: "journey spec name is required",
		}
	}
	if err := validateCaseIDs(filePath, "cases", sp.Cases); err != nil {
		return nil, nil, err
	}

	// Validate vars keys and forbid inputs.*/steps.* interpolation inside vars.
	if sp.Vars != nil {
		for k, v := range sp.Vars {
			if !identRe.MatchString(k) {
				return nil, nil, &ValidationError{
					File:    filePath,
					Field:   "vars." + k,
					Message: fmt.Sprintf("invalid var identifier %q (must match ^[A-Za-z_][A-Za-z0-9_]*$)", k),
				}
			}
			if err := validateValueInterpolations(filePath, "vars."+k, v, false, nil, false); err != nil {
				return nil, nil, err
			}
		}
	}

	if len(sp.Scenarios) == 0 {
		return nil, nil, &ValidationError{
			File:    filePath,
			Field:   "scenarios",
			Message: "journey spec must declare at least one scenario",
		}
	}

	loadedSteps := make(map[string]*CompositeStepSpec)
	for k, v := range preloadedSteps {
		loadedSteps[k] = v
	}

	scenariosNode := mappingValue(doc, "scenarios")
	seenScenarios := make(map[string]bool)
	for si := range sp.Scenarios {
		sc := &sp.Scenarios[si]
		scField := fmt.Sprintf("scenarios[%d]", si)
		if strings.TrimSpace(sc.ID) == "" {
			return nil, nil, &ValidationError{File: filePath, Field: scField + ".id", Message: "scenario id is required"}
		}
		if !stepIDRe.MatchString(sc.ID) {
			return nil, nil, &ValidationError{File: filePath, Field: scField + ".id", Message: fmt.Sprintf("invalid scenario id %q", sc.ID)}
		}
		if seenScenarios[sc.ID] {
			return nil, nil, &ValidationError{File: filePath, Field: scField + ".id", Message: fmt.Sprintf("duplicate scenario id %q", sc.ID)}
		}
		seenScenarios[sc.ID] = true

		if strings.TrimSpace(sc.Name) == "" {
			return nil, nil, &ValidationError{File: filePath, Field: scField + ".name", Message: "scenario name is required"}
		}
		if len(sc.Cases) == 0 {
			return nil, nil, &ValidationError{
				File:    filePath,
				Field:   scField + ".cases",
				Message: fmt.Sprintf("scenario %q must declare non-empty cases matching ^(S|PC)-\\d+(\\.\\d+)?$", sc.ID),
			}
		}
		if err := validateCaseIDs(filePath, scField+".cases", sc.Cases); err != nil {
			return nil, nil, err
		}
		if len(sc.Steps) == 0 {
			return nil, nil, &ValidationError{
				File:    filePath,
				Field:   scField + ".steps",
				Message: fmt.Sprintf("scenario %q must declare at least one step", sc.ID),
			}
		}

		var scNode, stepsNode *yaml.Node
		if scenariosNode != nil && scenariosNode.Kind == yaml.SequenceNode && si < len(scenariosNode.Content) {
			scNode = scenariosNode.Content[si]
			stepsNode = mappingValue(scNode, "steps")
		}

		seenStepIDs := make(map[string]bool)
		for ti := range sc.Steps {
			st := &sc.Steps[ti]
			var sNode *yaml.Node
			if stepsNode != nil && stepsNode.Kind == yaml.SequenceNode && ti < len(stepsNode.Content) {
				sNode = stepsNode.Content[ti]
			}
			stepField := fmt.Sprintf("%s.steps[%d]", scField, ti)
			if err := validateStep(filePath, stepField, st, sNode, false, seenStepIDs); err != nil {
				return nil, nil, err
			}
			if st.Action() == "uses" {
				comp, err := resolveCompositeStep(filePath, stepField+".uses", st.Uses, stepsDir, loadedSteps)
				if err != nil {
					return nil, nil, err
				}
				if err := ValidateWithInputs(filePath, stepField+".with", comp, st.With, true); err != nil {
					return nil, nil, err
				}
			}
			if st.ID != "" {
				seenStepIDs[st.ID] = true
			}
		}
	}

	return &sp, loadedSteps, nil
}

// ValidatePath validates a single *.journey.yaml or *.step.yaml file, or walks
// a directory recursively validating every *.step.yaml and *.journey.yaml file.
func ValidatePath(targetPath, stepsDir string) ([]ValidationSummary, error) {
	info, err := os.Stat(targetPath)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		sum, err := validateSingleFile(targetPath, stepsDir)
		if err != nil {
			return nil, err
		}
		return []ValidationSummary{sum}, nil
	}

	var stepFiles, journeyFiles []string
	err = filepath.WalkDir(targetPath, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		switch {
		case strings.HasSuffix(p, ".step.yaml"):
			stepFiles = append(stepFiles, p)
		case strings.HasSuffix(p, ".journey.yaml"):
			journeyFiles = append(journeyFiles, p)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Strings(stepFiles)
	sort.Strings(journeyFiles)
	if len(stepFiles) == 0 && len(journeyFiles) == 0 {
		return nil, fmt.Errorf("no *.step.yaml or *.journey.yaml files found in %s", targetPath)
	}

	if stepsDir == "" {
		cand := filepath.Join(targetPath, "steps")
		if fi, err := os.Stat(cand); err == nil && fi.IsDir() {
			stepsDir = cand
		}
	}

	var summaries []ValidationSummary
	for _, p := range stepFiles {
		comp, err := LoadAndValidateStep(p)
		if err != nil {
			return nil, err
		}
		summaries = append(summaries, ValidationSummary{
			File:   p,
			Kind:   "step",
			Schema: comp.Schema,
			Name:   comp.Name,
			Steps:  len(comp.Steps),
		})
	}
	for _, p := range journeyFiles {
		sp, _, err := LoadAndValidateSpec(p, stepsDir)
		if err != nil {
			return nil, err
		}
		stepCount := 0
		for _, sc := range sp.Scenarios {
			stepCount += len(sc.Steps)
		}
		summaries = append(summaries, ValidationSummary{
			File:      p,
			Kind:      "journey",
			Schema:    sp.Schema,
			Name:      sp.Name,
			Scenarios: len(sp.Scenarios),
			Steps:     stepCount,
		})
	}
	return summaries, nil
}

func validateSingleFile(path, stepsDir string) (ValidationSummary, error) {
	switch {
	case strings.HasSuffix(path, ".step.yaml"):
		comp, err := LoadAndValidateStep(path)
		if err != nil {
			return ValidationSummary{}, err
		}
		return ValidationSummary{
			File:   path,
			Kind:   "step",
			Schema: comp.Schema,
			Name:   comp.Name,
			Steps:  len(comp.Steps),
		}, nil
	case strings.HasSuffix(path, ".journey.yaml"):
		sp, _, err := LoadAndValidateSpec(path, stepsDir)
		if err != nil {
			return ValidationSummary{}, err
		}
		stepCount := 0
		for _, sc := range sp.Scenarios {
			stepCount += len(sc.Steps)
		}
		return ValidationSummary{
			File:      path,
			Kind:      "journey",
			Schema:    sp.Schema,
			Name:      sp.Name,
			Scenarios: len(sp.Scenarios),
			Steps:     stepCount,
		}, nil
	default:
		return ValidationSummary{}, fmt.Errorf("unsupported spec filename %q (expected *.journey.yaml or *.step.yaml)", path)
	}
}

// ResolveStepsDir finds the steps directory relative to a journey spec file.
func ResolveStepsDir(specPath string) string {
	dir := filepath.Dir(specPath)
	candidates := []string{
		filepath.Join(dir, "steps"),
		filepath.Join(filepath.Dir(dir), "steps"),
		"steps",
	}
	for _, cand := range candidates {
		if fi, err := os.Stat(cand); err == nil && fi.IsDir() {
			return cand
		}
	}
	return filepath.Join(dir, "steps")
}

// ValidateWithInputs validates a `uses:` call site's `with:` map against the
// target CompositeStepSpec's typed input schema. When allowInterpolation is
// true, string values containing `${{ ... }}` skip static scalar type checks
// and are re-checked at runtime after interpolation.
func ValidateWithInputs(filePath, field string, comp *CompositeStepSpec, with map[string]any, allowInterpolation bool) error {
	for k := range with {
		if _, ok := comp.Inputs[k]; !ok {
			return &ValidationError{
				File:    filePath,
				Field:   field + "." + k,
				Message: fmt.Sprintf("unknown input %q for composite step %q", k, comp.Name),
			}
		}
	}

	inputNames := make([]string, 0, len(comp.Inputs))
	for name := range comp.Inputs {
		inputNames = append(inputNames, name)
	}
	sort.Strings(inputNames)
	for _, name := range inputNames {
		def := comp.Inputs[name]
		val, provided := with[name]
		if !provided {
			if def.Required && !def.HasDefault {
				return &ValidationError{
					File:    filePath,
					Field:   field + "." + name,
					Message: fmt.Sprintf("missing required input %q (type %s) for composite step %q", name, def.Type, comp.Name),
				}
			}
			continue
		}
		if allowInterpolation {
			if s, ok := val.(string); ok && strings.Contains(s, "${{") {
				continue
			}
		}
		if err := validateValueType(val, def.Type); err != nil {
			return &ValidationError{
				File:    filePath,
				Field:   field + "." + name,
				Message: fmt.Sprintf("input %q for composite step %q: %v", name, comp.Name, err),
			}
		}
	}
	return nil
}

func validateValueType(val any, wantType string) error {
	switch wantType {
	case "string":
		if _, ok := val.(string); !ok {
			return fmt.Errorf("expected string, got %T", val)
		}
	case "int":
		switch val.(type) {
		case int, int64, uint64:
			return nil
		default:
			return fmt.Errorf("expected int, got %T", val)
		}
	case "bool":
		if _, ok := val.(bool); !ok {
			return fmt.Errorf("expected bool, got %T", val)
		}
	case "list":
		switch val.(type) {
		case []any, []string:
			return nil
		default:
			return fmt.Errorf("expected list, got %T", val)
		}
	default:
		return fmt.Errorf("unsupported input type %q", wantType)
	}
	return nil
}

func resolveCompositeStep(filePath, field, ref, stepsDir string, cache map[string]*CompositeStepSpec) (*CompositeStepSpec, error) {
	if !usesRefRe.MatchString(ref) {
		return nil, &ValidationError{
			File:    filePath,
			Field:   field,
			Message: fmt.Sprintf("invalid uses reference %q (must match ^steps/[a-zA-Z0-9][a-zA-Z0-9_-]*$)", ref),
		}
	}
	if comp, ok := cache[ref]; ok {
		return comp, nil
	}
	stepName := strings.TrimPrefix(ref, "steps/")
	if stepsDir == "" {
		return nil, &ValidationError{
			File:    filePath,
			Field:   field,
			Message: fmt.Sprintf("cannot resolve %q: no steps directory configured", ref),
		}
	}
	stepPath := filepath.Join(stepsDir, stepName+".step.yaml")
	comp, err := LoadAndValidateStep(stepPath)
	if err != nil {
		return nil, &ValidationError{
			File:    filePath,
			Field:   field,
			Message: fmt.Sprintf("failed to load composite step %q (%s): %v", ref, stepPath, err),
		}
	}
	cache[ref] = comp
	return comp, nil
}

func validateStep(filePath, field string, st *StepSpec, sNode *yaml.Node, inCompositeStep bool, earlierIDs map[string]bool) error {
	if sNode != nil {
		st.line = sNode.Line
		if sNode.Kind != yaml.MappingNode {
			return &ValidationError{
				File:    filePath,
				Line:    sNode.Line,
				Field:   field,
				Message: "step must be a YAML mapping",
			}
		}
	}
	if strings.TrimSpace(st.Name) == "" {
		return &ValidationError{File: filePath, Line: st.line, Field: field + ".name", Message: "step name is required"}
	}
	if st.ID != "" {
		if !stepIDRe.MatchString(st.ID) {
			return &ValidationError{
				File:    filePath,
				Line:    st.line,
				Field:   field + ".id",
				Message: fmt.Sprintf("invalid step id %q (must match ^[a-zA-Z][a-zA-Z0-9_-]*$)", st.ID),
			}
		}
		if earlierIDs[st.ID] {
			return &ValidationError{
				File:    filePath,
				Line:    st.line,
				Field:   field + ".id",
				Message: fmt.Sprintf("duplicate step id %q in same scope", st.ID),
			}
		}
	}
	if err := validateCaseIDs(filePath, field+".cases", st.Cases); err != nil {
		return err
	}

	// Determine present action keys directly from the AST node (catching empty maps
	// or null values accurately as well as scalar/sequence type errors).
	var nonAuthPresent []string
	var authPresent bool
	var withPresent bool
	if sNode != nil {
		for _, k := range nonAuthActionKeys {
			if mappingHasKey(sNode, k) {
				nonAuthPresent = append(nonAuthPresent, k)
			}
		}
		authPresent = mappingHasKey(sNode, "auth")
		withPresent = mappingHasKey(sNode, "with")
	} else {
		if st.Uses != "" {
			nonAuthPresent = append(nonAuthPresent, "uses")
		}
		if st.CLI != nil {
			nonAuthPresent = append(nonAuthPresent, "cli")
		}
		if st.HTTP != nil {
			nonAuthPresent = append(nonAuthPresent, "http")
		}
		if st.MCP != nil {
			nonAuthPresent = append(nonAuthPresent, "mcp")
		}
		if st.PTY != nil {
			nonAuthPresent = append(nonAuthPresent, "pty")
		}
		if st.Host != nil {
			nonAuthPresent = append(nonAuthPresent, "host")
		}
		if st.Git != nil {
			nonAuthPresent = append(nonAuthPresent, "git")
		}
		if st.FS != nil {
			nonAuthPresent = append(nonAuthPresent, "fs")
		}
		if st.Logs != nil {
			nonAuthPresent = append(nonAuthPresent, "logs")
		}
		if st.Playwright != nil {
			nonAuthPresent = append(nonAuthPresent, "playwright")
		}
		authPresent = st.Auth != nil
		withPresent = st.With != nil
	}
	st.hasWith = withPresent

	if len(nonAuthPresent) > 1 {
		return &ValidationError{
			File:    filePath,
			Line:    st.line,
			Field:   field,
			Message: fmt.Sprintf("step must declare exactly one action key, got %v", nonAuthPresent),
		}
	}

	if len(nonAuthPresent) == 1 {
		st.action = nonAuthPresent[0]
		if authPresent {
			cfg, err := parseAuthOverride(filePath, field+".auth", st.Auth)
			if err != nil {
				return err
			}
			st.authConfig = cfg
		}
	} else if authPresent {
		st.action = "auth"
	} else {
		return &ValidationError{
			File:    filePath,
			Line:    st.line,
			Field:   field,
			Message: "step must declare exactly one action key (uses or one of cli, http, mcp, pty, auth, host, git, fs, logs, playwright)",
		}
	}

	// Enforce max uses nesting depth = 1: composite steps may NEVER contain uses:.
	if inCompositeStep && st.action == "uses" {
		return &ValidationError{
			File:    filePath,
			Line:    mappingValueLine(sNode, "uses"),
			Field:   field + ".uses",
			Message: fmt.Sprintf("nested `uses:` is forbidden inside composite step files (max nesting depth is %d)", MaxUsesDepth),
		}
	}

	if withPresent && st.action != "uses" {
		return &ValidationError{
			File:    filePath,
			Line:    mappingValueLine(sNode, "with"),
			Field:   field + ".with",
			Message: fmt.Sprintf("`with:` is only allowed when the step uses `uses:` (found action %q)", st.action),
		}
	}

	// Validate action YAML node kind.
	if sNode != nil {
		actNode := mappingValue(sNode, st.action)
		if st.action == "uses" {
			if actNode == nil || actNode.Kind != yaml.ScalarNode || actNode.Tag != "!!str" {
				return &ValidationError{
					File:    filePath,
					Line:    st.line,
					Field:   field + ".uses",
					Message: "`uses` must be a string matching steps/<name>",
				}
			}
		} else {
			if actNode == nil || actNode.Kind != yaml.MappingNode {
				return &ValidationError{
					File:    filePath,
					Line:    st.line,
					Field:   field + "." + st.action,
					Message: fmt.Sprintf("primitive %q must be a YAML mapping of named arguments", st.action),
				}
			}
		}
		if withPresent {
			wNode := mappingValue(sNode, "with")
			if wNode == nil || wNode.Kind != yaml.MappingNode {
				return &ValidationError{
					File:    filePath,
					Line:    st.line,
					Field:   field + ".with",
					Message: "`with` must be a YAML mapping",
				}
			}
		}
	}

	if st.action == "uses" {
		if !usesRefRe.MatchString(st.Uses) {
			return &ValidationError{
				File:    filePath,
				Line:    st.line,
				Field:   field + ".uses",
				Message: fmt.Sprintf("invalid uses reference %q (must match ^steps/[a-zA-Z0-9][a-zA-Z0-9_-]*$)", st.Uses),
			}
		}
		if err := validateValueInterpolations(filePath, field+".with", st.With, inCompositeStep, earlierIDs, true); err != nil {
			return err
		}
	} else {
		actionInput := st.ActionInput()
		if st.action == "cli" {
			if err := validateCLIAction(filePath, field+".cli", actionInput, false); err != nil {
				return err
			}
		} else if st.action == "pty" {
			if err := validatePTYAction(filePath, field+".pty", actionInput, false); err != nil {
				return err
			}
		} else if st.action == "http" {
			if rawFR, ok := actionInput["followRedirects"]; ok {
				if _, isBool := rawFR.(bool); !isBool {
					return &ValidationError{
						File:    filePath,
						Line:    st.line,
						Field:   field + ".http.followRedirects",
						Message: "http.followRedirects must be a boolean",
					}
				}
			}
		}
		if err := validateValueInterpolations(filePath, field+"."+st.action, actionInput, inCompositeStep, earlierIDs, true); err != nil {
			return err
		}
	}

	if st.Expect != nil {
		for i, s := range st.Expect.Contains {
			if err := validateStringInterpolations(filePath, fmt.Sprintf("%s.expect.contains[%d]", field, i), s, inCompositeStep, earlierIDs, true); err != nil {
				return err
			}
		}
		for i, s := range st.Expect.NotContains {
			if err := validateStringInterpolations(filePath, fmt.Sprintf("%s.expect.notContains[%d]", field, i), s, inCompositeStep, earlierIDs, true); err != nil {
				return err
			}
		}
		if err := validateValueInterpolations(filePath, field+".expect.equals", st.Expect.Equals, inCompositeStep, earlierIDs, true); err != nil {
			return err
		}
		if err := validateValueInterpolations(filePath, field+".expect.jsonPath", st.Expect.JSONPath, inCompositeStep, earlierIDs, true); err != nil {
			return err
		}
	}

	return nil
}

func parseAuthOverride(filePath, field string, raw map[string]any) (*AuthSpec, error) {
	cfg := &AuthSpec{}
	for k, v := range raw {
		switch k {
		case "role":
			s, ok := v.(string)
			if !ok {
				return nil, &ValidationError{File: filePath, Field: field + ".role", Message: "auth.role must be a string"}
			}
			cfg.Role = s
		case "mode":
			s, ok := v.(string)
			if !ok {
				return nil, &ValidationError{File: filePath, Field: field + ".mode", Message: "auth.mode must be a string"}
			}
			cfg.Mode = s
		default:
			return nil, &ValidationError{
				File:    filePath,
				Field:   field + "." + k,
				Message: fmt.Sprintf("unknown field %q in step auth override (allowed: role, mode)", k),
			}
		}
	}
	return cfg, nil
}

// validateCLIAction enforces direct argv execution and rejects raw shell binaries.
func validateCLIAction(filePath, field string, input map[string]any, resolved bool) error {
	if rawCmd, hasCmd := input["command"]; hasCmd {
		cmdStr, ok := rawCmd.(string)
		if !ok {
			return &ValidationError{File: filePath, Field: field + ".command", Message: "cli.command must be a string"}
		}
		if strings.TrimSpace(cmdStr) == "" {
			return &ValidationError{File: filePath, Field: field + ".command", Message: "cli.command must be non-empty"}
		}
		if resolved || !strings.Contains(cmdStr, "${{") {
			if err := checkNoShellBinary(filePath, field+".command", cmdStr); err != nil {
				return err
			}
		}
	}
	if rawArgs, hasArgs := input["args"]; hasArgs {
		if _, err := toArgvStrings(filePath, field+".args", rawArgs); err != nil {
			return err
		}
	}
	if rawArgv, hasArgv := input["argv"]; hasArgv {
		argv, err := toArgvStrings(filePath, field+".argv", rawArgv)
		if err != nil {
			return err
		}
		if len(argv) == 0 {
			return &ValidationError{File: filePath, Field: field + ".argv", Message: "cli.argv must be a non-empty list of strings"}
		}
		if resolved || !strings.Contains(argv[0], "${{") {
			if err := checkNoShellBinary(filePath, field+".argv[0]", argv[0]); err != nil {
				return err
			}
		}
	}
	return nil
}

func toArgvStrings(filePath, field string, raw any) ([]string, error) {
	switch v := raw.(type) {
	case []string:
		return v, nil
	case []any:
		out := make([]string, len(v))
		for i, item := range v {
			s, ok := item.(string)
			if !ok {
				return nil, &ValidationError{
					File:    filePath,
					Field:   fmt.Sprintf("%s[%d]", field, i),
					Message: fmt.Sprintf("cli argv element must be a string, got %T", item),
				}
			}
			out[i] = s
		}
		return out, nil
	default:
		return nil, &ValidationError{
			File:    filePath,
			Field:   field,
			Message: fmt.Sprintf("cli args/argv must be a list of strings, got %T", raw),
		}
	}
}

var allowedPTYKeys = map[string]bool{
	"Enter":  true,
	"Escape": true,
	"Up":     true,
	"Down":   true,
	"Space":  true,
	"Tab":    true,
	"CtrlC":  true,
}

func ptyActionAllowedFields(action string) map[string]bool {
	switch action {
	case "start":
		return map[string]bool{"sessionId": true, "action": true, "command": true, "args": true, "dir": true, "rows": true, "cols": true}
	case "wait-for":
		return map[string]bool{"sessionId": true, "action": true, "pattern": true, "timeoutMs": true}
	case "expect":
		return map[string]bool{"sessionId": true, "action": true, "pattern": true, "regex": true, "timeoutMs": true}
	case "send", "send-line":
		return map[string]bool{"sessionId": true, "action": true, "text": true}
	case "type-secret":
		return map[string]bool{"sessionId": true, "action": true, "secretEnv": true, "timeoutMs": true}
	case "press":
		return map[string]bool{"sessionId": true, "action": true, "key": true}
	case "wait":
		return map[string]bool{"sessionId": true, "action": true, "timeoutMs": true}
	case "close", "transcript", "assert-no-secret":
		return map[string]bool{"sessionId": true, "action": true}
	default:
		return nil
	}
}

// validatePTYAction enforces action-specific fields, closed press key enum,
// env-var-only secret typing, and direct argv anti-shell rules both before and
// after interpolation.
func validatePTYAction(filePath, field string, input map[string]any, resolved bool) error {
	rawAction, ok := input["action"]
	if !ok {
		return &ValidationError{File: filePath, Field: field + ".action", Message: "pty.action is required"}
	}
	actionStr, ok := rawAction.(string)
	if !ok || strings.TrimSpace(actionStr) == "" {
		return &ValidationError{File: filePath, Field: field + ".action", Message: "pty.action must be a non-empty string"}
	}
	action := strings.ToLower(strings.TrimSpace(actionStr))
	if !resolved && strings.Contains(action, "${{") {
		return nil
	}
	allowed := ptyActionAllowedFields(action)
	if allowed == nil {
		return &ValidationError{
			File:    filePath,
			Field:   field + ".action",
			Message: fmt.Sprintf("unsupported pty action %q (allowed: start, wait-for, expect, send, send-line, type-secret, press, wait, close, transcript, assert-no-secret)", actionStr),
		}
	}
	for k := range input {
		if !allowed[k] {
			return &ValidationError{
				File:    filePath,
				Field:   field + "." + k,
				Message: fmt.Sprintf("field %q is not allowed for pty action %q", k, action),
			}
		}
	}
	if rawTimeout, has := input["timeoutMs"]; has {
		if !isPositiveInt(rawTimeout) && (resolved || !containsInterp(rawTimeout)) {
			return &ValidationError{File: filePath, Field: field + ".timeoutMs", Message: "pty.timeoutMs must be a positive integer"}
		}
	}
	switch action {
	case "start":
		rawCmd, hasCmd := input["command"]
		if !hasCmd {
			return &ValidationError{File: filePath, Field: field + ".command", Message: "pty start requires command"}
		}
		cmdStr, ok := rawCmd.(string)
		if !ok || strings.TrimSpace(cmdStr) == "" {
			return &ValidationError{File: filePath, Field: field + ".command", Message: "pty.command must be a non-empty string"}
		}
		if resolved || !strings.Contains(cmdStr, "${{") {
			if err := checkNoShellBinary(filePath, field+".command", cmdStr); err != nil {
				return err
			}
		}
		if rawArgs, hasArgs := input["args"]; hasArgs {
			if _, err := toArgvStrings(filePath, field+".args", rawArgs); err != nil {
				return err
			}
		}
		for _, dim := range []string{"rows", "cols"} {
			if rawDim, has := input[dim]; has {
				if !isPositiveInt(rawDim) && (resolved || !containsInterp(rawDim)) {
					return &ValidationError{File: filePath, Field: field + "." + dim, Message: fmt.Sprintf("pty.%s must be a positive integer", dim)}
				}
			}
		}
	case "wait-for", "expect":
		rawPattern, has := input["pattern"]
		if !has {
			return &ValidationError{File: filePath, Field: field + ".pattern", Message: fmt.Sprintf("pty %s requires pattern", action)}
		}
		pat, ok := rawPattern.(string)
		if !ok || pat == "" {
			return &ValidationError{File: filePath, Field: field + ".pattern", Message: "pty.pattern must be a non-empty string"}
		}
	case "send", "send-line":
		rawText, has := input["text"]
		if !has {
			return &ValidationError{File: filePath, Field: field + ".text", Message: fmt.Sprintf("pty %s requires text", action)}
		}
		if _, ok := rawText.(string); !ok {
			return &ValidationError{File: filePath, Field: field + ".text", Message: "pty.text must be a string"}
		}
	case "type-secret":
		rawEnv, has := input["secretEnv"]
		if !has {
			return &ValidationError{File: filePath, Field: field + ".secretEnv", Message: "pty type-secret requires secretEnv (environment variable name only)"}
		}
		envName, ok := rawEnv.(string)
		if !ok || strings.TrimSpace(envName) == "" {
			return &ValidationError{File: filePath, Field: field + ".secretEnv", Message: "pty.secretEnv must be a non-empty environment variable name"}
		}
		if resolved || !strings.Contains(envName, "${{") {
			if !identRe.MatchString(envName) {
				return &ValidationError{File: filePath, Field: field + ".secretEnv", Message: fmt.Sprintf("invalid secretEnv %q (must match ^[A-Za-z_][A-Za-z0-9_]*$)", envName)}
			}
		}
	case "press":
		rawKey, has := input["key"]
		if !has {
			return &ValidationError{File: filePath, Field: field + ".key", Message: "pty press requires key"}
		}
		keyStr, ok := rawKey.(string)
		if !ok || strings.TrimSpace(keyStr) == "" {
			return &ValidationError{File: filePath, Field: field + ".key", Message: "pty.key must be a non-empty string"}
		}
		if resolved || !strings.Contains(keyStr, "${{") {
			if !allowedPTYKeys[keyStr] {
				return &ValidationError{
					File:    filePath,
					Field:   field + ".key",
					Message: fmt.Sprintf("unsupported pty key %q (allowed: Enter, Escape, Up, Down, Space, Tab, CtrlC)", keyStr),
				}
			}
		}
	}
	return nil
}

func isPositiveInt(v any) bool {
	switch n := v.(type) {
	case int:
		return n > 0
	case int64:
		return n > 0
	case uint64:
		return n > 0
	case float64:
		return n > 0 && n == float64(int64(n))
	default:
		return false
	}
}

func containsInterp(v any) bool {
	s, ok := v.(string)
	return ok && strings.Contains(s, "${{")
}

func checkNoShellBinary(filePath, field, command string) error {
	tokens := strings.Fields(command)
	if len(tokens) == 0 {
		return nil
	}
	base := strings.ToLower(filepath.Base(tokens[0]))
	base = strings.TrimSuffix(base, ".exe")
	if ForbiddenShellBinaries[base] {
		kind := "cli"
		if field == "pty.command" || strings.Contains(field, ".pty.") {
			kind = "pty"
		}
		return &ValidationError{
			File:    filePath,
			Field:   field,
			Message: fmt.Sprintf("raw shell invocation %q is forbidden in %s steps; invoke the target binary directly as an argv array", tokens[0], kind),
		}
	}
	return nil
}

func validateCaseIDs(filePath, field string, ids []string) error {
	for i, id := range ids {
		if !caseIDRe.MatchString(id) {
			return &ValidationError{
				File:    filePath,
				Field:   fmt.Sprintf("%s[%d]", field, i),
				Message: fmt.Sprintf("invalid case id %q (must match ^(S|PC)-\\d+(\\.\\d+)?$)", id),
			}
		}
	}
	return nil
}

// StepOutputRef represents a parsed ${{ steps.<step-id>.out.<key> }} expression.
type StepOutputRef struct {
	StepID string
	Key    string
}

// ParseExactStepOutputRef validates that raw is strictly a single
// ${{ steps.<step-id>.out.<key> }} interpolation with no surrounding text or operators.
func ParseExactStepOutputRef(raw string) (StepOutputRef, error) {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "${{") || !strings.HasSuffix(trimmed, "}}") {
		return StepOutputRef{}, fmt.Errorf("must be a single ${{ steps.<id>.out.<key> }} expression, got %q", raw)
	}
	inner := strings.TrimSpace(trimmed[3 : len(trimmed)-2])
	if strings.Contains(inner, "${{") || strings.Contains(inner, "}}") {
		return StepOutputRef{}, fmt.Errorf("nested or multiple interpolation expressions are forbidden in %q", raw)
	}
	if err := checkForbiddenExprTokens(inner); err != nil {
		return StepOutputRef{}, err
	}
	m := stepOutRe.FindStringSubmatch(inner)
	if m == nil {
		return StepOutputRef{}, fmt.Errorf("invalid output expression %q (expected ${{ steps.<step-id>.out.<key> }})", raw)
	}
	return StepOutputRef{StepID: m[1], Key: m[2]}, nil
}

func validateValueInterpolations(filePath, field string, v any, allowInputs bool, earlierStepIDs map[string]bool, allowSteps bool) error {
	switch val := v.(type) {
	case string:
		return validateStringInterpolations(filePath, field, val, allowInputs, earlierStepIDs, allowSteps)
	case map[string]any:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if err := validateValueInterpolations(filePath, field+"."+k, val[k], allowInputs, earlierStepIDs, allowSteps); err != nil {
				return err
			}
		}
	case []any:
		for i, item := range val {
			if err := validateValueInterpolations(filePath, fmt.Sprintf("%s[%d]", field, i), item, allowInputs, earlierStepIDs, allowSteps); err != nil {
				return err
			}
		}
	case []string:
		for i, item := range val {
			if err := validateStringInterpolations(filePath, fmt.Sprintf("%s[%d]", field, i), item, allowInputs, earlierStepIDs, allowSteps); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateStringInterpolations(filePath, field, s string, allowInputs bool, earlierStepIDs map[string]bool, allowSteps bool) error {
	rest := s
	for {
		start := strings.Index(rest, "${{")
		if start < 0 {
			break
		}
		afterStart := rest[start+3:]
		end := strings.Index(afterStart, "}}")
		if end < 0 {
			return &ValidationError{
				File:    filePath,
				Field:   field,
				Message: fmt.Sprintf("unclosed interpolation expression in %q", s),
			}
		}
		inner := strings.TrimSpace(afterStart[:end])
		if strings.Contains(inner, "${{") {
			return &ValidationError{
				File:    filePath,
				Field:   field,
				Message: fmt.Sprintf("nested interpolation expression is forbidden in %q", s),
			}
		}
		if err := validateInterpolationExpr(inner, allowInputs, earlierStepIDs, allowSteps); err != nil {
			return &ValidationError{
				File:    filePath,
				Field:   field,
				Message: err.Error(),
			}
		}
		rest = afterStart[end+2:]
	}
	return nil
}

func validateInterpolationExpr(expr string, allowInputs bool, earlierStepIDs map[string]bool, allowSteps bool) error {
	if expr == "" {
		return errors.New("empty ${{ }} interpolation expression")
	}
	if err := checkForbiddenExprTokens(expr); err != nil {
		return err
	}
	if varRefRe.MatchString(expr) {
		return nil
	}
	if inputRefRe.MatchString(expr) {
		if !allowInputs {
			return fmt.Errorf("interpolation %q is only allowed inside composite *.step.yaml files", "${{ "+expr+" }}")
		}
		return nil
	}
	if m := stepOutRe.FindStringSubmatch(expr); m != nil {
		if !allowSteps {
			return fmt.Errorf("step output interpolation %q is not allowed in this context", "${{ "+expr+" }}")
		}
		refID := m[1]
		if !earlierStepIDs[refID] {
			return fmt.Errorf("interpolation %q references step id %q which is not an earlier step in the same scope", "${{ "+expr+" }}", refID)
		}
		return nil
	}
	if m := authRefRe.FindStringSubmatch(expr); m != nil {
		if !AllowedAuthFields[m[1]] {
			return fmt.Errorf("unknown auth field %q in %q (allowed: role, mode, token, cookie, email, tenantId, origin, storageStatePath)", m[1], "${{ "+expr+" }}")
		}
		return nil
	}
	if envRefRe.MatchString(expr) {
		return nil
	}
	if strings.ContainsRune(expr, '-') {
		return fmt.Errorf("forbidden '-' operator in interpolation %q (hyphens are only allowed inside kebab-case step IDs)", "${{ "+expr+" }}")
	}
	return fmt.Errorf("unsupported interpolation expression %q (allowed: vars.<id>, inputs.<id>, steps.<step-id>.out.<key>, auth.<field>, env.<VAR>)", "${{ "+expr+" }}")
}

func checkForbiddenExprTokens(expr string) error {
	for _, tok := range forbiddenExprTokens {
		if strings.Contains(expr, tok) {
			return fmt.Errorf("forbidden operator/token %q in interpolation %q (expressions, functions, and operators are disallowed)", tok, "${{ "+expr+" }}")
		}
	}
	return nil
}

// parseASTAndGuard parses YAML into a yaml.Node tree, rejects multiple YAML
// documents, rejects anchors/aliases/merge keys, rejects duplicate mapping keys,
// and rejects forbidden logic/shell keys at ANY nesting depth.
func parseASTAndGuard(filePath string, raw []byte) (*yaml.Node, error) {
	dec := yaml.NewDecoder(bytes.NewReader(raw))
	var root yaml.Node
	if err := dec.Decode(&root); err != nil {
		return nil, &ValidationError{File: filePath, Message: fmt.Sprintf("parse YAML: %v", err)}
	}
	var extra yaml.Node
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, &ValidationError{File: filePath, Message: "multiple YAML documents in a single spec file are forbidden"}
	}
	if root.Kind != yaml.DocumentNode || len(root.Content) == 0 {
		return nil, &ValidationError{File: filePath, Message: "empty YAML document"}
	}
	doc := root.Content[0]
	if err := walkASTGuard(filePath, doc, "$"); err != nil {
		return nil, err
	}
	return doc, nil
}

func walkASTGuard(filePath string, node *yaml.Node, path string) error {
	if node == nil {
		return nil
	}
	if node.Kind == yaml.AliasNode {
		return &ValidationError{
			File:    filePath,
			Line:    node.Line,
			Column:  node.Column,
			Field:   path,
			Message: "YAML aliases are forbidden in declarative Journey specs",
		}
	}
	if node.Anchor != "" {
		return &ValidationError{
			File:    filePath,
			Line:    node.Line,
			Column:  node.Column,
			Field:   path,
			Message: fmt.Sprintf("YAML anchor %q is forbidden in declarative Journey specs", node.Anchor),
		}
	}

	switch node.Kind {
	case yaml.MappingNode:
		seen := make(map[string]int, len(node.Content)/2)
		for i := 0; i+1 < len(node.Content); i += 2 {
			kNode := node.Content[i]
			vNode := node.Content[i+1]
			if kNode.Kind != yaml.ScalarNode {
				return &ValidationError{
					File:    filePath,
					Line:    kNode.Line,
					Column:  kNode.Column,
					Field:   path,
					Message: "non-scalar YAML mapping keys are forbidden",
				}
			}
			key := kNode.Value
			if key == "<<" {
				return &ValidationError{
					File:    filePath,
					Line:    kNode.Line,
					Column:  kNode.Column,
					Field:   path,
					Message: "YAML merge key `<<` is forbidden in declarative Journey specs",
				}
			}
			if prevLine, dup := seen[key]; dup {
				return &ValidationError{
					File:    filePath,
					Line:    kNode.Line,
					Column:  kNode.Column,
					Field:   path + "." + key,
					Message: fmt.Sprintf("duplicate YAML key %q (first defined on line %d)", key, prevLine),
				}
			}
			seen[key] = kNode.Line

			// Hard anti-Turing-complete guardrail: reject forbidden logic/shell keys
			// at ANY nesting depth (cases plural is explicitly allowed).
			lower := strings.ToLower(key)
			if ForbiddenKeys[lower] {
				return &ValidationError{
					File:    filePath,
					Line:    kNode.Line,
					Column:  kNode.Column,
					Field:   path + "." + key,
					Message: fmt.Sprintf("forbidden key %q is not allowed in declarative Journey specs (escalate complex logic/shells to Go suites)", key),
				}
			}
			if err := walkASTGuard(filePath, vNode, path+"."+key); err != nil {
				return err
			}
		}
	case yaml.SequenceNode:
		for i, item := range node.Content {
			if err := walkASTGuard(filePath, item, fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
	}
	return nil
}

// decodeStrict decodes raw YAML bytes with KnownFields(true) so ANY unknown
// field fails immediately with file/line/field context.
func decodeStrict(filePath string, raw []byte, out any) error {
	dec := yaml.NewDecoder(bytes.NewReader(raw))
	dec.KnownFields(true)
	if err := dec.Decode(out); err != nil {
		return &ValidationError{
			File:    filePath,
			Message: err.Error(),
		}
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return &ValidationError{
			File:    filePath,
			Message: "multiple YAML documents in a single spec file are forbidden",
		}
	}
	return nil
}

func mappingValue(node *yaml.Node, key string) *yaml.Node {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Kind == yaml.ScalarNode && node.Content[i].Value == key {
			return node.Content[i+1]
		}
	}
	return nil
}

func mappingHasKey(node *yaml.Node, key string) bool {
	if node == nil || node.Kind != yaml.MappingNode {
		return false
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Kind == yaml.ScalarNode && node.Content[i].Value == key {
			return true
		}
	}
	return false
}

func mappingValueLine(node *yaml.Node, key string) int {
	if node == nil || node.Kind != yaml.MappingNode {
		return 0
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Kind == yaml.ScalarNode && node.Content[i].Value == key {
			return node.Content[i].Line
		}
	}
	return 0
}
