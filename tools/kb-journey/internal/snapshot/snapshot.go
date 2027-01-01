// Package snapshot creates and restores deterministic platform snapshots
// via tar.zst archives or local copy-on-write clones, stripping volatile
// runtime files and verifying sha256 manifests and canonical container roots.
package snapshot

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/kb-labs/clikit/secretstate"
)

const (
	// ManifestSchema identifies the snapshot manifest contract.
	ManifestSchema = "kb.journey-snapshot/v1"

	// ManifestFile is written alongside tar.zst archives or inside CoW clones.
	ManifestFile = "manifest.json"

	// CanonicalContainerRoot is the fixed installation root used inside
	// containerised Journey runs. Snapshots are never naively path-rewritten.
	CanonicalContainerRoot = "/opt/kb-platform"

	// FormatTarZst uses streaming tar compressed with zstd.
	FormatTarZst = "tar.zst"

	// FormatCoW uses a local filesystem copy-on-write clone.
	FormatCoW = "cow"

	// FormatCopy uses a regular directory copy with volatile files stripped.
	FormatCopy = "copy"
)

// ErrCoWUnsupported indicates the local platform or filesystem cannot produce
// a copy-on-write clone, so callers should fall back to FormatTarZst.
var ErrCoWUnsupported = errors.New("copy-on-write clone is not supported on this filesystem")

// Manifest records the verified contents and canonical origin root of a snapshot.
type Manifest struct {
	Schema        string            `json:"schema"`
	ID            string            `json:"id"`
	Root          string            `json:"root"`
	Format        string            `json:"format"`
	CreatedAt     time.Time         `json:"createdAt"`
	Platform      string            `json:"platform"`
	ArchiveSHA256 string            `json:"archiveSha256,omitempty"`
	FileCount     int               `json:"fileCount"`
	TotalBytes    int64             `json:"totalBytes"`
	Files         map[string]string `json:"files"`
	Stripped      []string          `json:"stripped,omitempty"`
}

// Options controls snapshot creation and restoration.
type Options struct {
	// RequireCanonicalRoot enforces that Root equals CanonicalContainerRoot
	// (after cleaning/symlink resolution). Never rewrites paths inside snapshots.
	RequireCanonicalRoot bool

	// ID overrides the generated snapshot identifier.
	ID string

	// Format selects "tar.zst" (default) or "cow" (with optional FallbackToTarZst).
	Format string

	// FallbackToTarZst falls back to tar.zst if Format is "cow" and CoW is unavailable.
	FallbackToTarZst bool

	// ExpectedArchiveSHA256 optionally pins the archive digest on restore.
	ExpectedArchiveSHA256 string

	// SanitizeSecrets strips generated secrets and bootstrap metadata from
	// private state records (preserving only installation.id) before snapshotting.
	SanitizeSecrets bool
}

func isUnderNodeModules(rel string) bool {
	for _, seg := range strings.Split(filepath.ToSlash(rel), "/") {
		if seg == "node_modules" {
			return true
		}
	}
	return false
}

// IsForbiddenSecretFile reports whether a relative path (slash-separated)
// refers to a credential or secret material file that must never be included
// in a snapshot. Matching is case-insensitive on the basename; documentation
// templates (.env.example, .env.sample, .env.template) and third-party files
// under node_modules/ (such as bundled test fixture keys) are allowed.
// Launcher private state records are delegated to secretstate so ordinary
// identity-only local installations can be snapshotted safely and remain
// forbidden even if nested under node_modules/.
func IsForbiddenSecretFile(rel string) bool {
	base := strings.ToLower(filepath.Base(filepath.FromSlash(rel)))
	if secretstate.IsPrivateRecordFile(rel) || secretstate.IsTemporaryPrivateRecordFile(rel) {
		return true
	}
	if isUnderNodeModules(rel) {
		return false
	}
	if strings.HasSuffix(base, ".key") {
		return true
	}
	if base == ".env" {
		return true
	}
	if strings.HasPrefix(base, ".env.") {
		switch base {
		case ".env.example", ".env.sample", ".env.template":
			return false
		default:
			return true
		}
	}
	return false
}

