package spec

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

// RunSpec executes a validated JourneySpec via e.Primitives, producing strict
// kb.qa-case-run/v3 claims and failure diagnostic bundles via internal/cases.Suite.
func (e *Executor) RunSpec(ctx context.Context, sp *JourneySpec, vars map[string]any) (*cases.RunResult, error) {
	if sp == nil {
		return nil, errors.New("journey spec is nil")
	}
	if e == nil || e.Primitives == nil {
		return nil, errors.New("spec executor requires a non-nil PrimitiveExecutor")
	}
	if ctx == nil {
		ctx = context.Background()
	}

	stepsDir := e.StepsDir
	if stepsDir == "" && sp.FilePath != "" {
		stepsDir = ResolveStepsDir(sp.FilePath)
	}

	// Build env lookup map (OS environment overlaid with RunConfig.Env).
	envMap := buildEnvMap(e.RunConfig.Env)

	// Merge static spec vars with runtime vars (runtime overrides spec defaults).
	// Sort keys so interpolation errors are reported deterministically.
	mergedVars := make(map[string]any, len(sp.Vars)+len(vars))
	varCtx := &interpContext{
		env: envMap,
	}
	varKeys := make([]string, 0, len(sp.Vars))
	for k := range sp.Vars {
		varKeys = append(varKeys, k)
	}
	sort.Strings(varKeys)
	for _, k := range varKeys {
		rv, err := resolveValue(sp.Vars[k], varCtx, false)
		if err != nil {
			return nil, fmt.Errorf("resolve vars.%s: %w", k, err)
		}
		mergedVars[k] = rv
	}
	for k, v := range vars {
		mergedVars[k] = v
	}

	scenariosToRun, err := SelectScenarios(sp.Scenarios, e.ScenarioIDs)
	if err != nil {
		return nil, err
	}

	// Pre-resolve and cache any composite steps referenced by the selected scenarios.
	loadedSteps := make(map[string]*CompositeStepSpec, len(e.Steps))
	for k, v := range e.Steps {
		loadedSteps[k] = v
	}
	for si := range scenariosToRun {
		sc := &scenariosToRun[si]
		for ti := range sc.Steps {
			st := &sc.Steps[ti]
			if st.Action() == "uses" {
				comp, err := resolveCompositeStep(sp.FilePath, fmt.Sprintf("scenarios[%d].steps[%d].uses", si, ti), st.Uses, stepsDir, loadedSteps)
				if err != nil {
					return nil, err
				}
				if err := ValidateWithInputs(sp.FilePath, fmt.Sprintf("scenarios[%d].steps[%d].with", si, ti), comp, st.With, true); err != nil {
					return nil, err
				}
			}
		}
	}

	suite := cases.NewSuite(sp.Name)
	for si := range scenariosToRun {
		sc := scenariosToRun[si]
		capName := scenarioCapability(sc)
		suite.Flow(sc.ID+": "+sc.Name, sc.Cases).
			Capability(capName).
			Run(func(stepCtx *cases.Context) error {
				return e.runScenario(stepCtx, sp.FilePath, sc, mergedVars, envMap, loadedSteps)
			})
	}

	runCfg := e.RunConfig
	if runCfg.Mode == "" {
		runCfg.Mode = "local"
	}
	return suite.Run(ctx, runCfg)
}

// SelectScenarios filters scenarios by requested IDs without mutating the input
// slice. Requested IDs are trimmed, empty entries are ignored, and duplicates
// are removed. When no non-empty IDs are requested, scenarios is returned
// unchanged. Returned matches preserve spec order. If any requested ID is not
// found, an error listing missing and available scenario IDs is returned.
func SelectScenarios(scenarios []ScenarioSpec, requested []string) ([]ScenarioSpec, error) {
	if len(requested) == 0 {
		return scenarios, nil
	}
	want := make(map[string]bool, len(requested))
	orderedReq := make([]string, 0, len(requested))
	for _, raw := range requested {
		id := strings.TrimSpace(raw)
		if id == "" || want[id] {
			continue
		}
		want[id] = true
		orderedReq = append(orderedReq, id)
	}
	if len(orderedReq) == 0 {
		return scenarios, nil
	}

	available := make(map[string]bool, len(scenarios))
	availableIDs := make([]string, 0, len(scenarios))
	for _, sc := range scenarios {
		if !available[sc.ID] {
			available[sc.ID] = true
			availableIDs = append(availableIDs, sc.ID)
		}
	}

	var missing []string
	for _, id := range orderedReq {
		if !available[id] {
			missing = append(missing, id)
		}
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("unknown scenario ID(s): %s (available: %s)",
			strings.Join(missing, ", "), strings.Join(availableIDs, ", "))
	}

	selected := make([]ScenarioSpec, 0, len(orderedReq))
	for _, sc := range scenarios {
		if want[sc.ID] {
			selected = append(selected, sc)
		}
	}
	return selected, nil
}

