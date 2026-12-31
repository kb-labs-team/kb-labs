package audit

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

var localUsesRe = regexp.MustCompile(`(\./\.github/(?:workflows|actions)/[^\s#@'"]+)`)

func runCISemanticsDetector(ctx *auditContext) ([]Finding, error) {
	findings := make([]Finding, 0)

	// 1. Inspect GitHub workflows structurally using yaml.v3 AST nodes.
	if ctx.root != "" {
		wfDir := filepath.Join(ctx.root, ".github", "workflows")
		entries, err := os.ReadDir(wfDir)
		if err == nil {
			names := make([]string, 0, len(entries))
			for _, e := range entries {
				if e.IsDir() {
					continue
				}
				name := e.Name()
				if strings.HasSuffix(name, ".yml") || strings.HasSuffix(name, ".yaml") {
					names = append(names, name)
				}
			}
			sort.Strings(names)

			_, rootGoSumErr := os.Stat(filepath.Join(ctx.root, "go.sum"))
			hasRootGoSum := rootGoSumErr == nil

			for _, name := range names {
				full := filepath.Join(wfDir, name)
				rel := ".github/workflows/" + name
				raw, readErr := os.ReadFile(full)
				if readErr != nil {
					continue
				}
				inspectWorkflowFile(ctx.root, rel, raw, hasRootGoSum, &findings)
			}
		}
	}

	// 2. Document manualOnly task variants as info-level governance notes.
	if ctx.cfg != nil {
		taskNames := make([]string, 0, len(ctx.cfg.Tasks))
		for name := range ctx.cfg.Tasks {
			taskNames = append(taskNames, name)
		}
		sort.Strings(taskNames)
		for _, taskName := range taskNames {
			for i, v := range ctx.cfg.Tasks[taskName] {
				if !v.ManualOnly {
					continue
				}
				findings = append(findings, newFinding(
					DetectorCISemantics,
					"AUDIT_MANUAL_ONLY_TASK_VARIANT",
					SeverityInfo,
					fmt.Sprintf("task:%s[%d]", taskName, i),
					ctx.configRel,
					0,
					fmt.Sprintf("Task variant %s[%d] is marked manualOnly: true and skipped from automatic runs.", taskName, i),
					"Confirm this manual-only gap is intentionally documented and covered if promoted.",
				))
			}
		}
	}

	return findings, nil
}

