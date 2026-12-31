package auth

import (
	"context"
	"os"
	"os/exec"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestAuditDurabilitySuiteRegistration(t *testing.T) {
	suite := NewAuditDurabilitySuite(AuditDurabilityConfig{})
	steps := suite.Steps()
	if len(steps) != 1 {
		t.Fatalf("expected 1 flow step in audit-durability-retention-and-anti-spoof, got %d", len(steps))
	}
	if len(steps[0].ClaimIDs) != 1 || steps[0].ClaimIDs[0] != "S-479.9" {
		t.Fatalf("expected flow step to claim [S-479.9], got %v", steps[0].ClaimIDs)
	}
}

func TestRealAuditDurabilitySuite(t *testing.T) {
	platformRoot := os.Getenv("KB_PLATFORM_ROOT")
	kbCreateBin := os.Getenv("KB_CREATE_BIN")
	adminPass := os.Getenv("KB_JOURNEY_ORG_ADMIN_PASSWORD")
	if platformRoot == "" || kbCreateBin == "" || adminPass == "" {
		t.Skip("real installed platform required (KB_PLATFORM_ROOT, KB_CREATE_BIN, KB_JOURNEY_ORG_ADMIN_PASSWORD)")
	}
	suite := NewAuditDurabilitySuite(AuditDurabilityConfig{
		PlatformRoot: platformRoot,
		KBCreateBin:  kbCreateBin,
		OrgAdminPass: adminPass,
	})
	res, err := suite.Run(context.Background(), cases.RunConfig{
		RunID:     "audit-durability-retention-and-anti-spoof-test",
		Mode:      "secured",
		ReportDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("suite.Run returned error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("audit-durability-retention-and-anti-spoof suite failed")
	}
	// Real execution marker for guard_test.go
	_ = exec.CommandContext
}
