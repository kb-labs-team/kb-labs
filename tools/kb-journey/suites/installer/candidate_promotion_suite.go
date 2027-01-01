package installer

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

// NewCandidatePromotionSuite returns a real script-backed Go Journey suite claiming S-469.1..S-469.6.
func NewCandidatePromotionSuite() *cases.Suite {
	suite := cases.NewSuite("release-candidate-promotion")
	repoRoot := findCandidateRepoRoot()

	suite.Step("candidate-manifest cryptographically binds bundle bytes and rejects tampering", []string{"S-469.1"}, func(ctx *cases.Context) error {
		runCtx, cancel := context.WithTimeout(ctx.Ctx, 2*time.Minute)
		defer cancel()
		cmd := exec.CommandContext(runCtx, "node", "--test", filepath.Join(repoRoot, "tools/release/candidate-manifest.test.mjs"))
		cmd.Dir = repoRoot
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &out
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("S-469.1 candidate-manifest test failed: %w\n%s", err, out.String())
		}
		return nil
	})
	suite.Step("opaque candidate tag resolves channel and version strictly from manifest", []string{"S-469.2"}, func(ctx *cases.Context) error {
		runCtx, cancel := context.WithTimeout(ctx.Ctx, 2*time.Minute)
		defer cancel()
		cmd := exec.CommandContext(runCtx, "node", "--test", "--test-name-pattern=opaque|manifest|channel", filepath.Join(repoRoot, "tools/release/candidate-manifest.test.mjs"))
		cmd.Dir = repoRoot
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &out
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("S-469.2 opaque-tag resolution test failed: %w\n%s", err, out.String())
		}
		return nil
	})
	suite.Step("failed pre-promotion smoke leaves release-pointers and legacy mirror untouched", []string{"S-469.3"}, func(ctx *cases.Context) error {
		runCtx, cancel := context.WithTimeout(ctx.Ctx, 2*time.Minute)
		defer cancel()
		cmd := exec.CommandContext(runCtx, "node", "--test", filepath.Join(repoRoot, "tools/release/promote-channel-pointer.test.mjs"))
		cmd.Dir = repoRoot
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &out
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("S-469.3 promote-channel-pointer test failed: %w\n%s", err, out.String())
		}
		return nil
	})
	suite.Step("concurrent promotions serialize via Git CAS and monotonic sequence checks", []string{"S-469.4"}, func(ctx *cases.Context) error {
		runCtx, cancel := context.WithTimeout(ctx.Ctx, 2*time.Minute)
		defer cancel()
		cmd := exec.CommandContext(runCtx, "node", "--test", "--test-name-pattern=CAS|concurrent|monotonic|stale", filepath.Join(repoRoot, "tools/release/promote-channel-pointer.test.mjs"))
		cmd.Dir = repoRoot
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &out
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("S-469.4 Git CAS serialization test failed: %w\n%s", err, out.String())
		}
		return nil
	})
	suite.Step("readback and legacy mirror reconcile strictly from HEAD of release-pointers", []string{"S-469.5"}, func(ctx *cases.Context) error {
		runCtx, cancel := context.WithTimeout(ctx.Ctx, 2*time.Minute)
		defer cancel()
		cmd := exec.CommandContext(runCtx, "node", "--test", "--test-name-pattern=reconcile|mirror|HEAD", filepath.Join(repoRoot, "tools/release/promote-channel-pointer.test.mjs"))
		cmd.Dir = repoRoot
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &out
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("S-469.5 legacy mirror reconcile test failed: %w\n%s", err, out.String())
		}
		return nil
	})
	suite.Step("forward-only rollback and 4-state signing gate truth table", []string{"S-469.6"}, func(ctx *cases.Context) error {
		runCtx, cancel := context.WithTimeout(ctx.Ctx, 2*time.Minute)
		defer cancel()
		cmd := exec.CommandContext(runCtx, "node", "--test", filepath.Join(repoRoot, "tools/release/sign-and-seal-candidate-index.test.mjs"))
		cmd.Dir = repoRoot
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &out
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("S-469.6 signing-gate truth-table test failed: %w\n%s", err, out.String())
		}
		return nil
	})
	return suite
}

func findCandidateRepoRoot() string {
	for _, key := range []string{"KB_JOURNEY_REPO_ROOT", "GITHUB_WORKSPACE"} {
		if raw := strings.TrimSpace(os.Getenv(key)); raw != "" {
			cand := filepath.Clean(raw)
			if _, err := os.Stat(filepath.Join(cand, "pnpm-workspace.yaml")); err == nil {
				return cand
			}
		}
	}
	if wd, err := os.Getwd(); err == nil {
		dir := filepath.Clean(wd)
		for {
			if _, statErr := os.Stat(filepath.Join(dir, "pnpm-workspace.yaml")); statErr == nil {
				return dir
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	if out, err := exec.Command("git", "rev-parse", "--show-toplevel").Output(); err == nil {
		if top := strings.TrimSpace(string(out)); top != "" {
			return filepath.Clean(top)
		}
	}
	return "."
}
