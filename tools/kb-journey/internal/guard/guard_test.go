// Package guard enforces honesty and uniqueness invariants across tools/kb-journey/suites/.
package guard_test

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/spec"
)

var (
	caseStepClaimRe = regexp.MustCompile(`\b(?:S|PC)-\d+\.\d+\b`)
	goClaimCallRe   = regexp.MustCompile(`(?:suite\.(?:Flow|Step)\([^)]*\[\]string\{([^}]*)\})`)
	fakeMarkerRe    = regexp.MustCompile(`\b(?:fakePlatformState|newFakePlatformState|TestFakeWizardHelperProcess|fakeSnapshot|installerDiagError|loadRegistryStrict|resolveProjectForCommand|workflowStore|workflowRun|activityRoot)\b`)
)

func callArgsContainCheckFlag(args []ast.Expr) bool {
	for _, arg := range args {
		lit, ok := arg.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			continue
		}
		if val, err := strconv.Unquote(lit.Value); err == nil && val == "--check" {
			return true
		}
	}
	return false
}

type pkgFuncInfo struct {
	directReal       map[string]bool
	calls            map[string][]string
	httpClientFields map[string]bool
}

type guardScope struct {
	parent   *guardScope
	funcLits map[string]*ast.FuncLit
	flows    map[string]*ast.CallExpr
}

func newGuardScope(parent *guardScope) *guardScope {
	return &guardScope{
		parent:   parent,
		funcLits: make(map[string]*ast.FuncLit),
		flows:    make(map[string]*ast.CallExpr),
	}
}

func (s *guardScope) newChild() *guardScope {
	return newGuardScope(s)
}

func (s *guardScope) has(name string) bool {
	for cur := s; cur != nil; cur = cur.parent {
		if _, ok := cur.funcLits[name]; ok {
			return true
		}
		if _, ok := cur.flows[name]; ok {
			return true
		}
	}
	return false
}

func (s *guardScope) lookupFuncLit(name string) (*ast.FuncLit, bool) {
	for cur := s; cur != nil; cur = cur.parent {
		if lit, ok := cur.funcLits[name]; ok {
			return lit, true
		}
	}
	return nil, false
}

func (s *guardScope) lookupFlow(name string) (*ast.CallExpr, bool) {
	for cur := s; cur != nil; cur = cur.parent {
		if fc, ok := cur.flows[name]; ok {
			return fc, true
		}
	}
	return nil, false
}

func (s *guardScope) define(name string, lit *ast.FuncLit, flow *ast.CallExpr) {
	s.funcLits[name] = lit
	s.flows[name] = flow
}

func (s *guardScope) assign(name string, lit *ast.FuncLit, flow *ast.CallExpr, mutatedOuter map[string]bool) {
	for cur := s; cur != nil; cur = cur.parent {
		_, hasLit := cur.funcLits[name]
		_, hasFlow := cur.flows[name]
		if hasLit || hasFlow {
			if cur != s && mutatedOuter != nil {
				mutatedOuter[name] = true
				// Shadow locally inside branch without mutating ancestor during sibling branches.
				s.funcLits[name] = lit
				s.flows[name] = flow
				return
			}
			cur.funcLits[name] = lit
			cur.flows[name] = flow
			return
		}
	}
	s.funcLits[name] = lit
	s.flows[name] = flow
}

func (s *guardScope) invalidate(name string, mutatedOuter map[string]bool) {
	s.assign(name, nil, nil, mutatedOuter)
}

func isHTTPClientTypeExpr(expr ast.Expr) bool {
	if star, ok := expr.(*ast.StarExpr); ok {
		expr = star.X
	}
	sel, ok := expr.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	ident, ok := sel.X.(*ast.Ident)
	return ok && ident.Name == "http" && sel.Sel.Name == "Client"
}

func isDialerTypeExpr(expr ast.Expr) bool {
	if star, ok := expr.(*ast.StarExpr); ok {
		expr = star.X
	}
	sel, ok := expr.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	ident, ok := sel.X.(*ast.Ident)
	return ok && (ident.Name == "net" || ident.Name == "websocket") && sel.Sel.Name == "Dialer"
}

func isHTTPClientCtorExpr(expr ast.Expr) bool {
	expr = unwrapParens(expr)
	switch x := expr.(type) {
	case *ast.UnaryExpr:
		return x.Op == token.AND && isHTTPClientCtorExpr(x.X)
	case *ast.CompositeLit:
		return isHTTPClientTypeExpr(x.Type)
	case *ast.SelectorExpr:
		ident, ok := x.X.(*ast.Ident)
		return ok && ident.Name == "http" && x.Sel.Name == "DefaultClient"
	case *ast.CallExpr:
		if ident, ok := x.Fun.(*ast.Ident); ok && ident.Name == "new" && len(x.Args) == 1 {
			return isHTTPClientTypeExpr(x.Args[0])
		}
	}
	return false
}

func isDialerCtorExpr(expr ast.Expr) bool {
	expr = unwrapParens(expr)
	switch x := expr.(type) {
	case *ast.UnaryExpr:
		return x.Op == token.AND && isDialerCtorExpr(x.X)
	case *ast.CompositeLit:
		return isDialerTypeExpr(x.Type)
	case *ast.SelectorExpr:
		ident, ok := x.X.(*ast.Ident)
		return ok && ident.Name == "websocket" && x.Sel.Name == "DefaultDialer"
	case *ast.CallExpr:
		if ident, ok := x.Fun.(*ast.Ident); ok && ident.Name == "new" && len(x.Args) == 1 {
			return isDialerTypeExpr(x.Args[0])
		}
	}
	return false
}

// walkExecutedNodes walks root while skipping uninvoked nested *ast.FuncLit bodies.
// It descends into immediately invoked closures (including go/defer), t.Run subtest
// callbacks, and (when includeSuiteCallbacks is true) *.Step / *.Run callbacks.
func walkExecutedNodes(root ast.Node, includeSuiteCallbacks bool, visit func(ast.Node) bool) {
	if root == nil {
		return
	}
	allowedLits := make(map[*ast.FuncLit]bool)
	stopped := false
	ast.Inspect(root, func(n ast.Node) bool {
		if stopped || n == nil {
			return false
		}
		if call, ok := n.(*ast.CallExpr); ok {
			if lit, ok := unwrapParens(call.Fun).(*ast.FuncLit); ok {
				allowedLits[lit] = true
			}
			if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
				if ident, ok := sel.X.(*ast.Ident); ok && ident.Name == "t" && sel.Sel.Name == "Run" && len(call.Args) >= 2 {
					if lit, ok := unwrapParens(call.Args[1]).(*ast.FuncLit); ok {
						allowedLits[lit] = true
					}
				}
				if includeSuiteCallbacks {
					if sel.Sel.Name == "Step" && len(call.Args) >= 3 {
						if lit, ok := unwrapParens(call.Args[len(call.Args)-1]).(*ast.FuncLit); ok {
							allowedLits[lit] = true
						}
					} else if sel.Sel.Name == "Run" && len(call.Args) == 1 {
						if lit, ok := unwrapParens(call.Args[0]).(*ast.FuncLit); ok {
							allowedLits[lit] = true
						}
					}
				}
			}
		}
		if lit, ok := n.(*ast.FuncLit); ok && n != root && !allowedLits[lit] {
			return false
		}
		if !visit(n) {
			stopped = true
			return false
		}
		return true
	})
}

func isRecognizedHTTPClientExpr(expr ast.Expr, clientVars, httpClientFields map[string]bool) bool {
	expr = unwrapParens(expr)
	if isHTTPClientCtorExpr(expr) {
		return true
	}
	switch x := expr.(type) {
	case *ast.Ident:
		return clientVars[x.Name]
	case *ast.SelectorExpr:
		return httpClientFields[x.Sel.Name]
	}
	return false
}

func isRecognizedDialerExpr(expr ast.Expr, dialerVars map[string]bool) bool {
	expr = unwrapParens(expr)
	if isDialerCtorExpr(expr) {
		return true
	}
	if ident, ok := expr.(*ast.Ident); ok {
		return dialerVars[ident.Name]
	}
	return false
}

func blockHasLiveNetworkCallAST(node ast.Node, params *ast.FieldList, httpClientFields map[string]bool, includeSuiteCallbacks bool) bool {
	clientVars := make(map[string]bool)
	dialerVars := make(map[string]bool)
	if params != nil {
		for _, field := range params.List {
			if isHTTPClientTypeExpr(field.Type) {
				for _, name := range field.Names {
					if name.Name != "_" {
						clientVars[name.Name] = true
					}
				}
			} else if isDialerTypeExpr(field.Type) {
				for _, name := range field.Names {
					if name.Name != "_" {
						dialerVars[name.Name] = true
					}
				}
			}
		}
	}

	walkExecutedNodes(node, includeSuiteCallbacks, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.AssignStmt:
			for i, rhs := range x.Rhs {
				if i >= len(x.Lhs) {
					break
				}
				ident, ok := x.Lhs[i].(*ast.Ident)
				if !ok || ident.Name == "_" {
					continue
				}
				if isHTTPClientCtorExpr(rhs) {
					clientVars[ident.Name] = true
				} else if isDialerCtorExpr(rhs) {
					dialerVars[ident.Name] = true
				}
			}
		case *ast.ValueSpec:
			for i, val := range x.Values {
				if i >= len(x.Names) {
					break
				}
				name := x.Names[i].Name
				if name == "_" {
					continue
				}
				if isHTTPClientCtorExpr(val) {
					clientVars[name] = true
				} else if isDialerCtorExpr(val) {
					dialerVars[name] = true
				}
			}
		}
		return true
	})

	found := false
	walkExecutedNodes(node, includeSuiteCallbacks, func(n ast.Node) bool {
		if found {
			return false
		}
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		if ident, ok := sel.X.(*ast.Ident); ok {
			switch ident.Name + "." + sel.Sel.Name {
			case "http.Get", "http.Post", "http.Head", "net.Dial", "net.DialTimeout":
				found = true
				return false
			}
		}
		switch sel.Sel.Name {
		case "Do":
			if len(call.Args) == 1 {
				if _, isLit := unwrapParens(call.Args[0]).(*ast.FuncLit); !isLit && isRecognizedHTTPClientExpr(sel.X, clientVars, httpClientFields) {
					found = true
					return false
				}
			}
		case "Get", "Post", "Head":
			if isRecognizedHTTPClientExpr(sel.X, clientVars, httpClientFields) {
				found = true
				return false
			}
		case "Dial", "DialContext", "DialTimeout":
			if isRecognizedDialerExpr(sel.X, dialerVars) {
				found = true
				return false
			}
		}
		return true
	})
	return found
}

