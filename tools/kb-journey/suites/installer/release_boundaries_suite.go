package installer

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

// NewReleaseBoundariesSuite returns a real test-backed Go Journey suite
// claiming S-375.5, S-375.8, S-375.9, S-375.10, and S-377.1..S-377.11.
// It executes real non-mocked Go tests under tools/kb-create/v2/runtime and
// real Node test suites under tools/release/ and scripts/ without relying on
// nonexistent CLI subcommands or fabricated receipt files.
func NewReleaseBoundariesSuite() *cases.Suite {
	suite := cases.NewSuite("release-boundaries")
	repoRoot := findCandidateRepoRoot()

	suite.Step("rollback restores target platform version, runtime inventory, and exact Marketplace lock entries", []string{"S-375.5"}, func(ctx *cases.Context) error {
		return runReleaseGoTest(ctx, repoRoot, "S-375.5", "tools/kb-create", "./v2/runtime",
			"TestRollbackRestoresTargetMarketplaceLockAndDefaultEntries|TestRollbackValidatesLocalizedReleaseDefaultOwnership|TestRollbackBootstrapsMarketplaceAgainstStagedVersionRoot")
	})
	suite.Step("install streams config and Marketplace lock before host start with proxy egress isolation", []string{"S-375.8"}, func(ctx *cases.Context) error {
		if err := runReleaseGoTest(ctx, repoRoot, "S-375.8", "tools/kb-create", "./v2/runtime",
			"TestApplyBootstrapsPinnedMarketplaceDefaultsBeforeHostStart|TestApplyRematerializesManifestProjectionsAfterMarketplaceBootstrap"); err != nil {
			return err
		}
		return runReleaseNodeTest(ctx, repoRoot, "S-375.8", "tools/release/ring0-blackbox-gate.test.mjs")
	})
	suite.Step("network-isolation egress proof blocks OpenAI endpoints independently of proxy config", []string{"S-375.9"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-375.9", "tools/release/run-isolated-rc.test.mjs", "tools/release/rc-registry-isolation.integration.test.mjs")
	})
	suite.Step("canary channel delivery preserves pointers on failure and avoids republishing unchanged defaults", []string{"S-375.10"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-375.10", "scripts/canary-delivery.test.mjs", "scripts/release/__tests__/marketplace-package-release.test.mjs")
	})

	suite.Step("prepare RC records final version, candidate identity, and exact source commit", []string{"S-377.1"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.1", "tools/release/rc-source-guard.test.mjs", "tools/release/candidate-manifest.test.mjs")
	})
	suite.Step("isolated RC install and update resolve strictly from isolated registry without upstream access", []string{"S-377.2"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.2", "tools/release/rc-registry-isolation.integration.test.mjs", "tools/release/run-isolated-rc.test.mjs", "tools/release/capture-offline-dependencies.test.mjs")
	})
	suite.Step("reject promotion with changed artifacts or mismatched trusted identity and digests", []string{"S-377.3"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.3", "tools/release/atomic-promote-pointers.test.mjs", "tools/release/verify-oci-sidecar.test.mjs")
	})
	suite.Step("promote approved RC exact tested bytes without rebuilding", []string{"S-377.4"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.4", "tools/release/atomic-promote-pointers.test.mjs", "tools/release/promote-channel-pointer.test.mjs")
	})
	suite.Step("retry interrupted stable delivery idempotently and fail closed on conflicting bytes", []string{"S-377.5"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.5", "tools/release/promote-channel-pointer.test.mjs", "tools/release/ghcr-digest-guard.test.mjs")
	})
	suite.Step("reject candidate and prepare replacement RC with distinct identity and isolated artifacts", []string{"S-377.6"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.6", "tools/release/oci-sidecar-workflow.test.mjs", "tools/release/candidate-manifest.test.mjs")
	})
	suite.Step("verify trusted release identity and exact image digests with rollback on activation failure", []string{"S-377.7"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.7", "tools/release/ghcr-digest-guard.test.mjs", "tools/release/offline-candidate-dependencies.test.mjs")
	})
	suite.Step("verify OCI sidecar archive checksums and digests bound to candidate and source commit", []string{"S-377.8"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.8", "tools/release/verify-oci-sidecar.test.mjs", "tools/release/create-image-manifest.test.mjs")
	})
	suite.Step("verify isolated stage deployment manifest identity and digest pinning", []string{"S-377.9"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.9", "tools/release/create-image-manifest.test.mjs", "tools/release/ring0-blackbox-gate.test.mjs")
	})
	suite.Step("resume interrupted RC download pinned to original sourceRun identity", []string{"S-377.10"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.10", "tools/release/rc-source-guard.test.mjs", "tools/release/capture-offline-dependencies.test.mjs")
	})
	suite.Step("promote verified RC OCI sidecar to stage registry after authenticating candidate and smoke evidence", []string{"S-377.11"}, func(ctx *cases.Context) error {
		return runReleaseNodeTest(ctx, repoRoot, "S-377.11", "tools/release/oci-sidecar-workflow.test.mjs", "tools/release/verify-oci-sidecar.test.mjs")
	})

	return suite
}

func runReleaseGoTest(ctx *cases.Context, repoRoot, claim, dir, pkg, pattern string) error {
	runCtx, cancel := context.WithTimeout(ctx.Ctx, 3*time.Minute)
	defer cancel()
	args := []string{"test", pkg, "-count=1"}
	if pattern != "" {
		args = append(args, "-run", pattern)
	}
	cmd := exec.CommandContext(runCtx, "go", args...)
	cmd.Dir = filepath.Join(repoRoot, dir)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s go %s failed: %w\n%s", claim, strings.Join(args, " "), err, out.String())
	}
	return nil
}

func runReleaseNodeTest(ctx *cases.Context, repoRoot, claim string, relPaths ...string) error {
	runCtx, cancel := context.WithTimeout(ctx.Ctx, 3*time.Minute)
	defer cancel()
	args := make([]string, 0, len(relPaths)+1)
	args = append(args, "--test")
	for _, p := range relPaths {
		args = append(args, filepath.Join(repoRoot, p))
	}
	cmd := exec.CommandContext(runCtx, "node", args...)
	cmd.Dir = repoRoot
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s node --test %s failed: %w\n%s", claim, strings.Join(relPaths, " "), err, out.String())
	}
	return nil
}