func inspectWorkflowFile(root, rel string, raw []byte, hasRootGoSum bool, out *[]Finding) {
	var doc yaml.Node
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) == 0 {
		return
	}
	rootNode := doc.Content[0]
	if rootNode.Kind != yaml.MappingNode {
		return
	}

	jobsNode := mappingValue(rootNode, "jobs")
	if jobsNode == nil || jobsNode.Kind != yaml.MappingNode {
		return
	}

	for i := 0; i+1 < len(jobsNode.Content); i += 2 {
		jobID := jobsNode.Content[i].Value
		jobNode := jobsNode.Content[i+1]
		if jobNode.Kind != yaml.MappingNode {
			continue
		}

		// Reusable workflow `uses:` at job level.
		if jobUses := mappingValue(jobNode, "uses"); jobUses != nil && jobUses.Kind == yaml.ScalarNode {
			checkLocalUsesRef(root, rel, jobUses.Value, jobUses.Line, out)
		}

		stepsNode := mappingValue(jobNode, "steps")
		if stepsNode == nil || stepsNode.Kind != yaml.SequenceNode {
			continue
		}

		setupGoCount := 0
		setupGoFirstLine := 0
		seenUnitTestRef := false

		for _, step := range stepsNode.Content {
			if step.Kind != yaml.MappingNode {
				continue
			}

			if usesNode := mappingValue(step, "uses"); usesNode != nil && usesNode.Kind == yaml.ScalarNode {
				usesVal := strings.TrimSpace(usesNode.Value)
				checkLocalUsesRef(root, rel, usesVal, usesNode.Line, out)

				if strings.HasPrefix(usesVal, "actions/setup-go@") || usesVal == "actions/setup-go" {
					setupGoCount++
					if setupGoCount == 1 {
						setupGoFirstLine = usesNode.Line
					} else if setupGoCount == 2 {
						*out = append(*out, newFinding(
							DetectorCISemantics,
							"AUDIT_DUPLICATE_SETUP_GO",
							SeverityWarning,
							fmt.Sprintf("%s:job:%s:duplicate-setup-go", rel, jobID),
							rel,
							usesNode.Line,
							fmt.Sprintf("Job %q invokes actions/setup-go more than once (first at line %d).", jobID, setupGoFirstLine),
							"Remove the redundant actions/setup-go step.",
						))
					}

					if !hasRootGoSum {
						withNode := mappingValue(step, "with")
						if !setupGoHasCacheSetting(withNode) {
							target := fmt.Sprintf("%s:job:%s:setup-go", rel, jobID)
							if setupGoCount > 1 {
								target = fmt.Sprintf("%s:job:%s:setup-go#%d", rel, jobID, setupGoCount)
							}
							*out = append(*out, newFinding(
								DetectorCISemantics,
								"AUDIT_SETUP_GO_DEFAULT_CACHE",
								SeverityWarning,
								target,
								rel,
								usesNode.Line,
								fmt.Sprintf("Job %q uses actions/setup-go without cache: false or cache-dependency-path, and no root go.sum exists.", jobID),
								"Add `cache: false` or specify `cache-dependency-path`.",
							))
						}
					}
				}
			}

			if runNode := mappingValue(step, "run"); runNode != nil && runNode.Kind == yaml.ScalarNode && !seenUnitTestRef {
				if strings.Contains(runNode.Value, "unitTestPackages") {
					seenUnitTestRef = true
					*out = append(*out, newFinding(
						DetectorCISemantics,
						"AUDIT_STALE_AFFECTED_FIELD",
						SeverityError,
						rel+":unitTestPackages",
						rel,
						runNode.Line,
						fmt.Sprintf("Workflow %s references deprecated/missing field %q; use %q.", rel, "unitTestPackages", "testPackages"),
						"Replace unitTestPackages with testPackages.",
					))
				}
			}
		}
	}
}

func mappingValue(m *yaml.Node, key string) *yaml.Node {
	if m == nil || m.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value == key {
			return m.Content[i+1]
		}
	}
	return nil
}

func setupGoHasCacheSetting(withNode *yaml.Node) bool {
	if withNode == nil || withNode.Kind != yaml.MappingNode {
		return false
	}
	if cacheNode := mappingValue(withNode, "cache"); cacheNode != nil && cacheNode.Kind == yaml.ScalarNode {
		val := strings.TrimSpace(strings.ToLower(cacheNode.Value))
		if val == "false" {
			return true
		}
	}
	if depNode := mappingValue(withNode, "cache-dependency-path"); depNode != nil && depNode.Kind == yaml.ScalarNode {
		if strings.TrimSpace(depNode.Value) != "" {
			return true
		}
	}
	return false
}

func checkLocalUsesRef(root, rel, usesVal string, lineNo int, out *[]Finding) {
	m := localUsesRe.FindStringSubmatch(usesVal)
	if len(m) != 2 {
		return
	}
	ref := strings.TrimPrefix(m[1], "./")
	full := filepath.Join(root, filepath.FromSlash(ref))
	if _, err := os.Stat(full); err != nil {
		*out = append(*out, newFinding(
			DetectorCISemantics,
			"AUDIT_BROKEN_WORKFLOW_REF",
			SeverityError,
			rel+":"+ref,
			rel,
			lineNo,
			fmt.Sprintf("Workflow %s references missing local action/workflow %q.", rel, m[1]),
			fmt.Sprintf("Fix the uses: reference or restore %q.", ref),
		))
	}
}
