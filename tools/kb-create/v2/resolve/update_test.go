package resolve

import (
	"testing"

	"github.com/kb-labs/create/v2/contracts"
)

// case: S-023.21
func TestValidateUpdateSameVersionChecksComponentsAndServiceProfile(t *testing.T) {
	empty := []string{}
	studioWorkflow := []string{"studio", "workflow"}
	workflowStudio := []string{"workflow", "studio"}
	allThree := []string{"mcp", "studio", "workflow"}

	cases := []struct {
		name             string
		activeProfile    string
		activeComponents *[]string
		targetProfile    string
		targetComponents *[]string
		want             UpdateDisposition
	}{
		{
			name:             "identical empty components and default profile",
			activeProfile:    "default",
			activeComponents: &empty,
			targetProfile:    "default",
			targetComponents: &empty,
			want:             UpdateAlreadyUpToDate,
		},
		{
			name:             "empty service profile normalizes to default",
			activeProfile:    "",
			activeComponents: nil,
			targetProfile:    "default",
			targetComponents: &empty,
			want:             UpdateAlreadyUpToDate,
		},
		{
			name:             "reordered identical components",
			activeProfile:    "default",
			activeComponents: &workflowStudio,
			targetProfile:    "default",
			targetComponents: &studioWorkflow,
			want:             UpdateAlreadyUpToDate,
		},
		{
			name:             "changed components from empty to mcp studio workflow",
			activeProfile:    "default",
			activeComponents: &empty,
			targetProfile:    "default",
			targetComponents: &allThree,
			want:             UpdateRequired,
		},
		{
			name:             "changed components from nil to mcp studio workflow",
			activeProfile:    "default",
			activeComponents: nil,
			targetProfile:    "default",
			targetComponents: &allThree,
			want:             UpdateRequired,
		},
		{
			name:             "changed components from all three to empty",
			activeProfile:    "default",
			activeComponents: &allThree,
			targetProfile:    "default",
			targetComponents: &empty,
			want:             UpdateRequired,
		},
		{
			name:             "changed service profile",
			activeProfile:    "default",
			activeComponents: &empty,
			targetProfile:    "client",
			targetComponents: nil,
			want:             UpdateRequired,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			active := contracts.InstallReceipt{
				Plan: contracts.ResolvedInstallPlan{
					Request: contracts.InstallRequest{
						ServiceProfile: tc.activeProfile,
						Components:     tc.activeComponents,
					},
					ServiceGraph: contracts.ServiceGraph{PlatformVersion: "2.1.0"},
					Artifacts:    []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.1.0"}},
				},
			}
			target := contracts.ResolvedInstallPlan{
				Request: contracts.InstallRequest{
					ServiceProfile: tc.targetProfile,
					Components:     tc.targetComponents,
				},
				ServiceGraph: contracts.ServiceGraph{PlatformVersion: "2.1.0"},
				Artifacts:    []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.1.0"}},
			}
			got, err := ValidateUpdate(active, target, policyCatalog())
			if err != nil {
				t.Fatalf("ValidateUpdate returned unexpected error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("ValidateUpdate disposition = %v, want %v", got, tc.want)
			}
		})
	}
}
