package audit

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/workspace"
)

type yamlSchemaNode struct {
	fields     map[string]yamlSchemaNode
	mapValue   *yamlSchemaNode // for map<string, T>
	seqItem    *yamlSchemaNode // for []T
	singleOrSq *yamlSchemaNode // for yamlTask (single object or []variant)
	anyValue   bool            // freeform map/scalar
}

func devkitYAMLSchema() yamlSchemaNode {
	leaf := yamlSchemaNode{anyValue: true}

	categoryNode := yamlSchemaNode{fields: map[string]yamlSchemaNode{
		"match":        leaf,
		"language":     leaf,
		"preset":       leaf,
		"releaseLane":  leaf,
		"defaultBuild": leaf,
	}}
	categoriesMap := yamlSchemaNode{mapValue: &categoryNode}

	taskVariantNode := yamlSchemaNode{fields: map[string]yamlSchemaNode{
		"categories": leaf,
		"packages":   leaf,
		"manualOnly": leaf,
		"command":    leaf,
		"inputs":     leaf,
		"outputs":    leaf,
		"deps":       leaf,
		"cache":      leaf,
	}}
	taskNode := yamlSchemaNode{singleOrSq: &taskVariantNode}

	presetNode := yamlSchemaNode{fields: map[string]yamlSchemaNode{
		"extends":  leaf,
		"language": leaf,
		"package_json": {fields: map[string]yamlSchemaNode{
			"required_scripts":  leaf,
			"required_dev_deps": leaf,
			"required_fields":   leaf,
			"type":              leaf,
			"engines":           leaf,
		}},
		"tsconfig": {fields: map[string]yamlSchemaNode{
			"must_extend_pattern": leaf,
			"forbid_paths":        leaf,
		}},
		"tsup": {fields: map[string]yamlSchemaNode{
			"must_use_preset":        leaf,
			"dts_required":           leaf,
			"tsconfig_must_be_build": leaf,
			"preset_pattern":         leaf,
			"must_import_pattern":    leaf,
		}},
		"eslint": {fields: map[string]yamlSchemaNode{
			"must_use_preset":     leaf,
			"must_import_pattern": leaf,
		}},
		"structure": {fields: map[string]yamlSchemaNode{
			"required_files": leaf,
		}},
		"dependencies": {fields: map[string]yamlSchemaNode{
			"check_links":          leaf,
			"check_circular":       leaf,
			"allowed_kb_deps":      leaf,
			"forbidden_kb_deps":    leaf,
			"allowed_kb_imports":   leaf,
			"forbidden_kb_imports": leaf,
			"allowed_deps":         leaf,
			"forbidden_deps":       leaf,
			"allowed_imports":      leaf,
			"forbidden_imports":    leaf,
			"isolate_peers":        leaf,
		}},
	}}

	customCheckNode := yamlSchemaNode{fields: map[string]yamlSchemaNode{
		"name":            leaf,
		"run":             leaf,
		"fix":             leaf,
		"on":              leaf,
		"language":        leaf,
		"categories":      leaf,
		"anchor_packages": leaf,
		"requires_build":  leaf,
		"scope":           leaf,
		"fast":            leaf,
	}}

	ciZoneNode := yamlSchemaNode{fields: map[string]yamlSchemaNode{
		"id":    leaf,
		"label": leaf,
		"paths": leaf,
	}}

	templateNode := yamlSchemaNode{fields: map[string]yamlSchemaNode{
		"source":  leaf,
		"path":    leaf,
		"package": leaf,
		"url":     leaf,
		"ref":     leaf,
	}}

	syncSourceNode := yamlSchemaNode{fields: map[string]yamlSchemaNode{
		"type":    leaf,
		"package": leaf,
		"path":    leaf,
		"url":     leaf,
		"ref":     leaf,
	}}
	syncTargetNode := yamlSchemaNode{fields: map[string]yamlSchemaNode{
		"source": leaf,
		"from":   leaf,
		"to":     leaf,
		"mode":   leaf,
		"signal": leaf,
	}}

	checkPackNode := yamlSchemaNode{fields: map[string]yamlSchemaNode{
		"enabled": leaf,
		"config":  leaf,
	}}

	return yamlSchemaNode{fields: map[string]yamlSchemaNode{
		"schemaVersion": leaf,
		"version":       leaf,
		"extends":       leaf,
		"coverage":      leaf, // consumed by scripts/merge-coverage.mjs, not Go config loader
		"workspace": {fields: map[string]yamlSchemaNode{
			"packageManager": leaf,
			"discovery":      leaf,
			"categories":     categoriesMap,
			"maxDepth":       leaf,
			"include":        leaf,
			"exclude":        leaf,
		}},
		"categories": categoriesMap,
		"sync": {fields: map[string]yamlSchemaNode{
			"sources": {mapValue: &syncSourceNode},
			"targets": {seqItem: &syncTargetNode},
			"exclude": leaf,
		}},
		"scaffolding": {fields: map[string]yamlSchemaNode{
			"templates": {mapValue: &templateNode},
		}},
		"run": {fields: map[string]yamlSchemaNode{
			"concurrency":        leaf,
			"task_memory_mb":     leaf,
			"category_memory_mb": leaf,
		}},
		"tasks": {mapValue: &taskNode},
		"affected": {fields: map[string]yamlSchemaNode{
			"strategy":   leaf,
			"command":    leaf,
			"fullInputs": leaf,
		}},
		"ciZones": {seqItem: &ciZoneNode},
		"presets": {mapValue: &presetNode},
		"checks": {fields: map[string]yamlSchemaNode{
			"timeout_ms": leaf,
			"packages":   {mapValue: &checkPackNode},
		}},
		"fix": {fields: map[string]yamlSchemaNode{
			"defaultMode": leaf,
		}},
		"reporting": {fields: map[string]yamlSchemaNode{
			"verbose": leaf,
		}},
		"custom_checks": {seqItem: &customCheckNode},
	}}
}

