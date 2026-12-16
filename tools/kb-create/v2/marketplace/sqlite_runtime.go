package marketplace

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/semrange"
	"gopkg.in/yaml.v3"
)

type stagedSQLiteProbeResult struct {
	OK      bool   `json:"ok"`
	Version string `json:"version"`
	Value   int    `json:"value"`
	Code    string `json:"code"`
}

const stagedSQLiteProbe = `const { createRequire } = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const adapterRoot = process.argv[1];
const expectedVersion = process.argv[2];
let database;
try {
  const adapterManifestPath = fs.realpathSync(path.join(adapterRoot, 'package.json'));
  const adapterRequire = createRequire(adapterManifestPath);
  const manifest = adapterRequire('better-sqlite3/package.json');
  if (manifest.version !== expectedVersion) {
    const error = new Error('verified runtime version mismatch');
    error.code = 'PIN_VERSION_MISMATCH';
    throw error;
  }
  const Database = adapterRequire('better-sqlite3');
  database = new Database(':memory:');
  database.exec('CREATE TABLE compatibility_probe (value INTEGER NOT NULL)');
  database.prepare('INSERT INTO compatibility_probe(value) VALUES (?)').run(1);
  const value = database.prepare('SELECT value FROM compatibility_probe').get().value;
  database.close();
  database = undefined;
  if (value !== 1) {
    const error = new Error('SQLite write/read mismatch');
    error.code = 'SQLITE_OPERATION_FAILED';
    throw error;
  }
  process.stdout.write(JSON.stringify({ ok: true, version: manifest.version, value }));
} catch (error) {
  try { database?.close(); } catch {}
  const code = typeof error?.code === 'string' ? error.code :
    typeof error?.name === 'string' ? error.name : 'SQLITE_RUNTIME_INCOMPATIBLE';
  process.stdout.write(JSON.stringify({ ok: false, code }));
  process.exitCode = 1;
}`

// verifyStagedSQLiteRuntime exercises only exact, sealed Marketplace runtime
// edges. Loading the native package and performing an in-memory query checks
// the actual staged binary and its ABI without starting the staged host.
func verifyStagedSQLiteRuntime(ctx context.Context, runner BootstrapRunner, nodePath, stageRoot, kbHome string, request BootstrapRequest) error {
	if runner == nil {
		runner = toolchain.Run
	}
	for _, adapter := range request.Adapters {
		version, hasSQLite, err := verifiedSQLitePin(stageRoot, kbHome, adapter)
		if err != nil {
			code := "SQLITE_PIN_INVALID"
			var pinError *sqlitePinVerificationError
			if errors.As(err, &pinError) {
				code = pinError.code
			}
			return stagedSQLiteRuntimeDiagnostic(adapter.Package, version, code)
		}
		if !hasSQLite {
			continue
		}
		adapterRoot := filepath.Join(stageRoot, "node_modules", filepath.FromSlash(adapter.Package))
		result, runErr := runner(ctx, toolchain.Invocation{
			Tool: "SQLite runtime compatibility", Executable: nodePath,
			Args: []string{"-e", stagedSQLiteProbe, adapterRoot, version},
			Dir:  stageRoot, Operation: toolchain.OperationPackageManager,
			Env: sqliteProbeEnvironment(nodePath), SafeCaptureOutput: true,
			MaxCapturedOutputBytes: 4 * 1024,
		})
		var probe stagedSQLiteProbeResult
		decodeErr := json.Unmarshal([]byte(result.Stdout), &probe)
		if runErr != nil || result.ExitCode != 0 || decodeErr != nil || !probe.OK || probe.Version != version || probe.Value != 1 {
			code := probe.Code
			if code == "" {
				code = "SQLITE_RUNTIME_INCOMPATIBLE"
			}
			if !safeSQLiteDiagnosticCode(code) {
				code = "SQLITE_RUNTIME_INCOMPATIBLE"
			}
			return stagedSQLiteRuntimeDiagnostic(adapter.Package, version, code)
		}
	}
	return nil
}

type sqlitePinVerificationError struct {
	code string
}