func (e *Executor) runScenario(
	stepCtx *cases.Context,
	specPath string,
	sc ScenarioSpec,
	vars map[string]any,
	envMap map[string]string,
	loadedSteps map[string]*CompositeStepSpec,
) error {
	authState := make(map[string]string, len(e.DefaultAuth)+2)
	for k, v := range e.DefaultAuth {
		if AllowedAuthFields[k] {
			authState[k] = v
		}
	}
	if sc.Auth != nil {
		if sc.Auth.Role != "" {
			authState["role"] = sc.Auth.Role
		}
		if sc.Auth.Mode != "" {
			authState["mode"] = sc.Auth.Mode
		}
	}

	scenarioOutputs := make(map[string]map[string]any)
	var dynamicSecrets []string
	scInterp := &interpContext{
		vars:  vars,
		steps: scenarioOutputs,
		auth:  authState,
		env:   envMap,
	}

	for ti := range sc.Steps {
		st := &sc.Steps[ti]
		effAuth := effectiveAuth(sc.Auth, st.AuthOverride())
		applyAuthSpecToState(authState, effAuth)

		var (
			stepOut map[string]any
			err     error
		)
		if st.Action() == "uses" {
			comp := loadedSteps[st.Uses]
			if comp == nil {
				return fmt.Errorf("scenario %s step %q: composite step %q not loaded", sc.ID, st.Name, st.Uses)
			}
			stepOut, err = e.runCompositeStep(stepCtx, specPath, st, comp, scInterp, effAuth, authState, vars, envMap, &dynamicSecrets)
			if err != nil {
				return fmt.Errorf("scenario %s step %q (%s): %w", sc.ID, st.Name, st.Uses, err)
			}
		} else {
			expectedCases := resolveScenarioPlaywrightCases(sc, ti, loadedSteps)
			stepOut, err = e.runPrimitiveStep(stepCtx, specPath, st, scInterp, effAuth, authState, envMap, &dynamicSecrets, expectedCases)
			if err != nil {
				return fmt.Errorf("scenario %s step %q (%s): %w", sc.ID, st.Name, st.Action(), err)
			}
		}

		// Evaluate outer step expect assertions.
		if st.Expect != nil {
			resolvedExp, rErr := resolveExpect(st.Expect, scInterp, false)
			if rErr != nil {
				return fmt.Errorf("scenario %s step %q expect: %w", sc.ID, st.Name, rErr)
			}
			secrets := collectExtraSecrets(e.RunConfig.ExtraSecrets, authState, dynamicSecrets...)
			if err := evaluateStepExpect(st.Action(), resolvedExp, stepOut, envMap, secrets...); err != nil {
				return fmt.Errorf("scenario %s step %q: %w", sc.ID, st.Name, err)
			}
		}

		if st.ID != "" {
			scenarioOutputs[st.ID] = stepOut
		}
	}
	return nil
}