func collectPkgFuncInfo(path string) (pkgFuncInfo, error) {
	info := pkgFuncInfo{
		directReal:       make(map[string]bool),
		calls:            make(map[string][]string),
		httpClientFields: make(map[string]bool),
	}
	fset := token.NewFileSet()
	node, err := parser.ParseFile(fset, path, nil, 0)
	if err != nil {
		return info, err
	}
	for _, decl := range node.Decls {
		if gd, ok := decl.(*ast.GenDecl); ok && gd.Tok == token.TYPE {
			for _, spec := range gd.Specs {
				ts, ok := spec.(*ast.TypeSpec)
				if !ok {
					continue
				}
				st, ok := ts.Type.(*ast.StructType)
				if !ok || st.Fields == nil {
					continue
				}
				for _, field := range st.Fields.List {
					if isHTTPClientTypeExpr(field.Type) {
						for _, name := range field.Names {
							info.httpClientFields[name.Name] = true
						}
					}
				}
			}
			continue
		}
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil || fn.Recv != nil {
			continue
		}
		name := fn.Name.Name
		if blockHasRealHarnessAST(fn.Body, true) {
			info.directReal[name] = true
		}
		var callees []string
		walkExecutedNodes(fn.Body, true, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			if ident, ok := call.Fun.(*ast.Ident); ok {
				callees = append(callees, ident.Name)
			}
			return true
		})
		if len(callees) > 0 {
			info.calls[name] = append(info.calls[name], callees...)
		}
	}
	return info, nil
}

var execRunMethods = map[string]bool{
	"Run":            true,
	"Output":         true,
	"CombinedOutput": true,
	"Start":          true,
}

func isExecCommandCall(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	ident, ok := sel.X.(*ast.Ident)
	if !ok {
		return false
	}
	if ident.Name != "exec" || (sel.Sel.Name != "Command" && sel.Sel.Name != "CommandContext") {
		return false
	}
	return !callArgsContainCheckFlag(call.Args)
}

func unwrapParens(expr ast.Expr) ast.Expr {
	for {
		p, ok := expr.(*ast.ParenExpr)
		if !ok {
			return expr
		}
		expr = p.X
	}
}

func isPtyStartCall(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	ident, ok := sel.X.(*ast.Ident)
	return ok && ident.Name == "pty" && sel.Sel.Name == "Start"
}

func blockHasRealHarnessAST(node ast.Node, includeSuiteCallbacks bool) bool {
	found := false
	cmdVars := make(map[string]bool)

	walkExecutedNodes(node, includeSuiteCallbacks, func(n ast.Node) bool {
		if found {
			return false
		}
		switch x := n.(type) {
		case *ast.CallExpr:
			sel, ok := x.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			if ident, ok := sel.X.(*ast.Ident); ok {
				if ident.Name == "pty" && sel.Sel.Name == "Start" {
					found = true
					return false
				}
			}
			if execRunMethods[sel.Sel.Name] {
				if inner, ok := unwrapParens(sel.X).(*ast.CallExpr); ok && isExecCommandCall(inner) {
					found = true
					return false
				}
			}
		case *ast.AssignStmt:
			for i, rhs := range x.Rhs {
				if i >= len(x.Lhs) {
					break
				}
				call, ok := unwrapParens(rhs).(*ast.CallExpr)
				if !ok || !isExecCommandCall(call) {
					continue
				}
				ident, ok := x.Lhs[i].(*ast.Ident)
				if ok && ident.Name != "_" {
					cmdVars[ident.Name] = true
				}
			}
		case *ast.ValueSpec:
			for i, val := range x.Values {
				if i >= len(x.Names) {
					break
				}
				call, ok := unwrapParens(val).(*ast.CallExpr)
				if !ok || !isExecCommandCall(call) {
					continue
				}
				if name := x.Names[i].Name; name != "_" {
					cmdVars[name] = true
				}
			}
		}
		return true
	})
	if found || len(cmdVars) == 0 {
		return found
	}

	walkExecutedNodes(node, includeSuiteCallbacks, func(n ast.Node) bool {
		if found {
			return false
		}
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if sel, ok := call.Fun.(*ast.SelectorExpr); ok && execRunMethods[sel.Sel.Name] {
			if ident, ok := unwrapParens(sel.X).(*ast.Ident); ok && cmdVars[ident.Name] {
				found = true
				return false
			}
		}
		if isPtyStartCall(call) {
			for _, arg := range call.Args {
				if ident, ok := unwrapParens(arg).(*ast.Ident); ok && cmdVars[ident.Name] {
					found = true
					return false
				}
			}
		}
		return true
	})
	return found
}

func blockCallsAnyHelperAST(node ast.Node, helpers map[string]bool, includeSuiteCallbacks bool) bool {
	if len(helpers) == 0 {
		return false
	}
	found := false
	walkExecutedNodes(node, includeSuiteCallbacks, func(n ast.Node) bool {
		if found {
			return false
		}
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if ident, ok := call.Fun.(*ast.Ident); ok && helpers[ident.Name] {
			found = true
			return false
		}
		return true
	})
	return found
}

func isDiagnosticCall(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	ident, ok := sel.X.(*ast.Ident)
	if !ok {
		return false
	}
	switch ident.Name + "." + sel.Sel.Name {
	case "errors.New", "fmt.Errorf", "fmt.Sprintf":
		return true
	}
	if ident.Name == "t" {
		switch sel.Sel.Name {
		case "Fatal", "Fatalf", "Error", "Errorf", "Log", "Logf", "Skip", "Skipf":
			return true
		}
	}
	return false
}

func blockClaimLiterals(node ast.Node) []string {
	var claims []string
	ast.Inspect(node, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok && isDiagnosticCall(call) {
			return false
		}
		lit, ok := n.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return true
		}
		val, err := strconv.Unquote(lit.Value)
		if err != nil {
			val = lit.Value
		}
		claims = append(claims, caseStepClaimRe.FindAllString(val, -1)...)
		return true
	})
	return uniqueSorted(claims)
}

func exprTypeIdentName(expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.StarExpr:
		return exprTypeIdentName(t.X)
	case *ast.Ident:
		return t.Name
	default:
		return ""
	}
}

func funcReceivesRealHarnessHandle(fn *ast.FuncDecl, realTypes map[string]bool) bool {
	if fn.Type == nil || fn.Type.Params == nil || len(realTypes) == 0 {
		return false
	}
	for _, field := range fn.Type.Params.List {
		if name := exprTypeIdentName(field.Type); name != "" && realTypes[name] {
			return true
		}
	}
	return false
}

func collectRealHarnessReturnTypes(path string, reachable map[string]bool) (map[string]bool, error) {
	fset := token.NewFileSet()
	node, err := parser.ParseFile(fset, path, nil, 0)
	if err != nil {
		return nil, err
	}
	localStructs := make(map[string]bool)
	for _, decl := range node.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok || gd.Tok != token.TYPE {
			continue
		}
		for _, spec := range gd.Specs {
			ts, ok := spec.(*ast.TypeSpec)
			if !ok {
				continue
			}
			if _, isStruct := ts.Type.(*ast.StructType); isStruct {
				localStructs[ts.Name.Name] = true
			}
		}
	}
	out := make(map[string]bool)
	for _, decl := range node.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Type == nil || fn.Type.Results == nil || !reachable[fn.Name.Name] {
			continue
		}
		for _, res := range fn.Type.Results.List {
			star, isPtr := res.Type.(*ast.StarExpr)
			if !isPtr {
				continue
			}
			if ident, ok := star.X.(*ast.Ident); ok && localStructs[ident.Name] {
				out[ident.Name] = true
			}
		}
	}
	return out, nil
}

var boilerplateUses = map[string]bool{
	"steps/create-foreign-repo": true,
	"steps/register-project":    true,
	"steps/install-plugin":      true,
	"steps/verify-health":       true,
	"steps/auth-login":          true,
}

func suitesRootDir(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "suites"))
}

func stepsRootDir(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "steps"))
}

func isGuardedGoFile(name string) bool {
	return strings.HasSuffix(name, "_test.go") || strings.HasSuffix(name, "_suite.go")
}

type fakeSimulatorFinding struct {
	file     string
	function string
	line     int
	markers  []string
	claims   []string
}