func (failure *sqlitePinVerificationError) Error() string { return failure.code }

func pinVerificationFailure(code string, _ error) error {
	return &sqlitePinVerificationError{code: code}
}

type archivedAdapterManifest struct {
	Name                 string            `json:"name"`
	Version              string            `json:"version"`
	Dependencies         map[string]string `json:"dependencies"`
	OptionalDependencies map[string]string `json:"optionalDependencies"`
}

// verifiedSQLitePin derives the driver range from the adapter package.json in
// its content-addressed archive, then resolves it through the frozen staged
// pnpm lock. Both archive digests are validated before using its manifest.
func verifiedSQLitePin(stageRoot, kbHome string, adapter BootstrapAdapterPin) (string, bool, error) {
	if adapter.Package == "" || adapter.Version == "" || !validSHA256(adapter.SHA256) || adapter.Integrity == "" {
		return "", false, pinVerificationFailure("SQLITE_PIN_INVALID", fmt.Errorf("adapter archive identity is incomplete"))
	}
	if strings.TrimSpace(kbHome) == "" {
		return "", false, pinVerificationFailure("SQLITE_ARCHIVE_UNAVAILABLE", fmt.Errorf("Marketplace artifact cache root is unavailable"))
	}
	archivePath := filepath.Join(kbHome, "store", "artifacts", "sha256", adapter.SHA256+".tgz")
	archiveBytes, err := os.ReadFile(archivePath)
	if err != nil {
		return "", false, pinVerificationFailure("SQLITE_ARCHIVE_UNAVAILABLE", err)
	}
	digest := sha256.Sum256(archiveBytes)
	if hex.EncodeToString(digest[:]) != adapter.SHA256 || !matchesSRI(archiveBytes, adapter.Integrity) {
		return "", false, pinVerificationFailure("SQLITE_ARCHIVE_INVALID", fmt.Errorf("adapter archive does not match its sealed digest and integrity"))
	}
	reader, err := gzip.NewReader(bytes.NewReader(archiveBytes))
	if err != nil {
		return "", false, pinVerificationFailure("SQLITE_ARCHIVE_INVALID", err)
	}
	defer reader.Close()
	tarReader := tar.NewReader(reader)
	var manifest archivedAdapterManifest
	found := false
	for {
		header, nextErr := tarReader.Next()
		if nextErr != nil {
			if nextErr == io.EOF {
				break
			}
			return "", false, pinVerificationFailure("SQLITE_ARCHIVE_INVALID", nextErr)
		}
		if header.Name != "package/package.json" || header.Typeflag != tar.TypeReg {
			continue
		}
		if header.Size < 0 || header.Size > 1024*1024 {
			return "", false, pinVerificationFailure("SQLITE_ARCHIVE_INVALID", fmt.Errorf("adapter manifest is too large"))
		}
		if err := json.NewDecoder(io.LimitReader(tarReader, 1024*1024)).Decode(&manifest); err != nil {
			return "", false, pinVerificationFailure("SQLITE_ARCHIVE_INVALID", err)
		}
		found = true
		break
	}
	if !found || manifest.Name != adapter.Package || manifest.Version != adapter.Version {
		return "", false, pinVerificationFailure("SQLITE_ARCHIVE_INVALID", fmt.Errorf("verified adapter archive manifest identity mismatch"))
	}
	dependencyRange, dependencyFound := manifest.Dependencies["better-sqlite3"]
	if optionalVersion, optionalFound := manifest.OptionalDependencies["better-sqlite3"]; optionalFound {
		if dependencyFound && dependencyRange != optionalVersion {
			return "", false, pinVerificationFailure("SQLITE_PIN_INVALID", fmt.Errorf("verified adapter archive has conflicting SQLite dependency pins"))
		}
		dependencyRange, dependencyFound = optionalVersion, true
	}
	if !dependencyFound {
		return "", false, nil
	}
	lockBytes, err := os.ReadFile(filepath.Join(stageRoot, "pnpm-lock.yaml"))
	if err != nil {
		return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("read frozen staged pnpm lock: %w", err))
	}
	var lock struct {
		Importers map[string]struct {
			Dependencies map[string]struct {
				Version string `yaml:"version"`
			} `yaml:"dependencies"`
			DevDependencies map[string]struct {
				Version string `yaml:"version"`
			} `yaml:"devDependencies"`
			OptionalDependencies map[string]struct {
				Version string `yaml:"version"`
			} `yaml:"optionalDependencies"`
		} `yaml:"importers"`
		Packages map[string]struct {
			Resolution struct {
				Integrity string `yaml:"integrity"`
			} `yaml:"resolution"`
		} `yaml:"packages"`
		Snapshots map[string]struct {
			Dependencies         map[string]string `yaml:"dependencies"`
			OptionalDependencies map[string]string `yaml:"optionalDependencies"`
		} `yaml:"snapshots"`
	}
	if err := yaml.Unmarshal(lockBytes, &lock); err != nil {
		return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("parse frozen staged pnpm lock: %w", err))
	}
	importer, ok := lock.Importers["."]
	if !ok {
		return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("frozen pnpm lock has no workspace root importer"))
	}
	adapterReference := ""
	for _, section := range []map[string]struct {
		Version string `yaml:"version"`
	}{
		importer.Dependencies, importer.DevDependencies, importer.OptionalDependencies,
	} {
		if dependency, exists := section[adapter.Package]; exists {
			if adapterReference != "" && adapterReference != dependency.Version {
				return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("frozen pnpm lock has conflicting adapter references"))
			}
			adapterReference = dependency.Version
		}
	}
	if adapterReference == "" {
		return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("frozen pnpm lock has no root importer entry for adapter"))
	}
	adapterSnapshotKey := adapter.Package + "@" + adapterReference
	adapterSnapshot, ok := lock.Snapshots[adapterSnapshotKey]
	if !ok {
		return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("frozen pnpm lock has no exact adapter snapshot"))
	}
	resolved, exists := adapterSnapshot.Dependencies["better-sqlite3"]
	if optionalVersion, optionalExists := adapterSnapshot.OptionalDependencies["better-sqlite3"]; optionalExists {
		if exists && resolved != optionalVersion {
			return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("frozen pnpm lock has conflicting required and optional SQLite resolutions"))
		}
		resolved, exists = optionalVersion, true
	}
	if !exists || resolved == "" {
		return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("frozen pnpm lock has no better-sqlite3 edge for adapter"))
	}
	resolvedVersion := resolved
	if index := strings.IndexByte(resolvedVersion, '('); index >= 0 {
		resolvedVersion = resolvedVersion[:index]
	}
	if _, err := semrange.ParseVersion(resolvedVersion); err != nil {
		return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("frozen pnpm lock has no exact better-sqlite3 version"))
	}
	rangeSpec, err := semrange.ParseRange(dependencyRange)
	if err != nil {
		return "", false, pinVerificationFailure("SQLITE_PIN_INVALID", fmt.Errorf("verified adapter archive has invalid SQLite dependency range"))
	}
	version, err := semrange.ParseVersion(resolvedVersion)
	if err != nil || !rangeSpec.Satisfies(version) {
		return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("frozen better-sqlite3 version does not satisfy verified adapter archive range"))
	}
	lockedPackageFound := false
	for key, item := range lock.Packages {
		if (key == "better-sqlite3@"+resolvedVersion || strings.HasPrefix(key, "better-sqlite3@"+resolvedVersion+"(")) && item.Resolution.Integrity != "" {
			lockedPackageFound = true
			break
		}
	}
	if !lockedPackageFound {
		return "", false, pinVerificationFailure("SQLITE_LOCK_INVALID", fmt.Errorf("frozen pnpm lock has no integrity for the exact better-sqlite3 package"))
	}
	return resolvedVersion, true, nil
}

