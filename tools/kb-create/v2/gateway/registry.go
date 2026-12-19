// Package gateway tracks installed host roots and their Gateway origins.
package gateway

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/versionroot"
)

const registrySchema = 2

const (
	// AllocatedGatewayPortMin is the first automatically allocated Gateway port.
	AllocatedGatewayPortMin = 4000
	// AllocatedGatewayPortMax is the last automatically allocated Gateway port.
	AllocatedGatewayPortMax = 9900
	// AllocatedGatewayPortStep is the fixed allocation increment.
	AllocatedGatewayPortStep = 100
)

type Root struct {
	PlatformRoot   string `json:"platformRoot"`
	InstallationID string `json:"installationId"`
	URL            string `json:"url"`
}

type file struct {
	Schema int    `json:"schema"`
	Roots  []Root `json:"roots"`
}

// Registry is the machine-level index of installed host roots. Each receipt is
// still authoritative; this index lets a fresh root find receipts belonging to
// roots whose paths are otherwise unknown to the launcher.
type Registry struct {
	Path          string
	OperationRoot string
	canBindPort   func(address string) bool
}

// DataDir is the launcher-owned data directory shared by the saved index and registry.
func DataDir(home string) string {
	if data := os.Getenv("XDG_DATA_HOME"); data != "" {
		return filepath.Join(data, "kb-create")
	}
	return filepath.Join(home, ".local", "share", "kb-create")
}

func (r Registry) resolved() (Registry, error) {
	if r.Path != "" {
		return r, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return r, fmt.Errorf("resolve launcher data directory: %w", err)
	}
	r.Path = RegistryPath(home)
	return r, nil
}

func RegistryPath(home string) string { return filepath.Join(DataDir(home), "gateway-roots.json") }

// Mutation identifies a user-invoked operation permitted to change the registry.
type Mutation uint8

const (
	Apply Mutation = iota + 1
	Install
	Update
	Rollback
	DoctorFix
	Uninstall
)

// Writer exposes registry changes only with an explicit mutation capability.
type Writer struct {
	Registry
	mutation Mutation
}

func (r Registry) Writer(mutation Mutation) Writer { return Writer{Registry: r, mutation: mutation} }

func (w Writer) authorize() error {
	if w.mutation < Apply || w.mutation > Uninstall {
		return fmt.Errorf("invalid Gateway registry mutation")
	}
	return nil
}

func (r Registry) Read() ([]Root, error) {
	roots, err := r.readFile()
	if err != nil {
		return nil, err
	}
	return r.removeMissingRoots(roots)
}

func (r Registry) readFile() ([]Root, error) {
	state, err := r.readState()
	return state.roots, err
}

type registryState struct {
	roots []Root
	data  []byte
}

func (r Registry) readState() (registryState, error) {
	r, err := r.resolved()
	if err != nil {
		return registryState{}, err
	}
	data, err := os.ReadFile(r.Path)
	if errors.Is(err, os.ErrNotExist) {
		return registryState{}, nil
	}
	if err != nil {
		return registryState{}, r.unavailable(err)
	}
	var value file
	if err := json.Unmarshal(data, &value); err != nil || value.Schema != registrySchema || value.Roots == nil {
		if err == nil {
			err = fmt.Errorf("unsupported schema %d (this launcher requires schema %d)", value.Schema, registrySchema)
		}
		return registryState{}, r.unavailable(err)
	}
	for index, root := range value.Roots {
		if !filepath.IsAbs(root.PlatformRoot) || !validOrigin(root.URL) || !validInstallationID(root.InstallationID) {
			return registryState{}, r.unavailable(fmt.Errorf("root %d has an invalid platform root, installation identity, or Gateway origin", index))
		}
		for _, previous := range value.Roots[:index] {
			if previous.InstallationID == root.InstallationID {
				return registryState{}, r.unavailable(fmt.Errorf("duplicate installation identity for root %s", root.PlatformRoot))
			}
		}
	}
	return registryState{roots: value.Roots, data: data}, nil
}

func (r Registry) unavailable(reason error) error {
	return r.Unavailable(reason.Error(), reason, "", "")
}

