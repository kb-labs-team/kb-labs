package e2e

import (
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// case: S-377.2
// case: S-377.3
func TestIsolatedRCRequiresExactInputs(t *testing.T) {
	dir := t.TempDir()
	index, binary := filepath.Join(dir, "release-index.json"), filepath.Join(dir, "kb-create")
	for path, data := range map[string]string{index: "sealed index", binary: "candidate launcher"} {
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	values := map[string]string{
		"KB_REGISTRY_URL":                  "http://127.0.0.1:4873",
		"KB_CREATE_PACKAGE_TAG":            "candidate-platform-2.119.0-rc.1-stable-30310c8f10a2",
		"KB_CREATE_RELEASE_INDEX":          index,
		"KB_CREATE_BINARY":                 binary,
		"KB_CREATE_EXPECTED_INDEX_SHA256":  fmt.Sprintf("%x", sha256.Sum256([]byte("sealed index"))),
		"KB_CREATE_EXPECTED_BINARY_SHA256": fmt.Sprintf("%x", sha256.Sum256([]byte("candidate launcher"))),
	}
	for k, v := range values {
		t.Setenv(k, v)
	}
	for k := range values {
		t.Run("missing "+k, func(t *testing.T) {
			t.Setenv(k, "")
			if _, _, err := stageIsolatedRC(t.TempDir()); err == nil {
				t.Fatal("accepted missing input")
			}
		})
	}
	for _, u := range []string{"https://npm.kblabs.ru", "http://127.0.0.1:4873@evil.example", "http://127.0.0.1:4873/not-root", "http://127.0.0.1:0", "http://127.0.0.1:65536"} {
		t.Run("reject "+u, func(t *testing.T) {
			t.Setenv("KB_REGISTRY_URL", u)
			if _, _, err := stageIsolatedRC(t.TempDir()); err == nil {
				t.Fatal("accepted invalid registry")
			}
		})
	}
	t.Run("wrong channel", func(t *testing.T) {
		t.Setenv("KB_CREATE_PACKAGE_TAG", "candidate-platform-2.119.0-rc.1-canary-30310c8f10a2")
		if _, _, err := stageIsolatedRC(t.TempDir()); err == nil {
			t.Fatal("accepted canary")
		}
	})
	gotIndex, gotBinary, err := stageIsolatedRC(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for path, staged := range map[string]string{index: gotIndex, binary: gotBinary} {
		original, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("replacement"), 0600); err != nil {
			t.Fatal(err)
		}
		if _, _, err := stageIsolatedRC(t.TempDir()); err == nil {
			t.Fatal("accepted replacement bytes")
		}
		if data, err := os.ReadFile(staged); err != nil || string(data) != string(original) {
			t.Fatal("verified copy changed after source was replaced")
		}
		if err := os.WriteFile(path, original, 0600); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("stages release-index.json.sig when present", func(t *testing.T) {
		sigPath := index + ".sig"
		sigBytes := []byte("c2lnbmF0dXJl")
		if err := os.WriteFile(sigPath, sigBytes, 0600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(sigPath) })
		stageDir := t.TempDir()
		stagedIndex, _, err := stageIsolatedRC(stageDir)
		if err != nil {
			t.Fatalf("expected signature staging to succeed: %v", err)
		}
		gotSig, err := os.ReadFile(stagedIndex + ".sig")
		if err != nil || string(gotSig) != string(sigBytes) {
			t.Fatalf("staged signature mismatch: got %q, err %v", gotSig, err)
		}
		t.Setenv("KB_CREATE_EXPECTED_INDEX_SIGNATURE_SHA256", fmt.Sprintf("%x", sha256.Sum256(sigBytes)))
		if _, _, err := stageIsolatedRC(t.TempDir()); err != nil {
			t.Fatalf("expected matching signature digest to succeed: %v", err)
		}
		t.Setenv("KB_CREATE_EXPECTED_INDEX_SIGNATURE_SHA256", strings.Repeat("0", 64))
		if _, _, err := stageIsolatedRC(t.TempDir()); err == nil {
			t.Fatal("accepted mismatched signature digest")
		}
	})

	t.Run("fails closed when signature required but missing", func(t *testing.T) {
		t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
		if _, _, err := stageIsolatedRC(t.TempDir()); err == nil {
			t.Fatal("accepted missing signature when public key is configured")
		}
		t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", "")
		t.Setenv("KB_CREATE_RELEASE_INDEX_SIGNATURE", filepath.Join(dir, "missing.sig"))
		if _, _, err := stageIsolatedRC(t.TempDir()); err == nil {
			t.Fatal("accepted missing explicit signature path")
		}
		t.Setenv("KB_CREATE_RELEASE_INDEX_SIGNATURE", "")
		t.Setenv("KB_CREATE_EXPECTED_INDEX_SIGNATURE_SHA256", strings.Repeat("a", 64))
		if _, _, err := stageIsolatedRC(t.TempDir()); err == nil {
			t.Fatal("accepted missing signature when expected digest is set")
		}
	})
}

// The caller must authenticate the expected digests independently of the
// candidate download. Endpoint validation alone cannot enforce egress policy.
func stageIsolatedRC(dir string) (string, string, error) {
	match := regexp.MustCompile(`^http://127\.0\.0\.1:([1-9][0-9]{0,4})/?$`).FindStringSubmatch(os.Getenv("KB_REGISTRY_URL"))
	if match == nil {
		return "", "", fmt.Errorf("isolated RC requires an explicit loopback registry")
	}
	if _, err := strconv.ParseUint(match[1], 10, 16); err != nil {
		return "", "", fmt.Errorf("invalid isolated registry port")
	}
	if !regexp.MustCompile(`^candidate-platform-\d+\.\d+\.\d+-rc\.[1-9]\d*-stable-[0-9a-f]{12}$`).MatchString(os.Getenv("KB_CREATE_PACKAGE_TAG")) {
		return "", "", fmt.Errorf("expected a stable platform RC candidate tag")
	}
	index, binary := filepath.Join(dir, "release-index.json"), filepath.Join(dir, "kb-create")
	for _, artifact := range []struct {
		pathKey, digestKey, destination string
		mode                            os.FileMode
	}{
		{"KB_CREATE_RELEASE_INDEX", "KB_CREATE_EXPECTED_INDEX_SHA256", index, 0400},
		{"KB_CREATE_BINARY", "KB_CREATE_EXPECTED_BINARY_SHA256", binary, 0500},
	} {
		src := os.Getenv(artifact.pathKey)
		info, err := os.Lstat(src)
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return "", "", fmt.Errorf("%s must name a non-empty regular file", artifact.pathKey)
		}
		data, err := os.ReadFile(src)
		if err != nil {
			return "", "", err
		}
		if fmt.Sprintf("%x", sha256.Sum256(data)) != os.Getenv(artifact.digestKey) {
			return "", "", fmt.Errorf("%s missing or does not match %s", artifact.digestKey, artifact.pathKey)
		}
		if err := os.WriteFile(artifact.destination, data, artifact.mode); err != nil {
			return "", "", err
		}
	}

	explicitSig := os.Getenv("KB_CREATE_RELEASE_INDEX_SIGNATURE")
	expectedSigDigest := os.Getenv("KB_CREATE_EXPECTED_INDEX_SIGNATURE_SHA256")
	publicKey := os.Getenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY")
	sigRequired := explicitSig != "" || expectedSigDigest != "" || publicKey != ""
	sigSrc := explicitSig
	if sigSrc == "" {
		sigSrc = os.Getenv("KB_CREATE_RELEASE_INDEX") + ".sig"
	}
	if info, err := os.Lstat(sigSrc); err == nil {
		if !info.Mode().IsRegular() || info.Size() == 0 {
			return "", "", fmt.Errorf("release index signature must name a non-empty regular file")
		}
		sigData, err := os.ReadFile(sigSrc)
		if err != nil {
			return "", "", err
		}
		if expectedSigDigest != "" && fmt.Sprintf("%x", sha256.Sum256(sigData)) != expectedSigDigest {
			return "", "", fmt.Errorf("KB_CREATE_EXPECTED_INDEX_SIGNATURE_SHA256 does not match release-index.json.sig")
		}
		if err := os.WriteFile(index+".sig", sigData, 0400); err != nil {
			return "", "", err
		}
	} else if sigRequired {
		return "", "", fmt.Errorf("release-index.json.sig is required when signature or public key is configured: %w", err)
	}

	return index, binary, nil
}

// case: S-377.2
func TestIsolatedRCNeverSkipsInShortMode(t *testing.T) {
	for _, strict := range []bool{false, true} {
		cmd := exec.Command(os.Args[0], "-test.short", "-test.v", "-test.run=^TestPublishedV2JourneyInstallsUpdatesAndRunsTheHost$")
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + t.TempDir()}
		if strict {
			cmd.Env = append(cmd.Env, "KB_CREATE_ISOLATED_RC=1")
		}
		output, err := cmd.CombinedOutput()
		if strict {
			if err == nil || !strings.Contains(string(output), "isolated RC smoke requires") {
				t.Fatalf("expected explicit refusal to skip: %v %s", err, output)
			}
		} else if err != nil || !strings.Contains(string(output), "--- SKIP: TestPublishedV2Journey") {
			t.Fatalf("non-RC short run should skip published journey: %v %s", err, output)
		}
	}
}
