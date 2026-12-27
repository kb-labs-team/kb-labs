package v2cli

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

func signTestIndex(t *testing.T, data []byte) []byte {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))
	return []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, data)))
}

func writeSignedTestIndex(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path+".sig", signTestIndex(t, data), 0600); err != nil {
		t.Fatal(err)
	}
}

// audit: INV-15
func TestIndexSignature(t *testing.T) {
	data := sealedCatalogBytes(t, "2.122.0", contracts.ChannelStable)
	path := filepath.Join(t.TempDir(), "release-index.json")
	for _, name := range []string{"valid", "tampered", "wrong key", "missing signature", "invalid key", "empty key"} {
		t.Run(name, func(t *testing.T) {
			writeSignedTestIndex(t, path, data)
			var err error
			switch name {
			case "tampered":
				err = os.WriteFile(path, append(data, '\n'), 0600)
			case "wrong key":
				signTestIndex(t, data)
			case "missing signature":
				err = os.Remove(path + ".sig")
			case "invalid key":
				t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", "AA==")
			case "empty key":
				t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", "")
			}
			if err != nil {
				t.Fatal(err)
			}
			_, err = catalog.LoadReleaseIndex(path, false)
			if (err == nil) != (name == "valid") {
				t.Fatalf("load error = %v", err)
			}
		})
	}
}

// audit: INV-15
func TestRefreshRejectsUnsignedOrSubstitutedIndexBeforeSaving(t *testing.T) {
	data := sealedCatalogBytes(t, "2.122.0", contracts.ChannelStable)
	path := filepath.Join(t.TempDir(), "release-index.json")
	old := sealedCatalogBytes(t, "2.121.0", contracts.ChannelStable)
	writeSignedTestIndex(t, path, old)
	oldSignature, err := os.ReadFile(path + ".sig")
	if err != nil {
		t.Fatal(err)
	}
	for _, missing := range []bool{true, false} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v2.122.0-binaries/checksums.txt":
				fmt.Fprintf(w, "%x  release-index.json\n", sha256.Sum256(data))
			case "/v2.122.0-binaries/release-index.json":
				w.Write(data)
			case "/v2.122.0-binaries/release-index.json.sig":
				if missing {
					http.NotFound(w, r)
					return
				}
				w.Write(oldSignature)
			default:
				http.NotFound(w, r)
			}
		}))
		_, err := refreshSavedReleaseIndex(path, server.URL, contracts.VersionSelector{Version: "2.122.0"}, server.URL)
		server.Close()
		if err == nil || !strings.Contains(err.Error(), "signature") {
			t.Fatalf("missing=%v: %v", missing, err)
		}
		saved, err := catalog.LoadReleaseIndex(path, false)
		if err != nil || saved.Platforms[0].Version != "2.121.0" {
			t.Fatalf("cache changed: %v", err)
		}
	}
}