func checkForbiddenSecretPath(absPath, relSlash string) error {
	if err := secretstate.CheckSnapshotPrivateFile(absPath, relSlash); err != nil {
		return err
	}
	if secretstate.IsPrivateRecordFile(relSlash) {
		return nil
	}
	if IsForbiddenSecretFile(relSlash) {
		return fmt.Errorf("snapshot refuses to include forbidden secret file %q", relSlash)
	}
	return nil
}

func checkForbiddenSecretsInDir(root string) error {
	return filepath.WalkDir(root, func(path string, _ fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		return checkForbiddenSecretPath(path, filepath.ToSlash(rel))
	})
}

// ShouldStrip reports whether a relative path (slash-separated) and file mode
// represent volatile runtime state that must not be included in snapshots.
func ShouldStrip(rel string, mode fs.FileMode) bool {
	if mode&fs.ModeSocket != 0 {
		return true
	}
	base := filepath.Base(filepath.FromSlash(rel))
	switch base {
	case "host.pid", "control.json", "operation.lock":
		return true
	}
	return strings.HasSuffix(strings.ToLower(base), ".log")
}

// ValidateRoot enforces absolute, clean paths and (when requireCanonical is
// true) the fixed canonical container root (/opt/kb-platform).
func ValidateRoot(root string, requireCanonical bool) (string, error) {
	if strings.TrimSpace(root) == "" {
		return "", errors.New("snapshot root path is required")
	}
	if !filepath.IsAbs(root) {
		return "", fmt.Errorf("snapshot root %q must be an absolute path", root)
	}
	clean := filepath.Clean(root)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		clean = filepath.Clean(resolved)
	}
	if requireCanonical {
		canonical := filepath.Clean(CanonicalContainerRoot)
		if resolved, err := filepath.EvalSymlinks(canonical); err == nil {
			canonical = filepath.Clean(resolved)
		}
		if clean != canonical {
			return "", fmt.Errorf("snapshot root %q violates fixed canonical root %q (path rewriting is forbidden)", clean, CanonicalContainerRoot)
		}
	}
	return clean, nil
}

