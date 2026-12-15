package catalog

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/contracts"
)

func validSelectionCatalog() Catalog {
	return Catalog{
		Schema:   Schema,
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform", Tarball: "https://example.test/platform.tgz",
			Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{
				{ID: "gateway", DependsOn: []string{"rest"}},
				{ID: "rest"}, {ID: "marketplace"}, {ID: "marketplace-registry", DependsOn: []string{"state-daemon"}},
				{ID: "state-daemon"}, {ID: "workflow"}, {ID: "mcp-daemon"}, {ID: "studio", DependsOn: []string{"gateway"}},
			}}},
			ServiceSelection: &ServiceSelectionMetadata{
				BaselineServices: []string{"gateway", "marketplace", "marketplace-registry", "rest", "state-daemon"},
				OptionalComponents: map[string][]string{
					"workflow": {"workflow"}, "mcp": {"mcp-daemon"}, "studio": {"studio"},
				},
			},
		}},
	}
}

// case: S-348.7
func TestSealedServiceSelectionMetadataIsDigestProtected(t *testing.T) {
	sealed, err := Seal(validSelectionCatalog())
	if err != nil {
		t.Fatalf("Seal() error = %v", err)
	}
	data, err := json.Marshal(sealed)
	if err != nil {
		t.Fatal(err)
	}
	var loaded Catalog
	if err := json.Unmarshal(data, &loaded); err != nil {
		t.Fatal(err)
	}
	if err := Verify(loaded); err != nil {
		t.Fatalf("service selection metadata failed its sealed round-trip: %v", err)
	}
	loaded.Platforms[0].ServiceSelection.OptionalComponents["workflow"] = []string{"mcp-daemon"}
	if err := Verify(loaded); err == nil {
		t.Fatal("changing the sealed component-to-service mapping did not invalidate the index digest")
	}
}

// case: S-348.7
func TestValidateRejectsInvalidServiceSelectionMetadata(t *testing.T) {
	cases := []struct {
		name   string
		change func(*PlatformBundle)
		want   string
	}{
		{name: "missing default graph", change: func(platform *PlatformBundle) {
			delete(platform.Profiles, "default")
			platform.Profiles["client"] = contracts.ServiceGraph{}
		}, want: "exactly one default"},
		{name: "unknown dependency", change: func(platform *PlatformBundle) {
			platform.Profiles["default"].Services[0].DependsOn = []string{"missing"}
		}, want: "unknown service"},
		{name: "dependency cycle", change: func(platform *PlatformBundle) {
			services := platform.Profiles["default"].Services
			services[0].DependsOn = []string{"rest"}
			services[1].DependsOn = []string{"gateway"}
			graph := platform.Profiles["default"]
			graph.Services = services
			platform.Profiles["default"] = graph
		}, want: "cycle"},
		{name: "duplicate service", change: func(platform *PlatformBundle) {
			graph := platform.Profiles["default"]
			graph.Services = append(graph.Services, graph.Services[0])
			platform.Profiles["default"] = graph
		}, want: "duplicate service"},
		{name: "duplicate baseline root", change: func(platform *PlatformBundle) {
			platform.ServiceSelection.BaselineServices = append(platform.ServiceSelection.BaselineServices, "gateway")
		}, want: "declared by both"},
		{name: "baseline optional overlap", change: func(platform *PlatformBundle) {
			platform.ServiceSelection.OptionalComponents["workflow"] = []string{"gateway"}
		}, want: "declared by both"},
		{name: "optional roots overlap", change: func(platform *PlatformBundle) {
			platform.ServiceSelection.OptionalComponents["mcp"] = []string{"workflow"}
		}, want: "declared by both"},
		{name: "unknown optional root", change: func(platform *PlatformBundle) {
			platform.ServiceSelection.OptionalComponents["workflow"] = []string{"missing"}
		}, want: "absent from the default graph"},
		{name: "missing capability", change: func(platform *PlatformBundle) { delete(platform.ServiceSelection.OptionalComponents, "studio") }, want: "exactly workflow, mcp, and studio"},
		{name: "unknown capability", change: func(platform *PlatformBundle) {
			platform.ServiceSelection.OptionalComponents["other"] = []string{"workflow"}
		}, want: "exactly workflow, mcp, and studio"},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			source := validSelectionCatalog()
			test.change(&source.Platforms[0])
			_, err := Seal(source)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("Seal() error = %v, want substring %q", err, test.want)
			}
		})
	}
}
