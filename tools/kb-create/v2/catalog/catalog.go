// Package catalog defines the small, immutable release index consumed before
// artifacts are installed. It is deliberately not a copy of every manifest:
// manifests remain the source of truth after their selected artifacts exist.
package catalog

import (
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"reflect"
	"sort"
	"strings"

	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/semrange"
)

const Schema = "kb.create.release-index/v2"

type Catalog struct {
	Schema              string                            `json:"schema"`
	Digest              string                            `json:"digest"`
	Channels            map[contracts.Channel]string      `json:"channels"`
	Compatibility       *CompatibilityMatrix              `json:"compatibility,omitempty"`
	Platforms           []PlatformBundle                  `json:"platforms"`
	SDKs                []Component                       `json:"sdks"`
	Plugins             []Component                       `json:"plugins"`
	Adapters            []Adapter                         `json:"adapters"`
	MarketplaceDefaults []contracts.MarketplacePackagePin `json:"marketplaceDefaults,omitempty"`
	Provenance          []ArtifactProvenance              `json:"provenance,omitempty"`
}

// ArtifactProvenance binds an immutable package version to its source revision
// and to either the compiled dist tree or complete static package tree packed
// into its registry tarball.
type ArtifactProvenance struct {
	contracts.ArtifactProvenance
	Package string `json:"package"`
	Version string `json:"version"`
}

// CompatibilityMatrix is release-owned evidence for all currently published
// platform, SDK and binary labels.
// It intentionally contains concrete versions: semver major/minor equality is
// not a compatibility guarantee for pre-stable releases.
type CompatibilityMatrix struct {
	Schema string               `json:"schema"`
	Labels []CompatibilityLabel `json:"labels"`
}

type CompatibilityLabel struct {
	ID          string                  `json:"id"`
	Kind        string                  `json:"kind"`
	ArtifactID  string                  `json:"artifactId"`
	Version     string                  `json:"version"`
	Requires    []CompatibilityRelation `json:"requires,omitempty"`
	Status      string                  `json:"status"`
	ValidatedBy []string                `json:"validatedBy"`
}

type CompatibilityRelation struct {
	Label      string `json:"label"`
	Constraint string `json:"constraint,omitempty"`
}

const CompatibilitySchema = "kb.release-compatibility/2"

// Seal normalizes a release index and records the SHA-256 digest of its
// canonical payload. Publishing calls this after manifest export; consuming
// calls Validate before resolving anything.
func Seal(source Catalog) (Catalog, error) {
	if source.Schema == "" {
		source.Schema = Schema
	}
	source.Digest = ""
	if err := Validate(source); err != nil {
		return Catalog{}, err
	}
	digest, err := digest(source)
	if err != nil {
		return Catalog{}, err
	}
	source.Digest = digest
	return source, nil
}

func Validate(source Catalog) error {
	if err := CheckSchema(source.Schema); err != nil {
		return err
	}
	if len(source.Platforms) == 0 {
		return fmt.Errorf("release index contains no platform bundles")
	}
	provenanceVersions := make(map[string]struct{}, len(source.Provenance))
	for _, provenance := range source.Provenance {
		if provenance.Package == "" || provenance.Version == "" || provenance.SourceRevision == "" || provenance.Integrity == "" || !provenance.ArtifactProvenance.HasContentDigest() {
			return fmt.Errorf("artifact provenance must declare package, version, source revision, tarball integrity and a valid scoped content digest")
		}
		key := provenance.Package + "@" + provenance.Version
		if _, exists := provenanceVersions[key]; exists {
			return fmt.Errorf("duplicate artifact provenance for %s", key)
		}
		provenanceVersions[key] = struct{}{}
	}
	if source.Compatibility != nil {
		if err := validateCompatibility(*source.Compatibility, source); err != nil {
			return err
		}
	}
	for channel, version := range source.Channels {
		if channel != contracts.ChannelStable && channel != contracts.ChannelCanary && channel != contracts.ChannelExperimental {
			return fmt.Errorf("unsupported release channel %q", channel)
		}
		if _, ok := findPlatform(source.Platforms, version); !ok {
			return fmt.Errorf("channel %q points to absent platform version %q", channel, version)
		}
	}
	seen := map[string]bool{}
	for _, platform := range source.Platforms {
		if platform.ID == "" || platform.Version == "" || platform.Package == "" || platform.SHA256 == "" || platform.Tarball == "" {
			return fmt.Errorf("platform bundle must declare ID, version, package, tarball and sha256")
		}
		key := platform.ID + "@" + platform.Version
		if seen[key] {
			return fmt.Errorf("duplicate platform bundle %q", key)
		}
		seen[key] = true
		if len(platform.Profiles) == 0 {
			return fmt.Errorf("platform bundle %q has no service profile", key)
		}
		if platform.ServiceSelection != nil {
			if err := validateServiceSelection(platform); err != nil {
				return fmt.Errorf("platform bundle %q has invalid service selection metadata: %w", key, err)
			}
		}
		if platform.Host == nil {
			return fmt.Errorf("platform bundle %q declares no host", key)
		}
		if err := platform.Host.Validate(); err != nil {
			return fmt.Errorf("platform bundle %q declares an invalid host: %w", key, err)
		}
		if _, err := semrange.ParseRange(platform.SDKRange); err != nil {
			return fmt.Errorf("platform %s SDK range is invalid: %w", key, err)
		}
		for _, binary := range platform.Binaries {
			if binary.ID == "" || binary.OS == "" || binary.Arch == "" || binary.URL == "" || binary.SHA256 == "" || binary.Filename == "" {
				return fmt.Errorf("platform bundle %q has incomplete binary artifact", key)
			}
		}
		for _, member := range platform.Members {
			if member.ID == "" || member.Version == "" || member.Package == "" || member.SHA256 == "" || member.Tarball == "" {
				return fmt.Errorf("platform bundle %q has incomplete member artifact", key)
			}
		}
		if err := validatePlatformRuntimeArtifacts(source, platform); err != nil {
			return fmt.Errorf("platform bundle %q has invalid runtime artifact inventory: %w", key, err)
		}
		if err := validatePlatformAdapterRefs(source, platform); err != nil {
			return fmt.Errorf("platform bundle %q has invalid adapter membership: %w", key, err)
		}
	}
	for _, component := range append(append([]Component(nil), source.SDKs...), source.Plugins...) {
		if component.ID == "" || component.Version == "" || component.Package == "" || component.SHA256 == "" || component.Tarball == "" {
			return fmt.Errorf("component must declare ID, version, package, tarball and sha256")
		}
		if err := validateComponentRanges(component); err != nil {
			return err
		}
	}
	adapterByIDVersion := make(map[string]Adapter, len(source.Adapters))
	adapterByPackageVersion := make(map[string]Adapter, len(source.Adapters))
	for _, adapter := range source.Adapters {
		if adapter.ID == "" || adapter.Version == "" || adapter.Package == "" || adapter.SHA256 == "" || adapter.Tarball == "" {
			return fmt.Errorf("adapter must declare ID, version, package, tarball and sha256")
		}
		idKey := adapter.ID + "\x00" + adapter.Version
		packageKey := adapter.Package + "\x00" + adapter.Version
		if _, exists := adapterByIDVersion[idKey]; exists {
			return fmt.Errorf("release catalog repeats adapter identity %s@%s", adapter.ID, adapter.Version)
		}
		if _, exists := adapterByPackageVersion[packageKey]; exists {
			return fmt.Errorf("release catalog repeats adapter package identity %s@%s", adapter.Package, adapter.Version)
		}
		adapterByIDVersion[idKey] = adapter
		adapterByPackageVersion[packageKey] = adapter
		if err := validateComponentRanges(adapter.Component); err != nil {
			return err
		}
		if err := validateRuntimeDependencies(adapter.RuntimeDependencies); err != nil {
			return fmt.Errorf("adapter %q has invalid runtime dependency metadata: %w", adapter.ID, err)
		}
	}
	if err := validateMarketplaceDefaults(source); err != nil {
		return err
	}
	if err := validateAdapterRefCoverage(source); err != nil {
		return err
	}
	return nil
}

