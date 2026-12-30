package resolve_test

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/resolve"
	"github.com/kb-labs/create/v2/transport"
)

// case: S-468.12
func TestResolveAndTransportPlanAcceptVerifiedV3Catalog(t *testing.T) {
	base, err := catalog.LoadFile(filepath.Join("..", "catalog", "testdata", "golden", "v2.124.0-release-index.json"))
	if err != nil {
		t.Fatalf("load golden v2.124.0: %v", err)
	}
	sealedV3, err := catalog.SealV3(base)
	if err != nil {
		t.Fatalf("SealV3: %v", err)
	}
	v3Bytes, err := json.Marshal(sealedV3)
	if err != nil {
		t.Fatal(err)
	}

	// Frozen v2 Decode MUST continue rejecting kb.create.release-index/v3.
	if _, err := catalog.Decode(v3Bytes); err == nil {
		t.Fatal("expected frozen v2 Decode to reject v3 schema")
	} else {
		var typed *diag.Diag
		if !errors.As(err, &typed) || typed.Code != contracts.CodeIndexSchemaUnsupported {
			t.Fatalf("Decode(v3) error = %v, want %s", err, contracts.CodeIndexSchemaUnsupported)
		}
	}

	// Dedicated DecodeV3 accepts the sealed v3 catalog.
	decodedV3, err := catalog.DecodeV3(v3Bytes)
	if err != nil {
		t.Fatalf("DecodeV3 failed: %v", err)
	}

	req := contracts.InstallRequest{
		PlatformRoot: filepath.Join(t.TempDir(), "platform"),
		Platform:     contracts.VersionSelector{Channel: contracts.ChannelStable},
	}

	// resolve.PlanWith accepts the verified v3 catalog and preserves SchemaV3.
	plan, err := resolve.PlanWith(req, decodedV3, resolve.Options{
		LauncherVersion: "dev",
		OS:              "linux",
		Arch:            "amd64",
	})
	if err != nil {
		t.Fatalf("resolve.PlanWith(v3) failed: %v", err)
	}
	verified, err := catalog.DecodeVerified(plan.ReleaseCatalog)
	if err != nil {
		t.Fatalf("catalog.DecodeVerified(plan.ReleaseCatalog) failed: %v", err)
	}
	roundTripped, err := verified.Catalog()
	if err != nil {
		t.Fatalf("verified.Catalog() failed: %v", err)
	}
	if roundTripped.Schema != catalog.SchemaV3 || roundTripped.Digest != sealedV3.Digest {
		t.Fatalf("round-tripped schema=%q digest=%q, want schema=%q digest=%q",
			roundTripped.Schema, roundTripped.Digest, catalog.SchemaV3, sealedV3.Digest)
	}

	// transport.PlanWith also succeeds with SchemaV3.
	reqBytes, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	resp := transport.PlanWith(reqBytes, decodedV3, resolve.Options{
		LauncherVersion: "dev",
		OS:              "linux",
		Arch:            "amd64",
	})
	if !resp.OK || resp.Plan == nil {
		t.Fatalf("transport.PlanWith(v3) failed: %+v", resp.Error)
	}
}
