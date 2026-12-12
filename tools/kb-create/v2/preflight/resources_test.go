package preflight

import (
	"fmt"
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
