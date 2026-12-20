// Package fixtures generates disposable, contract-derived test fixtures for
// kb-journey suites.
//
// Zero KB Labs version strings or platform layout paths are hardcoded in this
// package: callers load live contracts from the repository root via
// LoadContracts and materialize fresh fixtures inside temporary directories.
package fixtures

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

const (
	platformLayoutContractRel = "tools/kb-create/v2/contracts/platform-layout.json"
	cliBinPackageRel          = "cli/bin/package.json"
	corePlatformPackageRel    = "core/platform/package.json"

	pluginManifestSchema    = "kb.plugin/3"
	projectRegistryFileName = "projects.json"
	projectRegistryVer      = 1
	projectIDPrefix         = "prj_"
	projectIDHexLen         = 16
)

var (
	projectNameRe    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	registrationIDRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

	// volatileFields lists runtime-only keys stripped by StripVolatileFields so
	// structural comparisons stay strict on contract and behavioral fields.
	volatileFields = map[string]struct{}{
		"installedAt":   {},
		"createdAt":     {},
		"updatedAt":     {},
		"startedAt":     {},
		"endedAt":       {},
		"pid":           {},
		"correlationId": {},
		"requestId":     {},
		"durationMs":    {},
	}
)

// Layout captures the directory and path fields declared by
// tools/kb-create/v2/contracts/platform-layout.json.
type Layout struct {
	Schema                       string
	CurrentLink                  string
	VersionRootsPath             string
	SharedStateDir               string
	KBHomeDir                    string
	InstallerStateDir            string
	HostStateDir                 string
	HostResidueLog               string
	HostStructuredLog            string
	OwnershipRecord              string
	OwnershipRecordStagingPrefix string
	GeneratedRuntimeConfig       string
	OwnedEntries                 []string
	RuntimeStatePaths            []string
	SharedRuntimePaths           []contracts.SharedRuntimePath
	VersionStatePaths            []contracts.VersionStatePath
	PlatformDataRoot             contracts.PlatformDataRoot
	InstallerRecords             InstallerRecords
}

// InstallerRecords captures installer-owned record paths and retention policy.
type InstallerRecords struct {
	OperationLogs     string
	FailureDossiers   string
	Snapshots         string
	SnapshotRetention int
}

// Contracts holds live repository version and layout metadata loaded from disk.
type Contracts struct {
	RepoRoot            string
	PlatformVersion     string
	CorePlatformVersion string
	Layout              Layout
}

type rawPlatformLayout struct {
	Schema                       string                        `json:"schema"`
	CurrentLink                  string                        `json:"currentLink"`
	VersionRoots                 struct{ Path string }         `json:"versionRoots"`
	SharedStateDirectory         string                        `json:"sharedStateDirectory"`
	KBHomeDirectory              string                        `json:"kbHomeDirectory"`
	InstallerStateDirectory      string                        `json:"installerStateDirectory"`
	HostStateDirectory           string                        `json:"hostStateDirectory"`
	HostLogFiles                 rawHostLogFiles               `json:"hostLogFiles"`
	PlatformDataRoot             contracts.PlatformDataRoot    `json:"platformDataRoot"`
	OwnershipRecord              string                        `json:"ownershipRecord"`
	OwnershipRecordStagingPrefix string                        `json:"ownershipRecordStagingPrefix"`
	OwnedEntries                 []string                      `json:"ownedEntries"`
	GeneratedRuntimeConfig       string                        `json:"generatedRuntimeConfig"`
	SharedRuntimePaths           []contracts.SharedRuntimePath `json:"sharedRuntimePaths"`
	VersionStatePaths            []contracts.VersionStatePath  `json:"versionStatePaths"`
	RuntimeStatePaths            []string                      `json:"runtimeStatePaths"`
	InstallerRecords             rawInstallerRecords           `json:"installerRecords"`
}

type rawHostLogFiles struct {
	Residue    string `json:"residue"`
	Structured string `json:"structured"`
}

