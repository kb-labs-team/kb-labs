package ssh

import (
	"crypto/ed25519"
	"crypto/rand"
	"net"
	"os"
	"path/filepath"
	"testing"

	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

func TestKnownHostsCallback(t *testing.T) {
	key := func() gossh.PublicKey {
		pub, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		k, err := gossh.NewPublicKey(pub)
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	trusted, other := key(), key()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("KB_SSH_KNOWN_HOSTS", "")
	path := filepath.Join(home, ".ssh", "known_hosts")
	if err := os.Mkdir(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(knownhosts.Line([]string{"host.test"}, trusted)+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	cb, err := knownHostsCallback()
	if err != nil {
		t.Fatal(err)
	}
	remote := &net.TCPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 22}
	if err := cb("host.test:22", remote, trusted); err != nil {
		t.Fatal(err)
	}
	if cb("unknown.test:22", remote, trusted) == nil {
		t.Fatal("accepted unknown host")
	}
	if cb("host.test:22", remote, other) == nil {
		t.Fatal("accepted changed key")
	}
	t.Setenv("KB_SSH_KNOWN_HOSTS", filepath.Join(home, "missing"))
	if cb, err := knownHostsCallback(); err == nil || cb != nil {
		t.Fatal("fell back to default after unreadable override")
	}
	empty := filepath.Join(home, "empty")
	if err := os.WriteFile(empty, nil, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KB_SSH_KNOWN_HOSTS", empty)
	if cb, err := knownHostsCallback(); err == nil || cb != nil {
		t.Fatal("accepted empty known_hosts file")
	}
}