func validatePlatformAdapterRefs(source Catalog, platform PlatformBundle) error {
	if platform.AdapterRefs == nil {
		if len(source.Adapters) == 0 {
			return nil
		}
		return fmt.Errorf("adapterRefs must declare the exact adapter membership for this platform")
	}
	seenIDs := make(map[string]bool, len(platform.AdapterRefs))
	seenPackages := make(map[string]bool, len(platform.AdapterRefs))
	for _, ref := range platform.AdapterRefs {
		if ref.ID == "" || ref.Package == "" || ref.Version == "" || ref.SHA256 == "" {
			return fmt.Errorf("adapter membership row must declare ID, package, exact version and SHA-256")
		}
		if seenIDs[ref.ID] || seenPackages[ref.Package] {
			return fmt.Errorf("adapter membership repeats adapter ID or package %q", ref.ID)
		}
		seenIDs[ref.ID] = true
		seenPackages[ref.Package] = true
		matched := false
		for _, adapter := range source.Adapters {
			if adapter.ID == ref.ID && adapter.Package == ref.Package && adapter.Version == ref.Version && adapter.SHA256 == ref.SHA256 {
				matched = true
				break
			}
		}
		if !matched {
			return fmt.Errorf("adapter membership %q@%s has no exact global adapter metadata", ref.ID, ref.Version)
		}
	}
	return nil
}

func validateAdapterRefCoverage(source Catalog) error {
	covered := make(map[string]bool, len(source.Adapters))
	for _, platform := range source.Platforms {
		for _, ref := range platform.AdapterRefs {
			covered[ref.ID+"\x00"+ref.Package+"\x00"+ref.Version+"\x00"+ref.SHA256] = true
		}
	}
	for _, adapter := range source.Adapters {
		identity := adapter.ID + "\x00" + adapter.Package + "\x00" + adapter.Version + "\x00" + adapter.SHA256
		if !covered[identity] {
			return fmt.Errorf("global adapter metadata %q@%s is not referenced by any platform adapter membership", adapter.ID, adapter.Version)
		}
	}
	return nil
}

func validateMarketplaceDefaults(source Catalog) error {
	seenIDs := make(map[string]bool, len(source.MarketplaceDefaults))
	seenPackages := make(map[string]bool, len(source.MarketplaceDefaults))
	for _, pin := range source.MarketplaceDefaults {
		if pin.ID == "" || pin.Package == "" || pin.Version == "" || pin.PlatformVersion == "" || pin.SHA256 == "" || pin.Integrity == "" {
			return fmt.Errorf("Marketplace default pin must declare ID, package, exact version, platform version, SHA-256 digest and integrity")
		}
		if _, err := semrange.ParseVersion(pin.Version); err != nil {
			return fmt.Errorf("Marketplace default %q version must be exact: %w", pin.ID, err)
		}
		if len(pin.SHA256) != sha256.Size*2 {
			return fmt.Errorf("Marketplace default %q digest must be a SHA-256 hex value", pin.ID)
		}
		if _, err := hex.DecodeString(pin.SHA256); err != nil {
			return fmt.Errorf("Marketplace default %q digest must be a SHA-256 hex value: %w", pin.ID, err)
		}
		if !validSRI(pin.Integrity) {
			return fmt.Errorf("Marketplace default %q integrity is invalid", pin.ID)
		}
		if pin.Source.Kind != "npm" && pin.Source.Kind != "registry" {
			return fmt.Errorf("Marketplace default %q source kind must be npm or registry", pin.ID)
		}
		parsedSource, err := url.Parse(pin.Source.URL)
		if err != nil || (parsedSource.Scheme != "http" && parsedSource.Scheme != "https") || parsedSource.Host == "" || parsedSource.User != nil || parsedSource.RawQuery != "" || parsedSource.Fragment != "" {
			return fmt.Errorf("Marketplace default %q source must be an absolute HTTP(S) URL without credentials, query or fragment", pin.ID)
		}
		identity := pin.PlatformVersion + "\x00" + pin.ID
		packageIdentity := pin.PlatformVersion + "\x00" + pin.Package
		if seenIDs[identity] || seenPackages[packageIdentity] {
			return fmt.Errorf("duplicate Marketplace default identity %q (%s)", pin.ID, pin.Package)
		}
		seenIDs[identity] = true
		seenPackages[packageIdentity] = true

		var matched *Adapter
		for i := range source.Adapters {
			adapter := &source.Adapters[i]
			if adapter.ID == pin.ID && adapter.Package == pin.Package && adapter.Version == pin.Version {
				matched = adapter
				break
			}
		}
		if matched == nil || matched.SHA256 != pin.SHA256 {
			return fmt.Errorf("Marketplace default %q does not match an exact adapter identity and digest in the release catalog", pin.ID)
		}
		if err := validateDefaultRuntimeDependencies(source, pin, *matched); err != nil {
			return fmt.Errorf("Marketplace default %q has invalid runtime dependency closure: %w", pin.ID, err)
		}
		platformFound := false
		for _, platform := range source.Platforms {
			if platform.Version == pin.PlatformVersion {
				platformFound = true
			}
			for _, member := range platform.Members {
				if member.Package == pin.Package {
					return fmt.Errorf("Marketplace default %q adapter root is included as a platform member", pin.ID)
				}
			}
		}
		if !platformFound {
			return fmt.Errorf("Marketplace default %q references an unknown platform version", pin.ID)
		}
		member := false
		for _, platform := range source.Platforms {
			if platform.Version != pin.PlatformVersion {
				continue
			}
			for _, ref := range platform.AdapterRefs {
				if ref.ID == pin.ID && ref.Package == pin.Package && ref.Version == pin.Version && ref.SHA256 == pin.SHA256 {
					member = true
					break
				}
			}
		}
		if !member {
			return fmt.Errorf("Marketplace default %q does not reference an exact adapter row in platform %s membership", pin.ID, pin.PlatformVersion)
		}
		if len(matched.DefaultFor) == 0 && !requiredCapability(source.Platforms, pin.PlatformVersion, matched.Provides) {
			return fmt.Errorf("Marketplace default %q is neither a declared default nor a required platform capability adapter", pin.ID)
		}
	}
	return nil
}