// CreateArchive packs root into a tar.zst archive at archivePath and writes
// manifest.json beside it (at manifestPath, or <archivePath>.manifest.json if empty).
// Volatile files (host.pid, control.json, operation.lock, *.log, sockets) are stripped.
func CreateArchive(ctx context.Context, root, archivePath, manifestPath string, opts Options) (Manifest, error) {
	validRoot, err := ValidateRoot(root, opts.RequireCanonicalRoot)
	if err != nil {
		return Manifest{}, err
	}
	info, err := os.Stat(validRoot)
	if err != nil {
		return Manifest{}, fmt.Errorf("stat snapshot root: %w", err)
	}
	if !info.IsDir() {
		return Manifest{}, fmt.Errorf("snapshot root %q is not a directory", validRoot)
	}
	if opts.SanitizeSecrets {
		if _, err := secretstate.SanitizeForSnapshot(validRoot); err != nil {
			return Manifest{}, fmt.Errorf("sanitize snapshot secret state: %w", err)
		}
	}
	if err := checkForbiddenSecretsInDir(validRoot); err != nil {
		return Manifest{}, err
	}
	if manifestPath == "" {
		manifestPath = defaultManifestPath(archivePath)
	}
	if err := os.MkdirAll(filepath.Dir(archivePath), 0o750); err != nil {
		return Manifest{}, fmt.Errorf("create archive parent dir: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(manifestPath), 0o750); err != nil {
		return Manifest{}, fmt.Errorf("create manifest parent dir: %w", err)
	}

	zstdBin, err := exec.LookPath("zstd")
	if err != nil {
		return Manifest{}, fmt.Errorf("zstd binary not found in PATH: %w", err)
	}

	tmpArchive, err := os.CreateTemp(filepath.Dir(archivePath), ".snapshot-*.tar.zst.tmp")
	if err != nil {
		return Manifest{}, err
	}
	tmpArchiveName := tmpArchive.Name()
	defer os.Remove(tmpArchiveName)

	hasher := sha256.New()
	multiOut := io.MultiWriter(tmpArchive, hasher)

	cmd := exec.CommandContext(ctx, zstdBin, "-q", "-T0", "-3", "-c")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		_ = tmpArchive.Close()
		return Manifest{}, err
	}
	var stderr bytes.Buffer
	cmd.Stdout = multiOut
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = tmpArchive.Close()
		return Manifest{}, fmt.Errorf("start zstd: %w", err)
	}

	files, stripped, fileCount, totalBytes, walkErr := writeTar(validRoot, stdin)
	closeErr := stdin.Close()
	waitErr := cmd.Wait()
	syncErr := errors.Join(tmpArchive.Sync(), tmpArchive.Close())
	if walkErr != nil {
		return Manifest{}, walkErr
	}
	if closeErr != nil {
		return Manifest{}, closeErr
	}
	if waitErr != nil {
		return Manifest{}, fmt.Errorf("zstd compress failed: %w: %s", waitErr, strings.TrimSpace(stderr.String()))
	}
	if syncErr != nil {
		return Manifest{}, syncErr
	}
	if err := os.Rename(tmpArchiveName, archivePath); err != nil {
		return Manifest{}, err
	}

	sort.Strings(stripped)
	archiveDigest := hex.EncodeToString(hasher.Sum(nil))
	id := opts.ID
	if id == "" {
		id = archiveDigest[:16]
	}
	manifest := Manifest{
		Schema:        ManifestSchema,
		ID:            id,
		Root:          validRoot,
		Format:        FormatTarZst,
		CreatedAt:     time.Now().UTC(),
		Platform:      runtime.GOOS + "/" + runtime.GOARCH,
		ArchiveSHA256: archiveDigest,
		FileCount:     fileCount,
		TotalBytes:    totalBytes,
		Files:         files,
		Stripped:      stripped,
	}
	if err := WriteManifest(manifestPath, manifest); err != nil {
		return Manifest{}, err
	}
	return manifest, nil
}

// RestoreArchive verifies manifest + sha256 digests and atomically extracts
// archivePath into destRoot. If destRoot already exists, it is swapped aside
// only after extraction and verification fully succeed.
func RestoreArchive(ctx context.Context, archivePath, manifestPath, destRoot string, opts Options) (Manifest, error) {
	validDest, err := ValidateRoot(destRoot, opts.RequireCanonicalRoot)
	if err != nil {
		return Manifest{}, err
	}
	if manifestPath == "" {
		manifestPath = defaultManifestPath(archivePath)
	}
	manifest, err := ReadManifest(manifestPath)
	if err != nil {
		return Manifest{}, err
	}
	if manifest.Format != FormatTarZst {
		return Manifest{}, fmt.Errorf("manifest format %q is not %q", manifest.Format, FormatTarZst)
	}
	// Fixed-root guard: never silently rewrite paths from one root into another.
	if opts.RequireCanonicalRoot && filepath.Clean(manifest.Root) != validDest {
		return Manifest{}, fmt.Errorf("snapshot manifest root %q does not match destination %q (path rewriting is forbidden)", manifest.Root, validDest)
	}

	actualArchiveSHA, err := sha256File(archivePath)
	if err != nil {
		return Manifest{}, fmt.Errorf("hash archive: %w", err)
	}
	if opts.ExpectedArchiveSHA256 != "" && !strings.EqualFold(actualArchiveSHA, opts.ExpectedArchiveSHA256) {
		return Manifest{}, fmt.Errorf("archive sha256 %s does not match expected %s", actualArchiveSHA, opts.ExpectedArchiveSHA256)
	}
	if manifest.ArchiveSHA256 == "" || !strings.EqualFold(actualArchiveSHA, manifest.ArchiveSHA256) {
		return Manifest{}, fmt.Errorf("archive sha256 mismatch: manifest=%s actual=%s", manifest.ArchiveSHA256, actualArchiveSHA)
	}

	zstdBin, err := exec.LookPath("zstd")
	if err != nil {
		return Manifest{}, fmt.Errorf("zstd binary not found in PATH: %w", err)
	}

	parent := filepath.Dir(validDest)
	if err := os.MkdirAll(parent, 0o750); err != nil {
		return Manifest{}, fmt.Errorf("create destination parent dir: %w", err)
	}
	stageDir, err := os.MkdirTemp(parent, ".kb-snapshot-restore-*")
	if err != nil {
		return Manifest{}, fmt.Errorf("create restore staging dir: %w", err)
	}
	defer os.RemoveAll(stageDir)

	in, err := os.Open(archivePath)
	if err != nil {
		return Manifest{}, err
	}
	defer in.Close()

	cmd := exec.CommandContext(ctx, zstdBin, "-d", "-q", "-c")
	cmd.Stdin = in
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return Manifest{}, err
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return Manifest{}, fmt.Errorf("start zstd decompress: %w", err)
	}

	extractedFiles, extractErr := extractTarSafe(stageDir, stdout)
	waitErr := cmd.Wait()
	if extractErr != nil {
		return Manifest{}, extractErr
	}
	if waitErr != nil {
		return Manifest{}, fmt.Errorf("zstd decompress failed: %w: %s", waitErr, strings.TrimSpace(stderr.String()))
	}

	if err := verifyFileHashes(extractedFiles, manifest.Files); err != nil {
		return Manifest{}, err
	}
	if err := atomicSwapDir(stageDir, validDest); err != nil {
		return Manifest{}, err
	}
	return manifest, nil
}

