package catalog

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/kb-labs/clikit/operationlock"
	"github.com/kb-labs/create/v2/contracts"
)

const SequenceLedgerSchema = "kb.create.channel-sequences/v1"

// SequenceEntry records the highest accepted tuple for a release channel.
type SequenceEntry struct {
	Sequence                uint64 `json:"sequence"`
	PlatformVersion         string `json:"platformVersion"`
	LauncherVersion         string `json:"launcherVersion"`
	ReleaseIndexSHA256      string `json:"releaseIndexSha256"`
	LauncherBootstrapSHA256 string `json:"launcherBootstrapSha256"`
}

// AcceptedLauncher records immutable per-platform launcher binary digests.
type AcceptedLauncher struct {
	BinarySHA256 map[string]string `json:"binarySha256"`
}

// SequenceLedger persists monotonic channel sequences and immutable platform /
// launcher digests in state/channel-sequences.json (outside versions/ so it
// survives local kb-create rollback).
type SequenceLedger struct {
	Schema            string                      `json:"schema"`
	HighestAccepted   map[string]SequenceEntry    `json:"highestAccepted"`
	AcceptedPlatforms map[string]string           `json:"acceptedPlatforms"`
	AcceptedLaunchers map[string]AcceptedLauncher `json:"acceptedLaunchers"`
}

func newSequenceLedger() SequenceLedger {
	return SequenceLedger{
		Schema:            SequenceLedgerSchema,
		HighestAccepted:   map[string]SequenceEntry{},
		AcceptedPlatforms: map[string]string{},
		AcceptedLaunchers: map[string]AcceptedLauncher{},
	}
}

func normalizeSequenceLedger(ledger *SequenceLedger) {
	if ledger.Schema == "" {
		ledger.Schema = SequenceLedgerSchema
	}
	if ledger.HighestAccepted == nil {
		ledger.HighestAccepted = map[string]SequenceEntry{}
	}
	if ledger.AcceptedPlatforms == nil {
		ledger.AcceptedPlatforms = map[string]string{}
	}
	if ledger.AcceptedLaunchers == nil {
		ledger.AcceptedLaunchers = map[string]AcceptedLauncher{}
	}
}

func isLowerSHA256Hex(sum string) bool {
	if len(sum) != sha256.Size*2 || strings.ToLower(sum) != sum {
		return false
	}
	_, err := hex.DecodeString(sum)
	return err == nil
}

// LoadSequenceLedger reads state/channel-sequences.json. A missing file yields
// an empty initialized ledger; a malformed file fails closed.
func LoadSequenceLedger(path string) (SequenceLedger, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return newSequenceLedger(), nil
		}
		return SequenceLedger{}, fmt.Errorf("read channel sequence ledger %s: %w", path, err)
	}
	var ledger SequenceLedger
	if err := json.Unmarshal(data, &ledger); err != nil {
		return SequenceLedger{}, fmt.Errorf("parse channel sequence ledger %s: %w", path, err)
	}
	if ledger.Schema != "" && ledger.Schema != SequenceLedgerSchema {
		return SequenceLedger{}, fmt.Errorf("unsupported channel sequence ledger schema %q", ledger.Schema)
	}
	normalizeSequenceLedger(&ledger)
	return ledger, nil
}