func scanFakeSimulators(suitesDir string) ([]fakeSimulatorFinding, error) {
	// Precompute package-local helper reachability from clean non-_test.go files
	// (files with zero fakeMarkerRe). A helper is real-harness if it directly calls
	// host.NewSession, pty.Start, or exec.Command/exec.CommandContext (without --check),
	// or transitively calls another real-harness helper in the same package.
	// Every guarded Go file (_suite.go and _test.go) must either directly contain a
	// real-harness call or directly call a reachable real-harness helper in its package.
	pkgDirectReal := make(map[string]map[string]bool)
	pkgDirectNet := make(map[string]map[string]bool)
	pkgCalls := make(map[string]map[string][]string)
	pkgHTTPClientFields := make(map[string]map[string]bool)
	err := filepath.WalkDir(suitesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		if fakeMarkerRe.Match(raw) {
			return nil
		}
		info, parseErr := collectPkgFuncInfo(path)
		if parseErr != nil {
			return fmt.Errorf("parse %s: %w", path, parseErr)
		}
		dir := filepath.Dir(path)
		if len(info.httpClientFields) > 0 {
			if pkgHTTPClientFields[dir] == nil {
				pkgHTTPClientFields[dir] = make(map[string]bool)
			}
			for f := range info.httpClientFields {
				pkgHTTPClientFields[dir][f] = true
			}
		}
		if len(info.directReal) > 0 {
			if pkgDirectReal[dir] == nil {
				pkgDirectReal[dir] = make(map[string]bool)
			}
			for h := range info.directReal {
				pkgDirectReal[dir][h] = true
			}
		}
		if len(info.calls) > 0 {
			if pkgCalls[dir] == nil {
				pkgCalls[dir] = make(map[string][]string)
			}
			for caller, callees := range info.calls {
				pkgCalls[dir][caller] = append(pkgCalls[dir][caller], callees...)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	// Second pass for pkgDirectNet so struct fields defined in another file of
	// the same package (e.g. cfg.HTTPClient) are visible when scanning helpers.
	_ = filepath.WalkDir(suitesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil || fakeMarkerRe.Match(raw) {
			return nil
		}
		dir := filepath.Dir(path)
		fset := token.NewFileSet()
		if fnode, fErr := parser.ParseFile(fset, path, raw, 0); fErr == nil {
			for _, decl := range fnode.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Body == nil || fn.Recv != nil {
					continue
				}
				if blockHasLiveNetworkCallAST(fn.Body, fn.Type.Params, pkgHTTPClientFields[dir], true) {
					if pkgDirectNet[dir] == nil {
						pkgDirectNet[dir] = make(map[string]bool)
					}
					pkgDirectNet[dir][fn.Name.Name] = true
				}
			}
		}
		return nil
	})

	closeReach := func(direct map[string]map[string]bool) map[string]map[string]bool {
		out := make(map[string]map[string]bool, len(direct))
		for dir, set := range direct {
			reach := make(map[string]bool, len(set))
			for name := range set {
				reach[name] = true
			}
			calls := pkgCalls[dir]
			changed := true
			for changed {
				changed = false
				for caller, callees := range calls {
					if reach[caller] {
						continue
					}
					for _, callee := range callees {
						if reach[callee] {
							reach[caller] = true
							changed = true
							break
						}
					}
				}
			}
			out[dir] = reach
		}
		return out
	}
	pkgRealHarnessHelpers := closeReach(pkgDirectReal)
	pkgLiveNetHelpers := closeReach(pkgDirectNet)

	pkgRealHarnessTypes := make(map[string]map[string]bool)
	_ = filepath.WalkDir(suitesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		dir := filepath.Dir(path)
		reach := pkgRealHarnessHelpers[dir]
		if len(reach) == 0 {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil || fakeMarkerRe.Match(raw) {
			return nil
		}
		types, parseErr := collectRealHarnessReturnTypes(path, reach)
		if parseErr != nil {
			return nil
		}
		if len(types) > 0 {
			if pkgRealHarnessTypes[dir] == nil {
				pkgRealHarnessTypes[dir] = make(map[string]bool)
			}
			for name := range types {
				pkgRealHarnessTypes[dir][name] = true
			}
		}
		return nil
	})

	var findings []fakeSimulatorFinding
	err = filepath.WalkDir(suitesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !isGuardedGoFile(d.Name()) {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		src := string(raw)
		claims := uniqueSorted(caseStepClaimRe.FindAllString(src, -1))
		if len(claims) == 0 {
			return nil
		}
		markers := uniqueSorted(fakeMarkerRe.FindAllString(src, -1))
		fset := token.NewFileSet()
		fileNode, parseErr := parser.ParseFile(fset, path, raw, 0)
		if parseErr != nil {
			return fmt.Errorf("parse %s: %w", path, parseErr)
		}
		dir := filepath.Dir(path)
		helpers := pkgRealHarnessHelpers[dir]
		rel, _ := filepath.Rel(suitesDir, path)
		relSlash := filepath.ToSlash(rel)

		// Fail immediately when fake/mock platform markers appear in a claiming file.
		if len(markers) > 0 {
			findings = append(findings, fakeSimulatorFinding{
				file:    relSlash,
				markers: markers,
				claims:  claims,
			})
			return nil
		}

		// Function-level claim association: for every FuncDecl whose body contains a
		// S-###.n / PC-###.n claim string literal, require THAT function's body to either
		// execute a real harness directly or call a reachable real-harness helper in the package.
		sawFuncClaim := false
		for _, decl := range fileNode.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			fnClaims := blockClaimLiterals(fn.Body)
			if len(fnClaims) == 0 {
				continue
			}
			sawFuncClaim = true
			realTypes := pkgRealHarnessTypes[dir]
			netHelpers := pkgLiveNetHelpers[dir]
			httpClientFields := pkgHTTPClientFields[dir]
			fnHasHandle := funcReceivesRealHarnessHandle(fn, realTypes)
			fnBacked := blockHasRealHarnessAST(fn.Body, true) || blockCallsAnyHelperAST(fn.Body, helpers, true) ||
				(fnHasHandle && (blockHasLiveNetworkCallAST(fn.Body, fn.Type.Params, httpClientFields, true) || blockCallsAnyHelperAST(fn.Body, netHelpers, true)))

			mergedParams := func(extra *ast.FieldList) *ast.FieldList {
				if extra == nil {
					return fn.Type.Params
				}
				if fn.Type.Params == nil {
					return extra
				}
				out := &ast.FieldList{List: make([]*ast.Field, 0, len(fn.Type.Params.List)+len(extra.List))}
				out.List = append(out.List, fn.Type.Params.List...)
				out.List = append(out.List, extra.List...)
				return out
			}

			callbackHasAction := func(cbExpr ast.Expr, scope *guardScope) bool {
				switch cb := unwrapParens(cbExpr).(type) {
				case *ast.FuncLit:
					if cb.Body == nil {
						return false
					}
					if blockHasRealHarnessAST(cb.Body, false) || blockCallsAnyHelperAST(cb.Body, helpers, false) {
						return true
					}
					return fnBacked && (blockHasLiveNetworkCallAST(cb.Body, mergedParams(cb.Type.Params), httpClientFields, false) || blockCallsAnyHelperAST(cb.Body, netHelpers, false))
				case *ast.Ident:
					if lit, shadowed := scope.lookupFuncLit(cb.Name); shadowed {
						if lit == nil || lit.Body == nil {
							return false
						}
						if blockHasRealHarnessAST(lit.Body, false) || blockCallsAnyHelperAST(lit.Body, helpers, false) {
							return true
						}
						return fnBacked && (blockHasLiveNetworkCallAST(lit.Body, mergedParams(lit.Type.Params), httpClientFields, false) || blockCallsAnyHelperAST(lit.Body, netHelpers, false))
					}
					if helpers[cb.Name] {
						return true
					}
					return fnBacked && netHelpers[cb.Name]
				default:
					return false
				}
			}

			// Single source-ordered, lexically scoped execution-aware walker over
			// fn.Body. Resolves local func literals and Flow builders strictly at each
			// registration point, skips uninvoked closures, isolates defer/go closure
			// mutations, and records matchedFlows/matchedSteps only from executed calls.
			badCallbackFound := false
			matchedFlows := make(map[*ast.CallExpr]bool)
			matchedSteps := make(map[*ast.CallExpr]bool)

			var walkExpr func(expr ast.Expr, scope *guardScope, mutatedOuter map[string]bool)
			var walkStmt func(stmt ast.Stmt, scope *guardScope, mutatedOuter map[string]bool)
			var walkBlock func(block *ast.BlockStmt, scope *guardScope, mutatedOuter map[string]bool)

			resolveFlowCall := func(expr ast.Expr, scope *guardScope) *ast.CallExpr {
				cur := expr
				for {
					cur = unwrapParens(cur)
					if ident, ok := cur.(*ast.Ident); ok {
						fc, _ := scope.lookupFlow(ident.Name)
						return fc
					}
					c, ok := cur.(*ast.CallExpr)
					if !ok {
						return nil
					}
					sel, ok := c.Fun.(*ast.SelectorExpr)
					if !ok {
						return nil
					}
					if sel.Sel.Name == "Flow" && len(c.Args) >= 2 {
						return c
					}
					cur = sel.X
				}
			}

			resolveFuncLit := func(expr ast.Expr, scope *guardScope) *ast.FuncLit {
				switch e := unwrapParens(expr).(type) {
				case *ast.FuncLit:
					return e
				case *ast.Ident:
					lit, _ := scope.lookupFuncLit(e.Name)
					return lit
				default:
					return nil
				}
			}

			walkExpr = func(expr ast.Expr, scope *guardScope, mutatedOuter map[string]bool) {
				if expr == nil {
					return
				}
				switch e := expr.(type) {
				case *ast.ParenExpr:
					walkExpr(e.X, scope, mutatedOuter)
				case *ast.UnaryExpr:
					walkExpr(e.X, scope, mutatedOuter)
				case *ast.BinaryExpr:
					walkExpr(e.X, scope, mutatedOuter)
					walkExpr(e.Y, scope, mutatedOuter)
				case *ast.SelectorExpr:
					walkExpr(e.X, scope, mutatedOuter)
				case *ast.IndexExpr:
					walkExpr(e.X, scope, mutatedOuter)
					walkExpr(e.Index, scope, mutatedOuter)
				case *ast.SliceExpr:
					walkExpr(e.X, scope, mutatedOuter)
					walkExpr(e.Low, scope, mutatedOuter)
					walkExpr(e.High, scope, mutatedOuter)
					walkExpr(e.Max, scope, mutatedOuter)
				case *ast.TypeAssertExpr:
					walkExpr(e.X, scope, mutatedOuter)
				case *ast.StarExpr:
					walkExpr(e.X, scope, mutatedOuter)
				case *ast.CompositeLit:
					for _, elt := range e.Elts {
						walkExpr(elt, scope, mutatedOuter)
					}
				case *ast.KeyValueExpr:
					walkExpr(e.Key, scope, mutatedOuter)
					walkExpr(e.Value, scope, mutatedOuter)
				case *ast.FuncLit:
					// Uninvoked function literal: do not descend into body.
					return
				case *ast.CallExpr:
					if lit, ok := unwrapParens(e.Fun).(*ast.FuncLit); ok {
						walkBlock(lit.Body, scope.newChild(), mutatedOuter)
					} else {
						walkExpr(e.Fun, scope, mutatedOuter)
					}
					if sel, ok := e.Fun.(*ast.SelectorExpr); ok {
						if ident, ok := sel.X.(*ast.Ident); ok && ident.Name == "t" && sel.Sel.Name == "Run" && len(e.Args) >= 2 {
							for i, arg := range e.Args {
								if i == 1 {
									if lit, ok := unwrapParens(arg).(*ast.FuncLit); ok {
										walkBlock(lit.Body, scope.newChild(), mutatedOuter)
										continue
									}
								}
								walkExpr(arg, scope, mutatedOuter)
							}
							return
						}
					}
					for _, arg := range e.Args {
						walkExpr(arg, scope, mutatedOuter)
					}
					sel, ok := e.Fun.(*ast.SelectorExpr)
					if !ok {
						return
					}
					var cbLabel string
					var cbClaims []string
					var cbExpr ast.Expr
					switch {
					case sel.Sel.Name == "Step" && len(e.Args) >= 3:
						matchedSteps[e] = true
						cbLabel = "Step"
						cbClaims = blockClaimLiterals(e.Args[1])
						cbExpr = e.Args[len(e.Args)-1]
					case sel.Sel.Name == "Run" && len(e.Args) == 1:
						flowCall := resolveFlowCall(sel.X, scope)
						if flowCall == nil {
							return
						}
						matchedFlows[flowCall] = true
						cbLabel = "Flow.Run"
						cbClaims = blockClaimLiterals(flowCall.Args[1])
						cbExpr = e.Args[0]
					default:
						return
					}
					// Computed claim IDs (e.g. `[]string{st.claim}` inside a claiming suite)
					// must still be checked against the function's claim set.
					if len(cbClaims) == 0 {
						cbClaims = fnClaims
					}
					if !callbackHasAction(cbExpr, scope) {
						badCallbackFound = true
						findings = append(findings, fakeSimulatorFinding{
							file:     relSlash,
							function: fn.Name.Name + "." + cbLabel,
							line:     fset.Position(e.Pos()).Line,
							claims:   cbClaims,
						})
					}
				}
			}

			applyAssignment := func(isDefine bool, lhs []ast.Expr, rhs []ast.Expr, scope *guardScope, mutatedOuter map[string]bool) {
				for _, r := range rhs {
					walkExpr(r, scope, mutatedOuter)
				}
				// Evaluate all RHS bindings in parallel before updating LHS (Go semantics).
				lits := make([]*ast.FuncLit, len(lhs))
				flows := make([]*ast.CallExpr, len(lhs))
				if len(rhs) == len(lhs) {
					for i, r := range rhs {
						lits[i] = resolveFuncLit(r, scope)
						flows[i] = resolveFlowCall(r, scope)
					}
				}
				for i, l := range lhs {
					ident, ok := l.(*ast.Ident)
					if !ok || ident.Name == "_" {
						continue
					}
					if isDefine {
						scope.define(ident.Name, lits[i], flows[i])
					} else {
						scope.assign(ident.Name, lits[i], flows[i], mutatedOuter)
					}
				}
			}

			walkBranchStmts := func(base *guardScope, parentMutated map[string]bool, branches [][]ast.Stmt) {
				branchMutated := make(map[string]bool)
				for _, stmts := range branches {
					child := base.newChild()
					childMutated := make(map[string]bool)
					for _, st := range stmts {
						walkStmt(st, child, childMutated)
					}
					for name := range childMutated {
						if base.has(name) {
							branchMutated[name] = true
						}
					}
				}
				for name := range branchMutated {
					base.invalidate(name, parentMutated)
				}
			}

			walkStmt = func(stmt ast.Stmt, scope *guardScope, mutatedOuter map[string]bool) {
				if stmt == nil {
					return
				}
				switch s := stmt.(type) {
				case *ast.BlockStmt:
					walkBlock(s, scope.newChild(), mutatedOuter)
				case *ast.ExprStmt:
					walkExpr(s.X, scope, mutatedOuter)
				case *ast.GoStmt:
					if s.Call != nil {
						for _, arg := range s.Call.Args {
							walkExpr(arg, scope, mutatedOuter)
						}
						if lit, ok := unwrapParens(s.Call.Fun).(*ast.FuncLit); ok {
							goScope := scope.newChild()
							goMut := make(map[string]bool)
							walkBlock(lit.Body, goScope, goMut)
							for name := range goMut {
								if scope.has(name) {
									scope.invalidate(name, mutatedOuter)
								}
							}
						} else {
							walkExpr(s.Call, scope, mutatedOuter)
						}
					}
				case *ast.DeferStmt:
					if s.Call != nil {
						for _, arg := range s.Call.Args {
							walkExpr(arg, scope, mutatedOuter)
						}
						if lit, ok := unwrapParens(s.Call.Fun).(*ast.FuncLit); ok {
							// Deferred closure runs only when the enclosing function returns,
							// so its mutations must never leak into subsequent synchronous state.
							deferScope := scope.newChild()
							deferMut := make(map[string]bool)
							walkBlock(lit.Body, deferScope, deferMut)
						} else {
							walkExpr(s.Call, scope, mutatedOuter)
						}
					}
				case *ast.ReturnStmt:
					for _, r := range s.Results {
						walkExpr(r, scope, mutatedOuter)
					}
				case *ast.SendStmt:
					walkExpr(s.Chan, scope, mutatedOuter)
					walkExpr(s.Value, scope, mutatedOuter)
				case *ast.IncDecStmt:
					walkExpr(s.X, scope, mutatedOuter)
				case *ast.AssignStmt:
					applyAssignment(s.Tok == token.DEFINE, s.Lhs, s.Rhs, scope, mutatedOuter)
				case *ast.DeclStmt:
					gd, ok := s.Decl.(*ast.GenDecl)
					if !ok || gd.Tok != token.VAR {
						return
					}
					for _, sp := range gd.Specs {
						vs, ok := sp.(*ast.ValueSpec)
						if !ok {
							continue
						}
						lhs := make([]ast.Expr, len(vs.Names))
						for i, name := range vs.Names {
							lhs[i] = name
						}
						applyAssignment(true, lhs, vs.Values, scope, mutatedOuter)
					}
				case *ast.IfStmt:
					ifScope := scope.newChild()
					if s.Init != nil {
						walkStmt(s.Init, ifScope, mutatedOuter)
					}
					walkExpr(s.Cond, ifScope, mutatedOuter)
					var branches [][]ast.Stmt
					if s.Body != nil {
						branches = append(branches, s.Body.List)
					}
					if s.Else != nil {
						if eb, ok := s.Else.(*ast.BlockStmt); ok {
							branches = append(branches, eb.List)
						} else {
							branches = append(branches, []ast.Stmt{s.Else})
						}
					}
					walkBranchStmts(ifScope, mutatedOuter, branches)
				case *ast.ForStmt:
					loopScope := scope.newChild()
					if s.Init != nil {
						walkStmt(s.Init, loopScope, mutatedOuter)
					}
					walkExpr(s.Cond, loopScope, mutatedOuter)
					var bodyStmts []ast.Stmt
					if s.Body != nil {
						bodyStmts = append(bodyStmts, s.Body.List...)
					}
					if s.Post != nil {
						bodyStmts = append(bodyStmts, s.Post)
					}
					if len(bodyStmts) > 0 {
						walkBranchStmts(loopScope, mutatedOuter, [][]ast.Stmt{bodyStmts})
					}
				case *ast.RangeStmt:
					loopScope := scope.newChild()
					walkExpr(s.X, loopScope, mutatedOuter)
					if s.Key != nil {
						if ident, ok := s.Key.(*ast.Ident); ok && ident.Name != "_" {
							if s.Tok == token.DEFINE {
								loopScope.define(ident.Name, nil, nil)
							} else {
								loopScope.assign(ident.Name, nil, nil, mutatedOuter)
							}
						}
					}
					if s.Value != nil {
						if ident, ok := s.Value.(*ast.Ident); ok && ident.Name != "_" {
							if s.Tok == token.DEFINE {
								loopScope.define(ident.Name, nil, nil)
							} else {
								loopScope.assign(ident.Name, nil, nil, mutatedOuter)
							}
						}
					}
					if s.Body != nil {
						walkBranchStmts(loopScope, mutatedOuter, [][]ast.Stmt{s.Body.List})
					}
				case *ast.SwitchStmt:
					swScope := scope.newChild()
					if s.Init != nil {
						walkStmt(s.Init, swScope, mutatedOuter)
					}
					walkExpr(s.Tag, swScope, mutatedOuter)
					if s.Body != nil {
						var branches [][]ast.Stmt
						for _, cs := range s.Body.List {
							if cc, ok := cs.(*ast.CaseClause); ok {
								for _, ex := range cc.List {
									walkExpr(ex, swScope, mutatedOuter)
								}
								branches = append(branches, cc.Body)
							}
						}
						walkBranchStmts(swScope, mutatedOuter, branches)
					}
				case *ast.TypeSwitchStmt:
					swScope := scope.newChild()
					if s.Init != nil {
						walkStmt(s.Init, swScope, mutatedOuter)
					}
					if s.Assign != nil {
						walkStmt(s.Assign, swScope, mutatedOuter)
					}
					if s.Body != nil {
						var branches [][]ast.Stmt
						for _, cs := range s.Body.List {
							if cc, ok := cs.(*ast.CaseClause); ok {
								branches = append(branches, cc.Body)
							}
						}
						walkBranchStmts(swScope, mutatedOuter, branches)
					}
				case *ast.SelectStmt:
					if s.Body != nil {
						branchMutated := make(map[string]bool)
						for _, cs := range s.Body.List {
							if cc, ok := cs.(*ast.CommClause); ok {
								caseScope := scope.newChild()
								caseMut := make(map[string]bool)
								if cc.Comm != nil {
									walkStmt(cc.Comm, caseScope, caseMut)
								}
								for _, st := range cc.Body {
									walkStmt(st, caseScope, caseMut)
								}
								for name := range caseMut {
									if scope.has(name) {
										branchMutated[name] = true
									}
								}
							}
						}
						for name := range branchMutated {
							scope.invalidate(name, mutatedOuter)
						}
					}
				case *ast.LabeledStmt:
					walkStmt(s.Stmt, scope, mutatedOuter)
				}
			}

			walkBlock = func(block *ast.BlockStmt, scope *guardScope, mutatedOuter map[string]bool) {
				if block == nil {
					return
				}
				for _, st := range block.List {
					walkStmt(st, scope, mutatedOuter)
				}
			}

			rootScope := newGuardScope(nil)
			walkBlock(fn.Body, rootScope, nil)

			// Reject unresolved/abandoned claiming Flow builders and uninvoked Step
			// registrations when fnBacked is true (including when hidden inside closures).
			if fnBacked {
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					call, ok := n.(*ast.CallExpr)
					if !ok {
						return true
					}
					sel, ok := call.Fun.(*ast.SelectorExpr)
					if !ok {
						return true
					}
					switch {
					case sel.Sel.Name == "Flow" && len(call.Args) >= 2 && !matchedFlows[call]:
						fcClaims := blockClaimLiterals(call.Args[1])
						if len(fcClaims) == 0 {
							fcClaims = fnClaims
						}
						badCallbackFound = true
						findings = append(findings, fakeSimulatorFinding{
							file:     relSlash,
							function: fn.Name.Name + ".Flow",
							line:     fset.Position(call.Pos()).Line,
							claims:   fcClaims,
						})
					case sel.Sel.Name == "Step" && len(call.Args) >= 3 && !matchedSteps[call]:
						stClaims := blockClaimLiterals(call.Args[1])
						if len(stClaims) == 0 {
							stClaims = fnClaims
						}
						badCallbackFound = true
						findings = append(findings, fakeSimulatorFinding{
							file:     relSlash,
							function: fn.Name.Name + ".Step",
							line:     fset.Position(call.Pos()).Line,
							claims:   stClaims,
						})
					}
					return true
				})
			}
			if !badCallbackFound && !fnBacked {
				findings = append(findings, fakeSimulatorFinding{
					file:     relSlash,
					function: fn.Name.Name,
					line:     fset.Position(fn.Pos()).Line,
					claims:   fnClaims,
				})
			}
		}

		// If claims appear ONLY outside function bodies (e.g. package-level var or comment),
		// keep the file-level real-harness check for that file.
		if !sawFuncClaim {
			if !blockHasRealHarnessAST(fileNode, true) && !blockCallsAnyHelperAST(fileNode, helpers, true) {
				findings = append(findings, fakeSimulatorFinding{
					file:   relSlash,
					claims: claims,
				})
			}
		}
		return nil
	})
	return findings, err
}