// CreateCoW clones srcRoot into dstDir using a local CoW filesystem clone
// (cp -cR on macOS APFS, cp --reflink=always -a on Linux). Volatile files are
// stripped from the clone and manifest.json is written inside dstDir's sibling
// or explicit manifestPath. If opts.FallbackToTarZst is true and CoW is
// unsupported, ErrCoWUnsupported is returned so the caller can invoke CreateArchive.
func CreateCoW(ctx context.Context, srcRoot, dstDir, manifestPath string, opts Options) (Manifest, error) {
	validSrc, err := ValidateRoot(srcRoot, opts.RequireCanonicalRoot)
	if err != nil {
		return Manifest{}, err
	}
	if strings.TrimSpace(dstDir) == "" {
		return Manifest{}, errors.New("destination clone directory is required")
	}
	if opts.SanitizeSecrets {
		if _, err := secretstate.SanitizeForSnapshot(validSrc); err != nil {
			return Manifest{}, fmt.Errorf("sanitize snapshot secret state: %w", err)
		}
	}
	if err := checkForbiddenSecretsInDir(validSrc); err != nil {
		return Manifest{}, err
	}
	absDst, err := filepath.Abs(dstDir)
	if err != nil {
		return Manifest{}, err
	}
	if err := os.MkdirAll(filepath.Dir(absDst), 0o750); err != nil {
		return Manifest{}, err
	}
	stageDir, err := os.MkdirTemp(filepath.Dir(absDst), ".kb-snapshot-cow-*")
	if err != nil {
		return Manifest{}, err
	}
	defer os.RemoveAll(stageDir)
	// Remove empty temp dir so cp -cR / cp --reflink creates a fresh directory.
	if err := os.Remove(stageDir); err != nil {
		return Manifest{}, err
	}

	if err := cloneCoW(ctx, validSrc, stageDir); err != nil {
		if errors.Is(err, ErrCoWUnsupported) && opts.FallbackToTarZst {
			archivePath := absDst + ".tar.zst"
			return CreateArchive(ctx, validSrc, archivePath, manifestPath, opts)
		}
		return Manifest{}, err
	}

	stripped, err := stripVolatileInDir(stageDir)
	if err != nil {
		return Manifest{}, err
	}
	if err := checkForbiddenSecretsInDir(stageDir); err != nil {
		return Manifest{}, err
	}
	files, fileCount, totalBytes, err := hashDir(stageDir)
	if err != nil {
		return Manifest{}, err
	}
	if err := atomicSwapDir(stageDir, absDst); err != nil {
		return Manifest{}, err
	}

	sort.Strings(stripped)
	id := opts.ID
	if id == "" {
		id = digestMapID(files)
	}
	manifest := Manifest{
		Schema:     ManifestSchema,
		ID:         id,
		Root:       validSrc,
		Format:     FormatCoW,
		CreatedAt:  time.Now().UTC(),
		Platform:   runtime.GOOS + "/" + runtime.GOARCH,
		FileCount:  fileCount,
		TotalBytes: totalBytes,
		Files:      files,
		Stripped:   stripped,
	}
	if manifestPath == "" {
		manifestPath = defaultManifestPath(absDst)
	}
	if err := WriteManifest(manifestPath, manifest); err != nil {
		return Manifest{}, err
	}
	return manifest, nil
}

