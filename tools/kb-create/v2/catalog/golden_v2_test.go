package catalog

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
)

// case: S-468.12
func TestGoldenV2ReleaseIndexFixtures(t *testing.T) {
	fixtures := []struct {
		file            string
		expectedDigest  string
		expectedVersion string
	}{
		{
			file:            "v2.123.0-release-index.json",
			expectedDigest:  "93b8733ae4ce0a1af560a4e626a3fb0facff7a6d81b564056894f90b1e185f20",
			expectedVersion: "2.123.0",
		},
		{
			file:            "v2.124.0-release-index.json",
			expectedDigest:  "96ba4ef55007415c73ec03e2742f1feea28d03361b246d1da226218ad655e7ac",
			expectedVersion: "2.124.0",
		},
		{
			file:            "v2.125.0-canary.de6f11378-release-index.json",
			expectedDigest:  "94c5ea564716a66a5fcca6fc388189c68bd6e6290cc0d6a6aaa0d3a9e9e338e5",
			expectedVersion: "2.125.0-canary.de6f11378",
		},
	}

	for _, tc := range fixtures {
		t.Run(tc.file, func(t *testing.T) {
			path := filepath.Join("testdata", "golden", tc.file)
			loaded, err := LoadFile(path)
			if err != nil {
				t.Fatalf("LoadFile(%s) failed: %v", tc.file, err)
			}
			if loaded.Schema != Schema {
				t.Fatalf("schema = %q, want %q", loaded.Schema, Schema)
			}
			if loaded.Digest != tc.expectedDigest {
				t.Fatalf("digest = %q, want %q", loaded.Digest, tc.expectedDigest)
			}
			if err := Verify(loaded); err != nil {
				t.Fatalf("Verify(%s) failed: %v", tc.file, err)
			}
			// Recompute raw canonical digest without Digest field to confirm bit-for-bit freeze.
			unsealed := loaded
			unsealed.Digest = ""
			recomputed, err := digest(unsealed)
			if err != nil {
				t.Fatalf("digest(%s) failed: %v", tc.file, err)
			}
			if recomputed != tc.expectedDigest {
				t.Fatalf("recomputed digest = %q, want %q", recomputed, tc.expectedDigest)
			}
			if _, ok := findPlatform(loaded.Platforms, tc.expectedVersion); !ok {
				t.Fatalf("platform version %q not found in %s", tc.expectedVersion, tc.file)
			}
		})
	}

	t.Run("v2 Decode still rejects v3 schema", func(t *testing.T) {
		raw, err := json.Marshal(map[string]any{
			"schema":    SchemaV3,
			"platforms": []any{},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, err = Decode(raw)
		var typed *diag.Diag
		if !errors.As(err, &typed) || typed.Code != contracts.CodeIndexSchemaUnsupported {
			t.Fatalf("Decode(v3) error = %v, want %s", err, contracts.CodeIndexSchemaUnsupported)
		}
	})
}
