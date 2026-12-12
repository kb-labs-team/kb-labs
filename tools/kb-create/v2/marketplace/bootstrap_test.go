package marketplace

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/contracts"
)

func TestMachineBootstrapperSendsExactPinsAndSealedExpectations(t *testing.T) {
	stage := t.TempDir()
	entrypoint := filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if err := os.MkdirAll(filepath.Dir(entrypoint), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entrypoint, []byte("// fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	pin := contracts.MarketplacePackagePin{
		ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: "marketplace-sha256", Integrity: "sha512-marketplace",
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}
	var gotInvocation toolchain.Invocation
	bootstrapper := MachineBootstrapper{
		NodePath: "/usr/bin/node", PnpmScript: "/opt/corepack/pnpm.cjs",
		Runner: func(_ context.Context, invocation toolchain.Invocation) (toolchain.Result, error) {
			gotInvocation = invocation
			request, err := DecodeBootstrapRequest(invocation.Stdin)
			if err != nil {
				t.Fatalf("decode bootstrap request: %v", err)
			}
			if request.Schema != BootstrapSchema || len(request.Adapters) != 1 || request.Adapters[0] != pin {
				t.Fatalf("bootstrap request pins = %#v", request)
			}
			if request.Pnpm.Node != "/usr/bin/node" || request.Pnpm.Script != "/opt/corepack/pnpm.cjs" {
				t.Fatalf("bootstrap pnpm runtime = %#v", request.Pnpm)
			}
			if !reflect.DeepEqual(request.SealedArtifacts, []BootstrapSealedArtifact{{Package: "@kb/platform", SHA256: "platform-sha256"}, {Package: "@kb/sdk", SHA256: "sdk-sha256"}}) {
				t.Fatalf("sealed artifact expectations = %#v", request.SealedArtifacts)
			}
			response, err := json.Marshal(BootstrapEnvelope{OK: true, Data: &BootstrapResult{
				Schema: BootstrapResultSchema,
				Installed: []BootstrapInstalled{{
					ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: "marketplace-sha256", Integrity: "sha512-marketplace",
					Source: BootstrapSource{Kind: "npm", URL: "https://registry.npmjs.org"}, SignatureStatus: "unsigned",
				}},
			}})
			return toolchain.Result{Stdout: string(response)}, err
		},
	}
	installed, err := bootstrapper.Bootstrap(context.Background(), stage, []contracts.MarketplacePackagePin{pin}, nil, []contracts.Artifact{
		{Package: "@kb/sdk", SHA256: "sdk-sha256"}, {Package: "@kb/platform", SHA256: "platform-sha256"},
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	if gotInvocation.Dir != stage || !gotInvocation.SafeCaptureOutput || gotInvocation.Executable != "/usr/bin/node" ||
		!reflect.DeepEqual(gotInvocation.Args, []string{entrypoint, "bootstrap-adapters", "--json"}) {
		t.Fatalf("bootstrap invocation = %#v", gotInvocation)
	}
	if len(installed) != 1 || installed[0].ID != "fs" || installed[0].Package != pin.Package || installed[0].Version != pin.Version ||
		installed[0].SHA256 != pin.SHA256 || installed[0].Integrity != pin.Integrity || installed[0].Source != "npm" || installed[0].SourceURL != pin.Source.URL {
		t.Fatalf("installed Marketplace records = %#v", installed)
	}
}

func TestDecodeBootstrapRequestRejectsUnknownSchemaAndMissingRuntime(t *testing.T) {
	for name, raw := range map[string]string{
		"schema":  `{"schema":"kb.marketplace.bootstrap/v2","adapters":[{}],"pnpm":{"node":"node","script":"pnpm.cjs"}}`,
		"runtime": `{"schema":"kb.marketplace.bootstrap/v1","adapters":[{}],"pnpm":{}}`,
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := DecodeBootstrapRequest(strings.NewReader(raw)); err == nil {
				t.Fatal("DecodeBootstrapRequest accepted malformed contract")
			}
		})
	}
}

func TestMachineBootstrapperRejectsMissingStagedEntrypoint(t *testing.T) {
	_, err := (MachineBootstrapper{NodePath: "/usr/bin/node", PnpmScript: "/opt/corepack/pnpm.cjs"}).Bootstrap(
		context.Background(), t.TempDir(), []contracts.MarketplacePackagePin{{ID: "fs"}}, nil, nil)
	if err == nil {
		t.Fatal("Bootstrap accepted a stage without the Marketplace app")
	}
}