// RestoreCoW verifies a CoW snapshot directory against its manifest and
// atomically clones it into destRoot.
func RestoreCoW(ctx context.Context, srcCloneDir, manifestPath, destRoot string, opts Options) (Manifest, error) {
	validDest, err := ValidateRoot(destRoot, opts.RequireCanonicalRoot)
	if err != nil {
		return Manifest{}, err
	}
	if manifestPath == "" {
		manifestPath = defaultManifestPath(srcCloneDir)
	}
	manifest, err := ReadManifest(manifestPath)
	if err != nil {
		return Manifest{}, err
	}
	if manifest.Format != FormatCoW {
		return Manifest{}, fmt.Errorf("manifest format %q is not %q", manifest.Format, FormatCoW)
	}
	if opts.RequireCanonicalRoot && filepath.Clean(manifest.Root) != validDest {
		return Manifest{}, fmt.Errorf("snapshot manifest root %q does not match destination %q (path rewriting is forbidden)", manifest.Root, validDest)
	}
	actualFiles, _, _, err := hashDir(srcCloneDir)
	if err != nil {
		return Manifest{}, err
	}
	if err := verifyFileHashes(actualFiles, manifest.Files); err != nil {
		return Manifest{}, err
	}

	parent := filepath.Dir(validDest)
	if err := os.MkdirAll(parent, 0o750); err != nil {
		return Manifest{}, err
	}
	stageDir, err := os.MkdirTemp(parent, ".kb-snapshot-cow-restore-*")
	if err != nil {
		return Manifest{}, err
	}
	defer os.RemoveAll(stageDir)
	if err := os.Remove(stageDir); err != nil {
		return Manifest{}, err
	}
	if err := cloneCoW(ctx, srcCloneDir, stageDir); err != nil {
		return Manifest{}, err
	}
	if err := atomicSwapDir(stageDir, validDest); err != nil {
		return Manifest{}, err
	}
	return manifest, nil
}

