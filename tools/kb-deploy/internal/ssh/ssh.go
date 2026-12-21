// Package ssh provides a minimal SSH client for running remote commands.
package ssh

import (
	"bytes"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"

	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

// Client wraps an active SSH connection.
type Client struct {
	conn *gossh.Client
}

func resolveKnownHostsPath() (string, error) {
	if custom := strings.TrimSpace(os.Getenv("SSH_KNOWN_HOSTS_FILE")); custom != "" {
		return custom, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home directory for known_hosts: %w", err)
	}
	return filepath.Join(home, ".ssh", "known_hosts"), nil
}

func loadHostKeyCallback(path string) (gossh.HostKeyCallback, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("read known_hosts %q: %w (set SSH_KNOWN_HOSTS_FILE or populate ~/.ssh/known_hosts)", path, err)
	}
	if info.IsDir() || info.Size() == 0 {
		return nil, fmt.Errorf("known_hosts %q is empty or not a regular file", path)
	}
	cb, err := knownhosts.New(path)
	if err != nil {
		return nil, fmt.Errorf("parse known_hosts %q: %w", path, err)
	}
	return cb, nil
}

// New dials host:port using the given private key PEM and returns a connected
// Client. Host keys are strictly verified against SSH_KNOWN_HOSTS_FILE (when
// set) or ~/.ssh/known_hosts; missing or mismatched entries fail closed.
// If port is zero the standard SSH port (22) is used.
func New(host, user, keyPEM string, port int) (*Client, error) {
	knownHostsPath, err := resolveKnownHostsPath()
	if err != nil {
		return nil, err
	}
	hostKeyCallback, err := loadHostKeyCallback(knownHostsPath)
	if err != nil {
		return nil, err
	}
	return dialWithCallback(host, user, keyPEM, port, hostKeyCallback)
}

func dialWithCallback(host, user, keyPEM string, port int, hostKeyCallback gossh.HostKeyCallback) (*Client, error) {
	signer, err := gossh.ParsePrivateKey([]byte(keyPEM))
	if err != nil {
		return nil, fmt.Errorf("parse private key: %w", err)
	}

	cfg := &gossh.ClientConfig{
		User: user,
		Auth: []gossh.AuthMethod{
			gossh.PublicKeys(signer),
		},
		HostKeyCallback: hostKeyCallback,
	}

	if port == 0 {
		port = 22
	}
	addr := net.JoinHostPort(host, fmt.Sprintf("%d", port))
	conn, err := gossh.Dial("tcp", addr, cfg)
	if err != nil {
		return nil, fmt.Errorf("dial %s: %w", addr, err)
	}

	return &Client{conn: conn}, nil
}

// Run executes cmd on the remote host and returns combined stdout+stderr output.
// Returns an error if the command exits with a non-zero status.
func (c *Client) Run(cmd string) (string, error) {
	sess, err := c.conn.NewSession()
	if err != nil {
		return "", fmt.Errorf("new session: %w", err)
	}
	defer sess.Close()

	var buf bytes.Buffer
	sess.Stdout = &buf
	sess.Stderr = &buf

	if err := sess.Run(cmd); err != nil {
		return buf.String(), fmt.Errorf("run %q: %w", cmd, err)
	}
	return buf.String(), nil
}

// RunWithInput executes cmd on the remote host with the given string fed to stdin.
// Useful for commands like `docker login --password-stdin`.
func (c *Client) RunWithInput(cmd, input string) (string, error) {
	sess, err := c.conn.NewSession()
	if err != nil {
		return "", fmt.Errorf("new session: %w", err)
	}
	defer sess.Close()

	var buf bytes.Buffer
	sess.Stdout = &buf
	sess.Stderr = &buf
	sess.Stdin = strings.NewReader(input)

	if err := sess.Run(cmd); err != nil {
		return buf.String(), fmt.Errorf("run %q: %w", cmd, err)
	}
	return buf.String(), nil
}

// Close closes the SSH connection.
func (c *Client) Close() {
	_ = c.conn.Close()
}