// strictKnownYAMLCheck decodes data using yaml.NewDecoder with KnownFields(true)
// and also walks the AST node tree so every unknown field (not only the first)
// is reported with its YAML line number.
func findPhantomYAMLKeys(data []byte, fileRel string) []Finding {
	findings := make([]Finding, 0)

	// Confirm decoder strictly parses valid YAML first.
	var doc yaml.Node
	dec := yaml.NewDecoder(bytes.NewReader(data))
	dec.KnownFields(true)
	if err := dec.Decode(&doc); err != nil {
		return findings
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) == 0 {
		return findings
	}

	root := doc.Content[0]
	schema := devkitYAMLSchema()
	walkYAMLSchema(root, schema, "", fileRel, &findings)
	return findings
}

func walkYAMLSchema(node *yaml.Node, schema yamlSchemaNode, prefix, fileRel string, out *[]Finding) {
	if node == nil || schema.anyValue {
		return
	}
	switch {
	case schema.singleOrSq != nil:
		if node.Kind == yaml.SequenceNode {
			for i, item := range node.Content {
				walkYAMLSchema(item, *schema.singleOrSq, fmt.Sprintf("%s[%d]", prefix, i), fileRel, out)
			}
			return
		}
		walkYAMLSchema(node, *schema.singleOrSq, prefix, fileRel, out)
	case schema.seqItem != nil:
		if node.Kind != yaml.SequenceNode {
			return
		}
		for i, item := range node.Content {
			walkYAMLSchema(item, *schema.seqItem, fmt.Sprintf("%s[%d]", prefix, i), fileRel, out)
		}
	case schema.mapValue != nil:
		if node.Kind != yaml.MappingNode {
			return
		}
		for i := 0; i+1 < len(node.Content); i += 2 {
			keyNode := node.Content[i]
			valNode := node.Content[i+1]
			nextPrefix := keyNode.Value
			if prefix != "" {
				nextPrefix = prefix + "." + keyNode.Value
			}
			walkYAMLSchema(valNode, *schema.mapValue, nextPrefix, fileRel, out)
		}
	case len(schema.fields) > 0:
		if node.Kind != yaml.MappingNode {
			return
		}
		for i := 0; i+1 < len(node.Content); i += 2 {
			keyNode := node.Content[i]
			valNode := node.Content[i+1]
			path := keyNode.Value
			if prefix != "" {
				path = prefix + "." + keyNode.Value
			}
			childSchema, ok := schema.fields[keyNode.Value]
			if !ok {
				*out = append(*out, newFinding(
					DetectorDeadChecks,
					"AUDIT_PHANTOM_YAML_KEY",
					SeverityError,
					fileRel+":"+path,
					fileRel,
					keyNode.Line,
					fmt.Sprintf("Unknown devkit.yaml key %q is silently ignored by kb-devkit.", path),
					fmt.Sprintf("Remove %q or implement support for it in tools/kb-devkit/internal/config.", path),
				))
				continue
			}
			walkYAMLSchema(valNode, childSchema, path, fileRel, out)
		}
	}
}

