package audit

import (
	"errors"
	"os"
	"path/filepath"

	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/workspace"
)

// Options configures a workspace governance audit run.
type Options struct {
	Root           string
	ConfigPath     string
	Config         *config.DevkitConfig
	Workspace      *workspace.Workspace
	Strict         bool
	BaselinePath   string
	UpdateBaseline bool
	PruneBaseline  bool
	Only           []string
	Exclude        []string
}

type detectorFunc func(ctx *auditContext) ([]Finding, error)

type auditContext struct {
	root       string
	configPath string // absolute path to devkit.yaml
	configRel  string // workspace-relative slash path to devkit.yaml
	cfg        *config.DevkitConfig
	ws         *workspace.Workspace
}

func detectorRegistry() map[string]detectorFunc {
	return map[string]detectorFunc{
		DetectorDeadChecks:       runDeadChecksDetector,
		DetectorUncoveredSurface: runUncoveredSurfaceDetector,
		DetectorZoneDrift:        runZoneDriftDetector,
		DetectorCISemantics:      runCISemanticsDetector,
	}
}

// Run executes the selected governance detectors, applies/prunes/updates any
// baseline, and returns the canonical Report.
func Run(opts Options) (*Report, error) {
	selected, err := ResolveDetectors(opts.Only, opts.Exclude)
	if err != nil {
		return nil, err
	}

	root := opts.Root
	if root == "" && opts.Workspace != nil {
		root = opts.Workspace.Root
	}
	if root != "" {
		root = filepath.Clean(root)
	}

	cfgPath := opts.ConfigPath
	if cfgPath == "" && root != "" {
		cfgPath = filepath.Join(root, "devkit.yaml")
	} else if cfgPath != "" && !filepath.IsAbs(cfgPath) && root != "" {
		cfgPath = filepath.Join(root, cfgPath)
	}
	cfgRel := "devkit.yaml"
	if root != "" && cfgPath != "" {
		if rel, relErr := filepath.Rel(root, cfgPath); relErr == nil {
			cfgRel = filepath.ToSlash(rel)
		}
	}

	ctx := &auditContext{
		root:       root,
		configPath: cfgPath,
		configRel:  cfgRel,
		cfg:        opts.Config,
		ws:         opts.Workspace,
	}

	registry := detectorRegistry()
	allFindings := make([]Finding, 0)
	for _, id := range selected {
		fn := registry[id]
		found, runErr := fn(ctx)
		if runErr != nil {
			return nil, runErr
		}
		allFindings = append(allFindings, found...)
	}
	sortFindings(allFindings)

	baselinePath := ""
	stale := []string{}
	if opts.BaselinePath != "" {
		baselinePath = opts.BaselinePath
		resolvedBaseline := baselinePath
		if !filepath.IsAbs(resolvedBaseline) && root != "" {
			resolvedBaseline = filepath.Join(root, resolvedBaseline)
		}
		switch {
		case opts.UpdateBaseline:
			var existing *BaselineFile
			if loaded, loadErr := LoadBaseline(resolvedBaseline); loadErr == nil {
				existing = loaded
			} else if !errors.Is(loadErr, os.ErrNotExist) {
				return nil, loadErr
			}
			updated := BuildBaseline(allFindings, existing, selected)
			if saveErr := SaveBaseline(resolvedBaseline, updated); saveErr != nil {
				return nil, saveErr
			}
			stale = ApplyBaseline(allFindings, updated, selected)
		case opts.PruneBaseline:
			base, loadErr := LoadBaseline(resolvedBaseline)
			if loadErr != nil {
				return nil, loadErr
			}
			stale = ApplyBaseline(allFindings, base, selected)
			if len(stale) > 0 {
				pruned := PruneBaseline(base, stale)
				if saveErr := SaveBaseline(resolvedBaseline, pruned); saveErr != nil {
					return nil, saveErr
				}
				stale = []string{}
			}
		default:
			base, loadErr := LoadBaseline(resolvedBaseline)
			if loadErr != nil {
				return nil, loadErr
			}
			stale = ApplyBaseline(allFindings, base, selected)
		}
	}

	detectors := make([]DetectorReport, 0, len(selected))
	detectorIndex := make(map[string]int, len(selected))
	byDetector := make(map[string]int, len(selected))
	for i, id := range selected {
		detectors = append(detectors, DetectorReport{
			ID:       id,
			Status:   StatusClean,
			Findings: []Finding{},
		})
		detectorIndex[id] = i
		byDetector[id] = 0
	}

	summary := Summary{
		StaleBaseline:  len(stale),
		DetectorsTotal: len(selected),
		ByDetector:     byDetector,
	}

	for _, f := range allFindings {
		idx := detectorIndex[f.Detector]
		det := &detectors[idx]
		det.Findings = append(det.Findings, f)
		if f.Baselined {
			det.Baselined++
			summary.Baselined++
			continue
		}
		summary.Total++
		summary.ByDetector[f.Detector]++
		switch f.Severity {
		case SeverityError:
			det.Errors++
			summary.Errors++
		case SeverityWarning:
			det.Warnings++
			summary.Warnings++
		default:
			det.Info++
			summary.Info++
		}
	}

	for i := range detectors {
		det := &detectors[i]
		switch {
		case det.Errors > 0:
			det.Status = StatusError
		case det.Warnings > 0:
			det.Status = StatusWarning
		default:
			det.Status = StatusClean
			summary.DetectorsClean++
		}
	}

	ok := summary.Errors == 0 && (!opts.Strict || summary.Warnings == 0)

	return &Report{
		OK:                   ok,
		Strict:               opts.Strict,
		BaselinePath:         baselinePath,
		Detectors:            detectors,
		Findings:             allFindings,
		StaleBaselineEntries: stale,
		Summary:              summary,
	}, nil
}