func validateRuntimeDependencies(dependencies []contracts.RuntimeDependency) error {
	seen := make(map[string]contracts.RuntimeDependency, len(dependencies))
	identityByPackage := make(map[string]contracts.RuntimeDependency, len(dependencies))
	for _, dependency := range dependencies {
		if dependency.From == "" || dependency.Package == "" || dependency.Range == "" || dependency.Version == "" || dependency.SHA256 == "" || dependency.Integrity == "" {
			return fmt.Errorf("runtime dependency must declare parent, package, range, exact version, SHA-256 and integrity")
		}
		requiredRange, err := semrange.ParseRange(dependency.Range)
		if err != nil {
			return fmt.Errorf("runtime dependency %q has invalid range: %w", dependency.Package, err)
		}
		exactVersion, err := semrange.ParseVersion(dependency.Version)
		if err != nil || !requiredRange.Satisfies(exactVersion) {
			return fmt.Errorf("runtime dependency %q exact version does not satisfy its declared range", dependency.Package)
		}
		if len(dependency.SHA256) != sha256.Size*2 {
			return fmt.Errorf("runtime dependency %q digest must be SHA-256 hex", dependency.Package)
		}
		if _, err := hex.DecodeString(dependency.SHA256); err != nil {
			return fmt.Errorf("runtime dependency %q digest must be SHA-256 hex", dependency.Package)
		}
		if !validSRI(dependency.Integrity) {
			return fmt.Errorf("runtime dependency %q integrity is invalid", dependency.Package)
		}
		switch dependency.DependencyType {
		case "dependency", "optional", "peer":
		default:
			return fmt.Errorf("runtime dependency %q has unsupported dependencyType %q", dependency.Package, dependency.DependencyType)
		}
		switch dependency.Owner {
		case "platform":
			if dependency.Source != nil {
				return fmt.Errorf("platform runtime dependency %q must not declare a Marketplace source", dependency.Package)
			}
		case "marketplace":
			if dependency.Source == nil || !validMarketplaceSource(*dependency.Source) {
				return fmt.Errorf("Marketplace runtime dependency %q must declare a valid source", dependency.Package)
			}
		default:
			return fmt.Errorf("runtime dependency %q has unsupported owner %q", dependency.Package, dependency.Owner)
		}
		key := dependency.From + "\x00" + dependency.Package + "\x00" + dependency.Range + "\x00" + dependency.DependencyType
		if previous, exists := seen[key]; exists && (previous.Version != dependency.Version || previous.SHA256 != dependency.SHA256 || previous.Integrity != dependency.Integrity || previous.Owner != dependency.Owner || !sameMarketplaceSource(previous.Source, dependency.Source)) {
			return fmt.Errorf("runtime dependency %q has conflicting exact identities", dependency.Package)
		}
		seen[key] = dependency
		if previous, exists := identityByPackage[dependency.Package]; exists && (previous.Version != dependency.Version || previous.SHA256 != dependency.SHA256 || previous.Integrity != dependency.Integrity || previous.Owner != dependency.Owner || !sameMarketplaceSource(previous.Source, dependency.Source)) {
			return fmt.Errorf("runtime dependency package %q has conflicting closure identities", dependency.Package)
		}
		identityByPackage[dependency.Package] = dependency
	}
	return nil
}

