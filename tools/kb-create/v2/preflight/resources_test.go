package preflight

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
)

func TestValidateResourcesReportsAvailableMemoryAndMinimum(t *testing.T) {
	available := MinimumAvailableMemory - 8*(1<<20)
	err := validateResources(t.TempDir(), available, MinimumFreeDisk)
	failure, ok := err.(*diag.Diag)
	if !ok || failure.Code != contracts.CodeMemoryInsufficient ||
		failure.Meta["minimum"] != "1228.80 MiB (1288490188 bytes)" || failure.Meta["available"] != "1220.80 MiB (1280101580 bytes)" ||
		failure.Meta["minimumBytes"] != "1288490188" || failure.Meta["availableBytes"] != "1280101580" {
		t.Fatalf("error = %#v", err)
	}
	if failure.Message == "" || !strings.Contains(failure.Message, "1228.80 MiB (1288490188 bytes)") || !strings.Contains(failure.Message, "1220.80 MiB (1280101580 bytes)") ||
		!strings.Contains(failure.Hint, "Close memory-heavy applications") || !strings.Contains(failure.Hint, "kb-create install") {
		t.Fatalf("message/hint = %q / %q", failure.Message, failure.Hint)
	}
}

func TestValidateResourcesComparesAvailableMemoryAtBytePrecision(t *testing.T) {
	err := validateResources(t.TempDir(), MinimumAvailableMemory-1, MinimumFreeDisk)
	failure, ok := err.(*diag.Diag)
	if !ok || failure.Code != contracts.CodeMemoryInsufficient || failure.Meta["availableBytes"] != "1288490187" {
		t.Fatalf("error = %#v", err)
	}
}

// case: PC-001.21
func TestValidateResourcesReportsFreeDiskAndMinimum(t *testing.T) {
	root := t.TempDir()
	failure := diag.FromError(validateResources(root, MinimumAvailableMemory, MinimumFreeDisk-(1<<29)))
	result, err := diag.ToEnvelope(failure)
	if err != nil {
		t.Fatalf("serialize low disk diagnostic: %v", err)
	}
	if result.Code != "KB_INSTALL_NO_DISK_SPACE" || result.Details["path"] != root ||
		result.Details["needed"] != "2.00 GiB" || result.Details["available"] != "1.50 GiB" ||
		!strings.Contains(result.Hint, "--platform-root") {
		t.Fatalf("unexpected low disk diagnostic: %#v", result)
	}
}

func TestValidateResourcesAcceptsInstallBudget(t *testing.T) {
	if err := validateResources(t.TempDir(), MinimumAvailableMemory, MinimumFreeDisk); err != nil {
		t.Fatalf("error = %v", err)
	}
}

func TestDarwinAvailableMemoryUsesReportedPageSize(t *testing.T) {
	for _, pageSize := range []uint64{4096, 16384} {
		t.Run(fmt.Sprintf("%d-byte-pages", pageSize), func(t *testing.T) {
			output := fmt.Sprintf("Mach Virtual Memory Statistics: (page size of %d bytes)\nPages free: 10.\nPages inactive: 20.\nPages speculative: 3.\nPages purgeable: 2.\nPages wired down: 40.\n", pageSize)
			got, err := darwinAvailableMemory(output)
			want := 35 * pageSize
			if err != nil || got != want {
				t.Fatalf("available memory = %d, %v; want %d", got, err, want)
			}
		})
	}
}

