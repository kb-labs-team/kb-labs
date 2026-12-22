//go:build !darwin && !linux

package clitest

import "context"

// Session is unsupported on non-Darwin, non-Linux platforms.
type Session struct{}

// Start returns ErrUnsupported on this platform.
func Start(_ context.Context, _ Command, _ Options) (*Session, error) {
	return nil, ErrUnsupported
}

func (*Session) WaitFor(_ context.Context, _ string) error { return ErrUnsupported }
func (*Session) Type(_ string) error                       { return ErrUnsupported }
func (*Session) TypeSecret(_ context.Context, _ []byte) error {
	return ErrUnsupported
}
func (*Session) Press(_ Key) error { return ErrUnsupported }
func (*Session) ExpectUnread(_ context.Context, _ func(string) (string, int, bool), _ string) (string, error) {
	return "", ErrUnsupported
}
func (*Session) Transcript() string             { return "" }
func (*Session) ArtifactDir() string            { return "" }
func (*Session) Snapshot(_ string) error        { return ErrUnsupported }
func (*Session) WriteSnapshot(_ string) (string, error) {
	return "", ErrUnsupported
}
func (*Session) Screen() string { return "" }
func (*Session) Wait(_ context.Context) (Exit, error) {
	return Exit{}, ErrUnsupported
}
func (*Session) TTYRestored() error        { return ErrUnsupported }
func (*Session) AssertNoSecret() error     { return ErrUnsupported }
func (*Session) AssertSecrets(_ ...string) error { return ErrUnsupported }
func (*Session) Close() error              { return nil }