func (e *Executor) runCompositeStep(
	stepCtx *cases.Context,
	specPath string,
	callStep *StepSpec,
	comp *CompositeStepSpec,
	parentInterp *interpContext,
	parentAuth *AuthSpec,
	authState map[string]string,
	vars map[string]any,
	envMap map[string]string,
	dynamicSecrets *[]string,
) (map[string]any, error) {
	// Resolve call site `with:` values against parent scenario context.
	resolvedWith := make(map[string]any, len(callStep.With))
	for k, v := range callStep.With {
		rv, err := resolveValue(v, parentInterp, false)
		if err != nil {
			return nil, fmt.Errorf("resolve with.%s: %w", k, err)
		}
		resolvedWith[k] = rv
	}

	// Strictly type-check resolved inputs now that interpolations are evaluated.
	if err := ValidateWithInputs(specPath, "with", comp, resolvedWith, false); err != nil {
		return nil, err
	}

	// Apply defaults for omitted optional inputs.
	resolvedInputs := make(map[string]any, len(comp.Inputs))
	for name, def := range comp.Inputs {
		if val, ok := resolvedWith[name]; ok {
			resolvedInputs[name] = val
		} else if def.HasDefault {
			resolvedInputs[name] = def.Default
		}
	}

	innerOutputs := make(map[string]map[string]any)
	innerInterp := &interpContext{
		vars:   vars,
		inputs: resolvedInputs,
		steps:  innerOutputs,
		auth:   authState,
		env:    envMap,
	}

	for i := range comp.Steps {
		inner := &comp.Steps[i]
		effAuth := effectiveAuth(parentAuth, inner.AuthOverride())
		applyAuthSpecToState(authState, effAuth)

		expectedCases := resolveCompositePlaywrightCases(callStep, comp, i)
		out, err := e.runPrimitiveStep(stepCtx, comp.FilePath, inner, innerInterp, effAuth, authState, envMap, dynamicSecrets, expectedCases)
		if err != nil {
			return nil, fmt.Errorf("composite %s step %q (%s): %w", comp.Name, inner.Name, inner.Action(), err)
		}
		if inner.Expect != nil {
			resolvedExp, rErr := resolveExpect(inner.Expect, innerInterp, true)
			if rErr != nil {
				return nil, fmt.Errorf("composite %s step %q expect: %w", comp.Name, inner.Name, rErr)
			}
			var dyn []string
			if dynamicSecrets != nil {
				dyn = *dynamicSecrets
			}
			secrets := collectExtraSecrets(e.RunConfig.ExtraSecrets, authState, dyn...)
			if err := evaluateStepExpect(inner.Action(), resolvedExp, out, envMap, secrets...); err != nil {
				return nil, fmt.Errorf("composite %s step %q: %w", comp.Name, inner.Name, err)
			}
		}
		if inner.ID != "" {
			innerOutputs[inner.ID] = out
		}
	}

	// Export composite outputs.
	exported := make(map[string]any, len(comp.Outputs))
	for outName, outDef := range comp.Outputs {
		ref, err := ParseExactStepOutputRef(outDef.Value)
		if err != nil {
			return nil, fmt.Errorf("output %q: %w", outName, err)
		}
		stepMap, ok := innerOutputs[ref.StepID]
		if !ok {
			return nil, fmt.Errorf("output %q references step %q which produced no output", outName, ref.StepID)
		}
		val, exists := lookupStepOutputPath(stepMap, ref.Key)
		if !exists {
			return nil, fmt.Errorf("output %q: step %q output has no key %q", outName, ref.StepID, ref.Key)
		}
		exported[outName] = val
	}
	return exported, nil
}

