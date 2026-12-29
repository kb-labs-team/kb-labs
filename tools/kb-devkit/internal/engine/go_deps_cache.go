package engine

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"github.com/kb-labs/devkit/internal/workspace"
)

type goModuleEdit struct {
	Module struct {
		Path string `json:"Path"`
	} `json:"Module"`
	Require []struct {
		Path string `json:"Path"`
	} `json:"Require"`
	Replace []struct {
		Old struct {
			Path string `json:"Path"`
		} `json:"Old"`
		New struct {
			Path    string `json:"Path"`
			Version string `json:"Version"`
		} `json:"New"`
	} `json:"Replace"`
}

func readGoModuleEdit(dir string) (goModuleEdit, error) {
	var module goModuleEdit
	command := exec.Command("go", "mod", "edit", "-json")
	command.Dir = dir
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME"), "GOTOOLCHAIN=local", "GOWORK=off", "GOFLAGS=", "GOENV=off"}
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		return module, fmt.Errorf("read Go workspace dependencies in %s: %w: %s", dir, err, strings.TrimSpace(stderr.String()))
	}
	if err := json.Unmarshal(output, &module); err != nil {
		return module, fmt.Errorf("parse Go workspace dependencies in %s: %w", dir, err)
	}
	return module, nil
}

func readWorkspaceGoModulePackages(pkgByName map[string]workspace.Package) (map[string]workspace.Package, error) {
	modules, _, err := readWorkspaceGoModules(pkgByName)
	return modules, err
}

func readWorkspaceGoModules(pkgByName map[string]workspace.Package) (map[string]workspace.Package, map[string]goModuleEdit, error) {
	var goPkgs []workspace.Package
	for _, pkg := range pkgByName {
		if _, err := os.Stat(filepath.Join(pkg.Dir, "go.mod")); os.IsNotExist(err) {
			continue
		} else if err != nil {
			return nil, nil, err
		}
		goPkgs = append(goPkgs, pkg)
	}
	modules := make(map[string]workspace.Package, len(goPkgs))
	byDir := make(map[string]goModuleEdit, len(goPkgs))
	if len(goPkgs) == 0 {
		return modules, byDir, nil
	}

	type parsedGoMod struct {
		pkg    workspace.Package
		module goModuleEdit
		err    error
	}
	results := make([]parsedGoMod, len(goPkgs))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 8)
	for i, pkg := range goPkgs {
		i, pkg := i, pkg
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			mod, err := readGoModuleEdit(pkg.Dir)
			results[i] = parsedGoMod{pkg: pkg, module: mod, err: err}
		}()
	}
	wg.Wait()

	for _, res := range results {
		if res.err != nil {
			return nil, nil, res.err
		}
		if res.module.Module.Path == "" {
			return nil, nil, fmt.Errorf("Go module in %s has no declared module path", res.pkg.Dir)
		}
		modules[res.module.Module.Path] = res.pkg
		byDir[filepath.Clean(res.pkg.Dir)] = res.module
	}
	return modules, byDir, nil
}

func readGoWorkspaceDependencyEdges(dir string, pkgByName map[string]workspace.Package, goModulePackages map[string]workspace.Package) ([]WorkspaceDependency, error) {
	return readGoWorkspaceDependencyEdgesCached(dir, pkgByName, goModulePackages, nil)
}

func readGoWorkspaceDependencyEdgesCached(dir string, pkgByName map[string]workspace.Package, goModulePackages map[string]workspace.Package, goModulesByDir map[string]goModuleEdit) ([]WorkspaceDependency, error) {
	var module goModuleEdit
	if cached, ok := goModulesByDir[filepath.Clean(dir)]; ok {
		module = cached
	} else {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); os.IsNotExist(err) {
			return nil, nil
		} else if err != nil {
			return nil, err
		}
		var err error
		module, err = readGoModuleEdit(dir)
		if err != nil {
			return nil, err
		}
	}
	required := make(map[string]struct{}, len(module.Require))
	for _, requirement := range module.Require {
		required[requirement.Path] = struct{}{}
	}
	edgesByName := make(map[string]WorkspaceDependency)
	for modulePath := range required {
		if pkg, ok := goModulePackages[modulePath]; ok {
			edgesByName[pkg.Name] = WorkspaceDependency{Name: pkg.Name, Kind: DependenciesKind}
		}
	}
	for _, replacement := range module.Replace {
		if replacement.New.Version != "" {
			continue
		}
		replacementDir := replacement.New.Path
		if !filepath.IsAbs(replacementDir) {
			replacementDir = filepath.Join(dir, replacementDir)
		}
		replacementDir = filepath.Clean(replacementDir)
		for name, pkg := range pkgByName {
			if filepath.Clean(pkg.Dir) == replacementDir {
				edgesByName[name] = WorkspaceDependency{Name: name, Kind: DependenciesKind}
				break
			}
		}
	}
	edges := make([]WorkspaceDependency, 0, len(edgesByName))
	for _, edge := range edgesByName {
		edges = append(edges, edge)
	}
	return edges, nil
}
