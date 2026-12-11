package resolve

import (
	"reflect"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

// case: S-348.7
func TestSelectedServiceGraphUsesBaselineAndOptionalDependencyClosure(t *testing.T) {
	platform := selectionTestPlatform()
	cases := []struct {
		name       string
		components []string
		want       []string
	}{
		{name: "CLI-only", components: []string{}, want: []string{"gateway", "marketplace", "marketplace-registry", "rest", "state-daemon"}},
		{name: "workflow", components: []string{"workflow"}, want: []string{"gateway", "marketplace", "marketplace-registry", "rest", "state-daemon", "workflow"}},
		{name: "mcp", components: []string{"mcp"}, want: []string{"gateway", "marketplace", "marketplace-registry", "mcp-daemon", "rest", "state-daemon"}},
		{name: "studio", components: []string{"studio"}, want: []string{"gateway", "marketplace", "marketplace-registry", "rest", "state-daemon", "studio"}},
		{name: "workflow and mcp", components: []string{"workflow", "mcp"}, want: []string{"gateway", "marketplace", "marketplace-registry", "mcp-daemon", "rest", "state-daemon", "workflow"}},
		{name: "workflow and studio", components: []string{"workflow", "studio"}, want: []string{"gateway", "marketplace", "marketplace-registry", "rest", "state-daemon", "studio", "workflow"}},
		{name: "mcp and studio", components: []string{"mcp", "studio"}, want: []string{"gateway", "marketplace", "marketplace-registry", "mcp-daemon", "rest", "state-daemon", "studio"}},
		{name: "all", components: []string{"studio", "workflow", "mcp"}, want: []string{"gateway", "marketplace", "marketplace-registry", "mcp-daemon", "rest", "state-daemon", "studio", "workflow"}},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			graph, err := selectedServiceGraph(platform, "default", test.components)
			if err != nil {
				t.Fatalf("selectedServiceGraph() error = %v", err)
			}
			if graph.Profile != "default" || graph.PlatformVersion != platform.Version {
				t.Fatalf("selected graph identity = %#v", graph)
			}
			got := make([]string, len(graph.Services))
			for index, service := range graph.Services {
				got[index] = service.ID
			}
			if !reflect.DeepEqual(got, test.want) {
				t.Fatalf("service IDs = %v, want baseline plus selected dependency closure %v", got, test.want)
			}
			for index := 1; index < len(got); index++ {
				if got[index-1] > got[index] {
					t.Fatalf("service graph is not sorted deterministically: %v", got)
				}
			}
		})
	}
}

// case: S-348.7
func TestSelectedServiceGraphRejectsUnsupportedLegacyOrNonDefaultProfiles(t *testing.T) {
	platform := selectionTestPlatform()
	platform.ServiceSelection = nil
	if _, err := selectedServiceGraph(platform, "default", []string{}); err == nil {
		t.Fatal("explicit selection was accepted without sealed serviceSelection metadata")
	}
	platform.ServiceSelection = selectionTestPlatform().ServiceSelection
	for _, profile := range []string{"client", "custom"} {
		if _, err := selectedServiceGraph(platform, profile, []string{"workflow"}); err == nil {
			t.Fatalf("explicit selection was accepted with profile %q", profile)
		}
	}
}

// case: S-348.7
func TestSelectedServiceGraphIsIndependentOfSelectionAndDependencyOrder(t *testing.T) {
	platform := selectionTestPlatform()
	forward, err := selectedServiceGraph(platform, "default", []string{"workflow", "mcp"})
	if err != nil {
		t.Fatal(err)
	}
	backward, err := selectedServiceGraph(platform, "default", []string{"mcp", "workflow"})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(forward, backward) {
		t.Fatalf("selection order changed resolved graph:\nforward: %#v\nbackward: %#v", forward, backward)
	}
	if !reflect.DeepEqual(forward.Services[0].DependsOn, []string{"rest"}) {
		t.Fatalf("service dependency order was not canonicalized: %#v", forward.Services[0].DependsOn)
	}
}

func selectionTestPlatform() catalog.PlatformBundle {
	return catalog.PlatformBundle{
		ID: "platform", Version: "2.0.0",
		Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{
			{ID: "workflow", DependsOn: []string{"rest"}, Required: true},
			{ID: "studio", DependsOn: []string{"gateway"}, Required: true},
			{ID: "mcp-daemon", DependsOn: []string{"state-daemon"}, Required: true},
			{ID: "marketplace-registry", DependsOn: []string{"state-daemon"}, Required: true},
			{ID: "state-daemon", Required: true},
			{ID: "marketplace", Required: true},
			{ID: "rest", Required: true},
			{ID: "gateway", DependsOn: []string{"rest"}, Required: true},
		}}},
		ServiceSelection: &catalog.ServiceSelectionMetadata{
			BaselineServices: []string{"gateway", "marketplace", "marketplace-registry", "rest", "state-daemon"},
			OptionalComponents: map[string][]string{
				"workflow": {"workflow"}, "mcp": {"mcp-daemon"}, "studio": {"studio"},
			},
		},
	}
}