// WriteManifest writes manifest.json atomically.
func WriteManifest(path string, manifest Manifest) error {
	if manifest.Schema == "" {
		manifest.Schema = ManifestSchema
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := errors.Join(tmp.Sync(), tmp.Close()); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

// CreateCopy copies srcRoot into dstDir, stripping volatile runtime files and
// preserving symlinks and file modes, then writes a verified Manifest with
// FormatCopy.
func CreateCopy(_ context.Context, srcRoot, dstDir, manifestPath string, opts Options) (Manifest, error) {
	validSrc, err := ValidateRoot(srcRoot, opts.RequireCanonicalRoot)
	if err != nil {
		return Manifest{}, err
	}
	info, err := os.Stat(validSrc)
	if err != nil {
		return Manifest{}, fmt.Errorf("stat snapshot root: %w", err)
	}
	if !info.IsDir() {
		return Manifest{}, fmt.Errorf("snapshot root %q is not a directory", validSrc)
	}
	if strings.TrimSpace(dstDir) == "" {
		return Manifest{}, errors.New("destination snapshot directory is required")
	}
	absDst, err := filepath.Abs(dstDir)
	if err != nil {
		return Manifest{}, err
	}
	if err := os.MkdirAll(filepath.Dir(absDst), 0o750); err != nil {
		return Manifest{}, err
	}
	stageDir, err := os.MkdirTemp(filepath.Dir(absDst), ".kb-snapshot-copy-*")
	if err != nil {
		return Manifest{}, err
	}
	defer os.RemoveAll(stageDir)

	if opts.SanitizeSecrets {
		if _, err := secretstate.SanitizeForSnapshot(validSrc); err != nil {
			return Manifest{}, fmt.Errorf("sanitize snapshot secret state: %w", err)
		}
	}
	stripped, err := copyDirStrippingVolatile(validSrc, stageDir)
	if err != nil {
		return Manifest{}, err
	}
	if err := checkForbiddenSecretsInDir(stageDir); err != nil {
		return Manifest{}, err
	}
	files, fileCount, totalBytes, err := hashDir(stageDir)
	if err != nil {
		return Manifest{}, err
	}
	if err := atomicSwapDir(stageDir, absDst); err != nil {
		return Manifest{}, err
	}

	sort.Strings(stripped)
	id := opts.ID
	if id == "" {
		id = digestMapID(files)
	}
	manifest := Manifest{
		Schema:     ManifestSchema,
		ID:         id,
		Root:       validSrc,
		Format:     FormatCopy,
		CreatedAt:  time.Now().UTC(),
		Platform:   runtime.GOOS + "/" + runtime.GOARCH,
		FileCount:  fileCount,
		TotalBytes: totalBytes,
		Files:      files,
		Stripped:   stripped,
	}
	if manifestPath == "" {
		manifestPath = defaultManifestPath(absDst)
	}
	if err := WriteManifest(manifestPath, manifest); err != nil {
		return Manifest{}, err
	}
	return manifest, nil
}

// ResolveManifestPath returns the explicit manifest path if provided,
// otherwise checks <target>.manifest.json and then <target>/manifest.json.
func ResolveManifestPath(target, explicit string) (string, error) {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		abs, err := filepath.Abs(trimmed)
		if err != nil {
			return "", err
		}
		return abs, nil
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	sibling := defaultManifestPath(absTarget)
	if fi, err := os.Stat(sibling); err == nil && !fi.IsDir() {
		return sibling, nil
	}
	inside := filepath.Join(absTarget, ManifestFile)
	if fi, err := os.Stat(inside); err == nil && !fi.IsDir() {
		return inside, nil
	}
	return "", fmt.Errorf("snapshot manifest not found for %q (checked %s and %s)", absTarget, sibling, inside)
}

// ReadManifest loads and validates a snapshot manifest.
func ReadManifest(path string) (Manifest, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Manifest{}, fmt.Errorf("read snapshot manifest: %w", err)
	}
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return Manifest{}, fmt.Errorf("decode snapshot manifest: %w", err)
	}
	if m.Schema != ManifestSchema {
		return Manifest{}, fmt.Errorf("unsupported snapshot manifest schema %q (expected %q)", m.Schema, ManifestSchema)
	}
	if m.ID == "" || m.Root == "" || (m.Format != FormatTarZst && m.Format != FormatCoW && m.Format != FormatCopy) {
		return Manifest{}, errors.New("snapshot manifest is missing required fields (id, root, format)")
	}
	return m, nil
}

func defaultManifestPath(target string) string {
	return target + ".manifest.json"
}