func (e *Executor) runPrimitiveStep(
	stepCtx *cases.Context,
	filePath string,
	st *StepSpec,
	interp *interpContext,
	effAuth *AuthSpec,
	authState map[string]string,
	envMap map[string]string,
	dynamicSecrets *[]string,
	expectedCases []string,
) (map[string]any, error) {
	primitive := st.Action()
	rawInput := st.ActionInput()
	resolvedInput, err := resolveMap(rawInput, interp, interp.inputs != nil)
	if err != nil {
		return nil, fmt.Errorf("resolve %s input: %w", primitive, err)
	}

	// Re-enforce direct argv / anti-shell rule AFTER interpolation so variables
	// or inputs resolving to `bash`/`sh`/etc. cannot bypass validation.
	if primitive == "cli" {
		if err := validateCLIAction(filePath, "cli", resolvedInput, true); err != nil {
			return nil, err
		}
	} else if primitive == "pty" {
		if err := validatePTYAction(filePath, "pty", resolvedInput, true); err != nil {
			return nil, err
		}
	}

	execInput := resolvedInput
	if primitive == "http" && st.Expect != nil && st.Expect.Status != nil && *st.Expect.Status != 0 {
		_, hasAllowErr := resolvedInput["allowErrorHttp"]
		_, hasExpected := resolvedInput["expectedStatus"]
		if !hasAllowErr && !hasExpected {
			copied := make(map[string]any, len(resolvedInput)+1)
			for k, v := range resolvedInput {
				copied[k] = v
			}
			copied["allowErrorHttp"] = true
			execInput = copied
		}
	} else if primitive == "cli" && st.Expect != nil && st.Expect.ExitCode != nil {
		if _, hasAllowNonZero := resolvedInput["allowNonZero"]; !hasAllowNonZero {
			copied := make(map[string]any, len(resolvedInput)+1)
			for k, v := range resolvedInput {
				copied[k] = v
			}
			copied["allowNonZero"] = true
			execInput = copied
		}
	} else if primitive == "pty" && st.Expect != nil && st.Expect.ExitCode != nil {
		if act, _ := resolvedInput["action"].(string); strings.EqualFold(strings.TrimSpace(act), "wait") {
			copied := make(map[string]any, len(resolvedInput)+1)
			for k, v := range resolvedInput {
				copied[k] = v
			}
			copied["allowNonZero"] = true
			execInput = copied
		}
	} else if primitive == "playwright" {
		copied := make(map[string]any, len(resolvedInput)+2)
		for k, v := range resolvedInput {
			copied[k] = v
		}
		// Never allow user YAML to disable fail-closed Playwright verification.
		copied["allowFlaky"] = false
		mergedExpected, mergeErr := mergePlaywrightExpectedCases(expectedCases, resolvedInput["expectedCases"])
		if mergeErr != nil {
			return nil, mergeErr
		}
		if len(mergedExpected) > 0 {
			copied["expectedCases"] = mergedExpected
		} else {
			delete(copied, "expectedCases")
		}
		execInput = copied
	}

	if primitive == "pty" {
		if setter, ok := e.Primitives.(interface{ SetPTYArtifactDir(string) }); ok {
			setter.SetPTYArtifactDir(stepCtx.EvidenceDir())
		}
	}

	start := time.Now().UTC()
	out, execErr := e.Primitives.Execute(stepCtx.Ctx, primitive, execInput, effAuth)
	end := time.Now().UTC()

	// Record any sanitized PTY sidecars (screen snapshots / asciinema v2 casts)
	// in the step log manifest while preserving strict kb.qa-case-run/v3.
	if primitive == "pty" && out != nil {
		if snap, ok := out["snapshotPath"].(string); ok && snap != "" {
			_ = stepCtx.RecordSidecarFile("pty-snapshot", snap)
		}
		if cast, ok := out["castPath"].(string); ok && cast != "" {
			_ = stepCtx.RecordSidecarFile("pty-cast", cast)
		}
	}

	// Record redacted invocation for claim logs and failure diag bundles.
	// Redact structured inputs/outputs before JSON-marshaling so escaped quotes
	// inside InvocationRecord.Stdout/Argv can never bypass regex redaction.
	if out != nil && (primitive == "http" || primitive == "mcp") && dynamicSecrets != nil {
		for k := range extractedHTTPSecretKeys {
			if s, isStr := out[k].(string); isStr && s != "" && s != diag.Redacted {
				appendUniqueSecret(dynamicSecrets, s)
			}
		}
		if cookiesMap, ok := out["cookies"].(map[string]any); ok {
			for _, cv := range cookiesMap {
				if s, isStr := cv.(string); isStr && s != "" && s != diag.Redacted {
					appendUniqueSecret(dynamicSecrets, s)
				}
			}
		}
		if cookiesMap, ok := out["cookies"].(map[string]string); ok {
			for _, s := range cookiesMap {
				if s != "" && s != diag.Redacted {
					appendUniqueSecret(dynamicSecrets, s)
				}
			}
		}
	}
	var dyn []string
	if dynamicSecrets != nil {
		dyn = *dynamicSecrets
	}
	recSecrets := collectExtraSecrets(e.RunConfig.ExtraSecrets, authState, dyn...)
	if primitive == "auth" && out != nil {
		for _, k := range []string{"token", "cookie", "cookieHeader", "csrfToken"} {
			if s, isStr := out[k].(string); isStr && s != "" {
				recSecrets = append(recSecrets, s)
				if dynamicSecrets != nil {
					appendUniqueSecret(dynamicSecrets, s)
				}
			}
		}
	}
	rec := diag.InvocationRecord{
		Command:    primitive,
		Argv:       formatInvocationArgv(primitive, resolvedInput, envMap, recSecrets...),
		StartedAt:  start,
		FinishedAt: end,
		ExitCode:   0,
	}
	if out != nil {
		if code, ok := lookupInt(out, "exitCode"); ok {
			rec.ExitCode = code
		}
		if s, ok := out["stdout"].(string); ok {
			rec.Stdout = diag.RedactText(s, envMap, recSecrets...)
		}
		if s, ok := out["stderr"].(string); ok {
			rec.Stderr = diag.RedactText(s, envMap, recSecrets...)
		}
		if rec.Stdout == "" {
			safeOut := diag.RedactReportValue(out, envMap, recSecrets...)
			if raw, mErr := json.Marshal(safeOut); mErr == nil {
				rec.Stdout = string(raw)
			}
		}
	}
	if execErr != nil {
		rec.Error = diag.RedactText(execErr.Error(), envMap, recSecrets...)
		if rec.ExitCode == 0 {
			rec.ExitCode = 1
		}
	}
	stepCtx.RecordInvocation(rec)

	if execErr != nil {
		return nil, execErr
	}
	if out == nil {
		out = make(map[string]any)
	}

	// Propagate auth session fields returned by the `auth` primitive.
	if primitive == "auth" {
		for k := range AllowedAuthFields {
			if v, ok := out[k]; ok {
				if s, isStr := v.(string); isStr {
					authState[k] = s
				}
			}
		}
	}

	_ = envMap
	return out, nil
}