type rawInstallerRecords struct {
	OperationLogs     string `json:"operationLogs"`
	FailureDossiers   string `json:"failureDossiers"`
	Snapshots         string `json:"snapshots"`
	SnapshotRetention int    `json:"snapshotRetention"`
}

type rawPackageJSON struct {
	Version string `json:"version"`
}

// LoadContracts dynamically reads the platform layout contract and package
// versions from repoRoot. core/platform/package.json is loaded when present.
func LoadContracts(repoRoot string) (*Contracts, error) {
	if strings.TrimSpace(repoRoot) == "" {
		return nil, errors.New("repoRoot is required")
	}
	absRoot, err := filepath.Abs(repoRoot)
	if err != nil {
		return nil, fmt.Errorf("resolve repoRoot: %w", err)
	}

	layoutPath := filepath.Join(absRoot, filepath.FromSlash(platformLayoutContractRel))
	layoutBytes, err := os.ReadFile(layoutPath)
	if err != nil {
		return nil, fmt.Errorf("read platform layout contract %s: %w", layoutPath, err)
	}
	var rawLayout rawPlatformLayout
	if err := json.Unmarshal(layoutBytes, &rawLayout); err != nil {
		return nil, fmt.Errorf("decode platform layout contract %s: %w", layoutPath, err)
	}
	if rawLayout.CurrentLink == "" || rawLayout.VersionRoots.Path == "" ||
		rawLayout.SharedStateDirectory == "" || rawLayout.KBHomeDirectory == "" {
		return nil, fmt.Errorf("platform layout contract %s is missing required paths", layoutPath)
	}

	cliVersion, err := readPackageVersion(filepath.Join(absRoot, filepath.FromSlash(cliBinPackageRel)))
	if err != nil {
		return nil, fmt.Errorf("read cli/bin version: %w", err)
	}

	var coreVersion string
	corePkgPath := filepath.Join(absRoot, filepath.FromSlash(corePlatformPackageRel))
	if _, statErr := os.Stat(corePkgPath); statErr == nil {
		coreVersion, err = readPackageVersion(corePkgPath)
		if err != nil {
			return nil, fmt.Errorf("read core/platform version: %w", err)
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return nil, fmt.Errorf("stat %s: %w", corePkgPath, statErr)
	}

	return &Contracts{
		RepoRoot:            absRoot,
		PlatformVersion:     cliVersion,
		CorePlatformVersion: coreVersion,
		Layout: Layout{
			Schema:                       rawLayout.Schema,
			CurrentLink:                  rawLayout.CurrentLink,
			VersionRootsPath:             rawLayout.VersionRoots.Path,
			SharedStateDir:               rawLayout.SharedStateDirectory,
			KBHomeDir:                    rawLayout.KBHomeDirectory,
			InstallerStateDir:            rawLayout.InstallerStateDirectory,
			HostStateDir:                 rawLayout.HostStateDirectory,
			HostResidueLog:               rawLayout.HostLogFiles.Residue,
			HostStructuredLog:            rawLayout.HostLogFiles.Structured,
			OwnershipRecord:              rawLayout.OwnershipRecord,
			OwnershipRecordStagingPrefix: rawLayout.OwnershipRecordStagingPrefix,
			GeneratedRuntimeConfig:       rawLayout.GeneratedRuntimeConfig,
			OwnedEntries:                 append([]string(nil), rawLayout.OwnedEntries...),
			RuntimeStatePaths:            append([]string(nil), rawLayout.RuntimeStatePaths...),
			SharedRuntimePaths:           append([]contracts.SharedRuntimePath(nil), rawLayout.SharedRuntimePaths...),
			VersionStatePaths:            append([]contracts.VersionStatePath(nil), rawLayout.VersionStatePaths...),
			PlatformDataRoot:             rawLayout.PlatformDataRoot,
			InstallerRecords: InstallerRecords{
				OperationLogs:     rawLayout.InstallerRecords.OperationLogs,
				FailureDossiers:   rawLayout.InstallerRecords.FailureDossiers,
				Snapshots:         rawLayout.InstallerRecords.Snapshots,
				SnapshotRetention: rawLayout.InstallerRecords.SnapshotRetention,
			},
		},
	}, nil
}

func readPackageVersion(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	var pkg rawPackageJSON
	if err := json.Unmarshal(data, &pkg); err != nil {
		return "", fmt.Errorf("decode %s: %w", path, err)
	}
	if strings.TrimSpace(pkg.Version) == "" {
		return "", fmt.Errorf("%s has empty version", path)
	}
	return pkg.Version, nil
}

// WriteForeignRepo creates a minimal plain TypeScript/JavaScript project in dir
// containing only package.json and src/index.ts (no .kb/ and no devkit.yaml).
func WriteForeignRepo(dir string) error {
	if strings.TrimSpace(dir) == "" {
		return errors.New("foreign repo dir is required")
	}
	srcDir := filepath.Join(dir, "src")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		return fmt.Errorf("create foreign repo src dir: %w", err)
	}

	name := strings.ToLower(strings.TrimSpace(filepath.Base(dir)))
	if name == "" || name == "." || name == string(filepath.Separator) {
		name = "foreign-repo"
	}

	pkg := map[string]any{
		"name":    name,
		"version": "0.0.0",
		"private": true,
		"type":    "module",
		"main":    "./src/index.ts",
		"scripts": map[string]string{
			"start": "node ./src/index.ts",
		},
	}
	if err := writeJSONFile(filepath.Join(dir, "package.json"), pkg, 0o644); err != nil {
		return fmt.Errorf("write foreign repo package.json: %w", err)
	}
	indexContent := "export function greet(name: string): string {\n  return `hello ${name}`;\n}\n"
	if err := os.WriteFile(filepath.Join(srcDir, "index.ts"), []byte(indexContent), 0o644); err != nil {
		return fmt.Errorf("write foreign repo src/index.ts: %w", err)
	}
	return nil
}