func validateDefaultRuntimeDependencies(source Catalog, pin contracts.MarketplacePackagePin, adapter Adapter) error {
	closurePackages := make(map[string]string, len(adapter.RuntimeDependencies)+1)
	closurePackages[adapter.Package] = adapter.Version
	for _, dependency := range adapter.RuntimeDependencies {
		closurePackages[dependency.Package] = dependency.Version
	}
	for _, dependency := range adapter.RuntimeDependencies {
		if _, parentExists := closurePackages[dependency.From]; !parentExists {
			return fmt.Errorf("runtime dependency %q references a parent outside the verified adapter closure", dependency.Package)
		}
		if dependency.Owner == "marketplace" && (dependency.Source == nil || *dependency.Source != pin.Source) {
			return fmt.Errorf("Marketplace runtime dependency %q source differs from adapter pin source", dependency.Package)
		}
		if dependency.Owner != "platform" {
			continue
		}
		platform, ok := findPlatform(source.Platforms, pin.PlatformVersion)
		if !ok {
			return fmt.Errorf("target platform %s is absent", pin.PlatformVersion)
		}
		found := false
		for _, artifact := range platform.RuntimeArtifacts {
			if artifact.Package == dependency.Package && artifact.Version == dependency.Version &&
				artifact.SHA256 == dependency.SHA256 && artifact.Integrity == dependency.Integrity {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("platform runtime dependency %q does not match the selected platform's exact sealed runtime inventory", dependency.Package)
		}
	}
	return nil
}

func validatePlatformRuntimeArtifacts(source Catalog, platform PlatformBundle) error {
	if len(platform.RuntimeArtifacts) == 0 {
		return nil
	}
	byPackage := make(map[string]contracts.PlatformRuntimeArtifact, len(platform.RuntimeArtifacts))
	provenance := make(map[string]ArtifactProvenance, len(source.Provenance))
	for _, item := range source.Provenance {
		provenance[item.Package+"\x00"+item.Version] = item
	}
	for _, artifact := range platform.RuntimeArtifacts {
		if artifact.Package == "" || artifact.Version == "" || artifact.Tarball == "" || artifact.SHA256 == "" || artifact.Integrity == "" {
			return fmt.Errorf("runtime artifact must declare package, exact version, tarball URL, SHA-256 and integrity")
		}
		if _, err := semrange.ParseVersion(artifact.Version); err != nil {
			return fmt.Errorf("runtime artifact %q version must be exact: %w", artifact.Package, err)
		}
		if len(artifact.SHA256) != sha256.Size*2 {
			return fmt.Errorf("runtime artifact %q SHA-256 must be a lowercase digest", artifact.Package)
		}
		if _, err := hex.DecodeString(artifact.SHA256); err != nil || strings.ToLower(artifact.SHA256) != artifact.SHA256 {
			return fmt.Errorf("runtime artifact %q SHA-256 must be a lowercase digest", artifact.Package)
		}
		if !validSRI(artifact.Integrity) {
			return fmt.Errorf("runtime artifact %q integrity is invalid", artifact.Package)
		}
		parsed, err := url.Parse(artifact.Tarball)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
			return fmt.Errorf("runtime artifact %q tarball must be an absolute HTTP(S) URL without credentials, query or fragment", artifact.Package)
		}
		if _, exists := byPackage[artifact.Package]; exists {
			return fmt.Errorf("runtime artifact inventory repeats package %q", artifact.Package)
		}
		sealed, ok := provenance[artifact.Package+"\x00"+artifact.Version]
		if !ok || sealed.Integrity != artifact.Integrity {
			return fmt.Errorf("runtime artifact %q does not match exact sealed package provenance", artifact.Package)
		}
		for _, adapter := range source.Adapters {
			if adapter.Package == artifact.Package {
				return fmt.Errorf("Marketplace adapter root %q is present in the platform runtime inventory", artifact.Package)
			}
		}
		for _, plugin := range source.Plugins {
			if plugin.Package == artifact.Package {
				return fmt.Errorf("Marketplace plugin root %q is present in the platform runtime inventory", artifact.Package)
			}
		}
		byPackage[artifact.Package] = artifact
	}
	checkRoot := func(packageName, version, tarball, digest string) error {
		artifact, ok := byPackage[packageName]
		if !ok || artifact.Version != version || artifact.Tarball != tarball || artifact.SHA256 != digest {
			return fmt.Errorf("platform root %q does not match its exact runtime artifact inventory entry", packageName)
		}
		return nil
	}
	if err := checkRoot(platform.Package, platform.Version, platform.Tarball, platform.SHA256); err != nil {
		return err
	}
	for _, member := range platform.Members {
		if err := checkRoot(member.Package, member.Version, member.Tarball, member.SHA256); err != nil {
			return err
		}
	}
	if sdkVersion := PlatformSDKVersion(source, platform.Version); sdkVersion != "" {
		var sdk Component
		for _, candidate := range source.SDKs {
			if candidate.Version == sdkVersion {
				sdk = candidate
				break
			}
		}
		if sdk.Version == "" {
			return fmt.Errorf("selected SDK %s is absent from the release index", sdkVersion)
		}
		if err := checkRoot(sdk.Package, sdk.Version, sdk.Tarball, sdk.SHA256); err != nil {
			return err
		}
	}
	return nil
}

// ValidateMarketplaceRuntimeDependencyPins ensures the resolved plan carries
// the exact dependency projection sealed on each adapter metadata row.
func ValidateMarketplaceRuntimeDependencyPins(selected []contracts.MarketplacePackagePin, adapters []Adapter) error {
	for _, pin := range selected {
		matched := false
		for _, adapter := range adapters {
			if adapter.ID != pin.ID || adapter.Package != pin.Package || adapter.Version != pin.Version || adapter.SHA256 != pin.SHA256 {
				continue
			}
			matched = true
			if !reflect.DeepEqual(pin.RuntimeDependencies, adapter.RuntimeDependencies) {
				return fmt.Errorf("Marketplace adapter %q runtime dependency pins differ from verified catalog metadata", pin.ID)
			}
			break
		}
		if !matched {
			return fmt.Errorf("Marketplace adapter %q has no matching verified metadata", pin.ID)
		}
	}
	return nil
}

func validMarketplaceSource(source contracts.MarketplaceSourcePin) bool {
	if source.Kind != "npm" && source.Kind != "registry" {
		return false
	}
	parsed, err := url.Parse(source.URL)
	return err == nil && (parsed.Scheme == "http" || parsed.Scheme == "https") && parsed.Host != "" && parsed.User == nil && parsed.RawQuery == "" && parsed.Fragment == ""
}

func sameMarketplaceSource(left, right *contracts.MarketplaceSourcePin) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}

func validSRI(value string) bool {
	for _, token := range strings.Fields(value) {
		parts := strings.SplitN(token, "-", 2)
		if len(parts) != 2 {
			continue
		}
		var expected int
		switch parts[0] {
		case "sha256":
			expected = sha256.Size
		case "sha384":
			expected = 48
		case "sha512":
			expected = sha512.Size
		default:
			continue
		}
		decoded, err := base64.StdEncoding.DecodeString(parts[1])
		if err == nil && len(decoded) == expected {
			return true
		}
	}
	return false
}