// Unavailable constructs the canonical diagnostic for an unusable Gateway index.
// Callers may provide a more specific message and hint when the failure is
// discovered through another lifecycle operation.
func (r Registry) Unavailable(reason string, cause error, message, hint string) *diag.Diag {
	root := r.OperationRoot
	if root == "" {
		root = "<affected-platform-root>"
	}
	remove := contracts.ShellCommand("rm", "--", r.Path)
	repair := contracts.ShellCommand("kb-create", "doctor", "--fix", "--platform-root", root)
	if message == "" {
		message = fmt.Sprintf("The Gateway address index at %s cannot be used: %s.", r.Path, reason)
	}
	if hint == "" {
		hint = fmt.Sprintf("Remove the derived index with `%s`, then run `%s` to rebuild it from the installation receipt.", remove, repair)
	}
	failure := contracts.NewDiag(contracts.CodeGatewayIndexUnavailable, message, hint, cause)
	failure.Meta = map[string]any{
		"path":          r.Path,
		"reason":        reason,
		"removeCommand": remove,
		"repairCommand": repair,
	}
	return failure
}

func OriginFromHealthURL(value string) (string, error) {
	parsed, err := url.Parse(value)
	if err != nil || !validOriginParts(parsed) {
		return "", fmt.Errorf("Gateway health URL %q has no valid loopback origin", value)
	}
	parsed.Path, parsed.RawPath, parsed.RawQuery, parsed.Fragment = "", "", "", ""
	return parsed.String(), nil
}

// Allocate keeps a root's registered address, honors an explicit URL, and
// otherwise advances in 100-port offsets until no installed root claims it.
func (r Registry) Allocate(platformRoot, defaultURL, explicitURL string, graph contracts.ServiceGraph) (string, error) {
	return r.AllocateWithKnown(platformRoot, defaultURL, explicitURL, nil, graph)
}

func (r Registry) AllocateWithKnown(platformRoot, defaultURL, explicitURL string, known []Root, graph contracts.ServiceGraph) (string, error) {
	if explicitURL != "" {
		return explicitURL, nil
	}
	r.OperationRoot = platformRoot
	roots, err := r.Read()
	if err != nil {
		return "", err
	}
	installationID, err := allocationInstallationID(platformRoot)
	if err != nil {
		return "", err
	}
	roots = append(roots, known...)
	claimed := make(map[string]struct{}, len(roots))
	for _, root := range roots {
		if !validInstallationID(root.InstallationID) || !validOrigin(root.URL) {
			return "", fmt.Errorf("known Gateway root %s has no validated installation identity or origin", root.PlatformRoot)
		}
		if root.InstallationID == installationID {
			return root.URL, nil
		}
		claimed[root.URL] = struct{}{}
	}
	parsed, err := url.Parse(defaultURL)
	if err != nil || !validOrigin(defaultURL) {
		return "", fmt.Errorf("release Gateway origin %q is invalid", defaultURL)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		return "", fmt.Errorf("release Gateway origin %q has no valid port", defaultURL)
	}
	baseGatewayPort := 0
	for _, service := range graph.Services {
		if service.ID == "gateway" {
			baseGatewayPort = service.Port
			break
		}
	}
	if baseGatewayPort < 1 {
		return "", fmt.Errorf("service graph has no valid Gateway port for allocation")
	}
	if !inAllocatedGatewayDomain(port) {
		port = AllocatedGatewayPortMin
	}
	for ; port <= AllocatedGatewayPortMax; port += AllocatedGatewayPortStep {
		candidate := *parsed
		candidate.Host = strings.TrimSuffix(parsed.Host, ":"+parsed.Port()) + ":" + strconv.Itoa(port)
		origin := candidate.String()
		if _, exists := claimed[origin]; exists {
			continue
		}
		address := net.JoinHostPort(parsed.Hostname(), strconv.Itoa(port))
		if !r.loopbackPortIsAvailable(address) {
			continue
		}
		return origin, nil
	}
	return "", fmt.Errorf("no unclaimed and unoccupied Gateway port remains in the allocated port domain after release port %s", parsed.Port())
}

