package ssh

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

func generateTestKeyPair(t *testing.T) (privPEM string, signer gossh.Signer, pub gossh.PublicKey) {
	t.Helper()
	pubRaw, privRaw, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	block, err := gossh.MarshalPrivateKey(privRaw, "")
	if err != nil {
		t.Fatalf("marshal private key: %v", err)
	}
	privPEM = string(pem.EncodeToMemory(block))
	signer, err = gossh.NewSignerFromKey(privRaw)
	if err != nil {
		t.Fatalf("signer from key: %v", err)
	}
	pub, err = gossh.NewPublicKey(pubRaw)
	if err != nil {
		t.Fatalf("public key: %v", err)
	}
	return privPEM, signer, pub
}

func startTestSSHServer(t *testing.T, hostSigner gossh.Signer) (host string, port int, stop func()) {
	t.Helper()
	cfg := &gossh.ServerConfig{
		PublicKeyCallback: func(_ gossh.ConnMetadata, _ gossh.PublicKey) (*gossh.Permissions, error) {
			return &gossh.Permissions{}, nil
		},
	}
	cfg.AddHostKey(hostSigner)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				srvConn, chans, reqs, err := gossh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				defer srvConn.Close()
				go gossh.DiscardRequests(reqs)
				for ch := range chans {
					_ = ch.Reject(gossh.UnknownChannelType, "unsupported")
				}
			}(conn)
		}
	}()

	tcpAddr := ln.Addr().(*net.TCPAddr)
	return tcpAddr.IP.String(), tcpAddr.Port, func() {
		_ = ln.Close()
		<-done
	}
}

func TestNew_FailsClosedWhenKnownHostsMissingOrEmpty(t *testing.T) {
	clientPriv, _, _ := generateTestKeyPair(t)
	_, hostSigner, _ := generateTestKeyPair(t)
	host, port, stop := startTestSSHServer(t, hostSigner)
	defer stop()

	missing := filepath.Join(t.TempDir(), "does-not-exist")
	t.Setenv("KB_SSH_KNOWN_HOSTS", missing)
	if _, err := New(host, "deploy", clientPriv, port); err == nil {
		t.Fatalf("expected error when known_hosts file is missing")
	}

	empty := filepath.Join(t.TempDir(), "empty_known_hosts")
	if err := os.WriteFile(empty, nil, 0o600); err != nil {
		t.Fatalf("write empty file: %v", err)
	}
	t.Setenv("KB_SSH_KNOWN_HOSTS", empty)
	if _, err := New(host, "deploy", clientPriv, port); err == nil {
		t.Fatalf("expected error when known_hosts file is empty")
	}

	directory := t.TempDir()
	t.Setenv("KB_SSH_KNOWN_HOSTS", directory)
	if _, err := New(host, "deploy", clientPriv, port); err == nil {
		t.Fatalf("expected error when known_hosts override is not a readable file")
	}
}

func TestNew_VerifiesHostKeyMatchAndRejectsMismatch(t *testing.T) {
	clientPriv, _, _ := generateTestKeyPair(t)
	_, hostSigner, hostPub := generateTestKeyPair(t)
	_, _, wrongPub := generateTestKeyPair(t)
	host, port, stop := startTestSSHServer(t, hostSigner)
	defer stop()

	addr := net.JoinHostPort(host, strconv.Itoa(port))

	// Matching key succeeds.
	matchingPath := filepath.Join(t.TempDir(), "known_hosts_ok")
	okLine := knownhosts.Line([]string{addr}, hostPub) + "\n"
	if err := os.WriteFile(matchingPath, []byte(okLine), 0o600); err != nil {
		t.Fatalf("write matching known_hosts: %v", err)
	}
	t.Setenv("KB_SSH_KNOWN_HOSTS", matchingPath)

	client, err := New(host, "deploy", clientPriv, port)
	if err != nil {
		t.Fatalf("expected match to succeed, got error: %v", err)
	}
	client.Close()

	// A trusted key for a different host must not authorize this server.
	unknownPath := filepath.Join(t.TempDir(), "known_hosts_other")
	otherLine := knownhosts.Line([]string{"other.test"}, hostPub) + "\n"
	if err := os.WriteFile(unknownPath, []byte(otherLine), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KB_SSH_KNOWN_HOSTS", unknownPath)
	_, err = New(host, "deploy", clientPriv, port)
	var unknown *knownhosts.KeyError
	if !errors.As(err, &unknown) || len(unknown.Want) != 0 {
		t.Fatalf("expected unknown host rejection, got %v", err)
	}

	// Mismatched key fails closed.
	mismatchPath := filepath.Join(t.TempDir(), "known_hosts_bad")
	badLine := knownhosts.Line([]string{addr}, wrongPub) + "\n"
	if err := os.WriteFile(mismatchPath, []byte(badLine), 0o600); err != nil {
		t.Fatalf("write mismatched known_hosts: %v", err)
	}
	t.Setenv("KB_SSH_KNOWN_HOSTS", mismatchPath)

	_, err = New(host, "deploy", clientPriv, port)
	var mismatch *knownhosts.KeyError
	if !errors.As(err, &mismatch) || len(mismatch.Want) == 0 {
		t.Fatalf("expected host key mismatch, got %v", err)
	}
}