// CronJobSpec describes the job executed by a CronSpec, matching CronDecl in
// core/plugin-contracts/src/manifest.ts.
type CronJobSpec struct {
	Type    string `json:"type"`
	Payload any    `json:"payload,omitempty"`
}

// CronSpec describes a single kb.plugin/3 cron schedule declaration.
type CronSpec struct {
	ID       string      `json:"id"`
	Schedule string      `json:"schedule"`
	Job      CronJobSpec `json:"job"`
	Describe string      `json:"describe,omitempty"`
	Enabled  *bool       `json:"enabled,omitempty"`
	Timezone string      `json:"timezone,omitempty"`
}

type pluginManifestV3 struct {
	Schema  string          `json:"schema"`
	ID      string          `json:"id"`
	Version string          `json:"version"`
	Cron    *pluginCronSpec `json:"cron,omitempty"`
}

type pluginCronSpec struct {
	Schedules []CronSpec `json:"schedules"`
}

// WritePluginFixture writes a valid kb.plugin/3 plugin fixture (package.json
// and manifest.json) into dir with optional cron schedule declarations.
func WritePluginFixture(dir, name, version string, crons []CronSpec) error {
	if strings.TrimSpace(dir) == "" {
		return errors.New("plugin fixture dir is required")
	}
	if strings.TrimSpace(name) == "" {
		return errors.New("plugin fixture name is required")
	}
	if strings.TrimSpace(version) == "" {
		return errors.New("plugin fixture version is required")
	}
	for i, c := range crons {
		if strings.TrimSpace(c.ID) == "" {
			return fmt.Errorf("cron[%d].id is required", i)
		}
		if strings.TrimSpace(c.Schedule) == "" {
			return fmt.Errorf("cron[%d].schedule is required", i)
		}
		if strings.TrimSpace(c.Job.Type) == "" {
			return fmt.Errorf("cron[%d].job.type is required", i)
		}
	}

	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create plugin fixture dir: %w", err)
	}

	pkg := map[string]any{
		"name":    name,
		"version": version,
		"private": true,
		"type":    "module",
		"kb": map[string]string{
			"manifest": "./manifest.json",
		},
	}
	if err := writeJSONFile(filepath.Join(dir, "package.json"), pkg, 0o644); err != nil {
		return fmt.Errorf("write plugin package.json: %w", err)
	}

	manifest := pluginManifestV3{
		Schema:  pluginManifestSchema,
		ID:      name,
		Version: version,
	}
	if len(crons) > 0 {
		schedules := make([]CronSpec, len(crons))
		copy(schedules, crons)
		manifest.Cron = &pluginCronSpec{Schedules: schedules}
	}
	if err := writeJSONFile(filepath.Join(dir, "manifest.json"), manifest, 0o644); err != nil {
		return fmt.Errorf("write plugin manifest.json: %w", err)
	}
	return nil
}