func (r Registry) loopbackPortIsAvailable(address string) bool {
	if r.canBindPort != nil {
		return r.canBindPort(address)
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return false
	}
	return listener.Close() == nil
}

func inAllocatedGatewayDomain(port int) bool {
	return port >= AllocatedGatewayPortMin && port <= AllocatedGatewayPortMax &&
		(port-AllocatedGatewayPortMin)%AllocatedGatewayPortStep == 0
}

func (r Registry) Claimant(platformRoot, gatewayURL string) (Root, bool, error) {
	return r.ClaimantAmong(platformRoot, gatewayURL, nil)
}

func (r Registry) ClaimantAmong(platformRoot, gatewayURL string, known []Root) (Root, bool, error) {
	r.OperationRoot = platformRoot
	roots, err := r.Read()
	if err != nil {
		return Root{}, false, err
	}
	installationID, err := allocationInstallationID(platformRoot)
	if err != nil {
		return Root{}, false, err
	}
	for _, root := range append(roots, known...) {
		if !validInstallationID(root.InstallationID) || !validOrigin(root.URL) {
			return Root{}, false, fmt.Errorf("known Gateway root %s has no validated installation identity or origin", root.PlatformRoot)
		}
		if root.InstallationID != installationID && root.URL == gatewayURL {
			return root, true, nil
		}
	}
	return Root{}, false, nil
}

// removeMissingRoots filters allocations whose active receipt is absent without
// mutating the index during planning or walking unrelated version trees.
func (r Registry) removeMissingRoots(roots []Root) ([]Root, error) {
	kept := make([]Root, 0, len(roots))
	for _, root := range roots {
		layout, err := versionroot.ForPlatformPath(root.PlatformRoot)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		info, err := os.Lstat(layout.InstallRoot())
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("install root is not a real directory")
		}
		active := layout.PlatformRoot()
		if _, err := os.Lstat(active); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return nil, err
		}
		if _, err := os.Stat(receipt.Path(active)); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return nil, err
		}
		kept = append(kept, root)
	}
	return kept, nil
}

func (r Writer) RegisterMany(values []Root) error {
	return r.registerMany(values, "")
}

// RegisterWithShimOwner records the applied root and repairs a missing shim
// owner's registration from its current validated receipt.
func (r Writer) RegisterWithShimOwner(platformRoot, gatewayURL, ownerRoot string) error {
	r.OperationRoot = platformRoot
	return r.registerMany([]Root{{PlatformRoot: platformRoot, URL: gatewayURL}}, ownerRoot)
}

func (r Writer) registerMany(values []Root, ownerRoot string) error {
	if err := r.authorize(); err != nil {
		return err
	}
	if r.OperationRoot == "" && len(values) > 0 {
		r.OperationRoot = values[0].PlatformRoot
	}
	registrations := make([]Root, 0, len(values))
	for _, root := range values {
		registration, err := newRegistration(root.PlatformRoot, root.URL)
		if err != nil {
			return err
		}
		registrations = append(registrations, registration)
	}
	return r.withWriteLock(func(registry Registry) error {
		roots, err := registry.readFile()
		if err != nil {
			return err
		}
		if owner, ok := missingShimOwnerRegistration(roots, ownerRoot); ok {
			roots = append(roots, owner)
		}
		for _, registration := range registrations {
			roots = upsertRegistration(roots, registration)
		}
		return registry.write(roots)
	})
}

func missingShimOwnerRegistration(roots []Root, ownerRoot string) (Root, bool) {
	if ownerRoot == "" {
		return Root{}, false
	}
	current, installationID, err := validatedPlatformIdentity(ownerRoot)
	if err != nil || registrationIndex(roots, installationID) >= 0 {
		return Root{}, false
	}
	active, err := receipt.Read(current)
	if err != nil || active.InstallationID != installationID {
		return Root{}, false
	}
	origin := RecordedOrigin(active)
	if !validOrigin(origin) {
		return Root{}, false
	}
	return Root{PlatformRoot: current, InstallationID: installationID, URL: origin}, true
}