func matchesSRI(data []byte, integrity string) bool {
	strengths := map[string]int{"sha1": 1, "sha256": 2, "sha384": 3, "sha512": 4}
	type candidate struct{ algorithm, encoded string }
	candidates := make([]candidate, 0)
	strongest := 0
	for _, token := range strings.Fields(integrity) {
		algorithm, encoded, ok := strings.Cut(token, "-")
		strength, supported := strengths[algorithm]
		if !ok || !supported {
			continue
		}
		if strength > strongest {
			strongest = strength
			candidates = candidates[:0]
		}
		if strength == strongest {
			candidates = append(candidates, candidate{algorithm: algorithm, encoded: encoded})
		}
	}
	if strongest == 0 {
		return false
	}
	for _, candidate := range candidates {
		var digest hash.Hash
		switch candidate.algorithm {
		case "sha1":
			digest = sha1.New()
		case "sha256":
			digest = sha256.New()
		case "sha384":
			digest = crypto.SHA384.New()
		case "sha512":
			digest = sha512.New()
		}
		expected, err := base64.StdEncoding.DecodeString(candidate.encoded)
		if err != nil {
			continue
		}
		_, _ = digest.Write(data)
		if bytes.Equal(digest.Sum(nil), expected) {
			return true
		}
	}
	return false
}

