package v2cli

import (
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
)

// case: PC-001.9
func TestGatewayAddressClaimFailureCarriesCatalogPortValue(t *testing.T) {
	failure, err := gatewayAddressClaimConflict("http://127.0.0.1:48100", "/installed/platform", "plan")
	if err != nil {
		t.Fatal(err)
	}
	envelope, err := diag.ToEnvelope(failure)
	if err != nil {
		t.Fatal(err)
	}
	if envelope.Code != contracts.CodePortInUse || envelope.Details["port"] != "48100" {
		t.Fatalf("wire diagnostic = %+v, want KB_INSTALL_PORT_IN_USE with details.port=48100", envelope)
	}
}

// case: S-039.4
func TestRetryArgumentsPlacesJSONFlagLastWithoutLosingShellQuoting(t *testing.T) {
	command, _ := retryArguments([]string{
		"apply", "--json", "--index", "/tmp/release index.json", "--input", "/tmp/invalid request.json",
	})
	if !strings.HasPrefix(command, "'kb-create' 'apply'") || !strings.HasSuffix(command, "'--json'") {
		t.Fatalf("retry command = %q, want apply with --json last", command)
	}
	args := []string{"kb-create", "apply", "--index", "/tmp/release index.json", "--input", "/tmp/invalid request.json", "--json"}
	commands, err := contracts.ParseShellCommands(command)
	if err != nil {
		t.Fatalf("retry command is not valid shell syntax: %v", err)
	}
	if len(commands) != 1 || len(commands[0]) != len(args) {
		t.Fatalf("retry command parsed as %#v, want one command with %d arguments", commands, len(args))
	}
	for index := range args {
		if commands[0][index] != args[index] {
			t.Fatalf("retry argument %d = %q, want %q", index, commands[0][index], args[index])
		}
	}
}
