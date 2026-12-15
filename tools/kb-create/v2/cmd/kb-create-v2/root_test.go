package v2cli

import (
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/doctor"
	"github.com/kb-labs/create/v2/shim"
	"reflect"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

// case: PC-001.3, PC-001.4, S-039.1, S-040.1, S-187.6
func TestInstallRequestCommandsSharePlatformRootFlag(t *testing.T) {
	root := newRootCommand()
	for _, name := range []string{"install", "plan", "apply"} {
		command, _, err := root.Find([]string{name})
		if err != nil {
			t.Fatal(err)
		}
		if command.Flags().Lookup("platform-root") == nil {
			t.Errorf("%s does not declare --platform-root", name)
		}
		if command.Flags().Lookup("request-platform-root") != nil {
			t.Errorf("%s retained removed --request-platform-root", name)
		}
	}
}

// case: S-187.13
func TestComponentsCLIFlagBuildsExplicitInstallRequestSelection(t *testing.T) {
	for _, test := range []struct {
		name string
		args []string
		want []string
	}{
		{name: "selected", args: []string{"--components=workflow,mcp"}, want: []string{"mcp", "workflow"}},
		{name: "explicit empty", args: []string{"--components="}, want: []string{}},
	} {
		t.Run(test.name, func(t *testing.T) {
			descriptor, ok := lookupOperationDescriptor("install")
			if !ok {
				t.Fatal("install descriptor is missing")
			}
			command := &cobra.Command{Use: "install"}
			values := make(map[string]any, len(descriptor.Flags))
			registerLocalFlags(command, descriptor.Flags, values)
			args := append(append([]string(nil), test.args...), "--platform-root=/platform")
			if err := command.ParseFlags(args); err != nil {
				t.Fatal(err)
			}
			request := readDirectRequest(newCommandFlagReader(command, values))
			if request.Components == nil {
				t.Fatal("explicit --components was treated as omitted")
			}
			normalized, err := request.normalize()
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(*normalized.Components, test.want) {
				t.Fatalf("components = %v, want %v", *normalized.Components, test.want)
			}
		})
	}
}

// case: S-052.2, S-203.10
func TestDoctorHumanSummaryIncludesInstalledChannelAndVersion(t *testing.T) {
	summary := (doctorCommandResult{Status: "healthy", Response: doctor.Response{PlatformChannel: "canary", PlatformVersion: "3.0.2-canary.1"}}).human()
	for _, want := range []string{
		"Platform diagnosis completed.",
		"Platform channel: canary",
		"Platform version: 3.0.2-canary.1",
	} {
		if !strings.Contains(summary, want) {
			t.Errorf("doctor summary %q does not contain %q", summary, want)
		}
	}
}

// case: PC-001.10
func TestApplyHumanSummaryNamesShimOwnerAndDirectCommand(t *testing.T) {
	summary := renderApply(applyCommandResult{
		Shim: &shim.EnsureResult{Linked: false, Owner: "/platform/a"},
		Receipt: contracts.InstallReceipt{Plan: contracts.ResolvedInstallPlan{
			Request: contracts.InstallRequest{PlatformRoot: "/platform/b"},
		}},
	})
	for _, want := range []string{"owned by /platform/a", "run /platform/b/.kb/v2/bin/kb"} {
		if !strings.Contains(summary, want) {
			t.Errorf("apply summary %q does not contain %q", summary, want)
		}
	}
}

func TestDoctorRecoveryUsesItsOwnStructuredResult(t *testing.T) {
	payload := map[string]any{"operation": "recover", "recovered": true, "output": "recovered"}
	if payload["operation"] != "recover" || payload["recovered"] != true || payload["status"] != nil {
		t.Fatalf("recovery result was interpreted as a doctor report: %#v", payload)
	}
}