func requiredCapability(platforms []PlatformBundle, version string, provided []string) bool {
	for _, platform := range platforms {
		if platform.Version != version {
			continue
		}
		for _, requirement := range platform.Requires {
			if requirement.RequiredBy == "" {
				continue
			}
			for _, capability := range provided {
				if capability == requirement.Capability {
					return true
				}
			}
		}
	}
	return false
}

// ValidateReleaseSelection enforces the v1 release-export contract. Generic
// catalogs used by focused package tests may omit this metadata, but an
// installable release index must declare the sealed baseline and all optional
// capability roots for every published platform bundle.
func ValidateReleaseSelection(source Catalog) error {
	if len(source.Platforms) == 0 {
		return fmt.Errorf("release index contains no platform bundles")
	}
	for _, platform := range source.Platforms {
		if platform.ServiceSelection == nil {
			return fmt.Errorf("platform bundle %q has no release-owned service selection metadata", platform.ID+"@"+platform.Version)
		}
	}
	for _, adapter := range source.Adapters {
		if len(adapter.DefaultFor) == 0 {
			continue
		}
		found := false
		for _, pin := range source.MarketplaceDefaults {
			if pin.ID == adapter.ID && pin.Package == adapter.Package && pin.Version == adapter.Version {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("release index has no authoritative Marketplace pin for default adapter %q", adapter.ID)
		}
	}
	for _, platform := range source.Platforms {
		for _, requirement := range platform.Requires {
			if requirement.Capability != "serviceTransport" || requirement.RequiredBy == "" {
				continue
			}
			found := false
			for _, adapter := range source.Adapters {
				provides := false
				for _, capability := range adapter.Provides {
					if capability == requirement.Capability {
						provides = true
						break
					}
				}
				if !provides {
					continue
				}
				for _, pin := range source.MarketplaceDefaults {
					if pin.PlatformVersion == platform.Version && pin.ID == adapter.ID && pin.Package == adapter.Package && pin.Version == adapter.Version && pin.SHA256 == adapter.SHA256 {
						found = true
						break
					}
				}
			}
			if !found {
				return fmt.Errorf("release index has no authoritative Marketplace pin for required platform capability %q in bundle %q", requirement.Capability, platform.Version)
			}
		}
	}
	return Validate(source)
}

func validateServiceSelection(platform PlatformBundle) error {
	metadata := platform.ServiceSelection
	defaultGraph, ok := platform.Profiles["default"]
	if !ok {
		return fmt.Errorf("exactly one default service graph is required")
	}
	services := make(map[string]contracts.Service, len(defaultGraph.Services))
	serviceIDs := make([]string, 0, len(defaultGraph.Services))
	for _, service := range defaultGraph.Services {
		if service.ID == "" {
			return fmt.Errorf("default graph contains a service with an empty ID")
		}
		if _, exists := services[service.ID]; exists {
			return fmt.Errorf("default graph contains duplicate service %q", service.ID)
		}
		services[service.ID] = service
		serviceIDs = append(serviceIDs, service.ID)
	}
	sort.Strings(serviceIDs)
	for _, id := range serviceIDs {
		seenDependencies := map[string]bool{}
		for _, dependency := range services[id].DependsOn {
			if dependency == id {
				return fmt.Errorf("service %q depends on itself", id)
			}
			if seenDependencies[dependency] {
				return fmt.Errorf("service %q declares duplicate dependency %q", id, dependency)
			}
			seenDependencies[dependency] = true
			if _, exists := services[dependency]; !exists {
				return fmt.Errorf("service %q depends on unknown service %q", id, dependency)
			}
		}
	}
	states := map[string]uint8{}
	var visit func(string) error
	visit = func(id string) error {
		switch states[id] {
		case 1:
			return fmt.Errorf("service dependency graph contains a cycle at %q", id)
		case 2:
			return nil
		}
		states[id] = 1
		dependencies := append([]string(nil), services[id].DependsOn...)
		sort.Strings(dependencies)
		for _, dependency := range dependencies {
			if err := visit(dependency); err != nil {
				return err
			}
		}
		states[id] = 2
		return nil
	}
	for _, id := range serviceIDs {
		if err := visit(id); err != nil {
			return err
		}
	}

	if len(metadata.BaselineServices) == 0 {
		return fmt.Errorf("baselineServices must not be empty")
	}
	roots := map[string]string{}
	for _, root := range metadata.BaselineServices {
		if _, exists := services[root]; !exists {
			return fmt.Errorf("baseline service %q is absent from the default graph", root)
		}
		if previous, exists := roots[root]; exists {
			return fmt.Errorf("service root %q is declared by both %s and baselineServices", root, previous)
		}
		roots[root] = "baselineServices"
	}
	const expectedCount = 3
	if len(metadata.OptionalComponents) != expectedCount {
		return fmt.Errorf("optionalComponents must declare exactly workflow, mcp, and studio")
	}
	componentIDs := make([]string, 0, len(metadata.OptionalComponents))
	for id := range metadata.OptionalComponents {
		componentIDs = append(componentIDs, id)
	}
	sort.Strings(componentIDs)
	for _, componentID := range componentIDs {
		if componentID != "workflow" && componentID != "mcp" && componentID != "studio" {
			return fmt.Errorf("optionalComponents contains unknown capability %q", componentID)
		}
		componentRoots := metadata.OptionalComponents[componentID]
		if len(componentRoots) == 0 {
			return fmt.Errorf("optional component %q must declare at least one service root", componentID)
		}
		for _, root := range componentRoots {
			if _, exists := services[root]; !exists {
				return fmt.Errorf("optional component %q references service %q absent from the default graph", componentID, root)
			}
			if previous, exists := roots[root]; exists {
				return fmt.Errorf("service root %q is declared by both %s and optional component %q", root, previous, componentID)
			}
			roots[root] = "optional component " + componentID
		}
	}
	for _, required := range []string{"workflow", "mcp", "studio"} {
		if _, exists := metadata.OptionalComponents[required]; !exists {
			return fmt.Errorf("optionalComponents is missing capability %q", required)
		}
	}
	return nil
}

// ValidateReleaseSelection enforces the v1 release-export contract. Generic
// catalogs used by focused package tests may omit this metadata, but an
// installable release index must declare the sealed baseline and all optional
// capability roots for every published platform bundle.
func ValidateReleaseSelection(source Catalog) error {
	if len(source.Platforms) == 0 {
		return fmt.Errorf("release index contains no platform bundles")
	}
	for _, platform := range source.Platforms {
		if platform.ServiceSelection == nil {
			return fmt.Errorf("platform bundle %q has no release-owned service selection metadata", platform.ID+"@"+platform.Version)
		}
	}
	return Validate(source)
}

func validateServiceSelection(platform PlatformBundle) error {
	metadata := platform.ServiceSelection
	defaultGraph, ok := platform.Profiles["default"]
	if !ok {
		return fmt.Errorf("exactly one default service graph is required")
	}
	services := make(map[string]contracts.Service, len(defaultGraph.Services))
	serviceIDs := make([]string, 0, len(defaultGraph.Services))
	for _, service := range defaultGraph.Services {
		if service.ID == "" {
			return fmt.Errorf("default graph contains a service with an empty ID")
		}
		if _, exists := services[service.ID]; exists {
			return fmt.Errorf("default graph contains duplicate service %q", service.ID)
		}
		services[service.ID] = service
		serviceIDs = append(serviceIDs, service.ID)
	}
	sort.Strings(serviceIDs)
	for _, id := range serviceIDs {
		seenDependencies := map[string]bool{}
		for _, dependency := range services[id].DependsOn {
			if dependency == id {
				return fmt.Errorf("service %q depends on itself", id)
			}
			if seenDependencies[dependency] {
				return fmt.Errorf("service %q declares duplicate dependency %q", id, dependency)
			}
			seenDependencies[dependency] = true
			if _, exists := services[dependency]; !exists {
				return fmt.Errorf("service %q depends on unknown service %q", id, dependency)
			}
		}
	}
	states := map[string]uint8{}
	var visit func(string) error
	visit = func(id string) error {
		switch states[id] {
		case 1:
			return fmt.Errorf("service dependency graph contains a cycle at %q", id)
		case 2:
			return nil
		}
		states[id] = 1
		dependencies := append([]string(nil), services[id].DependsOn...)
		sort.Strings(dependencies)
		for _, dependency := range dependencies {
			if err := visit(dependency); err != nil {
				return err
			}
		}
		states[id] = 2
		return nil
	}
	for _, id := range serviceIDs {
		if err := visit(id); err != nil {
			return err
		}
	}

	if len(metadata.BaselineServices) == 0 {
		return fmt.Errorf("baselineServices must not be empty")
	}
	roots := map[string]string{}
	for _, root := range metadata.BaselineServices {
		if _, exists := services[root]; !exists {
			return fmt.Errorf("baseline service %q is absent from the default graph", root)
		}
		if previous, exists := roots[root]; exists {
			return fmt.Errorf("service root %q is declared by both %s and baselineServices", root, previous)
		}
		roots[root] = "baselineServices"
	}
	const expectedCount = 3
	if len(metadata.OptionalComponents) != expectedCount {
		return fmt.Errorf("optionalComponents must declare exactly workflow, mcp, and studio")
	}
	componentIDs := make([]string, 0, len(metadata.OptionalComponents))
	for id := range metadata.OptionalComponents {
		componentIDs = append(componentIDs, id)
	}
	sort.Strings(componentIDs)
	for _, componentID := range componentIDs {
		if componentID != "workflow" && componentID != "mcp" && componentID != "studio" {
			return fmt.Errorf("optionalComponents contains unknown capability %q", componentID)
		}
		componentRoots := metadata.OptionalComponents[componentID]
		if len(componentRoots) == 0 {
			return fmt.Errorf("optional component %q must declare at least one service root", componentID)
		}
		for _, root := range componentRoots {
			if _, exists := services[root]; !exists {
				return fmt.Errorf("optional component %q references service %q absent from the default graph", componentID, root)
			}
			if previous, exists := roots[root]; exists {
				return fmt.Errorf("service root %q is declared by both %s and optional component %q", root, previous, componentID)
			}
			roots[root] = "optional component " + componentID
		}
	}
	for _, required := range []string{"workflow", "mcp", "studio"} {
		if _, exists := metadata.OptionalComponents[required]; !exists {
			return fmt.Errorf("optionalComponents is missing capability %q", required)
		}
	}
	return nil
}

// CheckCompatibility is the runtime decision boundary for the release-owned
// matrix. Package ranges remain useful for plugin/provider declarations, but
// platform, SDK and binary selection is accepted only when the candidate
// labels are explicitly related in the sealed index.
func CheckCompatibility(source Catalog, platformVersion, sdkVersion, binaryID, os, arch string, policy contracts.CompatibilityPolicy) error {
	if source.Compatibility == nil {
		return fmt.Errorf("release index has no compatibility matrix")
	}
	platformID := "platform@" + platformVersion
	platform, ok := compatibilityLabel(source.Compatibility.Labels, platformID, "platform")
	if !ok {
		return fmt.Errorf("compatibility matrix has no platform label %q", platformID)
	}
	if sdkVersion != "" {
		sdkID := "sdk@" + sdkVersion
		compatible, err := requiresCompatibleLabel(platform, sdkID, sdkVersion, policy)
		if err != nil {
			return fmt.Errorf("compatibility matrix relation for %s: %w", sdkID, err)
		}
		if _, ok := compatibilityLabel(source.Compatibility.Labels, sdkID, "sdk"); !ok || !compatible {
			return fmt.Errorf("compatibility matrix does not relate %s to %s", platformID, sdkID)
		}
	}
	if binaryID != "" {
		binary, ok := compatibilityBinaryLabel(source.Compatibility.Labels, Binary{ID: binaryID, OS: os, Arch: arch}, platformID)
		if !ok || (sdkVersion != "" && !requiresLabel(binary, "sdk@"+sdkVersion)) {
			return fmt.Errorf("compatibility matrix does not relate binary %s to the selected platform/SDK", binaryID)
		}
	}
	return nil
}

func requiresCompatibleLabel(label CompatibilityLabel, wanted, version string, policy contracts.CompatibilityPolicy) (bool, error) {
	var candidate semrange.Version
	candidateParsed := false
	for _, relation := range label.Requires {
		if relation.Label == wanted {
			return true, nil
		}
		if policy == contracts.PolicyCompatible && relation.Constraint != "" {
			rangeValue, err := semrange.ParseRange(relation.Constraint)
			if err != nil {
				return false, err
			}
			if !candidateParsed {
				candidate, err = semrange.ParseVersion(version)
				if err != nil {
					return false, err
				}
				candidateParsed = true
			}
			if rangeValue.Satisfies(candidate) {
				return true, nil
			}
		}
	}
	return false, nil
}

// PlatformSDKVersion returns the SDK version related to platformVersion in the
// compatibility matrix, or empty string if no exact relation exists.
func PlatformSDKVersion(source Catalog, platformVersion string) string {
	if source.Compatibility != nil {
		platformLabel := "platform@" + platformVersion
		for _, label := range source.Compatibility.Labels {
			if label.ID != platformLabel {
				continue
			}
			for _, relation := range label.Requires {
				if strings.HasPrefix(relation.Label, "sdk@") {
					return strings.TrimPrefix(relation.Label, "sdk@")
				}
			}
		}
	}
	return ""
}

func validateComponentRanges(component Component) error {
	if _, err := semrange.ParseRange(component.PlatformRange); err != nil {
		return fmt.Errorf("component %s platform range is invalid: %w", component.ID, err)
	}
	if _, err := semrange.ParseRange(component.SDKRange); err != nil {
		return fmt.Errorf("component %s SDK range is invalid: %w", component.ID, err)
	}
	return nil
}

func compatibilityLabel(labels []CompatibilityLabel, id, kind string) (CompatibilityLabel, bool) {
	for _, label := range labels {
		if label.ID == id && label.Kind == kind {
			return label, true
		}
	}
	return CompatibilityLabel{}, false
}

func compatibilityBinaryLabel(labels []CompatibilityLabel, binary Binary, platformID string) (CompatibilityLabel, bool) {
	for _, label := range labels {
		wantedID := fmt.Sprintf("binary:%s@%s:%s/%s", binary.ID, label.Version, binary.OS, binary.Arch)
		if label.Kind == "binary" && label.ArtifactID == binary.ID && label.ID == wantedID && requiresLabel(label, platformID) {
			return label, true
		}
	}
	return CompatibilityLabel{}, false
}

func requiresLabel(label CompatibilityLabel, wanted string) bool {
	for _, relation := range label.Requires {
		if relation.Label == wanted {
			return true
		}
	}
	return false
}

func validateCompatibility(matrix CompatibilityMatrix, source Catalog) error {
	if matrix.Schema != CompatibilitySchema {
		return fmt.Errorf("unsupported compatibility matrix schema %q", matrix.Schema)
	}
	if len(matrix.Labels) == 0 {
		return fmt.Errorf("compatibility matrix contains no labels")
	}
	known := map[string]bool{}
	for _, label := range matrix.Labels {
		if label.ID == "" || label.Kind == "" || label.ArtifactID == "" || label.Version == "" || label.Status == "" || len(label.ValidatedBy) == 0 {
			return fmt.Errorf("compatibility label must declare id, kind, artifactId, version, status and validation evidence")
		}
		if known[label.ID] {
			return fmt.Errorf("duplicate compatibility label %q", label.ID)
		}
		known[label.ID] = true
		if !compatibilityArtifactExists(source, label) {
			return fmt.Errorf("compatibility label %q references absent %s artifact %q@%s", label.ID, label.Kind, label.ArtifactID, label.Version)
		}
	}
	for _, label := range matrix.Labels {
		for _, relation := range label.Requires {
			if _, err := semrange.ParseRange(relation.Constraint); err != nil {
				return fmt.Errorf("compatibility relation %s -> %s has invalid range: %w", label.ID, relation.Label, err)
			}
		}
		for _, relation := range label.Requires {
			if !known[relation.Label] {
				return fmt.Errorf("compatibility label %q references absent label %q", label.ID, relation.Label)
			}
		}
	}
	sdkByVersion := make(map[string]Component, len(source.SDKs))
	for _, sdk := range source.SDKs {
		sdkByVersion[sdk.Version] = sdk
	}
	for _, platform := range source.Platforms {
		platformID := "platform@" + platform.Version
		platformLabel, ok := compatibilityLabel(matrix.Labels, platformID, "platform")
		if !ok {
			return fmt.Errorf("compatibility matrix has no platform label %q", platformID)
		}
		var sdks []Component
		for _, relation := range platformLabel.Requires {
			if !strings.HasPrefix(relation.Label, "sdk@") {
				continue
			}
			version := strings.TrimPrefix(relation.Label, "sdk@")
			sdk, exists := sdkByVersion[version]
			if !exists {
				return fmt.Errorf("platform %s compatibility label %q relates absent SDK version %q", platform.Version, platformID, version)
			}
			sdks = append(sdks, sdk)
		}
		if len(sdks) == 0 {
			return fmt.Errorf("platform %s compatibility label %q has no SDK relation", platform.Version, platformID)
		}
		for _, shipped := range platform.Binaries {
			binary, ok := compatibilityBinaryLabel(matrix.Labels, shipped, platformID)
			if !ok {
				return fmt.Errorf("compatibility matrix does not relate shipped binary %s to platform %s", shipped.ID, platform.Version)
			}
			for _, sdk := range sdks {
				if !requiresLabel(binary, "sdk@"+sdk.Version) {
					return fmt.Errorf("compatibility matrix does not relate shipped binary %s to SDK %s for platform %s", shipped.ID, sdk.Version, platform.Version)
				}
			}
		}
	}
	return nil
}

func compatibilityArtifactExists(source Catalog, label CompatibilityLabel) bool {
	switch label.Kind {
	case "platform":
		for _, value := range source.Platforms {
			if value.ID == label.ArtifactID && value.Version == label.Version {
				return true
			}
		}
	case "sdk":
		for _, value := range source.SDKs {
			if value.ID == label.ArtifactID && value.Version == label.Version {
				return true
			}
		}
	case "binary":
		for _, platform := range source.Platforms {
			for _, value := range platform.Binaries {
				if value.ID == label.ArtifactID {
					return true
				}
			}
		}
	}
	return false
}

func Verify(source Catalog) error {
	if source.Digest == "" {
		return &indexGateError{gate: "digest", expected: "non-empty SHA-256 digest", actual: "missing", err: fmt.Errorf("release index digest is required")}
	}
	expected := source.Digest
	source.Digest = ""
	if err := Validate(source); err != nil {
		return err
	}
	actual, err := digest(source)
	if err != nil {
		return err
	}
	if !strings.EqualFold(expected, actual) {
		return &indexGateError{gate: "digest", expected: expected, actual: actual,
			err: contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "The release index digest does not match its content.", indexInvalidHint,
				fmt.Errorf("release index digest mismatch"))}
	}
	return nil
}