func writeTar(root string, dst io.Writer) (map[string]string, []string, int, int64, error) {
	tw := tar.NewWriter(dst)
	files := make(map[string]string)
	var stripped []string
	var fileCount int
	var totalBytes int64

	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		var privateBytes []byte
		if secretstate.IsPrivateRecordFile(relSlash) {
			data, readErr := os.ReadFile(path)
			if readErr != nil {
				return fmt.Errorf("snapshot refuses unreadable private state record %q: %w", relSlash, readErr)
			}
			if checkErr := secretstate.CheckSnapshotPrivateBytes(data, relSlash); checkErr != nil {
				return checkErr
			}
			privateBytes = data
		} else if err := checkForbiddenSecretPath(path, relSlash); err != nil {
			return err
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if ShouldStrip(relSlash, info.Mode()) {
			stripped = append(stripped, relSlash)
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		linkTarget := ""
		if info.Mode()&os.ModeSymlink != 0 {
			linkTarget, err = os.Readlink(path)
			if err != nil {
				return err
			}
		}
		hdr, err := tar.FileInfoHeader(info, linkTarget)
		if err != nil {
			return err
		}
		hdr.Name = relSlash
		if privateBytes != nil {
			hdr.Size = int64(len(privateBytes))
		}
		if info.IsDir() && !strings.HasSuffix(hdr.Name, "/") {
			hdr.Name += "/"
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			if privateBytes != nil {
				if _, wErr := tw.Write(privateBytes); wErr != nil {
					return wErr
				}
				sum := sha256.Sum256(privateBytes)
				files[relSlash] = hex.EncodeToString(sum[:])
				fileCount++
				totalBytes += int64(len(privateBytes))
				return nil
			}
			f, err := os.Open(path)
			if err != nil {
				return err
			}
			h := sha256.New()
			n, copyErr := io.Copy(io.MultiWriter(tw, h), f)
			closeErr := f.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
			files[relSlash] = hex.EncodeToString(h.Sum(nil))
			fileCount++
			totalBytes += n
		}
		return nil
	})
	closeErr := tw.Close()
	if err != nil {
		return nil, nil, 0, 0, err
	}
	if closeErr != nil {
		return nil, nil, 0, 0, closeErr
	}
	return files, stripped, fileCount, totalBytes, nil
}

func extractTarSafe(stageDir string, src io.Reader) (map[string]string, error) {
	tr := tar.NewReader(src)
	extracted := make(map[string]string)
	cleanStage := filepath.Clean(stageDir)

	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read tar entry: %w", err)
		}
		rel, err := sanitizeTarPath(hdr.Name)
		if err != nil {
			return nil, err
		}
		if rel == "" {
			continue
		}
		if hdr.Typeflag == tar.TypeFifo || hdr.Typeflag == tar.TypeChar || hdr.Typeflag == tar.TypeBlock {
			continue
		}
		target := filepath.Join(cleanStage, filepath.FromSlash(rel))
		if !isContained(cleanStage, target) {
			return nil, fmt.Errorf("tar entry %q escapes staging directory", hdr.Name)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, hdr.FileInfo().Mode().Perm()|0o700); err != nil {
				return nil, err
			}
		case tar.TypeReg, tar.TypeRegA:
			if ShouldStrip(rel, hdr.FileInfo().Mode()) {
				continue
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
				return nil, err
			}
			f, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, hdr.FileInfo().Mode().Perm())
			if err != nil {
				return nil, err
			}
			h := sha256.New()
			_, copyErr := io.Copy(io.MultiWriter(f, h), tr)
			closeErr := f.Close()
			if copyErr != nil {
				return nil, copyErr
			}
			if closeErr != nil {
				return nil, closeErr
			}
			extracted[rel] = hex.EncodeToString(h.Sum(nil))
		case tar.TypeSymlink:
			if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
				return nil, err
			}
			if err := os.Symlink(hdr.Linkname, target); err != nil {
				return nil, err
			}
		}
	}
	return extracted, nil
}

func sanitizeTarPath(name string) (string, error) {
	if name == "" || name == "." || name == "./" {
		return "", nil
	}
	if strings.HasPrefix(name, "/") || strings.ContainsRune(name, '\x00') {
		return "", fmt.Errorf("unsafe absolute or null tar path %q", name)
	}
	clean := filepath.ToSlash(filepath.Clean(filepath.FromSlash(name)))
	if clean == "." {
		return "", nil
	}
	if clean == ".." || strings.HasPrefix(clean, "../") || strings.Contains(clean, "/../") {
		return "", fmt.Errorf("unsafe tar path traversal %q", name)
	}
	return clean, nil
}

