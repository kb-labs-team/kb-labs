package resolve

import (
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

// scopeConfigRequirements applies service ownership only for explicit component
// selections. The full graph distinguishes a known but omitted optional
// service from a broken ownership reference in a signed manifest.
func scopeConfigRequirements(
	request contracts.InstallRequest,
	requirements []catalog.ConfigRequirement,
	fullGraph contracts.ServiceGraph,
	selectedGraph contracts.ServiceGraph,
) ([]catalog.ConfigRequirement, error) {
	if request.Components == nil {
		// The client profile does not select local components.
		return requirements, nil
	}
	fullServices := serviceIDs(fullGraph)
	selectedServices := serviceIDs(selectedGraph)
	for serviceID := range selectedServices {
		if _, exists := fullServices[serviceID]; !exists {
			return nil, scopedConfigError(contracts.CodeServiceGraphMismatch,
				"selected service graph contains a service absent from the release default graph",
				"Use a current sealed release index and kb-create launcher, then retry.",
				nil)
		}
	}

	active := make([]catalog.ConfigRequirement, 0, len(requirements))
	activeIDs := make(map[string]bool, len(requirements))
	inactiveIDs := make(map[string]bool)
	for _, requirement := range requirements {
		if len(requirement.Services) == 0 {
			active = append(active, requirement)
			activeIDs[requirement.ID] = true
			continue
		}
		targets := make([]string, 0, len(requirement.Services))
		seenTargets := make(map[string]bool, len(requirement.Services))
		for _, serviceID := range requirement.Services {
			if _, exists := fullServices[serviceID]; !exists {
				return nil, scopedConfigError(contracts.CodeConfigRequired,
					"configuration requirement "+requirement.ID+" references service "+serviceID+" absent from the release default graph",
					"Use a current sealed release index or correct the service ownership in its package manifest.",
					map[string]any{"field": requirement.ID})
			}
			if selectedServices[serviceID] && !seenTargets[serviceID] {
				seenTargets[serviceID] = true
				targets = append(targets, serviceID)
			}
		}
		if len(targets) == 0 {
			inactiveIDs[requirement.ID] = true
			continue
		}
		projected := requirement
		projected.Services = targets
		active = append(active, projected)
		activeIDs[requirement.ID] = true
	}

	for id := range inactiveIDs {
		if activeIDs[id] {
			continue
		}
		if _, supplied := request.Values[id]; supplied {
			return nil, scopedConfigError(contracts.CodeConfigRequired,
				"configuration "+id+" belongs only to a service that is not selected",
				"Select the service that owns this setting or remove the setting from the install request.",
				map[string]any{"field": id})
		}
		if contains(request.SecretInputs, id) {
			return nil, scopedConfigError(contracts.CodeSecretInputInvalid,
				"secret input "+id+" belongs only to a service that is not selected",
				"Select the service that owns this secret or remove the secret input from the install request.",
				map[string]any{"requirement": id})
		}
	}
	return active, nil
}

func serviceIDs(graph contracts.ServiceGraph) map[string]bool {
	result := make(map[string]bool, len(graph.Services))
	for _, service := range graph.Services {
		result[service.ID] = true
	}
	return result
}

func scopedConfigError(code, message, hint string, metadata map[string]any) error {
	failure := diag.New(code, message, diag.WithMeta(metadata))
	failure.Hint = hint
	return failure
}
