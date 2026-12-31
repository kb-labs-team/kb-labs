//go:build windows

package catalog

// Directory fsync is not supported as a regular handle operation on Windows.
func syncDirectory(string) error {
	return nil
}
