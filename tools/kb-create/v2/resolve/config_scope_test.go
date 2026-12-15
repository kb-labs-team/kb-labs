package resolve

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

// case: S-348.7
func TestScopeConfigRequirementsFiltersOmittedServicesAndPreservesSharedBinding(t *testing.T) {
	components := []string{}
	request := contracts.InstallRequest{Components: &components}
	full, selected := configScopeGraphs()
	requirements := []catalog.ConfigRequirement{
		{ID: "workflow.credentials", Secret: true, Required: true, Env: "WORKFLOW_SECRET", Services: []string{"workflow"}},
		{ID: "gateway.sharedSecret", Secret: true, Required: true, Env: "SHARED_SECRET", Services: []string{"workflow", "gateway"}},
		{ID: "platform.mode", Path: "/platform/mode", Required: true, Default: `"local"`},
	}

	active, err := scopeConfigRequirements(request, requirements, full, selected)
	if err != nil {
		t.Fatalf("scopeConfigRequirements() error = %v", err)
	}
	want := []catalog.ConfigRequirement{
		{ID: "gateway.sharedSecret", Secret: true, Required: true, Env: "SHARED_SECRET", Services: []string{"gateway"}},
		{ID: "platform.mode", Path: "/platform/mode", Required: true, Default: `"local"`},
	}
	if !reflect.DeepEqual(active, want) {
		t.Fatalf("active requirements = %#v, want %#v", active, want)
	}
}

// case: S-348.7
func TestScopeConfigRequirementsRejectsInputsForInactiveOptionalRequirement(t *testing.T) {
	full, selected := configScopeGraphs()
	components := []string{}
	requirement := catalog.ConfigRequirement{ID: "workflow.token", Secret: true, Required: true, Env: "WORKFLOW_TOKEN", Services: []string{"workflow"}}
	cases := []struct {
		name    string
		request contracts.InstallRequest
		code    string
	}{
		{name: "setting", request: contracts.InstallRequest{Components: &components, Values: map[string]string{"workflow.token": `"value"`}}, code: contracts.CodeConfigRequired},
		{name: "secret input", request: contracts.InstallRequest{Components: &components, SecretInputs: []string{"workflow.token"}}, code: contracts.CodeSecretInputInvalid},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			_, err := scopeConfigRequirements(test.request, []catalog.ConfigRequirement{requirement}, full, selected)
			var failure *diag.Diag
			if !errors.As(err, &failure) || failure.Code != test.code || failure.Hint == "" {
				t.Fatalf("scopeConfigRequirements() error = %T %#v, want actionable %s diagnostic", err, err, test.code)
			}
		})
	}
}

// case: S-348.7
func TestScopeConfigRequirementsRejectsUnknownOwnershipService(t *testing.T) {
	full, selected := configScopeGraphs()
	components := []string{}
	_, err := scopeConfigRequirements(
		contracts.InstallRequest{Components: &components},
		[]catalog.ConfigRequirement{{ID: "broken.owner", Secret: true, Env: "BROKEN_SECRET", Services: []string{"missing-service"}}},
		full, selected,
	)
	var failure *diag.Diag
	if !errors.As(err, &failure) || failure.Code != contracts.CodeConfigRequired || failure.Meta["field"] != "broken.owner" || !strings.Contains(failure.Message, "missing-service") {
		t.Fatalf("scopeConfigRequirements() error = %T %#v, want typed unknown ownership service diagnostic", err, err)
	}
	if _, envelopeErr := diag.ToEnvelope(failure); envelopeErr != nil {
		t.Fatalf("unknown ownership diagnostic violates catalog contract: %v", envelopeErr)
	}
}

// case: S-348.7
func TestScopeConfigRequirementsServiceGraphMismatchFitsDiagnosticCatalog(t *testing.T) {
	full, _ := configScopeGraphs()
	selected := contracts.ServiceGraph{Services: []contracts.Service{{ID: "gateway"}, {ID: "foreign-service"}}}
	components := []string{}
	_, err := scopeConfigRequirements(contracts.InstallRequest{Components: &components}, nil, full, selected)
	var failure *diag.Diag
	if !errors.As(err, &failure) || failure.Code != contracts.CodeServiceGraphMismatch {
		t.Fatalf("scopeConfigRequirements() error = %T %#v, want service graph mismatch", err, err)
	}
	if _, envelopeErr := diag.ToEnvelope(failure); envelopeErr != nil {
		t.Fatalf("service graph mismatch diagnostic violates catalog contract: %v", envelopeErr)
	}
}

// case: S-348.7
func TestScopeConfigRequirementsPreservesLegacyProfileBehavior(t *testing.T) {
	full, selected := configScopeGraphs()
	request := contracts.InstallRequest{}
	requirements := []catalog.ConfigRequirement{{
		ID: "workflow.token", Secret: true, Required: true, Env: "WORKFLOW_TOKEN", Services: []string{"workflow"},
	}}
	got, err := scopeConfigRequirements(request, requirements, full, selected)
	if err != nil {
		t.Fatalf("legacy request was rejected: %v", err)
	}
	if !reflect.DeepEqual(got, requirements) {
		t.Fatalf("legacy requirements changed: %#v", got)
	}
}

func configScopeGraphs() (contracts.ServiceGraph, contracts.ServiceGraph) {
	full := contracts.ServiceGraph{Services: []contracts.Service{{ID: "gateway"}, {ID: "workflow"}}}
	selected := contracts.ServiceGraph{Services: []contracts.Service{{ID: "gateway"}}}
	return full, selected
}