var (
	scriptRefRe     = regexp.MustCompile(`(?:^|[\s&|;(])(?:node|python3|python|bash|sh)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|'"<>]+))`)
	goDashCRefRe    = regexp.MustCompile(`\bgo\s+-C\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|'"<>]+))`)
	pnpmRunScriptRe = regexp.MustCompile(`\bpnpm\s+run\s+(?:--[A-Za-z0-9-]+(?:=[^\s]+)?\s+)*([A-Za-z0-9:_-]+)`)
	pnpmBareCmdRe   = regexp.MustCompile(`(?:^|[;&|]\s*|\s&&\s*)\bpnpm\s+([A-Za-z][A-Za-z0-9:_-]*)`)
)

func firstNonEmpty(a, b, c string) string {
	if a != "" {
		return a
	}
	if b != "" {
		return b
	}
	return c
}

func runDeadChecksDetector(ctx *auditContext) ([]Finding, error) {
	findings := make([]Finding, 0)

	// 1. Phantom YAML keys.
	if ctx.configPath != "" {
		if data, err := os.ReadFile(ctx.configPath); err == nil {
			findings = append(findings, findPhantomYAMLKeys(data, ctx.configRel)...)
		}
	}

	if ctx.cfg == nil {
		return findings, nil
	}

	var pkgs []workspace.Package
	if ctx.ws != nil {
		pkgs = ctx.ws.Packages
	}

	// 2. Custom checks: unanchored, zero-match, missing script targets.
	for _, chk := range ctx.cfg.Custom {
		if chk.Scope != "workspace" && len(chk.Categories) == 0 && len(chk.AnchorPackages) == 0 {
			findings = append(findings, newFinding(
				DetectorDeadChecks,
				"AUDIT_UNANCHORED_EXTERNAL_CHECK",
				SeverityWarning,
				"custom_check:"+chk.Name,
				ctx.configRel,
				0,
				fmt.Sprintf("Custom check %q has scope %q with no categories or anchor_packages.", chk.Name, chk.Scope),
				"Set scope: workspace, anchor_packages: [...], or categories: [...] explicitly.",
			))
		}

		if ctx.ws != nil && chk.Scope != "workspace" && (len(chk.Categories) > 0 || len(chk.AnchorPackages) > 0) {
			matched := matchingCustomCheckPackages(pkgs, chk)
			if len(matched) == 0 {
				findings = append(findings, newFinding(
					DetectorDeadChecks,
					"AUDIT_ZERO_MATCH_CUSTOM_CHECK",
					SeverityWarning,
					"custom_check:"+chk.Name,
					ctx.configRel,
					0,
					fmt.Sprintf("Custom check %q matches zero workspace packages.", chk.Name),
					"Update categories/anchor_packages or remove this dead custom check.",
				))
			}
		}

		if ctx.root != "" {
			for _, ref := range extractLocalScriptRefs(chk.Run) {
				full := filepath.Join(ctx.root, filepath.FromSlash(ref))
				if _, err := os.Stat(full); err != nil {
					findings = append(findings, newFinding(
						DetectorDeadChecks,
						"AUDIT_MISSING_SCRIPT_TARGET",
						SeverityError,
						"custom_check:"+chk.Name+":"+ref,
						ctx.configRel,
						0,
						fmt.Sprintf("Custom check %q references missing path %q.", chk.Name, ref),
						fmt.Sprintf("Restore %q or update custom_checks[%s].run.", ref, chk.Name),
					))
				}
			}
		}
	}

	// 3. Task variants: zero-match and missing `pnpm run <script>` targets.
	for taskName, variants := range ctx.cfg.Tasks {
		for i, v := range variants {
			target := fmt.Sprintf("task:%s[%d]", taskName, i)
			if ctx.ws != nil && (len(v.Categories) > 0 || len(v.Packages) > 0) {
				matched := matchingTaskVariantPackages(pkgs, v)
				if len(matched) == 0 {
					findings = append(findings, newFinding(
						DetectorDeadChecks,
						"AUDIT_ZERO_MATCH_TASK_VARIANT",
						SeverityWarning,
						target,
						ctx.configRel,
						0,
						fmt.Sprintf("Task variant %s[%d] matches zero workspace packages.", taskName, i),
						fmt.Sprintf("Update categories/packages on tasks.%s or remove the dead variant.", taskName),
					))
				} else if !strings.Contains(v.Command, "--if-present") {
					for _, scriptName := range extractPnpmScripts(v.Command) {
						missing := packagesMissingScript(matched, scriptName)
						if len(missing) > 0 {
							msg := fmt.Sprintf("Task variant %s[%d] runs %q, but %d of %d matched package(s) do not define that script (e.g. %s).", taskName, i, "pnpm run "+scriptName, len(missing), len(matched), missing[0])
							findings = append(findings, newFinding(
								DetectorDeadChecks,
								"AUDIT_MISSING_SCRIPT_TARGET",
								SeverityError,
								target+":script:"+scriptName,
								ctx.configRel,
								0,
								msg,
								fmt.Sprintf("Add script %q to all matched package.json files or use --if-present.", scriptName),
							))
						}
					}
				}
			}
		}
	}

	return findings, nil
}