func stagedSQLiteRuntimeDiagnostic(adapterPackage, version, code string) error {
	packageName := adapterPackage
	if packageName == "" {
		packageName = "the staged SQLite adapter"
	}
	switch code {
	case "SQLITE_ARCHIVE_UNAVAILABLE", "SQLITE_ARCHIVE_INVALID":
		cause := fmt.Errorf("the sealed adapter archive could not be verified")
		failure := contracts.MarketplaceInstallDiagnostic(packageName, "staged Marketplace archive", cause)
		failure.Message = fmt.Sprintf("The staged Marketplace adapter %s has no verifiable sealed archive, so its SQLite runtime compatibility cannot be checked.", packageName)
		failure.Hint = "Restore the exact adapter archive whose digest and integrity match the release pin, then retry the install or rollback."
		return failure
	case "SQLITE_LOCK_INVALID":
		cause := fmt.Errorf("the frozen pnpm lock could not establish the adapter's exact better-sqlite3 version")
		failure := contracts.MarketplaceInstallDiagnostic(packageName, "frozen pnpm lock", cause)
		failure.Message = fmt.Sprintf("The exact SQLite driver version required by staged Marketplace adapter %s could not be verified from the frozen package lock.", packageName)
		failure.Hint = "Restore a matching frozen pnpm lock and Marketplace archive, then retry the install or rollback."
		return failure
	case "SQLITE_PIN_INVALID":
		cause := fmt.Errorf("the verified adapter archive does not declare a usable exact SQLite dependency")
		failure := contracts.MarketplaceInstallDiagnostic(packageName, "verified Marketplace adapter archive", cause)
		failure.Message = fmt.Sprintf("Staged Marketplace adapter %s does not provide a valid SQLite dependency pin.", packageName)
		failure.Hint = "Select an adapter release with a valid SQLite dependency range, then retry the install or rollback."
		return failure
	}
	versionLabel := version
	if versionLabel == "" {
		versionLabel = "the pinned version"
	}
	cause := fmt.Errorf("the native compatibility probe failed (%s)", code)
	failure := contracts.MarketplaceInstallDiagnostic(packageName+" using better-sqlite3@"+versionLabel, "staged SQLite runtime", cause)
	failure.Message = fmt.Sprintf("The staged SQLite adapter %s could not load better-sqlite3@%s.", packageName, versionLabel)
	failure.Hint = fmt.Sprintf("Use a Node.js, OS, and libc runtime supported by better-sqlite3@%s, or select a compatible adapter, then retry the install or rollback.", versionLabel)
	return failure
}

func safeSQLiteDiagnosticCode(code string) bool {
	if code == "" || len(code) > 64 {
		return false
	}
	for _, char := range code {
		if !(char >= 'A' && char <= 'Z' || char >= 'a' && char <= 'z' || char >= '0' && char <= '9' || char == '_' || char == '-') {
			return false
		}
	}
	return !strings.Contains(code, "..")
}

func sqliteProbeEnvironment(nodePath string) []string {
	env := []string{"PATH=" + filepath.Dir(nodePath)}
	for _, key := range []string{"HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "SystemRoot", "WINDIR"} {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	return env
}