func scanDuplicateSuiteClaims(suitesDir, stepsDir string) (map[string][]string, error) {
	refs := make(map[string][]string)

	err := filepath.WalkDir(suitesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(suitesDir, path)
		relSlash := filepath.ToSlash(rel)

		switch {
		case strings.HasSuffix(d.Name(), ".journey.yaml"):
			sp, _, parseErr := spec.LoadAndValidateSpec(path, stepsDir)
			if parseErr != nil {
				return fmt.Errorf("parse %s: %w", relSlash, parseErr)
			}
			for _, sc := range sp.Scenarios {
				seen := make(map[string]bool)
				for _, cid := range sc.Cases {
					seen[cid] = true
				}
				for _, st := range sc.Steps {
					for _, cid := range st.Cases {
						seen[cid] = true
					}
				}
				for cid := range seen {
					if caseStepClaimRe.MatchString(cid) {
						refs[cid] = append(refs[cid], relSlash+"#"+sc.ID)
					}
				}
			}
		case isGuardedGoFile(d.Name()):
			raw, readErr := os.ReadFile(path)
			if readErr != nil {
				return readErr
			}
			for _, m := range goClaimCallRe.FindAllStringSubmatch(string(raw), -1) {
				for _, cid := range uniqueSorted(caseStepClaimRe.FindAllString(m[1], -1)) {
					refs[cid] = append(refs[cid], relSlash)
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	dups := make(map[string][]string)
	for cid, locations := range refs {
		sort.Strings(locations)
		if len(locations) > 1 {
			dups[cid] = locations
		}
	}
	return dups, nil
}

func stringSliceArg(m map[string]any, key string) []string {
	if m == nil {
		return nil
	}
	raw, ok := m[key]
	if !ok {
		return nil
	}
	switch v := raw.(type) {
	case []string:
		return v
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			if s, ok := item.(string); ok {
				out = append(out, s)
			}
		}
		return out
	default:
		return nil
	}
}

func isBoilerplateStep(st spec.StepSpec) bool {
	if st.Uses != "" {
		return boilerplateUses[st.Uses]
	}
	if st.CLI != nil {
		args := stringSliceArg(st.CLI, "args")
		for _, a := range args {
			if a == "--help" || a == "-h" || a == "version" {
				return true
			}
		}
		for i := 0; i < len(args)-1; i++ {
			if args[i] == "marketplace" && (args[i+1] == "install" || args[i+1] == "add" || args[i+1] == "remove" || args[i+1] == "uninstall") {
				return true
			}
		}
	}
	if st.HTTP != nil {
		rawURL, _ := st.HTTP["url"].(string)
		if rawURL != "" {
			if u, err := url.Parse(rawURL); err == nil {
				p := strings.TrimRight(u.Path, "/")
				if p == "/health" || p == "/ready" || p == "/healthz" {
					return true
				}
			} else {
				for _, suffix := range []string{"/health", "/ready", "/healthz"} {
					if strings.HasSuffix(strings.TrimRight(rawURL, "/"), suffix) {
						return true
					}
				}
			}
		}
	}
	if st.FS != nil {
		action, _ := st.FS["action"].(string)
		switch strings.ToLower(strings.TrimSpace(action)) {
		case "write", "writefile", "mkdir", "rm", "copy", "remove", "touch", "stat":
			return true
		}
	}
	if st.Git != nil {
		action, _ := st.Git["action"].(string)
		switch strings.ToLower(strings.TrimSpace(action)) {
		case "init", "add", "commit", "commitall", "config", "checkout", "branch":
			return true
		}
	}
	return false
}

func hasNonEmptyExpect(e *spec.ExpectSpec) bool {
	if e == nil {
		return false
	}
	return e.ExitCode != nil ||
		e.Status != nil ||
		len(e.Contains) > 0 ||
		len(e.NotContains) > 0 ||
		len(e.Equals) > 0 ||
		len(e.JSONPath) > 0
}

func isSubstantiveStep(st spec.StepSpec, loadedSteps map[string]*spec.CompositeStepSpec) bool {
	if isBoilerplateStep(st) {
		return false
	}
	if st.Uses != "" {
		comp, ok := loadedSteps[st.Uses]
		if !ok || comp == nil {
			return false
		}
		for _, inner := range comp.Steps {
			if isSubstantiveStep(inner, nil) {
				return true
			}
		}
		return false
	}
	return st.Playwright != nil || hasNonEmptyExpect(st.Expect) || isSelfAssertingStep(st)
}

func isSelfAssertingStep(st spec.StepSpec) bool {
	if st.FS != nil {
		action, _ := st.FS["action"].(string)
		switch strings.ToLower(strings.TrimSpace(action)) {
		case "assert-contains", "assert-absent", "assert-exists", "assert-json":
			return true
		}
	}
	return false
}

func isProductInvokingStep(st spec.StepSpec, loadedSteps map[string]*spec.CompositeStepSpec) bool {
	if st.Uses != "" {
		comp, ok := loadedSteps[st.Uses]
		if !ok || comp == nil {
			return false
		}
		for _, inner := range comp.Steps {
			if isProductInvokingStep(inner, nil) {
				return true
			}
		}
		return false
	}
	if st.CLI != nil {
		args := stringSliceArg(st.CLI, "args")
		for _, a := range args {
			if a == "--help" || a == "-h" || a == "version" {
				return false
			}
		}
		return true
	}
	if st.HTTP != nil {
		rawURL, _ := st.HTTP["url"].(string)
		if rawURL != "" {
			if u, err := url.Parse(rawURL); err == nil {
				p := strings.TrimRight(u.Path, "/")
				if p == "/health" || p == "/ready" || p == "/healthz" {
					return false
				}
			} else {
				for _, suffix := range []string{"/health", "/ready", "/healthz"} {
					if strings.HasSuffix(strings.TrimRight(rawURL, "/"), suffix) {
						return false
					}
				}
			}
		}
		return true
	}
	return st.MCP != nil || st.PTY != nil || st.Playwright != nil || st.Host != nil
}

func scanPotemkinSpecs(suitesDir, stepsDir string) ([]string, error) {
	var findings []string
	err := filepath.WalkDir(suitesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".journey.yaml") {
			return nil
		}
		rel, _ := filepath.Rel(suitesDir, path)
		relSlash := filepath.ToSlash(rel)
		sp, loadedSteps, parseErr := spec.LoadAndValidateSpec(path, stepsDir)
		if parseErr != nil {
			return fmt.Errorf("parse %s: %w", relSlash, parseErr)
		}
		for _, sc := range sp.Scenarios {
			hasProduct := false
			substantive := 0
			for _, st := range sc.Steps {
				if isProductInvokingStep(st, loadedSteps) {
					hasProduct = true
				}
				if isSubstantiveStep(st, loadedSteps) {
					substantive++
				}
			}
			if !hasProduct || substantive == 0 {
				findings = append(findings, fmt.Sprintf("%s#%s", relSlash, sc.ID))
			}
		}
		return nil
	})
	sort.Strings(findings)
	return findings, err
}

func uniqueSorted(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out
}

func scanDeadExecCommandRefs(suitesDir string) ([]string, error) {
	var findings []string
	err := filepath.WalkDir(suitesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") {
			return nil
		}
		fset := token.NewFileSet()
		fileNode, parseErr := parser.ParseFile(fset, path, nil, 0)
		if parseErr != nil {
			return fmt.Errorf("parse %s: %w", path, parseErr)
		}
		rel, _ := filepath.Rel(suitesDir, path)
		relSlash := filepath.ToSlash(rel)
		ast.Inspect(fileNode, func(n ast.Node) bool {
			assign, ok := n.(*ast.AssignStmt)
			if !ok {
				return true
			}
			for i, lhs := range assign.Lhs {
				ident, ok := lhs.(*ast.Ident)
				if !ok || ident.Name != "_" || i >= len(assign.Rhs) {
					continue
				}
				rhs := unwrapParens(assign.Rhs[i])
				var sel *ast.SelectorExpr
				switch r := rhs.(type) {
				case *ast.SelectorExpr:
					sel = r
				case *ast.CallExpr:
					if s, ok := unwrapParens(r.Fun).(*ast.SelectorExpr); ok {
						sel = s
					}
				}
				if sel == nil {
					continue
				}
				pkg, ok := sel.X.(*ast.Ident)
				if ok && pkg.Name == "exec" && (sel.Sel.Name == "Command" || sel.Sel.Name == "CommandContext") {
					findings = append(findings, fmt.Sprintf("%s:%d: dead `_ = exec.%s` marker", relSlash, fset.Position(assign.Pos()).Line, sel.Sel.Name))
				}
			}
			return true
		})
		return nil
	})
	return findings, err
}