// case: S-468.8
func TestCheckDiskPreflightDeduplicatesSharedMountPoints(t *testing.T) {
	reqs := []DiskRequirement{
		{Path: "/srv/kb", RequiredBytes: 600 << 20, Label: "platform-root"},
		{Path: "/srv/tmp", RequiredBytes: 300 << 20, Label: "temp"},
		{Path: "/srv/pnpm-store", RequiredBytes: 200 << 20, Label: "pnpm-store"},
	}
	stat := func(path string) (VolumeStat, error) {
		return VolumeStat{
			VolumeID:       "dev:100",
			VolumePath:     "/srv",
			AvailableBytes: 1200 << 20,
			TotalBytes:     10 << 30,
		}, nil
	}
	result, err := checkDiskPreflightWith(reqs, stat)
	if err != nil {
		t.Fatalf("expected shared volume to pass (1100 <= 1200 MiB), got err=%v", err)
	}
	if len(result.Volumes) != 1 || len(result.Warnings) != 0 {
		t.Fatalf("expected 1 deduplicated volume and 0 warnings, got %#v", result)
	}
	vol := result.Volumes[0]
	if vol.Volume != "/srv" || vol.RequiredBytes != 1100<<20 || vol.RequiredMiB != 1100 || vol.AvailableMiB != 1200 {
		t.Fatalf("unexpected volume measurement: %#v", vol)
	}
	if len(vol.Paths) != 3 {
		t.Fatalf("expected 3 paths recorded on shared volume, got %#v", vol.Paths)
	}

	// Same shared volume with 1099 MiB available must fail with KB_INSTALL_DISK_INSUFFICIENT.
	lowStat := func(path string) (VolumeStat, error) {
		return VolumeStat{
			VolumeID:       "dev:100",
			VolumePath:     "/srv",
			AvailableBytes: 1099 << 20,
			TotalBytes:     10 << 30,
		}, nil
	}
	_, err = checkDiskPreflightWith(reqs, lowStat)
	failure, ok := err.(*diag.Diag)
	if !ok || failure.Code != CodeDiskInsufficient {
		t.Fatalf("expected %s, got %#v", CodeDiskInsufficient, err)
	}
	env, envErr := diag.ToEnvelope(failure)
	if envErr != nil {
		t.Fatalf("ToEnvelope failed: %v", envErr)
	}
	if env.Details["volume"] != "/srv" || env.Details["requiredMiB"] != "1100" || env.Details["availableMiB"] != "1099" {
		t.Fatalf("unexpected disk insufficient details: %#v", env.Details)
	}
	pathsDetail, _ := env.Details["paths"].(string)
	for _, p := range []string{"/srv/kb", "/srv/pnpm-store", "/srv/tmp"} {
		if !strings.Contains(pathsDetail, p) {
			t.Fatalf("details.paths missing %q: %#v", p, env.Details)
		}
	}
}

// case: S-468.8
func TestCheckDiskPreflightChecksDistinctMountPointsIndependently(t *testing.T) {
	reqs := []DiskRequirement{
		{Path: "/data/kb", RequiredBytes: 1000 << 20, Label: "platform-root"},
		{Path: "/tmp/kb", RequiredBytes: 512 << 20, Label: "temp"},
	}
	stat := func(path string) (VolumeStat, error) {
		if strings.HasPrefix(path, "/tmp") {
			return VolumeStat{
				VolumeID:       "dev:2",
				VolumePath:     "/tmp",
				AvailableBytes: 400 << 20,
				TotalBytes:     1 << 30,
			}, nil
		}
		return VolumeStat{
			VolumeID:       "dev:1",
			VolumePath:     "/data",
			AvailableBytes: 5000 << 20,
			TotalBytes:     20 << 30,
		}, nil
	}
	result, err := checkDiskPreflightWith(reqs, stat)
	if len(result.Volumes) != 2 {
		t.Fatalf("expected 2 distinct volumes, got %#v", result.Volumes)
	}
	failure, ok := err.(*diag.Diag)
	if !ok || failure.Code != CodeDiskInsufficient {
		t.Fatalf("expected %s for /tmp, got %#v", CodeDiskInsufficient, err)
	}
	env, envErr := diag.ToEnvelope(failure)
	if envErr != nil {
		t.Fatalf("ToEnvelope failed: %v", envErr)
	}
	if env.Details["volume"] != "/tmp" || env.Details["requiredMiB"] != "512" || env.Details["availableMiB"] != "400" || env.Details["paths"] != "/tmp/kb" {
		t.Fatalf("unexpected details for distinct /tmp failure: %#v", env.Details)
	}
}