func digest(source Catalog) (string, error) {
	// Release tooling canonicalizes ordering, so semantically identical exports
	// produce one auditable index digest independent of filesystem ordering.
	sort.Slice(source.Platforms, func(i, j int) bool {
		return source.Platforms[i].ID+source.Platforms[i].Version < source.Platforms[j].ID+source.Platforms[j].Version
	})
	sort.Slice(source.SDKs, func(i, j int) bool {
		return source.SDKs[i].ID+source.SDKs[i].Version < source.SDKs[j].ID+source.SDKs[j].Version
	})
	sort.Slice(source.Plugins, func(i, j int) bool {
		return source.Plugins[i].ID+source.Plugins[i].Version < source.Plugins[j].ID+source.Plugins[j].Version
	})
	sort.Slice(source.Adapters, func(i, j int) bool {
		return source.Adapters[i].ID+source.Adapters[i].Version < source.Adapters[j].ID+source.Adapters[j].Version
	})
	sort.Slice(source.MarketplaceDefaults, func(i, j int) bool {
		left, right := source.MarketplaceDefaults[i], source.MarketplaceDefaults[j]
		return left.PlatformVersion+left.ID+left.Package < right.PlatformVersion+right.ID+right.Package
	})
	data, err := json.Marshal(source)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

func findPlatform(values []PlatformBundle, version string) (PlatformBundle, bool) {
	for _, value := range values {
		if value.Version == version {
			return value, true
		}
	}
	return PlatformBundle{}, false
}

// PlatformBundle is released atomically: core, official services, defaults and
// compatible binaries are one platform decision, not independently guessed.
type PlatformBundle struct {
	ID           string `json:"id"`
	Version      string `json:"version"`
	ReleaseNotes string `json:"releaseNotes,omitempty"`
	Package      string `json:"package"`
	SHA256       string `json:"sha256"`
	Tarball      string `json:"tarball"`
	SizeBytes    int64  `json:"sizeBytes,omitempty"`
	SDKRange     string `json:"sdkRange,omitempty"`
	// MinLauncherVersion is the oldest kb-create launcher allowed to install
	// this platform. Empty means no constraint.
	MinLauncherVersion string                            `json:"minLauncherVersion,omitempty"`
	Profiles           map[string]contracts.ServiceGraph `json:"profiles"`
	// ServiceSelection describes the sealed roots used to derive a minimal
	// graph for explicit optional-component requests. Nil marks a legacy index.
	ServiceSelection *ServiceSelectionMetadata `json:"serviceSelection,omitempty"`
	// Host is how the launcher runs this platform: the one supervised host
	// process. Every platform bundle declares it; there is no other runner.
	Host             *contracts.HostSpec                 `json:"host,omitempty"`
	Requires         []Requirement                       `json:"requires,omitempty"`
	Config           []ConfigRequirement                 `json:"config,omitempty"`
	Binaries         []Binary                            `json:"binaries,omitempty"`
	Members          []Component                         `json:"members,omitempty"`
	AdapterRefs      []AdapterRef                        `json:"adapterRefs"`
	RuntimeArtifacts []contracts.PlatformRuntimeArtifact `json:"runtimeArtifacts,omitempty"`
}

// AdapterRef binds a globally deduplicated adapter metadata row to the exact
// platform release whose stage declared that adapter as available.
type AdapterRef struct {
	ID      string `json:"id"`
	Package string `json:"package"`
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

// ServiceSelectionMetadata is release-owned topology metadata. Baseline
// services are always retained; selected optional components contribute roots
// whose declared DependsOn dependencies are closed transitively.
type ServiceSelectionMetadata struct {
	BaselineServices   []string            `json:"baselineServices"`
	OptionalComponents map[string][]string `json:"optionalComponents"`
}

// ServiceSelectionMetadata is release-owned topology metadata. Baseline
// services are always retained; selected optional components contribute roots
// whose declared DependsOn dependencies are closed transitively.
type ServiceSelectionMetadata struct {
	BaselineServices   []string            `json:"baselineServices"`
	OptionalComponents map[string][]string `json:"optionalComponents"`
}

// Binary is release-owned tooling required by a platform bundle. URLs and
// hashes are immutable release assets, never guessed from a "latest" tag.
type Binary struct {
	ID        string `json:"id"`
	OS        string `json:"os"`
	Arch      string `json:"arch"`
	URL       string `json:"url"`
	SHA256    string `json:"sha256"`
	Filename  string `json:"filename"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
}

type Component struct {
	ID            string              `json:"id"`
	Version       string              `json:"version"`
	Package       string              `json:"package"`
	SHA256        string              `json:"sha256"`
	Tarball       string              `json:"tarball"`
	SizeBytes     int64               `json:"sizeBytes,omitempty"`
	PlatformRange string              `json:"platformRange,omitempty"`
	SDKRange      string              `json:"sdkRange,omitempty"`
	Requires      []Requirement       `json:"requires,omitempty"`
	Config        []ConfigRequirement `json:"config,omitempty"`
}

type Adapter struct {
	Component
	Provides            []string                      `json:"provides"`
	DefaultFor          []string                      `json:"defaultFor,omitempty"`
	RuntimeDependencies []contracts.RuntimeDependency `json:"runtimeDependencies,omitempty"`
}

type Requirement = contracts.Requirement

// ConfigRequirement is exported from a selected artifact manifest. It is the
// only authority allowed to map a scenario/CI answer into generated config.
type ConfigRequirement = contracts.ConfigRequirement
