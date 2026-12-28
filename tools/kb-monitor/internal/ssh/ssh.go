// Package ssh provides a minimal SSH client for running and streaming remote commands.
package ssh

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"time"

	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

// Client wraps an active SSH connection.
type Client struct {
	conn *gossh.Client
}

func knownHostsCallback() (gossh.HostKeyCallback, error) {
	path := os.Getenv("KB_SSH_KNOWN_HOSTS")
	if path == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, fmt.Errorf("resolve home for known_hosts: %w", err)
		}
		path = filepath.Join(home, ".ssh", "known_hosts")
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("read known_hosts %q: %w", path, err)
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return nil, fmt.Errorf("known_hosts %q is empty or not a regular file", path)
	}
	callback, err := knownhosts.New(path)
	if err != nil {
		return nil, fmt.Errorf("load known_hosts %q: %w", path, err)
	}
	return callback, nil
}

// New dials host:22 using the given private key PEM and returns a connected Client.
func New(host, user, keyPEM string) (*Client, error) {
	signer, err := gossh.ParsePrivateKey([]byte(keyPEM))
	if err != nil {
		return nil, fmt.Errorf("parse private key: %w", err)
	}

	callback, err := knownHostsCallback()
	if err != nil {
		return nil, err
	}

	cfg := &gossh.ClientConfig{
		User:            user,
		Auth:            []gossh.AuthMethod{gossh.PublicKeys(signer)},
		HostKeyCallback: callback,
		Timeout:         15 * time.Second,
	}

	addr := net.JoinHostPort(host, "22")
	conn, err := gossh.Dial("tcp", addr, cfg)
	if err != nil {
		return nil, fmt.Errorf("dial %s: %w", addr, err)
	}

	return &Client{conn: conn}, nil
}

// Run executes cmd and returns combined stdout+stderr.
// Returns an error if the command exits with a non-zero status.
func (c *Client) Run(cmd string) (string, error) {
	sess, err := c.conn.NewSession()
	if err != nil {
		return "", fmt.Errorf("new session: %w", err)
	}
	defer sess.Close()

	stdout, err := sess.StdoutPipe()
	if err != nil {
		return "", fmt.Errorf("stdout pipe: %w", err)
	}
	stderr, err := sess.StderrPipe()
	if err != nil {
		return "", fmt.Errorf("stderr pipe: %w", err)
	}

	if err := sess.Start(cmd); err != nil {
		return "", fmt.Errorf("start %q: %w", cmd, err)
	}

	var buf bytes.Buffer
	io.Copy(&buf, stdout) //nolint:errcheck
	io.Copy(&buf, stderr) //nolint:errcheck

	waitErr := sess.Wait()
	out := buf.String()
	if waitErr != nil {
		return out, fmt.Errorf("run %q: %w", cmd, waitErr)
	}
	return out, nil
}

// Stream executes cmd, writing output to w until completion or ctx cancellation.
// On cancellation, sends SIGTERM to the remote process before closing.
func (c *Client) Stream(ctx context.Context, cmd string, w io.Writer) error {
	sess, err := c.conn.NewSession()
	if err != nil {
		return fmt.Errorf("new session: %w", err)
	}
	defer sess.Close()

	sess.Stdout = w
	sess.Stderr = w

	if err := sess.Start(cmd); err != nil {
		return fmt.Errorf("start %q: %w", cmd, err)
	}

	done := make(chan error, 1)
	go func() { done <- sess.Wait() }()

	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		_ = sess.Signal(gossh.SIGTERM)
		return ctx.Err()
	}
}

// Close closes the SSH connection.
func (c *Client) Close() {
	_ = c.conn.Close()
}
