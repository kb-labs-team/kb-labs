package resolve

import (
	"errors"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

// case: S-348.7
func TestPlanRejectsMissingReleaseSelectionMetadataForOmittedSelection(t *testing.T) {
	for _, profile := range []string{"default", "client"} {
		t.Run(profile, func(t *testing.T) {
			source := catalog.Catalog{
				Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
				Platforms: []catalog.PlatformBundle{{
					ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform", Tarball: "https://example.test/platform.tgz",
					Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
					Profiles: map[string]contracts.ServiceGraph{"default": {}, "client": {}},
				}},
			}
			sealed, err := catalog.Seal(source)
			if err != nil {
				t.Fatalf("seal generic test catalog: %v", err)
			}
			plan, err := PlanWith(contracts.InstallRequest{
				PlatformRoot: t.TempDir(), ServiceProfile: profile,
			}, sealed, Options{})
			if err == nil {
				t.Fatalf("Plan accepted index without selection metadata: %#v", plan)
			}
			var diagnostic *diag.Diag
			if !errors.As(err, &diagnostic) || diagnostic.Code != contracts.CodeIncompatibleComponents {
				t.Fatalf("Plan error = %T %v, want %s", err, err, contracts.CodeIncompatibleComponents)
			}
			if !strings.Contains(diagnostic.Message, "the platform release index does not declare component selection metadata") {
				t.Fatalf("Plan diagnostic = %q, want missing release-owned selection metadata", diagnostic.Message)
			}
		})
	}
}