type interpContext struct {
	vars   map[string]any
	inputs map[string]any
	steps  map[string]map[string]any
	auth   map[string]string
	env    map[string]string
}

func resolveMap(in map[string]any, ic *interpContext, allowInputs bool) (map[string]any, error) {
	if in == nil {
		return make(map[string]any), nil
	}
	out := make(map[string]any, len(in))
	for k, v := range in {
		rv, err := resolveValue(v, ic, allowInputs)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", k, err)
		}
		out[k] = rv
	}
	return out, nil
}

func resolveValue(v any, ic *interpContext, allowInputs bool) (any, error) {
	switch val := v.(type) {
	case string:
		return resolveString(val, ic, allowInputs)
	case map[string]any:
		return resolveMap(val, ic, allowInputs)
	case []any:
		out := make([]any, len(val))
		for i, item := range val {
			rv, err := resolveValue(item, ic, allowInputs)
			if err != nil {
				return nil, fmt.Errorf("[%d]: %w", i, err)
			}
			out[i] = rv
		}
		return out, nil
	case []string:
		out := make([]string, len(val))
		for i, item := range val {
			rv, err := resolveString(item, ic, allowInputs)
			if err != nil {
				return nil, fmt.Errorf("[%d]: %w", i, err)
			}
			out[i] = fmt.Sprint(rv)
		}
		return out, nil
	default:
		return v, nil
	}
}

// resolveString evaluates all ${{ ... }} placeholders in s.
// If the entire string is a single ${{ ... }} reference, its native Go type
// (string, int, bool, list, etc.) is preserved. Otherwise each reference is
// formatted into the surrounding string.
func resolveString(s string, ic *interpContext, allowInputs bool) (any, error) {
	if !strings.Contains(s, "${{") {
		return s, nil
	}
	trimmed := strings.TrimSpace(s)
	if strings.HasPrefix(trimmed, "${{") && strings.HasSuffix(trimmed, "}}") {
		firstEnd := strings.Index(trimmed, "}}")
		if firstEnd == len(trimmed)-2 {
			inner := strings.TrimSpace(trimmed[3:firstEnd])
			return lookupInterpolation(inner, ic, allowInputs)
		}
	}

	var b strings.Builder
	rest := s
	for {
		start := strings.Index(rest, "${{")
		if start < 0 {
			b.WriteString(rest)
			break
		}
		b.WriteString(rest[:start])
		afterStart := rest[start+3:]
		end := strings.Index(afterStart, "}}")
		if end < 0 {
			return nil, fmt.Errorf("unclosed interpolation expression in %q", s)
		}
		inner := strings.TrimSpace(afterStart[:end])
		val, err := lookupInterpolation(inner, ic, allowInputs)
		if err != nil {
			return nil, err
		}
		b.WriteString(fmt.Sprint(val))
		rest = afterStart[end+2:]
	}
	return b.String(), nil
}