func extractLocalScriptRefs(cmd string) []string {
	seen := make(map[string]bool)
	refs := make([]string, 0)
	add := func(raw string) {
		raw = strings.TrimSpace(raw)
		if raw == "" || strings.HasPrefix(raw, "-") || strings.Contains(raw, "$") || strings.Contains(raw, "*") {
			return
		}
		if strings.HasPrefix(raw, "./") {
			raw = strings.TrimPrefix(raw, "./")
		}
		if filepath.IsAbs(raw) {
			return
		}
		if seen[raw] {
			return
		}
		seen[raw] = true
		refs = append(refs, raw)
	}

	for _, m := range scriptRefRe.FindAllStringSubmatch(cmd, -1) {
		tok := firstNonEmpty(m[1], m[2], m[3])
		if strings.Contains(tok, "/") && hasScriptExt(tok) {
			add(tok)
		}
	}
	for _, m := range goDashCRefRe.FindAllStringSubmatch(cmd, -1) {
		tok := firstNonEmpty(m[1], m[2], m[3])
		add(tok)
	}
	return refs
}

func hasScriptExt(p string) bool {
	for _, ext := range []string{".mjs", ".cjs", ".js", ".ts", ".py", ".sh"} {
		if strings.HasSuffix(p, ext) {
			return true
		}
	}
	return false
}

func matchingCustomCheckPackages(pkgs []workspace.Package, chk config.CustomCheck) []workspace.Package {
	out := make([]workspace.Package, 0)
	for _, pkg := range pkgs {
		if chk.Language != "" && chk.Language != "any" && pkg.Language != chk.Language {
			continue
		}
		if len(chk.AnchorPackages) > 0 && !contains(chk.AnchorPackages, pkg.Name) {
			continue
		}
		if len(chk.Categories) > 0 && !contains(chk.Categories, pkg.Category) {
			continue
		}
		out = append(out, pkg)
	}
	return out
}

func matchingTaskVariantPackages(pkgs []workspace.Package, v config.TaskVariant) []workspace.Package {
	out := make([]workspace.Package, 0)
	for _, pkg := range pkgs {
		if len(v.Packages) > 0 && !contains(v.Packages, pkg.Name) {
			continue
		}
		if len(v.Categories) > 0 && !contains(v.Categories, pkg.Category) {
			continue
		}
		out = append(out, pkg)
	}
	return out
}

var pnpmBuiltins = map[string]bool{
	"run": true, "exec": true, "dlx": true, "install": true, "i": true,
	"add": true, "remove": true, "rm": true, "update": true, "up": true,
	"ls": true, "list": true, "outdated": true, "publish": true, "pack": true,
	"link": true, "unlink": true, "store": true, "cache": true, "config": true,
	"env": true, "patch": true, "why": true, "audit": true, "create": true,
	"init": true, "help": true, "version": true, "deploy": true, "prune": true,
	"rebuild": true, "dedupe": true, "fetch": true, "bin": true, "root": true,
	"prefix": true, "server": true, "setup": true, "self-update": true,
}

func extractPnpmScripts(cmd string) []string {
	seen := make(map[string]bool)
	scripts := make([]string, 0)
	add := func(name string) {
		name = strings.TrimSpace(name)
		if name == "" || seen[name] {
			return
		}
		seen[name] = true
		scripts = append(scripts, name)
	}
	for _, m := range pnpmRunScriptRe.FindAllStringSubmatch(cmd, -1) {
		if len(m) == 2 && !strings.HasPrefix(m[1], "-") {
			add(m[1])
		}
	}
	for _, m := range pnpmBareCmdRe.FindAllStringSubmatch(cmd, -1) {
		if len(m) == 2 && !pnpmBuiltins[m[1]] {
			add(m[1])
		}
	}
	return scripts
}

func packagesMissingScript(pkgs []workspace.Package, scriptName string) []string {
	missing := make([]string, 0)
	for _, pkg := range pkgs {
		scripts := readPackageScripts(pkg.Dir)
		if strings.TrimSpace(scripts[scriptName]) == "" {
			missing = append(missing, pkg.Name)
		}
	}
	return missing
}

func readPackageScripts(dir string) map[string]string {
	data, err := os.ReadFile(filepath.Join(dir, "package.json"))
	if err != nil {
		return nil
	}
	var manifest struct {
		Scripts map[string]string `json:"scripts"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		return nil
	}
	return manifest.Scripts
}

func contains(values []string, target string) bool {
	for _, v := range values {
		if v == target {
			return true
		}
	}
	return false
}
