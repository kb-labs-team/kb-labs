package marketplace

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMutationLeaseSerializesAndOnlyOwnerReleases(t *testing.T) {
	root := t.TempDir()
	lease, err := AcquireMutationLease(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	path := lease.Token().Path
	if filepath.Base(path) != "marketplace.lock.guard" {
		t.Fatalf("guard path = %s", path)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err = AcquireMutationLease(ctx, root)
	var busy *MutationBusyError
	if !errors.As(err, &busy) || busy.PID != os.Getpid() {
		t.Fatalf("contender error = %#v, want typed busy owner", err)
	}
	diagnostic := MutationBusyDiagnostic(err)
	if diagnostic == nil || diagnostic.Code != "KB_MARKETPLACE_MUTATION_BUSY" || !strings.Contains(diagnostic.Hint, ".kb/v2/marketplace.lock.guard") {
		t.Fatalf("busy diagnostic = %#v", diagnostic)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("contender removed owner guard: %v", err)
	}
	if err := lease.Release(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("guard remains after owner release: %v", err)
	}
}

func TestMutationLeaseDoesNotReleaseReplacedGuard(t *testing.T) {
	root := t.TempDir()
	lease, err := AcquireMutationLease(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	other, _ := json.Marshal(mutationLockRecord{Schema: MutationLockSchema, Token: "replacement", PID: os.Getpid()})
	if err := os.WriteFile(lease.Token().Path, other, 0600); err != nil {
		t.Fatal(err)
	}
	if err := lease.Release(); err == nil {
		t.Fatal("lease released a guard owned by another token")
	}
	if _, err := os.Stat(lease.Token().Path); err != nil {
		t.Fatalf("replacement guard was removed: %v", err)
	}
}

func TestMutationLeaseCanonicalizesSymlinkedInstallRoot(t *testing.T) {
	realRoot := t.TempDir()
	aliasRoot := filepath.Join(t.TempDir(), "install-alias")
	if err := os.Symlink(realRoot, aliasRoot); err != nil {
		t.Fatal(err)
	}
	lease, err := AcquireMutationLease(context.Background(), aliasRoot)
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()

	canonicalDir, err := filepath.EvalSymlinks(filepath.Join(aliasRoot, ".kb", "v2"))
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(canonicalDir, "marketplace.lock.guard")
	if lease.Token().Path != want {
		t.Fatalf("guard path = %q, want canonical path %q", lease.Token().Path, want)
	}
}