func lookupInterpolation(expr string, ic *interpContext, allowInputs bool) (any, error) {
	if err := validateInterpolationExpr(expr, allowInputs, stepIDSet(ic.steps), ic.steps != nil); err != nil {
		return nil, err
	}
	switch {
	case strings.HasPrefix(expr, "vars."):
		key := strings.TrimPrefix(expr, "vars.")
		val, ok := ic.vars[key]
		if !ok {
			return nil, fmt.Errorf("undefined variable %q", expr)
		}
		return val, nil
	case strings.HasPrefix(expr, "inputs."):
		key := strings.TrimPrefix(expr, "inputs.")
		val, ok := ic.inputs[key]
		if !ok {
			return nil, fmt.Errorf("undefined input %q", expr)
		}
		return val, nil
	case strings.HasPrefix(expr, "steps."):
		m := stepOutRe.FindStringSubmatch(expr)
		if m == nil {
			return nil, fmt.Errorf("invalid step reference %q", expr)
		}
		stepMap, ok := ic.steps[m[1]]
		if !ok {
			return nil, fmt.Errorf("step %q has no recorded outputs", m[1])
		}
		val, exists := lookupStepOutputPath(stepMap, m[2])
		if !exists {
			return nil, fmt.Errorf("step %q output has no key %q", m[1], m[2])
		}
		return val, nil
	case strings.HasPrefix(expr, "auth."):
		field := strings.TrimPrefix(expr, "auth.")
		val, ok := ic.auth[field]
		if !ok {
			return nil, fmt.Errorf("auth field %q is not set in current context", field)
		}
		return val, nil
	case strings.HasPrefix(expr, "env."):
		name := strings.TrimPrefix(expr, "env.")
		val, ok := ic.env[name]
		if !ok {
			return nil, fmt.Errorf("environment variable %q is not set", name)
		}
		return val, nil
	default:
		return nil, fmt.Errorf("unsupported interpolation expression %q", expr)
	}
}

func resolveExpect(exp *ExpectSpec, ic *interpContext, allowInputs bool) (*ExpectSpec, error) {
	out := &ExpectSpec{
		ExitCode: exp.ExitCode,
		Status:   exp.Status,
		NoSecret: exp.NoSecret,
	}
	if len(exp.Contains) > 0 {
		out.Contains = make([]string, len(exp.Contains))
		for i, s := range exp.Contains {
			rv, err := resolveString(s, ic, allowInputs)
			if err != nil {
				return nil, fmt.Errorf("contains[%d]: %w", i, err)
			}
			out.Contains[i] = fmt.Sprint(rv)
		}
	}
	if len(exp.NotContains) > 0 {
		out.NotContains = make([]string, len(exp.NotContains))
		for i, s := range exp.NotContains {
			rv, err := resolveString(s, ic, allowInputs)
			if err != nil {
				return nil, fmt.Errorf("notContains[%d]: %w", i, err)
			}
			out.NotContains[i] = fmt.Sprint(rv)
		}
	}
	if len(exp.Equals) > 0 {
		rm, err := resolveMap(exp.Equals, ic, allowInputs)
		if err != nil {
			return nil, fmt.Errorf("equals: %w", err)
		}
		out.Equals = rm
	}
	if len(exp.JSONPath) > 0 {
		rm, err := resolveMap(exp.JSONPath, ic, allowInputs)
		if err != nil {
			return nil, fmt.Errorf("jsonPath: %w", err)
		}
		out.JSONPath = rm
	}
	return out, nil
}

func effectiveAuth(base, override *AuthSpec) *AuthSpec {
	if base == nil && override == nil {
		return nil
	}
	out := &AuthSpec{}
	if base != nil {
		out.Role = base.Role
		out.Mode = base.Mode
	}
	if override != nil {
		if override.Role != "" {
			out.Role = override.Role
		}
		if override.Mode != "" {
			out.Mode = override.Mode
		}
	}
	return out
}

func applyAuthSpecToState(state map[string]string, cfg *AuthSpec) {
	if cfg == nil {
		return
	}
	if cfg.Role != "" {
		state["role"] = cfg.Role
	}
	if cfg.Mode != "" {
		state["mode"] = cfg.Mode
	}
}

var extractedHTTPSecretKeys = map[string]bool{
	"clientSecret":    true,
	"accessToken":     true,
	"refreshToken":    true,
	"machineToken":    true,
	"activationUrl":   true,
	"activationToken": true,
	"token":           true,
	"secret":          true,
	"cookieHeader":    true,
	"csrfToken":       true,
}

