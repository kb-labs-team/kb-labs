package secretstate

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/kb-labs/clikit/operationlock"
)

func TestEnsureGeneratedRequirementIsPrivateAndIdempotent(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, ".kb", "v2", "secret-state.json")
	lockPath := operationlock.Path(filepath.Join(root, "installer", "host"))
	created, err := EnsureGeneratedRequirement(path, lockPath, "GATEWAY_INTERNAL_SECRET")
	if err != nil {
		t.Fatal("ensuring generated requirement failed")
	}
	if !created {
		t.Fatal("first ensure did not create the requirement")
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal("secret state file was not created")
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("secret state permissions = %o, want 600", info.Mode().Perm())
	}
	firstBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatal("secret state file could not be read")
	}
	firstRecord, err := Decode(firstBytes)
	if err != nil {
		t.Fatal("created secret state could not be decoded")
	}
	firstValue, present := firstRecord.Requirement("GATEWAY_INTERNAL_SECRET")
	if !present || len(firstValue) != 64 {
		t.Fatal("generated requirement is missing or has an invalid length")
	}

	created, err = EnsureGeneratedRequirement(path, lockPath, "GATEWAY_INTERNAL_SECRET")
	if err != nil {
		t.Fatal("repeated ensure failed")
	}
	if created {
		t.Fatal("repeated ensure replaced an existing requirement")
	}
	secondBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatal("secret state file could not be reread")
	}
	if string(firstBytes) != string(secondBytes) {
		t.Fatal("repeated ensure changed existing secret state")
	}
}

func TestEnsureGeneratedRequirementPreservesOtherRequirements(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, ".kb", "v2", "secret-state.json")
	lockPath := operationlock.Path(filepath.Join(root, "installer", "host"))
	record := NewRecord()
	record.SetRequirement("EXISTING_SECRET", "existing-value")
	encoded, err := Encode(record)
	if err != nil {
		t.Fatal("encoding initial secret state failed")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal("creating secret state directory failed")
	}
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		t.Fatal("writing initial secret state failed")
	}

	if _, err := EnsureGeneratedRequirement(path, lockPath, "GATEWAY_INTERNAL_SECRET"); err != nil {
		t.Fatal("ensuring development requirement failed")
	}
	updated, _, err := Load(path)
	if err != nil {
		t.Fatal("updated secret state could not be loaded")
	}
	if value, present := updated.Requirement("EXISTING_SECRET"); !present || value != "existing-value" {
		t.Fatal("existing requirement was changed")
	}
	if _, present := updated.Requirement("GATEWAY_INTERNAL_SECRET"); !present {
		t.Fatal("new development requirement was not stored")
	}
}