// case: S-468.8
func TestCheckDiskPreflightRoundsRequiredUpAndAvailableDown(t *testing.T) {
	reqs := []DiskRequirement{
		{Path: "/mnt/kb", RequiredBytes: (10 << 20) + 1, Label: "platform-root"},
	}
	stat := func(path string) (VolumeStat, error) {
		return VolumeStat{
			VolumeID:       "dev:42",
			VolumePath:     "/mnt",
			AvailableBytes: (10 << 20) - 1,
			TotalBytes:     100 << 20,
		}, nil
	}
	_, err := checkDiskPreflightWith(reqs, stat)
	failure, ok := err.(*diag.Diag)
	if !ok || failure.Code != CodeDiskInsufficient {
		t.Fatalf("expected %s, got %#v", CodeDiskInsufficient, err)
	}
	env, envErr := diag.ToEnvelope(failure)
	if envErr != nil {
		t.Fatalf("ToEnvelope failed: %v", envErr)
	}
	if env.Details["requiredMiB"] != "11" || env.Details["availableMiB"] != "9" {
		t.Fatalf("expected ceil(required)=11 and floor(available)=9, got %#v", env.Details)
	}
}

// case: S-468.8
func TestCheckDiskPreflightUnknownZeroCapacityWarnsAndProceeds(t *testing.T) {
	reqs := []DiskRequirement{
		{Path: "/fuse/kb", RequiredBytes: 1 << 30, Label: "platform-root"},
	}
	const reportedAvail uint64 = 123456
	stat := func(path string) (VolumeStat, error) {
		return VolumeStat{
			VolumeID:       "dev:99",
			VolumePath:     "/fuse",
			AvailableBytes: reportedAvail,
			TotalBytes:     0,
		}, nil
	}
	result, err := checkDiskPreflightWith(reqs, stat)
	if err != nil {
		t.Fatalf("unknown/zero capacity FS must warn and proceed, got err=%v", err)
	}
	if len(result.Warnings) != 1 {
		t.Fatalf("expected 1 structured unknown-capacity warning, got %#v", result.Warnings)
	}
	w := result.Warnings[0]
	if w.Code != CodeDiskCapacityUnknown || w.Volume != "/fuse" || w.TotalBytes != 0 || w.AvailableBytes != reportedAvail || len(w.Paths) != 1 || w.Paths[0] != "/fuse/kb" || w.Detail == "" {
		t.Fatalf("unexpected structured unknown-capacity warning: %#v", w)
	}
	encoded, marshalErr := json.Marshal(w)
	if marshalErr != nil {
		t.Fatalf("marshal warning: %v", marshalErr)
	}
	var decoded map[string]any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("unmarshal warning: %v", err)
	}
	for _, field := range []string{"code", "volume", "paths", "totalBytes", "availableBytes", "detail"} {
		if _, exists := decoded[field]; !exists {
			t.Fatalf("warning JSON missing required field %q: %s", field, encoded)
		}
	}
	if !result.Volumes[0].UnknownSize {
		t.Fatalf("expected volume UnknownSize=true, got %#v", result.Volumes[0])
	}
}

// case: S-468.8
func TestCheckDiskPreflightPerformsNoImplicitGCAndResolvesMissingTarget(t *testing.T) {
	dir := t.TempDir()
	dummy := filepath.Join(dir, "stale-cache.tmp")
	const payload = "preserve-me"
	if err := os.WriteFile(dummy, []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(dir, "does-not-exist", "nested", "platform")
	result, err := CheckDiskPreflight([]DiskRequirement{
		{Path: missing, RequiredBytes: 1024, Label: "platform-root"},
	})
	if err != nil {
		t.Fatalf("real CheckDiskPreflight on temp dir failed: %v", err)
	}
	if len(result.Volumes) != 1 || result.Volumes[0].Volume == "" {
		t.Fatalf("expected resolved volume measurement, got %#v", result)
	}
	data, readErr := os.ReadFile(dummy)
	if readErr != nil || string(data) != payload {
		t.Fatalf("preflight must not remove or mutate dummy file: data=%q err=%v", data, readErr)
	}
}