func lookupStepOutputPath(stepMap map[string]any, keyPath string) (any, bool) {
	if stepMap == nil || keyPath == "" {
		return nil, false
	}
	if val, exists := stepMap[keyPath]; exists {
		return val, true
	}
	if !strings.Contains(keyPath, ".") {
		return nil, false
	}
	parts := strings.Split(keyPath, ".")
	var cur any = stepMap
	for _, part := range parts {
		switch m := cur.(type) {
		case map[string]any:
			next, ok := m[part]
			if !ok {
				return nil, false
			}
			cur = next
		case map[string]string:
			next, ok := m[part]
			if !ok {
				return nil, false
			}
			cur = next
		default:
			return nil, false
		}
	}
	return cur, true
}

func appendUniqueSecret(dst *[]string, val string) {
	if dst == nil || val == "" {
		return
	}
	for _, existing := range *dst {
		if existing == val {
			return
		}
	}
	*dst = append(*dst, val)
}

func evaluateStepExpect(action string, exp *ExpectSpec, out map[string]any, envMap map[string]string, secrets ...string) error {
	if exp == nil || (action != "http" && action != "mcp") || exp.NoSecret == nil || !*exp.NoSecret {
		return EvaluateExpect(exp, out, envMap, secrets...)
	}
	withoutNoSecret := *exp
	withoutNoSecret.NoSecret = nil
	if err := EvaluateExpect(&withoutNoSecret, out, envMap, secrets...); err != nil {
		return err
	}
	// Strip only promoted in-memory secret scalar output keys before scanning
	// for leaks; body, json, headers, url, stdout, stderr, and all other fields
	// remain strictly checked by expect.noSecret.
	filtered := make(map[string]any, len(out))
	for k, v := range out {
		if extractedHTTPSecretKeys[k] || k == "cookies" {
			continue
		}
		filtered[k] = v
	}
	return EvaluateExpect(&ExpectSpec{NoSecret: exp.NoSecret}, filtered, envMap, secrets...)
}

func collectExtraSecrets(base []string, authState map[string]string, extra ...string) []string {
	out := append([]string(nil), base...)
	for _, k := range []string{"token", "cookie"} {
		if v := authState[k]; v != "" {
			out = append(out, v)
		}
	}
	out = append(out, extra...)
	return out
}

func buildEnvMap(overrides map[string]string) map[string]string {
	out := make(map[string]string, len(overrides))
	for _, entry := range os.Environ() {
		if k, v, ok := strings.Cut(entry, "="); ok {
			out[k] = v
		}
	}
	for k, v := range overrides {
		out[k] = v
	}
	return out
}

func stepIDSet(steps map[string]map[string]any) map[string]bool {
	if steps == nil {
		return nil
	}
	out := make(map[string]bool, len(steps))
	for k := range steps {
		out[k] = true
	}
	return out
}

func scenarioCapability(sc ScenarioSpec) string {
	for _, st := range sc.Steps {
		if act := st.Action(); act != "" && act != "uses" {
			return act
		}
	}
	return "spec"
}

func resolveScenarioPlaywrightCases(sc ScenarioSpec, stepIdx int, loadedSteps map[string]*CompositeStepSpec) []string {
	if stepIdx < 0 || stepIdx >= len(sc.Steps) {
		return nil
	}
	st := &sc.Steps[stepIdx]
	if st.Action() != "playwright" {
		return nil
	}
	if len(st.Cases) > 0 {
		return dedupeTrimmedStrings(st.Cases)
	}
	if len(sc.Cases) == 0 {
		return nil
	}
	unclaimedPlaywrightSteps := 0
	claimedByOthers := make(map[string]bool)
	for i := range sc.Steps {
		other := &sc.Steps[i]
		if i != stepIdx {
			for _, cid := range other.Cases {
				if trimmed := strings.TrimSpace(cid); trimmed != "" {
					claimedByOthers[trimmed] = true
				}
			}
		}
		if len(other.Cases) == 0 {
			if other.Action() == "playwright" {
				unclaimedPlaywrightSteps++
			} else if other.Action() == "uses" && compositeHasPlaywright(loadedSteps[other.Uses]) {
				unclaimedPlaywrightSteps++
			}
		}
	}
	if unclaimedPlaywrightSteps != 1 {
		return nil
	}
	var remaining []string
	for _, cid := range sc.Cases {
		trimmed := strings.TrimSpace(cid)
		if trimmed != "" && !claimedByOthers[trimmed] {
			remaining = append(remaining, trimmed)
		}
	}
	return dedupeTrimmedStrings(remaining)
}

