package resolve

import (
	"fmt"
	"sort"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

// selectedServiceGraph derives an installation graph from the release-owned
// default graph. It retains baseline services and the dependency closure of
// each selected optional capability, then emits services in stable ID order.
func selectedServiceGraph(platform catalog.PlatformBundle, profile string, selected []string) (contracts.ServiceGraph, error) {
	if profile != "default" {
		return contracts.ServiceGraph{}, fmt.Errorf("explicit component selection is not supported with service profile %q", profile)
	}
	metadata := platform.ServiceSelection
	if metadata == nil {
		return contracts.ServiceGraph{}, fmt.Errorf("platform %s release index does not support explicit component selection", platform.Version)
	}
	defaultGraph, ok := platform.Profiles["default"]
	if !ok {
		return contracts.ServiceGraph{}, fmt.Errorf("platform %s release index has no default service graph", platform.Version)
	}
	services := make(map[string]contracts.Service, len(defaultGraph.Services))
	for _, service := range defaultGraph.Services {
		if service.ID == "" {
			return contracts.ServiceGraph{}, fmt.Errorf("default service graph contains an empty service ID")
		}
		if _, exists := services[service.ID]; exists {
			return contracts.ServiceGraph{}, fmt.Errorf("default service graph contains duplicate service %q", service.ID)
		}
		services[service.ID] = service
	}

	roots := append([]string(nil), metadata.BaselineServices...)
	selected = append([]string(nil), selected...)
	sort.Strings(selected)
	for _, componentID := range selected {
		componentRoots, exists := metadata.OptionalComponents[componentID]
		if !exists {
			return contracts.ServiceGraph{}, fmt.Errorf("platform %s does not declare optional component %q", platform.Version, componentID)
		}
		roots = append(roots, componentRoots...)
	}
	sort.Strings(roots)
	selectedServices := make(map[string]struct{}, len(services))
	activeServices := make(map[string]bool, len(services))
	var include func(string) error
	include = func(id string) error {
		if activeServices[id] {
			return fmt.Errorf("service dependency graph contains a cycle at %q", id)
		}
		if _, exists := selectedServices[id]; exists {
			return nil
		}
		service, exists := services[id]
		if !exists {
			return fmt.Errorf("service selection references unknown service %q", id)
		}
		activeServices[id] = true
		selectedServices[id] = struct{}{}
		dependencies := append([]string(nil), service.DependsOn...)
		sort.Strings(dependencies)
		for _, dependency := range dependencies {
			if _, exists := services[dependency]; !exists {
				return fmt.Errorf("service %q depends on unknown service %q", id, dependency)
			}
			if err := include(dependency); err != nil {
				return err
			}
		}
		delete(activeServices, id)
		return nil
	}
	for _, root := range roots {
		if err := include(root); err != nil {
			return contracts.ServiceGraph{}, err
		}
	}

	serviceIDs := make([]string, 0, len(selectedServices))
	for id := range selectedServices {
		serviceIDs = append(serviceIDs, id)
	}
	sort.Strings(serviceIDs)
	result := contracts.ServiceGraph{
		PlatformVersion: platform.Version,
		Profile:         "default",
		Services:        make([]contracts.Service, 0, len(serviceIDs)),
	}
	for _, id := range serviceIDs {
		service := services[id]
		service.DependsOn = append([]string(nil), service.DependsOn...)
		sort.Strings(service.DependsOn)
		result.Services = append(result.Services, service)
	}
	return result, nil
}