func isContained(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

func copyDirStrippingVolatile(srcDir, dstDir string) ([]string, error) {
	var stripped []string
	err := filepath.WalkDir(srcDir, func(path string, _ fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		var privateBytes []byte
		if secretstate.IsPrivateRecordFile(relSlash) {
			data, readErr := os.ReadFile(path)
			if readErr != nil {
				return fmt.Errorf("snapshot refuses unreadable private state record %q: %w", relSlash, readErr)
			}
			if checkErr := secretstate.CheckSnapshotPrivateBytes(data, relSlash); checkErr != nil {
				return checkErr
			}
			privateBytes = data
		} else if err := checkForbiddenSecretPath(path, relSlash); err != nil {
			return err
		}
		if ShouldStrip(relSlash, info.Mode()) {
			stripped = append(stripped, relSlash)
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		target := filepath.Join(dstDir, rel)
		switch {
		case info.IsDir():
			return os.MkdirAll(target, info.Mode().Perm()|0o700)
		case info.Mode()&os.ModeSymlink != 0:
			linkTarget, err := os.Readlink(path)
			if err != nil {
				return err
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
				return err
			}
			return os.Symlink(linkTarget, target)
		case info.Mode().IsRegular():
			if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
				return err
			}
			if privateBytes != nil {
				return os.WriteFile(target, privateBytes, info.Mode().Perm())
			}
			in, err := os.Open(path)
			if err != nil {
				return err
			}
			defer in.Close()
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode().Perm())
			if err != nil {
				return err
			}
			if _, err := io.Copy(out, in); err != nil {
				_ = out.Close()
				return err
			}
			return out.Close()
		default:
			return nil
		}
	})
	return stripped, err
}

func stripVolatileInDir(root string) ([]string, error) {
	var stripped []string
	var toRemove []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == root {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		if ShouldStrip(relSlash, info.Mode()) {
			stripped = append(stripped, relSlash)
			toRemove = append(toRemove, path)
			if info.IsDir() {
				return filepath.SkipDir
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, p := range toRemove {
		if err := os.RemoveAll(p); err != nil {
			return nil, err
		}
	}
	return stripped, nil
}

func hashDir(root string) (map[string]string, int, int64, error) {
	files := make(map[string]string)
	var fileCount int
	var totalBytes int64
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == root {
			return nil
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		digest, err := sha256File(path)
		if err != nil {
			return err
		}
		files[filepath.ToSlash(rel)] = digest
		fileCount++
		totalBytes += info.Size()
		return nil
	})
	return files, fileCount, totalBytes, err
}

func verifyFileHashes(actual, expected map[string]string) error {
	if len(actual) != len(expected) {
		return fmt.Errorf("snapshot file count mismatch: actual=%d expected=%d", len(actual), len(expected))
	}
	for rel, expDigest := range expected {
		actDigest, ok := actual[rel]
		if !ok {
			return fmt.Errorf("snapshot missing expected file %q", rel)
		}
		if !strings.EqualFold(actDigest, expDigest) {
			return fmt.Errorf("snapshot digest mismatch for %q: actual=%s expected=%s", rel, actDigest, expDigest)
		}
	}
	return nil
}

func atomicSwapDir(stageDir, destDir string) error {
	backup := ""
	if _, err := os.Lstat(destDir); err == nil {
		backup = destDir + ".bak-" + fmt.Sprintf("%d", time.Now().UnixNano())
		if err := os.Rename(destDir, backup); err != nil {
			return fmt.Errorf("move existing destination aside: %w", err)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := os.Rename(stageDir, destDir); err != nil {
		if backup != "" {
			_ = os.Rename(backup, destDir)
		}
		return fmt.Errorf("activate staged snapshot: %w", err)
	}
	if backup != "" {
		_ = os.RemoveAll(backup)
	}
	return nil
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func digestMapID(files map[string]string) string {
	keys := make([]string, 0, len(files))
	for k := range files {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	h := sha256.New()
	for _, k := range keys {
		_, _ = io.WriteString(h, k+"\x00"+files[k]+"\n")
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}
