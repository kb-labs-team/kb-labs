package resolve

import (
	"errors"
	"testing"

	"github.com/kb-labs/clikit/diag"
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

// case: S-023.22
func TestValidateUpdateCanaryOrdering(t *testing.T) {
	empty := []string{}
	cases := []struct {
		name      string
		installed string
		target    string
		want      UpdateDisposition
		wantCode  string
	}{
		{
			name:      "same base canary with lexicographically lower git SHA updates",
			installed: "2.122.0-canary.8b2db11c6",
			target:    "2.122.0-canary.0f8728191",
			want:      UpdateRequired,
		},
		{
			name:      "lower major.minor.patch canary is refused as downgrade",
			installed: "2.122.0-canary.8b2db11c6",
			target:    "2.121.0-canary.fffffffff",
			wantCode:  contracts.CodeUpdateDowngradeRefused,
		},
		{
			name:      "stable to same-base canary is refused as downgrade",
			installed: "2.122.0",
			target:    "2.122.0-canary.fffffffff",
			wantCode:  contracts.CodeUpdateDowngradeRefused,
		},
		{
			name:      "rc regression is refused as downgrade",
			installed: "2.122.0-rc.2",
			target:    "2.122.0-rc.1",
			wantCode:  contracts.CodeUpdateDowngradeRefused,
		},
		{
			name:      "exact same canary with matching components and profile is already up to date",
			installed: "2.122.0-canary.8b2db11c6",
			target:    "2.122.0-canary.8b2db11c6",
			want:      UpdateAlreadyUpToDate,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			active := contracts.InstallReceipt{
				Plan: contracts.ResolvedInstallPlan{
					Request: contracts.InstallRequest{
						ServiceProfile: "default",
						Components:     &empty,
					},
					ServiceGraph: contracts.ServiceGraph{PlatformVersion: tc.installed},
					Artifacts:    []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: tc.installed}},
				},
			}
			target := contracts.ResolvedInstallPlan{
				Request: contracts.InstallRequest{
					ServiceProfile: "default",
					Components:     &empty,
				},
				ServiceGraph: contracts.ServiceGraph{PlatformVersion: tc.target},
				Artifacts:    []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: tc.target}},
			}
			got, err := ValidateUpdate(active, target, policyCatalog())
			if tc.wantCode != "" {
				var diagnostic *diag.Diag
				if !errors.As(err, &diagnostic) {
					t.Fatalf("ValidateUpdate error = %v, want diagnostic %s", err, tc.wantCode)
				}
				if diagnostic.Code != tc.wantCode {
					t.Fatalf("ValidateUpdate diagnostic code = %s, want %s", diagnostic.Code, tc.wantCode)
				}
				return
			}
			if err != nil {
				t.Fatalf("ValidateUpdate returned unexpected error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("ValidateUpdate disposition = %v, want %v", got, tc.want)
			}
		})
	}
}