// ProjectEntry describes one row written to canonical <KB_HOME>/projects.json.
// Defaults are derived to satisfy core/project-registry/src/registry.ts.
type ProjectEntry struct {
	ID             string
	Path           string
	Name           string
	Status         string
	AddedAt        string
	LastUsedAt     *string
	RegistrationID string
}

type projectRegistryRecord struct {
	ID             string  `json:"id"`
	Path           string  `json:"path"`
	Name           string  `json:"name"`
	Status         string  `json:"status"`
	AddedAt        string  `json:"addedAt"`
	LastUsedAt     *string `json:"lastUsedAt"`
	RegistrationID string  `json:"registrationId,omitempty"`
}

type projectRegistryFile struct {
	SchemaVersion int                     `json:"schemaVersion"`
	Projects      []projectRegistryRecord `json:"projects"`
}

// DeriveProjectID mirrors deriveProjectId in
// core/project-registry/src/project-id.ts ("prj_" + first 16 hex chars of the
// SHA-256 of the normalized canonical absolute path).
func DeriveProjectID(canonicalPath string) (string, error) {
	if !filepath.IsAbs(canonicalPath) {
		return "", fmt.Errorf("project path must be absolute: %q", canonicalPath)
	}
	normalized := normalizeProjectPathForHash(canonicalPath)
	sum := sha256.Sum256([]byte(normalized))
	return projectIDPrefix + hex.EncodeToString(sum[:])[:projectIDHexLen], nil
}