func TestNoDeadExecCommandRefsInSuites(t *testing.T) {
	findings, err := scanDeadExecCommandRefs(suitesRootDir(t))
	if err != nil {
		t.Fatalf("scanDeadExecCommandRefs failed: %v", err)
	}
	if len(findings) > 0 {
		t.Fatalf("detected dead `_ = exec.Command*` bypass marker(s) in tools/kb-journey/suites/:\n  - %s", strings.Join(findings, "\n  - "))
	}
}

func TestNoFakeSimulatorsClaimingCasesInSuites(t *testing.T) {
	findings, err := scanFakeSimulators(suitesRootDir(t))
	if err != nil {
		t.Fatalf("scanFakeSimulators failed: %v", err)
	}
	if len(findings) > 0 {
		var b strings.Builder
		for _, f := range findings {
			loc := f.file
			if f.function != "" {
				loc = fmt.Sprintf("%s:%d (%s)", f.file, f.line, f.function)
			}
			fmt.Fprintf(&b, "\n  - %s: claims=%v fakeMarkers=%v", loc, f.claims, f.markers)
		}
		t.Fatalf("detected fake/unbacked Go simulator(s) claiming product cases in tools/kb-journey/suites/:%s", b.String())
	}
}

func TestNoDuplicateStepClaimsInSuites(t *testing.T) {
	dups, err := scanDuplicateSuiteClaims(suitesRootDir(t), stepsRootDir(t))
	if err != nil {
		t.Fatalf("scanDuplicateSuiteClaims failed: %v", err)
	}
	if len(dups) > 0 {
		ids := make([]string, 0, len(dups))
		for id := range dups {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		var b strings.Builder
		for _, id := range ids {
			fmt.Fprintf(&b, "\n  - %s: %v", id, dups[id])
		}
		t.Fatalf("detected %d duplicate step claim(s) across tools/kb-journey/suites/:%s", len(dups), b.String())
	}
}

func TestNoPotemkinJourneySpecs(t *testing.T) {
	findings, err := scanPotemkinSpecs(suitesRootDir(t), stepsRootDir(t))
	if err != nil {
		t.Fatalf("scanPotemkinSpecs failed: %v", err)
	}
	if len(findings) > 0 {
		t.Fatalf("detected Potemkin Journey spec(s) with zero substantive behavioral steps: %v", findings)
	}
}

func TestGuardsCatchSyntheticViolations(t *testing.T) {
	t.Run("catches fake simulator claiming product case in _test.go", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad_test
type fakePlatformState struct{}
func TestFake(t *testing.T) {
	suite.Flow("fake", []string{"S-999.1"})
}
`
		if err := os.WriteFile(filepath.Join(dir, "bad_test.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 {
			t.Fatalf("expected 1 finding, got %+v", findings)
		}
	})

	t.Run("catches fake simulator claiming product case in _suite.go", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad
func NewBadSuite() {
	suite.Step("fake", []string{"S-998.1"}, nil)
}
`
		if err := os.WriteFile(filepath.Join(dir, "bad_suite.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 {
			t.Fatalf("expected 1 finding for _suite.go without real harness, got %+v", findings)
		}
	})

	t.Run("catches duplicate claim across YAML and _suite.go", func(t *testing.T) {
		dir := t.TempDir()
		y := `schema: kb.journey-spec/v1
name: dup-demo
scenarios:
  - id: s1
    name: s1
    cases: [S-900.1]
    steps:
      - name: check
        cli: {command: kb, args: [status]}
`
		g := `package dup
func NewDupSuite() {
	suite.Flow("dup", []string{"S-900.1"})
}
`
		if err := os.WriteFile(filepath.Join(dir, "a.journey.yaml"), []byte(y), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "b_suite.go"), []byte(g), 0o600); err != nil {
			t.Fatal(err)
		}
		dups, err := scanDuplicateSuiteClaims(dir, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(dups["S-900.1"]) != 2 {
			t.Fatalf("expected S-900.1 duplicate across YAML and _suite.go, got %+v", dups)
		}
	})

	t.Run("catches Potemkin journey spec with only install, help, and uninstall", func(t *testing.T) {
		dir := t.TempDir()
		stepsDir := filepath.Join(dir, "steps")
		if err := os.MkdirAll(stepsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		installStep := `schema: kb.journey-step/v1
name: install-plugin
steps:
  - id: inst
    name: install
    cli: {command: kb, args: [marketplace, install, demo]}
`
		if err := os.WriteFile(filepath.Join(stepsDir, "install-plugin.step.yaml"), []byte(installStep), 0o600); err != nil {
			t.Fatal(err)
		}
		suitesDir := filepath.Join(dir, "suites")
		if err := os.MkdirAll(suitesDir, 0o700); err != nil {
			t.Fatal(err)
		}
		potemkin := `schema: kb.journey-spec/v1
name: potemkin-demo
scenarios:
  - id: smoke
    name: smoke
    cases: [S-901.1]
    steps:
      - id: install
        name: install
        uses: steps/install-plugin
      - id: help
        name: help
        cli: {command: kb, args: [demo, --help]}
      - id: remove
        name: remove
        cli: {command: kb, args: [marketplace, remove, demo]}
`
		if err := os.WriteFile(filepath.Join(suitesDir, "potemkin.journey.yaml"), []byte(potemkin), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanPotemkinSpecs(suitesDir, stepsDir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0] != "potemkin.journey.yaml#smoke" {
			t.Fatalf("expected potemkin.journey.yaml#smoke flagged, got %+v", findings)
		}
	})

	t.Run("rejects node --check as insufficient real harness", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad_test
import (
	"os/exec"
	"testing"
)
func TestSyntaxOnly(t *testing.T) {
	// Claims S-997.1 using only syntax check
	_ = exec.Command("node", "--check", "x.mjs")
}
`
		if err := os.WriteFile(filepath.Join(dir, "syntax_only_test.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0].file != "syntax_only_test.go" {
			t.Fatalf("expected syntax_only_test.go flagged, got %+v", findings)
		}
	})

	t.Run("catches inline marketplace install and help only", func(t *testing.T) {
		dir := t.TempDir()
		suitesDir := filepath.Join(dir, "suites")
		if err := os.MkdirAll(suitesDir, 0o700); err != nil {
			t.Fatal(err)
		}
		inlinePotemkin := `schema: kb.journey-spec/v1
name: inline-potemkin
scenarios:
  - id: install-and-help
    name: install and help
    cases: [S-903.1]
    steps:
      - id: inst
        name: inst
        cli: {command: kb, args: [marketplace, install, demo]}
        expect: {exitCode: 0}
      - id: help
        name: help
        cli: {command: kb, args: [demo, --help]}
        expect: {exitCode: 0}
`
		if err := os.WriteFile(filepath.Join(suitesDir, "inline.journey.yaml"), []byte(inlinePotemkin), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanPotemkinSpecs(suitesDir, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0] != "inline.journey.yaml#install-and-help" {
			t.Fatalf("expected inline.journey.yaml#install-and-help flagged, got %+v", findings)
		}
	})

	t.Run("catches install-plugin plus fs write plus help only", func(t *testing.T) {
		dir := t.TempDir()
		stepsDir := filepath.Join(dir, "steps")
		if err := os.MkdirAll(stepsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		installStep := `schema: kb.journey-step/v1
name: install-plugin
steps:
  - id: inst
    name: install
    cli: {command: kb, args: [marketplace, install, demo]}
`
		if err := os.WriteFile(filepath.Join(stepsDir, "install-plugin.step.yaml"), []byte(installStep), 0o600); err != nil {
			t.Fatal(err)
		}
		suitesDir := filepath.Join(dir, "suites")
		if err := os.MkdirAll(suitesDir, 0o700); err != nil {
			t.Fatal(err)
		}
		setupPotemkin := `schema: kb.journey-spec/v1
name: setup-potemkin
scenarios:
  - id: setup-and-help
    name: setup and help
    cases: [S-904.1]
    steps:
      - id: install
        name: install
        uses: steps/install-plugin
      - id: write-cfg
        name: write cfg
        fs: {action: write, path: cfg.json, content: "{}"}
        expect: {exitCode: 0}
      - id: help
        name: help
        cli: {command: kb, args: [demo, --help]}
        expect: {exitCode: 0}
`
		if err := os.WriteFile(filepath.Join(suitesDir, "setup.journey.yaml"), []byte(setupPotemkin), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanPotemkinSpecs(suitesDir, stepsDir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0] != "setup.journey.yaml#setup-and-help" {
			t.Fatalf("expected setup.journey.yaml#setup-and-help flagged, got %+v", findings)
		}
	})

	t.Run("catches only boilerplate scenario when sibling scenario is substantive", func(t *testing.T) {
		dir := t.TempDir()
		suitesDir := filepath.Join(dir, "suites")
		if err := os.MkdirAll(suitesDir, 0o700); err != nil {
			t.Fatal(err)
		}
		mixed := `schema: kb.journey-spec/v1
name: mixed-demo
scenarios:
  - id: real-flow
    name: real flow
    cases: [S-902.1]
    steps:
      - id: status
        name: status
        cli: {command: kb, args: [status, --json]}
        expect: {exitCode: 0}
  - id: help-only
    name: help only
    cases: [S-902.2]
    steps:
      - id: help
        name: help
        cli: {command: kb, args: [demo, --help]}
`
		if err := os.WriteFile(filepath.Join(suitesDir, "mixed.journey.yaml"), []byte(mixed), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanPotemkinSpecs(suitesDir, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0] != "mixed.journey.yaml#help-only" {
			t.Fatalf("expected only mixed.journey.yaml#help-only flagged, got %+v", findings)
		}
	})

	t.Run("rejects _suite.go that does not call package-local real helper", func(t *testing.T) {
		dir := t.TempDir()
		helper := `package mixedpkg
import "os/exec"
func realExec() {
	_ = exec.Command("kb", "status").Run()
}
func transitivelyReal() {
	realExec()
}
`
		unbacked := `package mixedpkg
func NewUnbackedSuite() {
	suite.Step("unbacked", []string{"S-996.1"}, nil)
}
`
		backed := `package mixedpkg
func NewBackedSuite() {
	suite.Step("backed", []string{"S-996.2"}, func() {
		transitivelyReal()
	})
}
`
		if err := os.WriteFile(filepath.Join(dir, "helpers.go"), []byte(helper), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "unbacked_suite.go"), []byte(unbacked), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "backed_suite.go"), []byte(backed), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0].file != "unbacked_suite.go" {
			t.Fatalf("expected only unbacked_suite.go flagged, got %+v", findings)
		}
	})

	t.Run("catches writeFile, commitAll, and empty expect blocks", func(t *testing.T) {
		dir := t.TempDir()
		suitesDir := filepath.Join(dir, "suites")
		if err := os.MkdirAll(suitesDir, 0o700); err != nil {
			t.Fatal(err)
		}
		specYAML := `schema: kb.journey-spec/v1
name: weak-assertions
scenarios:
  - id: write-and-commit
    name: writeFile and commitAll only
    cases: [S-905.1]
    steps:
      - id: w
        name: write file
        fs: {action: writeFile, path: a.txt, content: "hi"}
        expect: {exitCode: 0}
      - id: c
        name: commit all
        git: {action: commitAll, dir: repo, message: "init"}
        expect: {exitCode: 0}
  - id: empty-expect
    name: empty expect block only
    cases: [S-905.2]
    steps:
      - id: s
        name: status
        cli: {command: kb, args: [status]}
        expect: {}
  - id: nosecret-only
    name: noSecret expect only
    cases: [S-905.3]
    steps:
      - id: s
        name: status
        cli: {command: kb, args: [status]}
        expect: {noSecret: true}
`
		if err := os.WriteFile(filepath.Join(suitesDir, "weak.journey.yaml"), []byte(specYAML), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanPotemkinSpecs(suitesDir, "")
		if err != nil {
			t.Fatal(err)
		}
		want := []string{
			"weak.journey.yaml#empty-expect",
			"weak.journey.yaml#nosecret-only",
			"weak.journey.yaml#write-and-commit",
		}
		if strings.Join(findings, ",") != strings.Join(want, ",") {
			t.Fatalf("expected %v, got %v", want, findings)
		}
	})

	t.Run("rejects discarded exec.Command without execution", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad_test
import (
	"os/exec"
	"testing"
)
func TestDiscarded(t *testing.T) {
	_ = exec.Command("kb", "status")
	suite.Flow("discarded", []string{"S-999.2"})
}
`
		if err := os.WriteFile(filepath.Join(dir, "discarded_test.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0].file != "discarded_test.go" || findings[0].function != "TestDiscarded" {
			t.Fatalf("expected discarded_test.go (TestDiscarded) flagged, got %+v", findings)
		}
	})

	t.Run("rejects claiming function in same file as unrelated real helper", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad_test
import (
	"os/exec"
	"testing"
)
func realHelper() {
	_ = exec.Command("kb", "status").Run()
}
func TestClaimingFake(t *testing.T) {
	_ = "S-999.1"
}
`
		if err := os.WriteFile(filepath.Join(dir, "unrelated_helper_test.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0].file != "unrelated_helper_test.go" || findings[0].function != "TestClaimingFake" {
			t.Fatalf("expected unrelated_helper_test.go (TestClaimingFake) flagged, got %+v", findings)
		}
	})

	t.Run("accepts variable-assigned exec.Command executed in block", func(t *testing.T) {
		dir := t.TempDir()
		good := `package good_test
import (
	"os/exec"
	"testing"
)
func TestExecutedCmd(t *testing.T) {
	cmd := exec.Command("kb", "status")
	_ = cmd.Run()
	_ = "S-999.3"
}
`
		if err := os.WriteFile(filepath.Join(dir, "executed_test.go"), []byte(good), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 0 {
			t.Fatalf("expected executed_test.go to pass, got %+v", findings)
		}
	})

	t.Run("catches fs write plus fs assert-contains with zero product steps", func(t *testing.T) {
		dir := t.TempDir()
		suitesDir := filepath.Join(dir, "suites")
		if err := os.MkdirAll(suitesDir, 0o700); err != nil {
			t.Fatal(err)
		}
		fsOnly := `schema: kb.journey-spec/v1
name: fs-only
scenarios:
  - id: no-product
    name: fs write and assert only
    cases: [S-906.1]
    steps:
      - id: w
        name: write file
        fs: {action: write, path: out.txt, content: "hello"}
      - id: a
        name: assert file
        fs: {action: assert-contains, path: out.txt, content: "hello"}
`
		if err := os.WriteFile(filepath.Join(suitesDir, "fs_only.journey.yaml"), []byte(fsOnly), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanPotemkinSpecs(suitesDir, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0] != "fs_only.journey.yaml#no-product" {
			t.Fatalf("expected fs_only.journey.yaml#no-product flagged, got %+v", findings)
		}
	})

	t.Run("catches fs write plus logs read plus fs assert-contains with zero product steps", func(t *testing.T) {
		dir := t.TempDir()
		suitesDir := filepath.Join(dir, "suites")
		if err := os.MkdirAll(suitesDir, 0o700); err != nil {
			t.Fatal(err)
		}
		logsOnly := `schema: kb.journey-spec/v1
name: logs-only
scenarios:
  - id: read-own-log
    name: write, read log, and assert same fixture
    cases: [S-907.1]
    steps:
      - id: w
        name: write fixture
        fs: {action: write, path: x.log, content: "ok"}
      - id: r
        name: read fixture
        logs: {action: read, path: x.log}
      - id: a
        name: verify fixture
        fs: {action: assert-contains, path: x.log, content: "ok"}
`
		if err := os.WriteFile(filepath.Join(suitesDir, "logs_only.journey.yaml"), []byte(logsOnly), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanPotemkinSpecs(suitesDir, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0] != "logs_only.journey.yaml#read-own-log" {
			t.Fatalf("expected logs_only.journey.yaml#read-own-log flagged, got %+v", findings)
		}
	})

	t.Run("rejects empty claiming suite.Step callback inside real suite function", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad
import "os/exec"
func NewMixedSuite() {
	suite.Step("real", []string{"S-991.1"}, func(ctx *cases.Context) error {
		return exec.Command("kb", "status").Run()
	})
	suite.Step("empty", []string{"S-991.2"}, func(ctx *cases.Context) error {
		return nil
	})
}
`
		if err := os.WriteFile(filepath.Join(dir, "mixed_suite.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0].function != "NewMixedSuite.Step" || len(findings[0].claims) != 1 || findings[0].claims[0] != "S-991.2" {
			t.Fatalf("expected empty S-991.2 callback flagged, got %+v", findings)
		}
	})

	t.Run("rejects empty callback even when suite takes a real harness handle", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad
import "os/exec"
type realSession struct{}
func startRealSession() *realSession {
	_ = exec.Command("kb", "status").Run()
	return &realSession{}
}
func NewHandleSuite(sess *realSession) {
	suite.Step("empty", []string{"S-992.1"}, func(ctx *cases.Context) error {
		return nil
	})
}
func UnusedHandlePlainClaim(sess *realSession) {
	_ = "S-992.2"
}
`
		if err := os.WriteFile(filepath.Join(dir, "handle_suite.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 2 {
			t.Fatalf("expected 2 findings (empty callback + unused handle plain claim), got %+v", findings)
		}
	})

	t.Run("rejects empty fluent Flow.Run and named callbacks", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad
import "os/exec"
func emptyHandler(ctx *cases.Context) error {
	return nil
}
func NewFluentSuite() {
	suite.Step("real", []string{"S-993.1"}, func(ctx *cases.Context) error {
		return exec.Command("kb", "status").Run()
	})
	suite.Flow("empty-flow", []string{"S-993.2"}).Require("x").Run(func(ctx *cases.Context) error {
		return nil
	})
	suite.Step("named-empty", []string{"S-993.3"}, emptyHandler)
}
`
		if err := os.WriteFile(filepath.Join(dir, "fluent_suite.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 2 {
			t.Fatalf("expected 2 findings (Flow.Run + named Step), got %+v", findings)
		}
	})

	t.Run("rejects constructor-only host.NewSession and http.NewRequest without execution", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad
import (
	"context"
	"net/http"
	"os/exec"
)
func NewConstructorOnlySuite() {
	suite.Step("session-only", []string{"S-994.1"}, func(ctx *cases.Context) error {
		_, _ = host.NewSession()
		return nil
	})
	suite.Step("request-only", []string{"S-994.2"}, func(ctx *cases.Context) error {
		_, _ = http.NewRequestWithContext(context.Background(), "GET", "http://127.0.0.1:1/health", nil)
		return nil
	})
	suite.Step("real", []string{"S-994.3"}, func(ctx *cases.Context) error {
		return exec.Command("kb", "status").Run()
	})
}
`
		if err := os.WriteFile(filepath.Join(dir, "ctor_suite.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 2 {
			t.Fatalf("expected 2 constructor-only findings, got %+v", findings)
		}
	})

	t.Run("rejects stored Flow builder, uninvoked nested closure, and sync.Once.Do", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad
import (
	"os/exec"
	"sync"
)
type realSession struct{}
func startRealSession() *realSession {
	_ = exec.Command("kb", "status").Run()
	return &realSession{}
}
func NewBypassSuite(sess *realSession) {
	suite.Step("real", []string{"S-995.1"}, func(ctx *cases.Context) error {
		return exec.Command("kb", "status").Run()
	})
	flow := suite.Flow("stored-empty", []string{"S-995.2"})
	flow = flow.Require("x")
	flow.Run(func(ctx *cases.Context) error {
		return nil
	})
	suite.Step("uninvoked-closure", []string{"S-995.3"}, func(ctx *cases.Context) error {
		_ = func() error {
			return exec.Command("kb", "status").Run()
		}
		return nil
	})
	var once sync.Once
	suite.Step("sync-once", []string{"S-995.4"}, func(ctx *cases.Context) error {
		once.Do(func() {})
		return nil
	})
}
func SyncOnceOnlyPlain(sess *realSession) {
	var once sync.Once
	once.Do(func() {})
	_ = "S-995.5"
}
`
		if err := os.WriteFile(filepath.Join(dir, "bypass_suite.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 4 {
			t.Fatalf("expected 4 bypass findings (stored Flow + uninvoked closure + sync.Once callback + sync.Once plain), got %+v", findings)
		}
	})

	t.Run("terminates on reassigned flow and enforces registration-time scope", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad
import "os/exec"
func NewReassignSuite(cond bool) {
	suite.Step("sibling-real", []string{"S-996.0"}, func(ctx *cases.Context) error {
		return exec.Command("kb", "status").Run()
	})
	real := func(ctx *cases.Context) error {
		return exec.Command("kb", "status").Run()
	}
	empty := func(ctx *cases.Context) error {
		return nil
	}
	// P1-A: Reassigned flow variable must terminate and flag only the empty second flow.
	flow := suite.Flow("first", []string{"S-996.1"})
	flow.Run(real)
	flow = suite.Flow("second", []string{"S-996.2"})
	flow.Run(empty)

	// P1-B: Named callback reassigned after Step (or shadowed in inner block) must not inherit later real body.
	cb := func(ctx *cases.Context) error { return nil }
	suite.Step("empty-cb", []string{"S-996.3"}, cb)
	cb = real
	{
		cb := real
		_ = cb
	}
	if cond {
		cb = real
	}

	// P1-C: Abandoned Flow whose only Run sits inside an uninvoked closure must be flagged.
	abandoned := suite.Flow("abandoned", []string{"S-996.4"})
	_ = func() {
		abandoned.Run(real)
	}
}
`
		if err := os.WriteFile(filepath.Join(dir, "reassign_suite.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 3 {
			t.Fatalf("expected 3 findings (S-996.2, S-996.3, S-996.4), got %+v", findings)
		}
		got := make(map[string]string, len(findings))
		for _, f := range findings {
			if len(f.claims) != 1 {
				t.Fatalf("expected single claim per finding, got %+v", f)
			}
			got[f.claims[0]] = f.function
		}
		if got["S-996.2"] != "NewReassignSuite.Flow.Run" || got["S-996.3"] != "NewReassignSuite.Step" || got["S-996.4"] != "NewReassignSuite.Flow" {
			t.Fatalf("unexpected finding map: %+v", got)
		}
	})

	t.Run("preserves branch init scope, isolates defer mutations, and flags uninvoked Step", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad
import "os/exec"
func NewV8ScopeSuite(cond bool) {
	suite.Step("sibling-real", []string{"S-997.0"}, func(ctx *cases.Context) error {
		return exec.Command("kb", "status").Run()
	})
	real := func(ctx *cases.Context) error {
		return exec.Command("kb", "status").Run()
	}
	empty := func(ctx *cases.Context) error {
		return nil
	}

	// P1-1: if-init shadows outer real callback with empty.
	cb := real
	if cb := empty; cond {
		suite.Step("empty-if-init", []string{"S-997.1"}, cb)
	}

	// P1-2: defer assignment must not grant execution evidence before Step runs.
	cb2 := empty
	defer func() { cb2 = real }()
	suite.Step("empty-defer", []string{"S-997.2"}, cb2)

	// P1-3: uninvoked closure hiding an entire Step registration must be flagged.
	_ = func() {
		suite.Step("never-registered", []string{"S-997.3"}, empty)
	}

	// for-post must not execute before the loop body.
	cb3 := empty
	for ; cond; cb3 = real {
		suite.Step("empty-for-post", []string{"S-997.4"}, cb3)
	}
}
`
		if err := os.WriteFile(filepath.Join(dir, "v8_scope_suite.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 4 {
			t.Fatalf("expected 4 findings (S-997.1..S-997.4), got %+v", findings)
		}
		got := make(map[string]string, len(findings))
		for _, f := range findings {
			if len(f.claims) != 1 {
				t.Fatalf("expected single claim per finding, got %+v", f)
			}
			got[f.claims[0]] = f.function
		}
		for _, claim := range []string{"S-997.1", "S-997.2", "S-997.3", "S-997.4"} {
			if got[claim] != "NewV8ScopeSuite.Step" {
				t.Fatalf("expected %s flagged as NewV8ScopeSuite.Step, got %+v", claim, got)
			}
		}
	})

	t.Run("rejects dead _ = exec.Command and _ = exec.CommandContext markers", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad
import "os/exec"
func TestDeadMarker() {
	_ = exec.Command
	_ = exec.CommandContext
	_ = exec.Command("echo", "never-run")
}
`
		if err := os.WriteFile(filepath.Join(dir, "dead_marker_test.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanDeadExecCommandRefs(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 3 {
			t.Fatalf("expected 3 dead exec.Command findings, got %+v", findings)
		}
	})
}