// RecordedOrigin selects the requested Gateway origin, falling back to the
// origin recorded by installation verification.
func RecordedOrigin(active contracts.InstallReceipt) string {
	if active.Plan.Request.GatewayURL != "" {
		return active.Plan.Request.GatewayURL
	}
	origin, _ := OriginFromHealthURL(active.Verification.HostHealthURL)
	return origin
}

func (r Writer) Register(platformRoot, gatewayURL string) error {
	r.OperationRoot = platformRoot
	return r.RegisterMany([]Root{{PlatformRoot: platformRoot, URL: gatewayURL}})
}

func newRegistration(platformRoot, gatewayURL string) (Root, error) {
	if !filepath.IsAbs(platformRoot) || !validOrigin(gatewayURL) {
		return Root{}, fmt.Errorf("platform root and Gateway URL must be absolute and valid")
	}
	canonicalRoot, installationID, err := validatedPlatformIdentity(platformRoot)
	if err != nil {
		return Root{}, err
	}
	return Root{PlatformRoot: canonicalRoot, InstallationID: installationID, URL: gatewayURL}, nil
}

func registrationIndex(roots []Root, installationID string) int {
	return slices.IndexFunc(roots, func(root Root) bool { return root.InstallationID == installationID })
}

func upsertRegistration(roots []Root, registration Root) []Root {
	if index := registrationIndex(roots, registration.InstallationID); index >= 0 {
		roots[index] = registration
		return roots
	}
	return append(roots, registration)
}

// RegisterForTransaction publishes the registration before invoking the
// caller's commit. A failed commit rolls back its own row while retaining
// changes made by other registry writers during the commit.
func (r Writer) RegisterForTransaction(platformRoot, gatewayURL string, commit func() error) error {
	if err := r.authorize(); err != nil {
		return err
	}
	if commit == nil {
		return fmt.Errorf("Gateway registration transaction requires a commit operation")
	}
	r.OperationRoot = platformRoot
	registration, err := newRegistration(platformRoot, gatewayURL)
	if err != nil {
		return err
	}
	var previous registryState
	var previousRow Root
	var published []byte
	err = r.withWriteLock(func(registry Registry) error {
		var err error
		previous, err = registry.readState()
		if err != nil {
			return err
		}
		if index := registrationIndex(previous.roots, registration.InstallationID); index >= 0 {
			previousRow = previous.roots[index]
		}
		published, err = encodeRoots(upsertRegistration(previous.roots, registration))
		if err != nil {
			return err
		}
		return registry.writeBytes(published)
	})
	if err != nil {
		return err
	}
	commitErr := commit()
	if commitErr == nil {
		return nil
	}
	restoreErr := r.withWriteLock(func(registry Registry) error {
		current, err := registry.readState()
		if err != nil {
			return err
		}
		index := registrationIndex(current.roots, registration.InstallationID)
		if index < 0 || current.roots[index] != registration {
			return nil
		}
		if bytes.Equal(current.data, published) {
			if previous.data == nil {
				return os.Remove(registry.Path)
			}
			return registry.writeBytes(previous.data)
		}
		if previousRow.InstallationID != "" {
			current.roots[index] = previousRow
		} else {
			current.roots = slices.Delete(current.roots, index, index+1)
		}
		return registry.write(current.roots)
	})
	if restoreErr != nil {
		return errors.Join(commitErr, fmt.Errorf("restore Gateway registration after failed commit: %w", restoreErr))
	}
	return commitErr
}

func (r Writer) Remove(platformRoot string) error {
	if err := r.authorize(); err != nil {
		return err
	}
	r.OperationRoot = platformRoot
	installationID, err := validatedInstallationID(platformRoot)
	if err != nil {
		return err
	}
	return r.RemoveInstallation(installationID)
}

// RemoveInstallation releases the Gateway row for an identity captured while
// its installation was still validated, including after uninstall removed it.
func (r Writer) RemoveInstallation(installationID string) error {
	if err := r.authorize(); err != nil {
		return err
	}
	if !validInstallationID(installationID) {
		return fmt.Errorf("installation identity is invalid")
	}
	return r.withWriteLock(func(registry Registry) error {
		roots, err := registry.readFile()
		if err != nil {
			return err
		}
		if index := registrationIndex(roots, installationID); index >= 0 {
			roots = slices.Delete(roots, index, index+1)
		}
		return registry.write(roots)
	})
}