func resolveCompositePlaywrightCases(callStep *StepSpec, comp *CompositeStepSpec, innerIdx int) []string {
	if comp == nil || innerIdx < 0 || innerIdx >= len(comp.Steps) {
		return nil
	}
	inner := &comp.Steps[innerIdx]
	if inner.Action() != "playwright" {
		return nil
	}
	if len(inner.Cases) > 0 {
		return dedupeTrimmedStrings(inner.Cases)
	}
	if callStep == nil || len(callStep.Cases) == 0 {
		return nil
	}
	unclaimedPlaywright := 0
	claimedByOthers := make(map[string]bool)
	for i := range comp.Steps {
		other := &comp.Steps[i]
		if i != innerIdx {
			for _, cid := range other.Cases {
				if trimmed := strings.TrimSpace(cid); trimmed != "" {
					claimedByOthers[trimmed] = true
				}
			}
		}
		if len(other.Cases) == 0 && other.Action() == "playwright" {
			unclaimedPlaywright++
		}
	}
	if unclaimedPlaywright != 1 {
		return nil
	}
	var remaining []string
	for _, cid := range callStep.Cases {
		trimmed := strings.TrimSpace(cid)
		if trimmed != "" && !claimedByOthers[trimmed] {
			remaining = append(remaining, trimmed)
		}
	}
	return dedupeTrimmedStrings(remaining)
}

func compositeHasPlaywright(comp *CompositeStepSpec) bool {
	if comp == nil {
		return false
	}
	for i := range comp.Steps {
		if comp.Steps[i].Action() == "playwright" {
			return true
		}
	}
	return false
}

func mergePlaywrightExpectedCases(authoritative []string, rawUser any) ([]string, error) {
	seen := make(map[string]bool, len(authoritative))
	var out []string
	add := func(s string) {
		trimmed := strings.TrimSpace(s)
		if trimmed != "" && !seen[trimmed] {
			seen[trimmed] = true
			out = append(out, trimmed)
		}
	}
	for _, cid := range authoritative {
		add(cid)
	}
	if rawUser == nil {
		return out, nil
	}
	switch v := rawUser.(type) {
	case []string:
		for _, s := range v {
			add(s)
		}
	case []any:
		for i, item := range v {
			s, ok := item.(string)
			if !ok {
				return nil, fmt.Errorf("playwright.expectedCases[%d] must be a string, got %T", i, item)
			}
			add(s)
		}
	default:
		return nil, fmt.Errorf("playwright.expectedCases must be a list of strings, got %T", rawUser)
	}
	return out, nil
}

func dedupeTrimmedStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		trimmed := strings.TrimSpace(s)
		if trimmed != "" && !seen[trimmed] {
			seen[trimmed] = true
			out = append(out, trimmed)
		}
	}
	return out
}

func formatInvocationArgv(primitive string, input map[string]any, env map[string]string, extraSecrets ...string) []string {
	if primitive == "cli" {
		if rawArgv, ok := input["argv"]; ok {
			if argv, err := toArgvStrings("", "argv", rawArgv); err == nil {
				return diag.RedactArgv(argv, env, extraSecrets...)
			}
		}
		var argv []string
		if cmd, ok := input["command"].(string); ok {
			argv = append(argv, cmd)
		}
		if rawArgs, ok := input["args"]; ok {
			if args, err := toArgvStrings("", "args", rawArgs); err == nil {
				argv = append(argv, args...)
			}
		}
		if len(argv) > 0 {
			return diag.RedactArgv(argv, env, extraSecrets...)
		}
	}
	if primitive == "pty" {
		filtered := make(map[string]any, len(input))
		for k, v := range input {
			if k == "secrets" || k == "allowNonZero" {
				continue
			}
			filtered[k] = v
		}
		input = filtered
	}
	safeInput := diag.RedactReportValue(input, env, extraSecrets...)
	if raw, err := json.Marshal(safeInput); err == nil {
		return []string{primitive, string(raw)}
	}
	return []string{primitive}
}
