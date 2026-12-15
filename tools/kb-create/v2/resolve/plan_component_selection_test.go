package resolve

import (
	"encoding/json"
	"reflect"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/render"
)

// case: S-348.7
func TestPlanCarriesEveryExplicitComponentSelectionIntoGraphAndConfig(t *testing.T) {
	platform := selectionTestPlatform()
	platform.Package, platform.SHA256, platform.Tarball = "@kb/platform", "platform", "https://example.test/platform.tgz"
	platform.Host = &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: platform.Version}, Platforms: []catalog.PlatformBundle{platform}}
	names := []string{"workflow", "mcp", "studio"}
	for mask := 0; mask < 8; mask++ {
		selected := []string{}
		for i, name := range names {
			if mask&(1<<i) != 0 {
				selected = append(selected, name)
			}
		}
		t.Run(string(rune('0'+mask)), func(t *testing.T) {
			plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: t.TempDir(), Components: &selected}, source)
			if err != nil {
				t.Fatalf("plan: %v", err)
			}
			if plan.Host == nil {
				t.Fatal("local installation must retain its host")
			}
			encoded, err := json.Marshal(plan)
			if err != nil {
				t.Fatal(err)
			}
			var decoded contracts.ResolvedInstallPlan
			if err := json.Unmarshal(encoded, &decoded); err != nil {
				t.Fatal(err)
			}
			if decoded.Request.Components == nil {
				t.Fatal("component selection lost during plan serialization")
			}
			wantGraph, err := selectedServiceGraph(platform, "default", selected)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(decoded.ServiceGraph.Services, wantGraph.Services) {
				t.Fatalf("graph = %#v, want %#v", decoded.ServiceGraph.Services, wantGraph.Services)
			}
			output, err := render.Build(decoded)
			if err != nil {
				t.Fatalf("render: %v", err)
			}
			var config struct {
				Platform struct {
					Components []string `json:"components"`
				} `json:"platform"`
			}
			if err := json.Unmarshal(output.Config, &config); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(config.Platform.Components, *decoded.Request.Components) {
				t.Fatalf("config components = %v, request = %v", config.Platform.Components, *decoded.Request.Components)
			}
		})
	}
}