// CheckSequenceLedger enforces monotonic channel sequence numbers and immutable
// equal-version platform and launcher digests without mutating the ledger.
func CheckSequenceLedger(ledger SequenceLedger, channel string, candidate SequenceEntry, osArch, binarySHA256 string) error {
	if strings.TrimSpace(channel) == "" {
		return fmt.Errorf("channel sequence check requires a non-empty channel")
	}
	if strings.TrimSpace(candidate.PlatformVersion) == "" || strings.TrimSpace(candidate.LauncherVersion) == "" {
		return fmt.Errorf("channel sequence check requires non-empty platformVersion and launcherVersion")
	}
	if !isLowerSHA256Hex(candidate.ReleaseIndexSHA256) {
		return fmt.Errorf("invalid releaseIndexSha256 %q for channel %q", candidate.ReleaseIndexSHA256, channel)
	}
	if !isLowerSHA256Hex(candidate.LauncherBootstrapSHA256) {
		return fmt.Errorf("invalid launcherBootstrapSha256 %q for channel %q", candidate.LauncherBootstrapSHA256, channel)
	}
	if binarySHA256 != "" && !isLowerSHA256Hex(binarySHA256) {
		return fmt.Errorf("invalid launcher binarySha256 %q for %s", binarySHA256, osArch)
	}
	if highest, ok := ledger.HighestAccepted[channel]; ok {
		if candidate.Sequence < highest.Sequence {
			return fmt.Errorf("channel %q sequence replay rejected: got %d, highestAccepted is %d", channel, candidate.Sequence, highest.Sequence)
		}
		if candidate.Sequence == highest.Sequence && candidate != highest {
			return fmt.Errorf("channel %q sequence %d tuple mismatch against accepted record (platform=%s launcher=%s)", channel, candidate.Sequence, highest.PlatformVersion, highest.LauncherVersion)
		}
	}
	if existingIdxSHA, ok := ledger.AcceptedPlatforms[candidate.PlatformVersion]; ok {
		if existingIdxSHA != candidate.ReleaseIndexSHA256 {
			return fmt.Errorf("platform version %q digest mutation rejected: accepted %s, got %s", candidate.PlatformVersion, existingIdxSHA, candidate.ReleaseIndexSHA256)
		}
	}
	if osArch != "" && binarySHA256 != "" {
		if err := CheckAcceptedLauncherDigest(ledger, candidate.LauncherVersion, osArch, binarySHA256); err != nil {
			return err
		}
	}
	return nil
}

// CheckAcceptedLauncherDigest verifies that an already-accepted launcher version
// for os/arch retains its exact immutable binary SHA-256 digest.
func CheckAcceptedLauncherDigest(ledger SequenceLedger, launcherVersion, osArch, binarySHA256 string) error {
	if strings.TrimSpace(launcherVersion) == "" || strings.TrimSpace(osArch) == "" || strings.TrimSpace(binarySHA256) == "" {
		return nil
	}
	if !isLowerSHA256Hex(binarySHA256) {
		return fmt.Errorf("invalid launcher binarySha256 %q for %s@%s", binarySHA256, launcherVersion, osArch)
	}
	if accepted, ok := ledger.AcceptedLaunchers[launcherVersion]; ok {
		if existingBinSHA, exists := accepted.BinarySHA256[osArch]; exists && existingBinSHA != binarySHA256 {
			return fmt.Errorf("launcher version %q (%s) binary digest mutation rejected: accepted %s, got %s", launcherVersion, osArch, existingBinSHA, binarySHA256)
		}
	}
	return nil
}

// RecordSequenceLedger validates and atomically updates
// <installRoot>/state/channel-sequences.json using an advisory lock at
// <installRoot>/installer/channel-sequences.lock.
func RecordSequenceLedger(installRoot, channel string, candidate SequenceEntry, osArch, binarySHA256 string) (SequenceLedger, error) {
	return RecordSequenceLedgerAt(
		contracts.ChannelSequencesPath(installRoot),
		contracts.ChannelSequencesLockPath(installRoot),
		channel,
		candidate,
		osArch,
		binarySHA256,
	)
}

// RecordAcceptedLauncher atomically records an immutable launcher binary digest
// for os/arch ONLY after the actual binary bytes have passed sizeBytes and
// SHA-256 verification.
func RecordAcceptedLauncher(installRoot, launcherVersion, osArch, binarySHA256 string) (SequenceLedger, error) {
	return RecordAcceptedLauncherAt(
		contracts.ChannelSequencesPath(installRoot),
		contracts.ChannelSequencesLockPath(installRoot),
		launcherVersion,
		osArch,
		binarySHA256,
	)
}

