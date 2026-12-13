package marketplace

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/contracts"
)

type stagedSQLiteProbeResult struct {
	OK      bool   `json:"ok"`
	Version string `json:"version"`
	Value   int    `json:"value"`
	Code    string `json:"code"`
}

const stagedSQLiteProbe = `const { createRequire } = require('node:module');
const path = require('node:path');
const adapterRoot = process.argv[1];
const expectedVersion = process.argv[2];
let database;
try {
  const adapterRequire = createRequire(path.join(adapterRoot, 'package.json'));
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
func verifyStagedSQLiteRuntime(ctx context.Context, runner BootstrapRunner, nodePath, stageRoot string, request BootstrapRequest) error {
	if runner == nil {
		runner = toolchain.Run
	}
	for _, adapter := range request.Adapters {
		for _, dependency := range adapter.RuntimeDependencies {
			if dependency.Package != "better-sqlite3" {
				continue
			}
			if adapter.Package == "" || dependency.Version == "" {
				return stagedSQLiteRuntimeDiagnostic(adapter.Package, dependency.Version, "PIN_INCOMPLETE")
			}
			adapterRoot := filepath.Join(stageRoot, "node_modules", filepath.FromSlash(adapter.Package))
			result, runErr := runner(ctx, toolchain.Invocation{
				Tool: "SQLite runtime compatibility", Executable: nodePath,
				Args: []string{"-e", stagedSQLiteProbe, adapterRoot, dependency.Version},
				Dir:  stageRoot, Operation: toolchain.OperationPackageManager,
				Env: sqliteProbeEnvironment(nodePath), SafeCaptureOutput: true,
				MaxCapturedOutputBytes: 4 * 1024,
			})
			var probe stagedSQLiteProbeResult
			decodeErr := json.Unmarshal([]byte(result.Stdout), &probe)
			if runErr != nil || result.ExitCode != 0 || decodeErr != nil || !probe.OK || probe.Version != dependency.Version || probe.Value != 1 {
				code := probe.Code
				if code == "" {
					code = "SQLITE_RUNTIME_INCOMPATIBLE"
				}
				if !safeSQLiteDiagnosticCode(code) {
					code = "SQLITE_RUNTIME_INCOMPATIBLE"
				}
				return stagedSQLiteRuntimeDiagnostic(adapter.Package, dependency.Version, code)
			}
		}
	}
	return nil
}

func stagedSQLiteRuntimeDiagnostic(adapterPackage, version, code string) error {
	packageName := adapterPackage
	if packageName == "" {
		packageName = "the staged SQLite adapter"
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
