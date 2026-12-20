package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/kb-labs/kb-journey/internal/host"
	"github.com/kb-labs/kb-journey/internal/snapshot"
)

func buildCLISnapshotFixture(t *testing.T) string {
	t.Helper()
	src := filepath.Join(t.TempDir(), "platform-src")
	mustWrite := func(rel, content string, mode os.FileMode) {
		p := filepath.Join(src, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), mode); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite("current/bin/kb", "#!/bin/sh\necho ok\n", 0o755)
	mustWrite("state/kb.config.jsonc", `{"mode":"local"}`+"\n", 0o600)
	// Volatile runtime files that must be stripped:
	mustWrite("installer/host/host.pid", "4242\n", 0o600)
	mustWrite("installer/host/control.json", `{"token":"secret"}`+"\n", 0o600)
	mustWrite("installer/host/operation.lock", "locked\n", 0o600)
	mustWrite("installer/host/host.log", "residue\n", 0o600)
	if err := os.Symlink("current/bin/kb", filepath.Join(src, "kb-link")); err != nil {
		t.Fatal(err)
	}
	return src
}

type inspectEnvelope struct {
	Ok   bool                  `json:"ok"`
	Data snapshotInspectReport `json:"data"`
}

func TestSnapshotCreateInspectAndIsolation(t *testing.T) {
	src := buildCLISnapshotFixture(t)
	work := t.TempDir()
	snapDir := filepath.Join(work, "base-snap")

	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"snapshot", "create",
		"--from", src,
		"--out", snapDir,
		"--format", "cow",
		"--id", "snap-cli-1",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("snapshot create --format cow failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	var createEnv struct {
		Ok   bool              `json:"ok"`
		Data snapshot.Manifest `json:"data"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &createEnv); err != nil {
		t.Fatalf("decode create JSON: %v (%s)", err, stdout.String())
	}
	if !createEnv.Ok {
		t.Fatalf("expected ok=true from snapshot create, got: %s", stdout.String())
	}
	if createEnv.Data.Format != snapshot.FormatCoW && createEnv.Data.Format != snapshot.FormatCopy {
		t.Fatalf("expected format cow or copy, got %q", createEnv.Data.Format)
	}

	// Inspect the created snapshot directory.
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"snapshot", "inspect",
		"--dir", snapDir,
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("snapshot inspect failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	var env inspectEnvelope
	if err := json.Unmarshal(stdout.Bytes(), &env); err != nil {
		t.Fatalf("decode inspect JSON: %v (%s)", err, stdout.String())
	}
	if !env.Ok {
		t.Fatalf("expected ok=true from snapshot inspect, got: %s", stdout.String())
	}
	rep := env.Data
	if rep.Schema != snapshot.ManifestSchema {
		t.Errorf("expected schema %q, got %q", snapshot.ManifestSchema, rep.Schema)
	}
	if rep.ID != "snap-cli-1" {
		t.Errorf("expected id snap-cli-1, got %q", rep.ID)
	}
	if rep.Format != createEnv.Data.Format {
		t.Errorf("inspect format %q != create format %q", rep.Format, createEnv.Data.Format)
	}
	if rep.FileCount != 2 {
		t.Errorf("expected 2 non-volatile regular files, got %d", rep.FileCount)
	}
	if rep.TotalBytes <= 0 {
		t.Errorf("expected positive totalBytes, got %d", rep.TotalBytes)
	}
	if rep.CreatedAt.IsZero() {
		t.Errorf("expected non-zero createdAt timestamp")
	}
	for _, mustStrip := range []string{
		"installer/host/control.json",
		"installer/host/host.log",
		"installer/host/host.pid",
		"installer/host/operation.lock",
	} {
		if !slices.Contains(rep.VolatileExclusions, mustStrip) {
			t.Errorf("expected volatileExclusions to contain %q, got %v", mustStrip, rep.VolatileExclusions)
		}
		if _, err := os.Lstat(filepath.Join(snapDir, filepath.FromSlash(mustStrip))); !os.IsNotExist(err) {
			t.Errorf("expected %q removed from snapshot dir", mustStrip)
		}
		if _, err := os.Lstat(filepath.Join(src, filepath.FromSlash(mustStrip))); err != nil {
			t.Errorf("expected source volatile file %q untouched: %v", mustStrip, err)
		}
	}
	if rep.StrippedCount != len(rep.VolatileExclusions) {
		t.Errorf("strippedCount=%d != len(volatileExclusions)=%d", rep.StrippedCount, len(rep.VolatileExclusions))
	}

	// Verify symlink survived.
	target, err := os.Readlink(filepath.Join(snapDir, "kb-link"))
	if err != nil || target != "current/bin/kb" {
		t.Errorf("expected symlink preserved, got target=%q err=%v", target, err)
	}

	// Verify clone isolation: mutating a provisioned ManagedHost clone does not
	// alter either the base snapshot or the original source directory.
	managed, err := host.ProvisionManagedHost(context.Background(), host.ManagedHostConfig{
		SnapshotDir: snapDir,
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost from snapshot failed: %v", err)
	}
	defer func() { _ = managed.Close(context.Background()) }()

	clonedCfg := filepath.Join(managed.PlatformRoot, "state", "kb.config.jsonc")
	if err := os.WriteFile(clonedCfg, []byte(`{"mode":"mutated-in-clone"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Mutating the base snapshot must also leave the original source untouched.
	snapCfg := filepath.Join(snapDir, "state", "kb.config.jsonc")
	if err := os.WriteFile(snapCfg, []byte(`{"mode":"mutated-in-snap"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	srcData, err := os.ReadFile(filepath.Join(src, "state", "kb.config.jsonc"))
	if err != nil {
		t.Fatal(err)
	}
	if string(srcData) != `{"mode":"local"}`+"\n" {
		t.Errorf("source config mutated through clone: %q", string(srcData))
	}
	cloneData, err := os.ReadFile(clonedCfg)
	if err != nil {
		t.Fatal(err)
	}
	if string(cloneData) != `{"mode":"mutated-in-clone"}`+"\n" {
		t.Errorf("clone config unexpectedly changed: %q", string(cloneData))
	}
}

func TestSnapshotCreateExplicitCopyAndRootAlias(t *testing.T) {
	src := buildCLISnapshotFixture(t)
	out := filepath.Join(t.TempDir(), "copy-snap")

	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"snapshot", "create",
		"--from", src,
		"--root", src,
		"--out", out,
		"--format", "copy",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("snapshot create --format copy failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"snapshot", "inspect", "--dir", out, "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("snapshot inspect copy failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	var env inspectEnvelope
	if err := json.Unmarshal(stdout.Bytes(), &env); err != nil {
		t.Fatalf("decode inspect JSON: %v", err)
	}
	if env.Data.Format != snapshot.FormatCopy {
		t.Fatalf("expected format %q, got %q", snapshot.FormatCopy, env.Data.Format)
	}
	if env.Data.StrippedCount < 4 {
		t.Fatalf("expected at least 4 volatile exclusions, got %d (%v)", env.Data.StrippedCount, env.Data.VolatileExclusions)
	}
}

func TestSnapshotInspectInsideManifestFallback(t *testing.T) {
	src := buildCLISnapshotFixture(t)
	out := filepath.Join(t.TempDir(), "inside-snap")
	insideManifest := filepath.Join(out, snapshot.ManifestFile)

	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"snapshot", "create",
		"--from", src,
		"--out", out,
		"--manifest", insideManifest,
		"--format", "copy",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("snapshot create with inside manifest failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"snapshot", "inspect", "--dir", out, "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("snapshot inspect with inside manifest failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	var env inspectEnvelope
	if err := json.Unmarshal(stdout.Bytes(), &env); err != nil {
		t.Fatalf("decode inspect JSON: %v", err)
	}
	if env.Data.ManifestPath != insideManifest {
		t.Errorf("expected manifestPath %q, got %q", insideManifest, env.Data.ManifestPath)
	}
}

func TestSnapshotFailClosedCases(t *testing.T) {
	work := t.TempDir()
	src := filepath.Join(work, "src")
	other := filepath.Join(work, "other")
	_ = os.MkdirAll(src, 0o755)
	_ = os.MkdirAll(other, 0o755)
	out := filepath.Join(work, "out")

	emptyDir := filepath.Join(work, "no-manifest")
	_ = os.MkdirAll(emptyDir, 0o755)

	corruptDir := filepath.Join(work, "corrupt-dir")
	_ = os.MkdirAll(corruptDir, 0o755)
	_ = os.WriteFile(corruptDir+".manifest.json", []byte(`{"schema":"wrong/v0"}`), 0o600)

	fileNotDir := filepath.Join(work, "not-a-dir")
	_ = os.WriteFile(fileNotDir, []byte("plain"), 0o600)
	_ = snapshot.WriteManifest(fileNotDir+".manifest.json", snapshot.Manifest{
		Schema: snapshot.ManifestSchema,
		ID:     "bad-file",
		Root:   src,
		Format: snapshot.FormatCoW,
	})

	cases := []struct {
		name string
		args []string
	}{
		{
			name: "create missing source",
			args: []string{"snapshot", "create", "--out", out, "--json"},
		},
		{
			name: "create conflicting from and root",
			args: []string{"snapshot", "create", "--from", src, "--root", other, "--out", out, "--json"},
		},
		{
			name: "create nonexistent source",
			args: []string{"snapshot", "create", "--from", filepath.Join(work, "missing"), "--out", out, "--json"},
		},
		{
			name: "create unsupported format",
			args: []string{"snapshot", "create", "--from", src, "--out", out, "--format", "bogus", "--json"},
		},
		{
			name: "inspect missing dir flag",
			args: []string{"snapshot", "inspect", "--json"},
		},
		{
			name: "inspect nonexistent dir",
			args: []string{"snapshot", "inspect", "--dir", filepath.Join(work, "does-not-exist"), "--json"},
		},
		{
			name: "inspect dir missing manifest",
			args: []string{"snapshot", "inspect", "--dir", emptyDir, "--json"},
		},
		{
			name: "inspect invalid manifest schema",
			args: []string{"snapshot", "inspect", "--dir", corruptDir, "--json"},
		},
		{
			name: "inspect cow manifest pointing at regular file",
			args: []string{"snapshot", "inspect", "--dir", fileNotDir, "--json"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			status := executeForTest(tc.args, &stdout, &stderr)
			if status.Code() == 0 {
				t.Fatalf("%s: expected non-zero exit code, got ok stdout=%s stderr=%s", tc.name, stdout.String(), stderr.String())
			}
		})
	}
}
