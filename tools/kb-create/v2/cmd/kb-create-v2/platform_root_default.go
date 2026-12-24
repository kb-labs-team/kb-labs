package v2cli

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/gateway"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/shim"
	"github.com/kb-labs/create/v2/versionroot"
)

const platformRootEnv = "KB_PLATFORM_ROOT"

// resolvePlatformRoot selects the platform root using strict precedence:
//  1. Explicit --platform-root value (returned verbatim when non-empty after TrimSpace,
//     preserving POSIX path characters such as trailing spaces or newlines).
//  2. KB_PLATFORM_ROOT environment variable (returned verbatim when non-empty after TrimSpace).
//  3. Registered installations in gateway-roots.json:
//     - Missing or empty index falls through to step 4.
//     - Corrupt or unreadable index propagates KB_INSTALL_GATEWAY_INDEX_UNAVAILABLE (S-025.10).
//     - Exactly one canonical root returns that root.
//     - Two or more canonical roots fail closed with KB_INSTALL_INPUT_REQUIRED listing each root.
//  4. Validated installation owning the adjacent managed kb shim, when executable is known.
//  5. defaultPlatformRoot() (~/kb-platform).
func resolvePlatformRoot(explicit, executable string) (string, *diag.Diag) {
	if strings.TrimSpace(explicit) != "" {
		return explicit, nil
	}
	if env := os.Getenv(platformRootEnv); strings.TrimSpace(env) != "" {
		return env, nil
	}
	roots, err := (gateway.Registry{}).Read()
	if err != nil {
		return "", asDiag(err)
	}
	canonical := canonicalRegisteredRoots(roots)
	switch len(canonical) {
	case 1:
		return canonical[0], nil
	case 0:
		if executable != "" {
			if owner, ok := shim.Owner(executable); ok {
				return owner, nil
			}
		}
		return defaultPlatformRoot(), nil
	default:
		return "", multiplePlatformRootsDiagnostic(canonical)
	}
}

func canonicalRegisteredRoots(roots []gateway.Root) []string {
	seen := make(map[string]struct{}, len(roots))
	result := make([]string, 0, len(roots))
	for _, entry := range roots {
		candidate := filepath.Clean(entry.PlatformRoot)
		if layout, err := versionroot.ForPlatformPath(candidate); err == nil {
			candidate = filepath.Clean(layout.InstallRoot())
		}
		if _, exists := seen[candidate]; exists {
			continue
		}
		seen[candidate] = struct{}{}
		result = append(result, candidate)
	}
	sort.Strings(result)
	return result
}

func multiplePlatformRootsDiagnostic(roots []string) *diag.Diag {
	var list strings.Builder
	for _, root := range roots {
		list.WriteString("\n  - ")
		list.WriteString(root)
	}
	message := fmt.Sprintf("Multiple KB Labs installations are registered (%d):%s", len(roots), list.String())
	hint := fmt.Sprintf("Pass --platform-root <path> or set %s to select one installation.", platformRootEnv)
	failure := contracts.NewDiag(contracts.CodeInputRequired, message, hint, nil)
	failure.Meta = map[string]any{"platformRoots": roots}
	return failure
}

// resolveBootstrapAdminEmail returns the recorded bootstrap administrator email
// for the active installation at platformRoot, if one is unambiguously recorded.
func resolveBootstrapAdminEmail(platformRoot string) string {
	if strings.TrimSpace(platformRoot) == "" {
		return ""
	}
	layout, err := versionroot.ForPlatformPath(platformRoot)
	if err != nil {
		return ""
	}
	active, err := receipt.Read(layout.PlatformRoot())
	if err != nil {
		return ""
	}
	email, ok := configuredFirstAdmin(active.Plan.Request)
	if !ok {
		return ""
	}
	return strings.TrimSpace(email)
}
