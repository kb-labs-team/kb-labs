package catalog

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/contracts"
)

// case: S-468.12
func TestSequenceLedgerMonotonicAndImmutable(t *testing.T) {
	installRoot := t.TempDir()
	ledgerPath := contracts.ChannelSequencesPath(installRoot)
	lockPath := contracts.ChannelSequencesLockPath(installRoot)

	if want := filepath.Join(installRoot, "state", "channel-sequences.json"); ledgerPath != want {
		t.Fatalf("ChannelSequencesPath = %q, want %q", ledgerPath, want)
	}
	if want := filepath.Join(installRoot, "installer", "channel-sequences.lock"); lockPath != want {
		t.Fatalf("ChannelSequencesLockPath = %q, want %q", lockPath, want)
	}

	idxSHA1 := strings.Repeat("a", 64)
	bootSHA1 := strings.Repeat("b", 64)
	binSHA1 := strings.Repeat("c", 64)
	idxSHA2 := strings.Repeat("d", 64)
	bootSHA2 := strings.Repeat("e", 64)
	binSHA2 := strings.Repeat("f", 64)
	osArch := "darwin/arm64"

	entry1 := SequenceEntry{
		Sequence:                10,
		PlatformVersion:         "2.125.0-canary.1",
		LauncherVersion:         "2.125.0",
		ReleaseIndexSHA256:      idxSHA1,
		LauncherBootstrapSHA256: bootSHA1,
	}
	ledger, err := RecordSequenceLedger(installRoot, "canary", entry1, osArch, binSHA1)
	if err != nil {
		t.Fatalf("record initial entry: %v", err)
	}
	if ledger.HighestAccepted["canary"] != entry1 {
		t.Fatalf("highestAccepted mismatch: %+v", ledger.HighestAccepted["canary"])
	}

	// Ensure state/ stays clean (only channel-sequences.json, no lock file).
	stateEntries, err := os.ReadDir(filepath.Dir(ledgerPath))
	if err != nil {
		t.Fatal(err)
	}
	if len(stateEntries) != 1 || stateEntries[0].Name() != "channel-sequences.json" {
		names := make([]string, 0, len(stateEntries))
		for _, e := range stateEntries {
			names = append(names, e.Name())
		}
		t.Fatalf("state/ entries = %v, want [channel-sequences.json]", names)
	}

	// Same sequence with identical tuple is allowed (idempotent replay).
	if _, err := RecordSequenceLedger(installRoot, "canary", entry1, osArch, binSHA1); err != nil {
		t.Fatalf("idempotent equal-sequence entry rejected: %v", err)
	}

	// Lower sequence is rejected.
	lower := entry1
	lower.Sequence = 9
	lower.PlatformVersion = "2.124.0"
	lower.ReleaseIndexSHA256 = idxSHA2
	if _, err := RecordSequenceLedger(installRoot, "canary", lower, osArch, binSHA2); err == nil || !strings.Contains(err.Error(), "replay") {
		t.Fatalf("expected sequence replay rejection, got %v", err)
	}

	// Same sequence with different tuple is rejected.
	mutatedTuple := entry1
	mutatedTuple.LauncherBootstrapSHA256 = bootSHA2
	if _, err := RecordSequenceLedger(installRoot, "canary", mutatedTuple, osArch, binSHA1); err == nil || !strings.Contains(err.Error(), "mismatch") {
		t.Fatalf("expected equal-sequence tuple mismatch, got %v", err)
	}

	// Equal platformVersion with different releaseIndexSha256 is rejected.
	mutatedPlatform := SequenceEntry{
		Sequence:                11,
		PlatformVersion:         entry1.PlatformVersion,
		LauncherVersion:         "2.126.0",
		ReleaseIndexSHA256:      idxSHA2,
		LauncherBootstrapSHA256: bootSHA2,
	}
	if _, err := RecordSequenceLedger(installRoot, "canary", mutatedPlatform, osArch, binSHA2); err == nil || !strings.Contains(err.Error(), "platform version") {
		t.Fatalf("expected platform mutation rejection, got %v", err)
	}

	// Equal launcherVersion with different binarySha256 for os/arch is rejected.
	mutatedLauncher := SequenceEntry{
		Sequence:                11,
		PlatformVersion:         "2.126.0",
		LauncherVersion:         entry1.LauncherVersion,
		ReleaseIndexSHA256:      idxSHA2,
		LauncherBootstrapSHA256: bootSHA2,
	}
	if _, err := RecordSequenceLedger(installRoot, "canary", mutatedLauncher, osArch, binSHA2); err == nil || !strings.Contains(err.Error(), "launcher version") {
		t.Fatalf("expected launcher mutation rejection, got %v", err)
	}

	// Platform upgrade with UNCHANGED launcher version and SAME binarySha256 is allowed.
	unchangedLauncher := SequenceEntry{
		Sequence:                11,
		PlatformVersion:         "2.126.0",
		LauncherVersion:         entry1.LauncherVersion,
		ReleaseIndexSHA256:      idxSHA2,
		LauncherBootstrapSHA256: bootSHA2,
	}
	updated, err := RecordSequenceLedger(installRoot, "canary", unchangedLauncher, osArch, binSHA1)
	if err != nil {
		t.Fatalf("platform upgrade with unchanged launcher rejected: %v", err)
	}
	if updated.HighestAccepted["canary"].Sequence != 11 {
		t.Fatalf("highest sequence = %d, want 11", updated.HighestAccepted["canary"].Sequence)
	}
	if updated.AcceptedPlatforms["2.125.0-canary.1"] != idxSHA1 || updated.AcceptedPlatforms["2.126.0"] != idxSHA2 {
		t.Fatalf("acceptedPlatforms = %+v", updated.AcceptedPlatforms)
	}

	// Reload from disk to confirm atomic durable persistence.
	reloaded, err := LoadSequenceLedger(ledgerPath)
	if err != nil {
		t.Fatalf("reload ledger: %v", err)
	}
	if reloaded.HighestAccepted["canary"] != unchangedLauncher {
		t.Fatalf("reloaded highestAccepted mismatch: %+v", reloaded.HighestAccepted["canary"])
	}
}