// SameInstallation reports whether two validated platform paths belong to the
// same installation identity.
func SameInstallation(left, right string) bool {
	leftID, err := validatedInstallationID(left)
	if err != nil {
		return false
	}
	rightID, err := validatedInstallationID(right)
	return err == nil && leftID == rightID
}

func validatedInstallationID(platformRoot string) (string, error) {
	_, installationID, err := validatedPlatformIdentity(platformRoot)
	return installationID, err
}

// A path with no installed layout is a new allocation request, not an
// installation identity. It may allocate around existing rows, but cannot
// claim that any row belongs to it until the installation validates.
func allocationInstallationID(platformRoot string) (string, error) {
	layout, err := versionroot.ForPlatformPath(platformRoot)
	if err != nil {
		return "", err
	}
	activeRoot, err := layout.ExistingPlatformRoot()
	if errors.Is(err, versionroot.ErrPlatformNotInstalled) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return validatedInstallationID(activeRoot)
}

func validatedPlatformIdentity(platformRoot string) (string, string, error) {
	layout, err := versionroot.ForPlatformPath(platformRoot)
	if err != nil {
		return "", "", err
	}
	if err := layout.Validate(); err != nil {
		return "", "", err
	}
	installationID, err := versionroot.InstallationIDForPath(platformRoot)
	if err != nil {
		return "", "", err
	}
	return filepath.Clean(layout.PlatformRoot()), installationID, nil
}

func validInstallationID(value string) bool {
	if len(value) != 32 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

// withWriteLock serializes a read-modify-write across launcher processes.
// The separate lock inode remains stable while the registry is atomically replaced.
func (r Writer) withWriteLock(update func(Registry) error) error {
	registry, err := r.Registry.resolved()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(registry.Path), 0o700); err != nil {
		return fmt.Errorf("create installed Gateway root index directory: %w", err)
	}
	lock, err := os.OpenFile(registry.Path+".lock", os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return fmt.Errorf("open Gateway root index lock: %w", err)
	}
	defer lock.Close()
	for {
		err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if err != nil {
			return fmt.Errorf("lock Gateway root index: %w", err)
		}
		break
	}
	return update(registry)
}

func encodeRoots(roots []Root) ([]byte, error) {
	sort.Slice(roots, func(i, j int) bool { return roots[i].PlatformRoot < roots[j].PlatformRoot })
	if roots == nil {
		roots = []Root{}
	}
	data, err := json.MarshalIndent(file{Schema: registrySchema, Roots: roots}, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}

func (r Registry) write(roots []Root) error {
	data, err := encodeRoots(roots)
	if err != nil {
		return err
	}
	return r.writeBytes(data)
}

func (r Registry) writeBytes(data []byte) error {
	temp, err := os.CreateTemp(filepath.Dir(r.Path), ".gateway-roots-*.tmp")
	if err != nil {
		return fmt.Errorf("stage installed Gateway root index: %w", err)
	}
	name := temp.Name()
	defer os.Remove(name)
	if err := temp.Chmod(0o600); err != nil {
		_ = temp.Close()
		return fmt.Errorf("protect installed Gateway root index: %w", err)
	}
	if _, err := temp.Write(data); err != nil {
		_ = temp.Close()
		return fmt.Errorf("write installed Gateway root index: %w", err)
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return fmt.Errorf("sync installed Gateway root index: %w", err)
	}
	if err := temp.Close(); err != nil {
		return fmt.Errorf("close installed Gateway root index: %w", err)
	}
	if err := os.Rename(name, r.Path); err != nil {
		return fmt.Errorf("commit installed Gateway root index: %w", err)
	}
	return nil
}

func validOrigin(value string) bool {
	parsed, err := url.Parse(value)
	return err == nil && validOriginParts(parsed) && parsed.Path == "" && parsed.RawQuery == "" && parsed.Fragment == ""
}

func validOriginParts(parsed *url.URL) bool {
	return parsed != nil && parsed.Scheme == "http" && parsed.User == nil && parsed.Hostname() == "127.0.0.1" && parsed.Port() != ""
}
