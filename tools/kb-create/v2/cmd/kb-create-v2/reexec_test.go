package v2cli

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/gateway"
)

// case: S-468.12
func TestSelfUpdateReexecSingleGuard(t *testing.T) {
	t.Run("refuses nested reexec when env guard is already set", func(t *testing.T) {
		t.Setenv(selfUpdateReexecEnv, "1")
		_, err := reexecUpdatedLauncher("/tmp/kb-create-new", []string{"kb-create", "update", "--platform-root", "/tmp/root", "--json"}, os.Environ())
		if err == nil || !strings.Contains(err.Error(), selfUpdateReexecEnv) {
			t.Fatalf("expected nested re-exec refusal error mentioning %s, got %v", selfUpdateReexecEnv, err)
		}
	})

	t.Run("withReexecEnv sets guard exactly once", func(t *testing.T) {
		env := withReexecEnv([]string{"FOO=bar", selfUpdateReexecEnv + "=0", "BAZ=1"})
		count := 0
		gotVal := ""
		for _, entry := range env {
			if strings.HasPrefix(entry, selfUpdateReexecEnv+"=") {
				count++
				gotVal = strings.TrimPrefix(entry, selfUpdateReexecEnv+"=")
			}
		}
		if count != 1 || gotVal != "1" {
			t.Fatalf("got count=%d val=%q in env=%v", count, gotVal, env)
		}
	})

	t.Run("executeUpdate refuses self-update immediately when reexec guard is set", func(t *testing.T) {
		previousVersion := buildVersion
		t.Cleanup(func() { buildVersion = previousVersion })
		buildVersion = "2.1.0"

		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
		t.Setenv(selfUpdateReexecEnv, "1")
		_, priv := testLauncherKeyPair(t)

		cat := testReleaseCatalog(t, "2.2.0")
		cat.Platforms[0].MinLauncherVersion = "2.2.0"
		cat.Platforms[0].Binaries = append(cat.Platforms[0].Binaries, catalog.Binary{
			ID: "kb-create", Version: "2.2.0", OS: runtime.GOOS, Arch: runtime.GOARCH,
			URL: "https://example.invalid/v2.2.0-binaries/kb-create", SHA256: strings.Repeat("b", 64), Filename: "kb-create",
		})
		sealed, err := sealTestCatalog(t, cat)
		if err != nil {
			t.Fatal(err)
		}
		indexBytes, err := json.Marshal(sealed)
		if err != nil {
			t.Fatal(err)
		}
		defaultIndexPath := savedReleaseIndex(home)
		if err := os.MkdirAll(filepath.Dir(defaultIndexPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(defaultIndexPath, indexBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		sig := []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, indexBytes)))
		if err := os.WriteFile(defaultIndexPath+".sig", sig, 0o600); err != nil {
			t.Fatal(err)
		}
		_ = gateway.DataDir(home)

		var selfUpdateCalls atomic.Int32
		deps := commandDependencies{
			NodeCheck: func() error { return nil },
			SelfUpdate: func(_ context.Context, opts launcherSelfUpdateOptions) (launcherUpdateResult, *diag.Diag) {
				selfUpdateCalls.Add(1)
				return launcherUpdateResult{Updated: true, FromVersion: opts.CurrentVersion, ToVersion: opts.Asset.Version, Path: "/tmp/kb-create"}, nil
			},
		}

		_, failure := executeUpdate(context.Background(), updateCommandInput{
			Direct:       directRequest{PlatformRoot: t.TempDir(), PlatformVersion: "2.2.0"},
			RetryCommand: "kb-create update",
		}, deps)
		if failure == nil || failure.Code != contracts.CodeLauncherTooOld {
			t.Fatalf("expected %s, got %#v", contracts.CodeLauncherTooOld, failure)
		}
		if selfUpdateCalls.Load() != 0 {
			t.Fatalf("expected 0 self-update calls when %s=1, got %d", selfUpdateReexecEnv, selfUpdateCalls.Load())
		}
		if failure.Meta["reexecRefused"] != true {
			t.Fatalf("expected meta.reexecRefused=true, got %#v", failure.Meta)
		}
	})
}