func normalizeProjectPathForHash(canonicalPath string) string {
	value := canonicalPath
	vol := filepath.VolumeName(value)
	rootLen := len(vol) + 1
	for len(value) > rootLen && (strings.HasSuffix(value, "/") || strings.HasSuffix(value, `\`)) {
		value = value[:len(value)-1]
	}
	if runtime.GOOS == "windows" {
		value = strings.ToLower(value)
	}
	return value
}

// WriteProjectsRegistry writes a canonical projects.json matching
// core/project-registry/src/registry.ts (schemaVersion 1) into kbHome.
func WriteProjectsRegistry(kbHome string, projects []ProjectEntry) error {
	if strings.TrimSpace(kbHome) == "" {
		return errors.New("kbHome is required")
	}
	if err := os.MkdirAll(kbHome, 0o700); err != nil {
		return fmt.Errorf("create kbHome dir: %w", err)
	}

	now := time.Now().UTC().Format(time.RFC3339)
	records := make([]projectRegistryRecord, 0, len(projects))
	seenIDs := make(map[string]struct{}, len(projects))
	seenNames := make(map[string]struct{}, len(projects))

	for i, entry := range projects {
		if strings.TrimSpace(entry.Path) == "" {
			return fmt.Errorf("projects[%d].path is required", i)
		}
		absPath, err := filepath.Abs(entry.Path)
		if err != nil {
			return fmt.Errorf("projects[%d].path resolve: %w", i, err)
		}
		canonPath := filepath.Clean(absPath)
		if resolved, evalErr := filepath.EvalSymlinks(canonPath); evalErr == nil {
			canonPath = resolved
		}

		id := entry.ID
		if id == "" {
			id, err = DeriveProjectID(canonPath)
			if err != nil {
				return fmt.Errorf("projects[%d].id derive: %w", i, err)
			}
		}
		expectedID, err := DeriveProjectID(canonPath)
		if err != nil {
			return fmt.Errorf("projects[%d].id verify: %w", i, err)
		}
		if id != expectedID {
			return fmt.Errorf("projects[%d].id %q does not match path %q (expected %q)", i, id, canonPath, expectedID)
		}

		name := entry.Name
		if name == "" {
			name = filepath.Base(canonPath)
		}
		if !projectNameRe.MatchString(name) {
			return fmt.Errorf("projects[%d].name %q does not match registry name pattern", i, name)
		}

		status := entry.Status
		if status == "" {
			status = "active"
		}
		if status != "active" && status != "disabled" {
			return fmt.Errorf("projects[%d].status %q must be \"active\" or \"disabled\"", i, status)
		}

		addedAt := entry.AddedAt
		if addedAt == "" {
			addedAt = now
		}
		if _, err := time.Parse(time.RFC3339, addedAt); err != nil {
			if _, err2 := time.Parse(time.RFC3339Nano, addedAt); err2 != nil {
				return fmt.Errorf("projects[%d].addedAt %q is not an RFC3339 timestamp", i, addedAt)
			}
		}

		var lastUsedAt *string
		if entry.LastUsedAt != nil {
			v := *entry.LastUsedAt
			if _, err := time.Parse(time.RFC3339, v); err != nil {
				if _, err2 := time.Parse(time.RFC3339Nano, v); err2 != nil {
					return fmt.Errorf("projects[%d].lastUsedAt %q is not an RFC3339 timestamp", i, v)
				}
			}
			lastUsedAt = &v
		}

		if entry.RegistrationID != "" && !registrationIDRe.MatchString(entry.RegistrationID) {
			return fmt.Errorf("projects[%d].registrationId %q is not a lowercase UUID", i, entry.RegistrationID)
		}

		if _, dup := seenIDs[id]; dup {
			return fmt.Errorf("duplicate project id %q", id)
		}
		if _, dup := seenNames[name]; dup {
			return fmt.Errorf("duplicate project name %q", name)
		}
		seenIDs[id] = struct{}{}
		seenNames[name] = struct{}{}

		records = append(records, projectRegistryRecord{
			ID:             id,
			Path:           canonPath,
			Name:           name,
			Status:         status,
			AddedAt:        addedAt,
			LastUsedAt:     lastUsedAt,
			RegistrationID: entry.RegistrationID,
		})
	}

	doc := projectRegistryFile{
		SchemaVersion: projectRegistryVer,
		Projects:      records,
	}
	target := filepath.Join(kbHome, projectRegistryFileName)
	return writeJSONAtomic(target, doc, 0o600)
}

// ReleaseIndexOpts customizes a sealed release-index fixture generated from
// live Contracts. Zero values select contract-derived defaults.
type ReleaseIndexOpts struct {
	Filename   string
	Channel    contracts.Channel
	PlatformID string
	Package    string
	Tarball    string
	HealthURL  string
	SDKRange   string
	Profile    string
	Host       *contracts.HostSpec
	Adapters   []catalog.Adapter
}

// WriteReleaseIndexFixture derives a sealed kb.create.release-index/v2 JSON
// fixture directly from c.PlatformVersion using catalog.Seal and writes it into
// dir, returning the full path to the written file.
func WriteReleaseIndexFixture(dir string, c *Contracts, opts ReleaseIndexOpts) (string, error) {
	if strings.TrimSpace(dir) == "" {
		return "", errors.New("release index dir is required")
	}
	if c == nil || strings.TrimSpace(c.PlatformVersion) == "" {
		return "", errors.New("contracts with non-empty PlatformVersion is required")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", fmt.Errorf("create release index dir: %w", err)
	}

	version := c.PlatformVersion
	filename := opts.Filename
	if filename == "" {
		filename = "release-index.json"
	}
	channel := opts.Channel
	if channel == "" {
		channel = contracts.ChannelStable
	}
	platformID := opts.PlatformID
	if platformID == "" {
		platformID = "kb-labs-platform"
	}
	pkgName := opts.Package
	if pkgName == "" {
		pkgName = "@kb-labs/platform"
	}
	tarball := opts.Tarball
	if tarball == "" {
		tarball = fmt.Sprintf("https://registry.example.invalid/%s-%s.tgz", platformID, version)
	}
	sdkRange := opts.SDKRange
	if sdkRange == "" {
		sdkRange = version
	}
	profile := opts.Profile
	if profile == "" {
		profile = "local"
	}
	hostSpec := opts.Host
	if hostSpec == nil {
		healthURL := opts.HealthURL
		if healthURL == "" {
			healthURL = "http://127.0.0.1:4000/health"
		}
		hostSpec = &contracts.HostSpec{
			Command:   "node",
			Args:      []string{"./dist/host.js"},
			HealthURL: healthURL,
		}
	}

	bundleSum := sha256.Sum256([]byte(pkgName + "@" + version))
	bundleSHA := hex.EncodeToString(bundleSum[:])

	adapterRefs := make([]catalog.AdapterRef, 0, len(opts.Adapters))
	for _, a := range opts.Adapters {
		adapterRefs = append(adapterRefs, catalog.AdapterRef{
			ID:      a.ID,
			Package: a.Package,
			Version: a.Version,
			SHA256:  a.SHA256,
		})
	}
	var adapters []catalog.Adapter
	if len(opts.Adapters) > 0 {
		adapters = append([]catalog.Adapter(nil), opts.Adapters...)
	} else {
		adapterRefs = nil
	}

	source := catalog.Catalog{
		Schema: catalog.Schema,
		Channels: map[contracts.Channel]string{
			channel: version,
		},
		Platforms: []catalog.PlatformBundle{
			{
				ID:       platformID,
				Version:  version,
				Package:  pkgName,
				SHA256:   bundleSHA,
				Tarball:  tarball,
				SDKRange: sdkRange,
				Profiles: map[string]contracts.ServiceGraph{
					profile: {
						PlatformVersion: version,
						Profile:         profile,
						Services: []contracts.Service{
							{
								ID:       "gateway",
								Command:  "gateway",
								Required: true,
							},
						},
					},
				},
				Host:        hostSpec,
				AdapterRefs: adapterRefs,
			},
		},
		Adapters: adapters,
	}

	sealed, err := catalog.Seal(source)
	if err != nil {
		return "", fmt.Errorf("seal release index fixture: %w", err)
	}

	outPath := filepath.Join(dir, filename)
	if err := writeJSONFile(outPath, sealed, 0o644); err != nil {
		return "", fmt.Errorf("write release index fixture: %w", err)
	}
	return outPath, nil
}

// StripVolatileFields recursively copies JSON-decoded maps and slices while
// removing volatile runtime-only keys (timestamps, PIDs, correlation/request
// IDs, and durations) so structural equality checks remain strict on every
// contract and behavioral field.
func StripVolatileFields(v any) any {
	switch val := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(val))
		for k, item := range val {
			if _, drop := volatileFields[k]; drop {
				continue
			}
			out[k] = StripVolatileFields(item)
		}
		return out
	case []any:
		out := make([]any, len(val))
		for i, item := range val {
			out[i] = StripVolatileFields(item)
		}
		return out
	default:
		return v
	}
}

func writeJSONFile(path string, value any, perm os.FileMode) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return os.WriteFile(path, data, perm)
}

func writeJSONAtomic(path string, value any, perm os.FileMode) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}