// RecordAcceptedLauncherAt atomically records an immutable launcher binary
// digest in ledgerPath while holding an advisory lock at lockPath.
func RecordAcceptedLauncherAt(ledgerPath, lockPath, launcherVersion, osArch, binarySHA256 string) (SequenceLedger, error) {
	if strings.TrimSpace(launcherVersion) == "" || strings.TrimSpace(osArch) == "" {
		return SequenceLedger{}, fmt.Errorf("accepted launcher record requires non-empty launcherVersion and osArch")
	}
	if !isLowerSHA256Hex(binarySHA256) {
		return SequenceLedger{}, fmt.Errorf("invalid launcher binarySha256 %q for %s@%s", binarySHA256, launcherVersion, osArch)
	}
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o755); err != nil {
		return SequenceLedger{}, fmt.Errorf("create channel sequence lock directory: %w", err)
	}
	lease, err := operationlock.Acquire(lockPath, "channel-sequences")
	if err != nil {
		return SequenceLedger{}, fmt.Errorf("acquire channel sequence lock: %w", err)
	}
	defer lease.Release()

	ledger, err := LoadSequenceLedger(ledgerPath)
	if err != nil {
		return SequenceLedger{}, err
	}
	if err := CheckAcceptedLauncherDigest(ledger, launcherVersion, osArch, binarySHA256); err != nil {
		return SequenceLedger{}, err
	}
	accepted := ledger.AcceptedLaunchers[launcherVersion]
	if accepted.BinarySHA256 == nil {
		accepted.BinarySHA256 = map[string]string{}
	}
	accepted.BinarySHA256[osArch] = binarySHA256
	ledger.AcceptedLaunchers[launcherVersion] = accepted
	encoded, err := json.MarshalIndent(ledger, "", "  ")
	if err != nil {
		return SequenceLedger{}, fmt.Errorf("encode channel sequence ledger: %w", err)
	}
	if err := writeAtomicDurable(ledgerPath, append(encoded, '\n'), 0o600); err != nil {
		return SequenceLedger{}, fmt.Errorf("persist channel sequence ledger %s: %w", ledgerPath, err)
	}
	return ledger, nil
}

// RecordSequenceLedgerAt validates and atomically updates ledgerPath while
// holding an advisory lock at lockPath, using temp file + fsync + atomic rename
// + parent directory fsync.
func RecordSequenceLedgerAt(ledgerPath, lockPath, channel string, candidate SequenceEntry, osArch, binarySHA256 string) (SequenceLedger, error) {
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o755); err != nil {
		return SequenceLedger{}, fmt.Errorf("create channel sequence lock directory: %w", err)
	}
	lease, err := operationlock.Acquire(lockPath, "channel-sequences")
	if err != nil {
		return SequenceLedger{}, fmt.Errorf("acquire channel sequence lock: %w", err)
	}
	defer lease.Release()

	ledger, err := LoadSequenceLedger(ledgerPath)
	if err != nil {
		return SequenceLedger{}, err
	}
	if err := CheckSequenceLedger(ledger, channel, candidate, osArch, binarySHA256); err != nil {
		return SequenceLedger{}, err
	}
	if existing, ok := ledger.HighestAccepted[channel]; !ok || candidate.Sequence > existing.Sequence {
		ledger.HighestAccepted[channel] = candidate
	}
	ledger.AcceptedPlatforms[candidate.PlatformVersion] = candidate.ReleaseIndexSHA256
	if osArch != "" && binarySHA256 != "" {
		accepted := ledger.AcceptedLaunchers[candidate.LauncherVersion]
		if accepted.BinarySHA256 == nil {
			accepted.BinarySHA256 = map[string]string{}
		}
		accepted.BinarySHA256[osArch] = binarySHA256
		ledger.AcceptedLaunchers[candidate.LauncherVersion] = accepted
	}
	encoded, err := json.MarshalIndent(ledger, "", "  ")
	if err != nil {
		return SequenceLedger{}, fmt.Errorf("encode channel sequence ledger: %w", err)
	}
	if err := writeAtomicDurable(ledgerPath, append(encoded, '\n'), 0o600); err != nil {
		return SequenceLedger{}, fmt.Errorf("persist channel sequence ledger %s: %w", ledgerPath, err)
	}
	return ledger, nil
}

func writeAtomicDurable(target string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".channel-sequences-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpPath) }
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		cleanup()
		return err
	}
	return syncDirectory(dir)
}
