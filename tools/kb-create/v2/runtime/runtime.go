// Package runtime is the autonomous V2 application boundary. It accepts an
// already resolved plan, applies exact artifacts, renders its projections,
// verifies the resolved service graph and only then commits a receipt.
package runtime

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/doctor"
	"github.com/kb-labs/create/v2/installed"
	"github.com/kb-labs/create/v2/lifecycle"
	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/render"
	"github.com/kb-labs/create/v2/secrets"
	"github.com/kb-labs/create/v2/verify"
	"github.com/kb-labs/create/v2/versionroot"
)

type ArtifactInstaller interface {
	Prepare([]contracts.Artifact) (contracts.PreparedArtifacts, error)
	Install([]contracts.Artifact) error
	Restore(contracts.ResolvedInstallPlan, contracts.ResolvedInstallPlan) error
}

// PlanArtifactInstaller handles selected platform runtime inventory separately
// from install roots while keeping both under the same verified transaction.
type PlanArtifactInstaller interface {
	PreparePlan(contracts.ResolvedInstallPlan) (contracts.PreparedArtifacts, error)
	InstallPlanWithProgress(contracts.ResolvedInstallPlan, func(string, bool) error) error
}
type ProgressArtifactInstaller interface {
	InstallWithProgress([]contracts.Artifact, func(string, bool) error) error
}
type ArtifactUninstaller interface {
	Uninstall([]contracts.Artifact) error
}

// HostStarter starts the resolved host and returns the stop operation used to
// clean up if the remaining apply verification fails.
type HostStarter interface {
	Start(ctx context.Context, host contracts.HostSpec) (func() error, error)
}

// HostProbe performs a temporary start/health/stop check for an update whose
// previous running state must remain unchanged until its swap succeeds.
type HostProbe interface {
	Probe(ctx context.Context, host contracts.HostSpec) error
}

// MarketplaceBootstrapper provisions release-pinned Marketplace-owned defaults
// into the inactive platform stage and verifies them before host activation.
type MarketplaceBootstrapper interface {
	Bootstrap(context.Context, string, []contracts.MarketplacePackagePin, []marketplace.PreservedEntry, []contracts.Artifact, []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error)
}

type Clock interface{ Now() time.Time }

// Progress events describe work performed by the shared apply engine. Frontends
// may render them for people or ignore them for machine calls.
type ProgressEvent struct {
	Phase string
	Start bool
}

type ProgressSink interface{ Emit(ProgressEvent) error }

type systemClock struct{}

func (systemClock) Now() time.Time { return time.Now().UTC() }

type Dependencies struct {
	Context                     context.Context
	Artifacts                   ArtifactInstaller
	Host                        HostStarter
	Probe                       HostProbe
	SnapshotSourceRoot          string
	MarketplaceLockSourceRoot   string
	MarketplaceBootstrap        MarketplaceBootstrapper
	MarketplacePreservedEntries []marketplace.PreservedEntry
	MarketplaceOwnershipPins    []contracts.MarketplacePackagePin
	Clock                       Clock
	// CorrelationID is supplied by a frontend; it is persisted verbatim in the
	// receipt and must be safe to disclose in a diagnostic bundle.
	CorrelationID string
	Secrets       *secrets.Store
	Progress      ProgressSink
}

func installerSnapshots(platformRoot string) (string, error) {
	layout, err := versionroot.ForPlatformPath(platformRoot)
	if err != nil {
		return "", err
	}
	return layout.SnapshotsDir(), nil
}

// Apply is the one V2 fresh-install operation. It deliberately has no
// dependency on legacy manifests, state or package scanning.
func Apply(ctx context.Context, plan contracts.ResolvedInstallPlan, deps Dependencies) (contracts.InstallReceipt, error) {
	return apply(ctx, plan, deps, nil)
}

func apply(ctx context.Context, plan contracts.ResolvedInstallPlan, deps Dependencies, prepared contracts.PreparedArtifacts) (contracts.InstallReceipt, error) {
	emit := func(phase string, start bool) error {
		if deps.Progress != nil {
			return deps.Progress.Emit(ProgressEvent{Phase: phase, Start: start})
		}
		return nil
	}
	if plan.Schema != contracts.ResolvedPlanSchema {
		return contracts.InstallReceipt{}, fmt.Errorf("apply resolved plan: unsupported schema %q", plan.Schema)
	}
	if err := contracts.ValidatePlanArtifactIdentities(plan); err != nil {
		return contracts.InstallReceipt{}, err
	}
	if deps.Artifacts == nil {
		return contracts.InstallReceipt{}, fmt.Errorf("apply resolved plan: artifact installer is required")
	}
	installationID, err := installationID(plan.Request.PlatformRoot, deps.Secrets)
	if err != nil {
		return contracts.InstallReceipt{}, err
	}
	var launchHost *contracts.HostSpec
	if plan.Host != nil {
		declared := *plan.Host
		declared.Env = make(map[string]string, len(plan.Host.Env)+1)
		for key, value := range plan.Host.Env {
			declared.Env[key] = value
		}
		declared.Env["KB_INSTALLATION_ID"] = installationID
		launchHost = &declared
	}
	if err := verifySecrets(plan, deps.Secrets); err != nil {
		return contracts.InstallReceipt{}, err
	}
	previousProjections, err := captureProjections(plan.Request.PlatformRoot)
	if err != nil {
		return contracts.InstallReceipt{}, fmt.Errorf("preserve previous install projections: %w", err)
	}
	if deps.Secrets != nil {
		if err := deps.Secrets.BindEnvironments(plan.ConfigPatches); err != nil {
			return contracts.InstallReceipt{}, fmt.Errorf("bind secrets to service environment: %w", err)
		}
	}
	var artifactErr error
	if prepared != nil {
		artifactErr = prepared.Install(func(phase string, start bool) error { return emit(phase, start) })
	} else if planInstaller, ok := deps.Artifacts.(PlanArtifactInstaller); ok {
		artifactErr = planInstaller.InstallPlanWithProgress(plan, emit)
	} else if phased, ok := deps.Artifacts.(ProgressArtifactInstaller); ok {
		artifactErr = phased.InstallWithProgress(plan.Artifacts, emit)
	} else {
		if err := emit("Download and verify artifacts / install packages", true); err != nil {
			return contracts.InstallReceipt{}, fmt.Errorf("report apply progress: %w", err)
		}
		artifactErr = deps.Artifacts.Install(plan.Artifacts)
		if err := emit("Download and verify artifacts / install packages", false); err != nil {
			artifactErr = errors.Join(artifactErr, err)
		}
	}
	if artifactErr != nil {
		return contracts.InstallReceipt{}, fmt.Errorf("apply exact artifacts: %w", artifactErr)
	}
	// core-discovery's plugin registry reads .kb/marketplace.lock, not the
	// resolved plan — without this, every installed plugin/adapter is on
	// disk but invisible to the running platform (empty registry at /ready).
	if err := marketplace.WriteLock(plan.Request.PlatformRoot, deps.MarketplaceLockSourceRoot,
		plan.Artifacts, now(deps.Clock)); err != nil {
		_ = previousProjections.Restore()
		return contracts.InstallReceipt{}, fmt.Errorf("write marketplace lock: %w", err)
	}
	if plan.Host != nil {
		if err := emit("Render config", true); err != nil {
			return contracts.InstallReceipt{}, errors.Join(fmt.Errorf("report apply progress: %w", err), previousProjections.Restore())
		}
		if _, err := render.Write(plan); err != nil {
			progressErr := emit("Render config", false)
			_ = previousProjections.Restore()
			return contracts.InstallReceipt{}, fmt.Errorf("render resolved projections: %w", errors.Join(err, progressErr))
		}
		if err := emit("Render config", false); err != nil {
			return contracts.InstallReceipt{}, errors.Join(fmt.Errorf("report apply progress: %w", err), previousProjections.Restore())
		}
	}
	marketplaceInstalls, err := bootstrapMarketplaceDefaults(ctx, plan, deps.MarketplaceBootstrap, deps.MarketplacePreservedEntries)
	if err != nil {
		return contracts.InstallReceipt{}, errors.Join(err, previousProjections.Restore())
	}
	if len(marketplaceInstalls) > 0 {
		if err := installed.RepairRelinkedProjections(plan.Request.PlatformRoot, plan.Artifacts); err != nil {
			_ = previousProjections.Restore()
			return contracts.InstallReceipt{}, fmt.Errorf("repair relinked manifest projections: %w", err)
		}
	}
	// The Marketplace one-shot command owns the new Marketplace entries in the
	// lock. Re-projecting platform artifacts afterwards preserves those entries.
	if err := marketplace.WriteLock(plan.Request.PlatformRoot, plan.Request.PlatformRoot,
		plan.Artifacts, now(deps.Clock)); err != nil {
		_ = previousProjections.Restore()
		return contracts.InstallReceipt{}, fmt.Errorf("write marketplace lock: %w", err)
	}
	now := now(deps.Clock)
	var stopHost func() error
	if (deps.Host != nil || deps.Probe != nil) && plan.Host != nil {
		if err := emit("Start host", true); err != nil {
			return contracts.InstallReceipt{}, errors.Join(fmt.Errorf("report apply progress: %w", err), previousProjections.Restore())
		}
		var stop func() error
		var startErr error
		if deps.Host != nil {
			stop, startErr = deps.Host.Start(ctx, *launchHost)
		} else if deps.Probe != nil {
			startErr = deps.Probe.Probe(ctx, *launchHost)
		}
		if startErr != nil {
			progressErr := emit("Start host", false)
			return contracts.InstallReceipt{}, errors.Join(fmt.Errorf("start the resolved host: %w", errors.Join(startErr, progressErr)), previousProjections.Restore())
		}
		stopHost = stop
		if err := emit("Start host", false); err != nil {
			return contracts.InstallReceipt{}, stopFailedHost(stopHost, errors.Join(fmt.Errorf("report apply progress: %w", err), previousProjections.Restore()))
		}
	}
	if err := emit("Verify installation", true); err != nil {
		return contracts.InstallReceipt{}, stopFailedHost(stopHost, errors.Join(fmt.Errorf("report apply progress: %w", err), previousProjections.Restore()))
	}
	check, err := verify.Run(plan, now)
	if err != nil {
		progressErr := emit("Verify installation", false)
		return contracts.InstallReceipt{}, stopFailedHost(stopHost, errors.Join(fmt.Errorf("verify installation: %w", errors.Join(err, progressErr)), previousProjections.Restore()))
	}
	if err := emit("Verify installation", false); err != nil {
		return contracts.InstallReceipt{}, stopFailedHost(stopHost, errors.Join(fmt.Errorf("report apply progress: %w", err), previousProjections.Restore()))
	}
	result := contracts.InstallReceipt{Schema: contracts.ReceiptSchema, ID: receiptID(plan.PlanHash, now), InstallationID: installationID, CreatedAt: now, CorrelationID: deps.CorrelationID, Plan: plan, Verification: check, MarketplaceInstalls: marketplaceInstalls}
	if previous, readErr := receipt.Read(plan.Request.PlatformRoot); readErr == nil {
		result.ProjectSelectedPath = previous.ProjectSelectedPath
		result.ProjectID = previous.ProjectID
		result.ProjectCanonicalPath = previous.ProjectCanonicalPath
	} else if !os.IsNotExist(readErr) {
		return contracts.InstallReceipt{}, stopFailedHost(stopHost, fmt.Errorf("read prior project identity from receipt: %w", readErr))
	}
	if err := receipt.Write(plan.Request.PlatformRoot, result); err != nil {
		return contracts.InstallReceipt{}, stopFailedHost(stopHost, errors.Join(fmt.Errorf("commit verified receipt: %w", err), previousProjections.Restore()))
	}
	return result, nil
}

// LocalizeMarketplaceNpmPins returns a copy of pins with npm-kind package
// source URLs (and marketplace-owned npm runtime dependency source URLs)
// rewritten to npmURL when npmURL is non-empty. Registry-kind signed pins and
// platform-owned dependencies are left untouched, and the input slice is never
// mutated so sealed catalog provenance checks remain exact.
func LocalizeMarketplaceNpmPins(pins []contracts.MarketplacePackagePin, npmURL string) []contracts.MarketplacePackagePin {
	localized := make([]contracts.MarketplacePackagePin, len(pins))
	for index, pin := range pins {
		if npmURL != "" && pin.Source.Kind == "npm" {
			pin.Source.URL = npmURL
		}
		if len(pin.RuntimeDependencies) > 0 {
			deps := make([]contracts.RuntimeDependency, len(pin.RuntimeDependencies))
			for depIndex, dep := range pin.RuntimeDependencies {
				if dep.Source != nil {
					source := *dep.Source
					if npmURL != "" && dep.Owner == "marketplace" && source.Kind == "npm" {
						source.URL = npmURL
					}
					dep.Source = &source
				}
				deps[depIndex] = dep
			}
			pin.RuntimeDependencies = deps
		}
		localized[index] = pin
	}
	return localized
}

func bootstrapMarketplaceDefaults(ctx context.Context, plan contracts.ResolvedInstallPlan, bootstrapper MarketplaceBootstrapper, preserved []marketplace.PreservedEntry) ([]contracts.MarketplaceInstallRecord, error) {
	if len(plan.MarketplaceDefaults) == 0 && len(preserved) == 0 {
		return nil, nil
	}
	effectivePins := LocalizeMarketplaceNpmPins(plan.MarketplaceDefaults, plan.MarketplaceNpmURL)
	managedCandidate := make(map[string]bool, len(effectivePins))
	for _, pin := range effectivePins {
		managedCandidate[pin.ID] = true
	}
	filtered := make([]marketplace.PreservedEntry, 0, len(preserved))
	for _, entry := range preserved {
		if entry.Entry.ManagedBy == "release-default" {
			stillDefault := managedCandidate[entry.ID]
			if !stillDefault || entry.Kind != "adapter" {
				continue
			}
		}
		filtered = append(filtered, entry)
	}
	preserved = filtered
	if len(effectivePins) == 0 && len(preserved) == 0 {
		return nil, nil
	}
	preservedByID := make(map[string]marketplace.PreservedEntry, len(preserved))
	for _, entry := range preserved {
		preservedByID[entry.ID] = entry
	}
	for _, pin := range effectivePins {
		if old, exists := preservedByID[pin.ID]; exists {
			entry := old.Entry
			sameIdentity := old.Kind == "adapter" && old.Package == pin.Package && entry.Version == pin.Version && entry.Integrity == pin.Integrity && entry.MarketplaceSource == pin.Source.Kind && entry.MarketplaceSourceURL == pin.Source.URL && old.ArchiveSHA256() == pin.SHA256
			if !sameIdentity && entry.ManagedBy != "release-default" {
				return nil, contracts.MarketplaceInstallDiagnostic(pin.Package+"@"+pin.Version, pin.Source.Kind, fmt.Errorf("candidate default conflicts with the exact active Marketplace entry %q", pin.ID))
			}
			if entry.ManagedBy == "release-default" && (old.Kind != "adapter" || entry.Source != "marketplace") {
				return nil, contracts.MarketplaceInstallDiagnostic(pin.Package+"@"+pin.Version, pin.Source.Kind, fmt.Errorf("active release-default ownership marker for %q is invalid", pin.ID))
			}
		}
	}
	if bootstrapper == nil {
		return nil, contracts.MarketplaceInstallDiagnostic("the release-pinned default adapters", "configured Marketplace sources", fmt.Errorf("Marketplace bootstrap executor is unavailable"))
	}
	sealed := make([]contracts.Artifact, 0, len(plan.Artifacts))
	for _, artifact := range plan.Artifacts {
		if artifact.IsBinary() || artifact.Package == "" {
			continue
		}
		if artifact.Kind == "plugin" || artifact.Kind == "adapter" || artifact.Registry == "plugin" || artifact.Registry == "adapter" {
			continue
		}
		sealed = append(sealed, artifact)
	}
	installed, err := bootstrapper.Bootstrap(ctx, plan.Request.PlatformRoot, effectivePins, preserved, sealed, plan.PlatformRuntimeArtifacts)
	if err != nil {
		var busy *marketplace.MutationBusyError
		if errors.As(err, &busy) {
			return nil, marketplace.MutationBusyDiagnostic(err)
		}
		var diagnostic *diag.Diag
		if errors.As(err, &diagnostic) && diagnostic.Code == contracts.CodeMarketplaceInstallFailed {
			return nil, diagnostic
		}
		return nil, contracts.MarketplaceInstallDiagnostic("the release-pinned default adapters", "configured Marketplace sources", err)
	}
	if len(installed) != len(effectivePins) {
		return nil, contracts.MarketplaceInstallDiagnostic("the release-pinned default adapters", "Marketplace bootstrap result", fmt.Errorf("Marketplace returned %d installed records for %d exact pins", len(installed), len(effectivePins)))
	}
	installedByID := make(map[string]contracts.MarketplaceInstallRecord, len(installed))
	for _, result := range installed {
		if result.ID == "" {
			return nil, contracts.MarketplaceInstallDiagnostic("the release-pinned default adapters", "Marketplace bootstrap result", fmt.Errorf("Marketplace returned an installed record without an identity"))
		}
		if _, duplicate := installedByID[result.ID]; duplicate {
			return nil, contracts.MarketplaceInstallDiagnostic("the release-pinned default adapters", "Marketplace bootstrap result", fmt.Errorf("Marketplace returned duplicate installed record %q", result.ID))
		}
		installedByID[result.ID] = result
	}
	for _, pin := range effectivePins {
		result, exists := installedByID[pin.ID]
		if !exists {
			return nil, contracts.MarketplaceInstallDiagnostic(pin.Package+"@"+pin.Version, pin.Source.Kind, fmt.Errorf("Marketplace result omitted sealed package identity %q", pin.ID))
		}
		if result.ID != pin.ID || result.Package != pin.Package || result.Version != pin.Version || result.SHA256 != pin.SHA256 || result.Integrity != pin.Integrity || result.Source != pin.Source.Kind || result.SourceURL != pin.Source.URL || result.PrimaryKind != "adapter" || result.SignatureStatus == "" {
			return nil, contracts.MarketplaceInstallDiagnostic(pin.Package+"@"+pin.Version, pin.Source.Kind, fmt.Errorf("Marketplace result did not match the sealed package identity, version, digest, integrity or source"))
		}
		if result.Spec == "" {
			result.Spec = pin.Package + "@" + pin.Version
		}
		installedByID[pin.ID] = result
	}
	installed = installed[:0]
	for _, pin := range effectivePins {
		installed = append(installed, installedByID[pin.ID])
	}
	byID := make(map[string]contracts.MarketplaceInstallRecord, len(preserved)+len(installed))
	for _, entry := range preserved {
		byID[entry.ID] = contracts.MarketplaceInstallRecord{
			ID: entry.ID, Package: entry.Package, Spec: entry.Package + "@" + entry.Entry.Version,
			Version: entry.Entry.Version, SHA256: entry.ArchiveSHA256(), Integrity: entry.Entry.Integrity,
			PrimaryKind: entry.Kind, Source: entry.Entry.MarketplaceSource, SourceURL: entry.Entry.MarketplaceSourceURL,
			SignatureStatus: entry.Entry.SignatureStatus,
		}
	}
	for _, result := range installed {
		byID[result.ID] = result
	}
	merged := make([]contracts.MarketplaceInstallRecord, 0, len(byID))
	for _, result := range byID {
		merged = append(merged, result)
	}
	sort.Slice(merged, func(i, j int) bool { return merged[i].ID < merged[j].ID })
	return merged, nil
}

func installationID(platformRoot string, store *secrets.Store) (string, error) {
	active, err := receipt.Read(platformRoot)
	if err == nil {
		if active.InstallationID == "" {
			return "", contracts.NewDiag(contracts.CodeReceiptUnavailable,
				"The active install receipt has no installation ID.",
				"Run `"+contracts.ShellCommand("kb-create", "update", "--platform-root", platformRoot)+"` or reinstall the platform, then retry.", nil)
		}
		if store != nil {
			stored, present, err := store.Get("installation.id")
			if err != nil {
				return "", fmt.Errorf("read persistent installation identity: %w", err)
			}
			if present && stored != active.InstallationID {
				return "", contracts.NewDiag(contracts.CodeReceiptUnavailable,
					"The active receipt and persistent installation ID do not match.",
					"Run `"+contracts.ShellCommand("kb-create", "update", "--platform-root", platformRoot)+"` or reinstall the platform, then retry.", nil)
			}
			if !present {
				if store.ReadOnly {
					ownerID, ownerErr := versionroot.InstallationIDForPath(platformRoot)
					if ownerErr == nil && ownerID == active.InstallationID {
						return active.InstallationID, nil
					}
					return "", fmt.Errorf("staged receipt identity is not backed by the read-only install-root identity")
				}
				if err := store.Put("installation.id", active.InstallationID); err != nil {
					return "", fmt.Errorf("persist active installation identity: %w", err)
				}
			}
		}
		return active.InstallationID, nil
	}
	if !os.IsNotExist(err) {
		return "", fmt.Errorf("read active installation identity: %w", err)
	}
	ownerID, ownerErr := versionroot.InstallationIDForPath(platformRoot)
	if ownerErr == nil {
		if store != nil {
			stored, present, readErr := store.Get("installation.id")
			if readErr != nil {
				return "", fmt.Errorf("read persistent installation identity: %w", readErr)
			}
			if present && stored != ownerID {
				return "", contracts.NewDiag(contracts.CodeReceiptUnavailable,
					"The install-root ownership record and persistent installation ID do not match.",
					"Run `"+contracts.ShellCommand("kb-create", "doctor", "--platform-root", platformRoot)+"` before continuing.", nil)
			}
			if !present {
				if err := store.Put("installation.id", ownerID); err != nil {
					return "", fmt.Errorf("persist install-root identity: %w", err)
				}
			}
		}
		return ownerID, nil
	}
	if store != nil {
		stored, present, err := store.Get("installation.id")
		if err != nil {
			return "", fmt.Errorf("read persistent installation identity: %w", err)
		}
		if present {
			return stored, nil
		}
	}
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", fmt.Errorf("generate installation identity: %w", err)
	}
	identity := hex.EncodeToString(random[:])
	if store != nil {
		if err := store.Put("installation.id", identity); err != nil {
			return "", fmt.Errorf("persist installation identity: %w", err)
		}
	}
	return identity, nil
}

func verifySecrets(plan contracts.ResolvedInstallPlan, store *secrets.Store) error {
	if len(plan.Request.SecretInputs) == 0 {
		return nil
	}
	if store == nil {
		return fmt.Errorf("apply resolved plan: secret store is required for declared secret inputs")
	}
	bootstrapCompleted, err := store.BootstrapCompleted()
	if err != nil {
		return fmt.Errorf("check first-administrator bootstrap completion: %w", err)
	}
	for _, name := range plan.Request.SecretInputs {
		if bootstrapCompleted && name == secrets.BootstrapPassword {
			continue
		}
		exists, err := store.Exists(name)
		if err != nil {
			return fmt.Errorf("check secret %s: %w", name, err)
		}
		if !exists {
			return fmt.Errorf("required secret input %s is not set", name)
		}
	}
	return nil
}

// Update creates a recovery snapshot before replacing the resolved artifact
// set. Any apply or graph-verification failure restores managed files, receipt
// and the package-manager lock state through ArtifactInstaller.Restore.
func Update(ctx context.Context, plan contracts.ResolvedInstallPlan, deps Dependencies) (contracts.InstallReceipt, contracts.Snapshot, error) {
	if err := contracts.ValidatePlanArtifactIdentities(plan); err != nil {
		return contracts.InstallReceipt{}, contracts.Snapshot{}, err
	}
	if deps.Artifacts == nil {
		return contracts.InstallReceipt{}, contracts.Snapshot{}, fmt.Errorf("update resolved plan: artifact installer is required")
	}
	var result contracts.InstallReceipt
	snapshotsDirectory, err := installerSnapshots(plan.Request.PlatformRoot)
	if err != nil {
		return contracts.InstallReceipt{}, contracts.Snapshot{}, err
	}
	snapshotSourceRoot := plan.Request.PlatformRoot
	if deps.SnapshotSourceRoot != "" {
		snapshotSourceRoot = deps.SnapshotSourceRoot
	}
	var prepared contracts.PreparedArtifacts
	if planInstaller, ok := deps.Artifacts.(PlanArtifactInstaller); ok {
		prepared, err = planInstaller.PreparePlan(plan)
	} else {
		prepared, err = deps.Artifacts.Prepare(plan.Artifacts)
	}
	if err != nil {
		return contracts.InstallReceipt{}, contracts.Snapshot{}, fmt.Errorf("stage and verify sealed artifacts before update snapshot: %w", err)
	}
	snapshot, err := lifecycle.Mutate(plan.Request.PlatformRoot, snapshotSourceRoot, snapshotsDirectory, now(deps.Clock), func() error {
		var applyErr error
		result, applyErr = apply(ctx, plan, deps, prepared)
		return applyErr
	}, nil, restorePlanArtifacts(deps.Artifacts))
	closeErr := prepared.Close()
	if err != nil {
		return contracts.InstallReceipt{}, snapshot, errors.Join(err, closeErr)
	}
	if closeErr != nil {
		return contracts.InstallReceipt{}, snapshot, fmt.Errorf("remove staged update artifacts: %w", closeErr)
	}
	result.SnapshotID = snapshot.ID
	if err := receipt.Write(plan.Request.PlatformRoot, result); err != nil {
		return contracts.InstallReceipt{}, snapshot, fmt.Errorf("attach recovery snapshot to receipt: %w", err)
	}
	return result, snapshot, nil
}

// Uninstall removes the artifacts in the verified receipt and, after teardown
// succeeds, the entire platform root. The host must already be stopped (the
// caller halts it): the installed host binary is one of the artifacts being
// removed. The recovery snapshot is retained only until teardown succeeds.
func Uninstall(platformRoot string, deps Dependencies) (contracts.Snapshot, error) {
	if deps.Artifacts == nil {
		return contracts.Snapshot{}, fmt.Errorf("uninstall: artifact installer is required")
	}
	uninstaller, ok := deps.Artifacts.(ArtifactUninstaller)
	if !ok {
		return contracts.Snapshot{}, fmt.Errorf("uninstall: artifact installer does not support removal")
	}
	layout, err := versionroot.ForPlatformPath(platformRoot)
	if err != nil {
		return contracts.Snapshot{}, err
	}
	platformRoot = layout.PlatformRoot()
	active, err := receipt.Read(platformRoot)
	if err != nil {
		return contracts.Snapshot{}, fmt.Errorf("uninstall: read active receipt: %w", err)
	}
	snapshotsDirectory, err := installerSnapshots(platformRoot)
	if err != nil {
		return contracts.Snapshot{}, err
	}
	snapshot, err := lifecycle.Mutate(platformRoot, platformRoot, snapshotsDirectory, now(deps.Clock), func() error {
		if err := uninstaller.Uninstall(active.Plan.Artifacts); err != nil {
			return err
		}
		return receipt.Delete(platformRoot)
	}, nil, restorePlanArtifacts(deps.Artifacts))
	if err != nil {
		return snapshot, err
	}
	if err := layout.RemoveOwned(); err != nil {
		return snapshot, fmt.Errorf("uninstall: remove owned installation entries: %w", err)
	}
	return snapshot, nil
}

// Rollback restores an explicit V2 snapshot and reinstalls its exact lock
// state. It never infers a target from package tags or legacy state, and it
// leaves the host to the caller (which restarts it from the restored receipt).
func Rollback(platformRoot, snapshotID string, deps Dependencies) (contracts.Snapshot, error) {
	ctx := deps.Context
	if ctx == nil {
		ctx = context.Background()
	}
	if snapshotID == "" {
		return contracts.Snapshot{}, fmt.Errorf("rollback: snapshot ID is required")
	}
	if deps.Artifacts == nil {
		return contracts.Snapshot{}, fmt.Errorf("rollback: artifact installer is required")
	}
	snapshotsDirectory, err := installerSnapshots(platformRoot)
	if err != nil {
		return contracts.Snapshot{}, err
	}
	snapshot, err := lifecycle.Rollback(platformRoot, snapshotsDirectory, snapshotID, restorePlanArtifacts(deps.Artifacts))
	if err != nil {
		return snapshot, err
	}
	active, err := receipt.Read(platformRoot)
	if err != nil {
		return snapshot, fmt.Errorf("rollback: read restored receipt: %w", err)
	}
	if err := marketplace.EnsureMarketplaceLock(platformRoot); err != nil {
		return snapshot, fmt.Errorf("rollback: initialize target Marketplace lock snapshot: %w", err)
	}
	preserved, err := marketplace.SnapshotPreservedEntriesForRestore(platformRoot)
	if err != nil {
		return snapshot, fmt.Errorf("rollback: read target Marketplace lock snapshot: %w", err)
	}
	ownershipPins := deps.MarketplaceOwnershipPins
	if ownershipPins == nil {
		ownershipPins = active.Plan.MarketplaceDefaults
	}
	hasRuntimeDependencyPins := false
	for _, pin := range active.Plan.MarketplaceDefaults {
		if len(pin.RuntimeDependencies) > 0 {
			hasRuntimeDependencyPins = true
			break
		}
	}
	if hasRuntimeDependencyPins {
		verifiedRelease, verifyErr := catalog.DecodeVerified(active.Plan.ReleaseCatalog)
		if verifyErr != nil {
			return snapshot, fmt.Errorf("rollback: target release catalog is invalid: %w", verifyErr)
		}
		targetCatalog, catalogErr := verifiedRelease.Catalog()
		if catalogErr != nil {
			return snapshot, fmt.Errorf("rollback: read target release catalog: %w", catalogErr)
		}
		if err := catalog.ValidateMarketplaceRuntimeDependencyPins(active.Plan.MarketplaceDefaults, targetCatalog.Adapters); err != nil {
			return snapshot, fmt.Errorf("rollback: target Marketplace runtime dependencies do not match the verified target release: %w", err)
		}
	}
	if deps.MarketplaceOwnershipPins != nil {
		if err := marketplace.ValidateMarketplacePinSubset(active.Plan.MarketplaceDefaults, deps.MarketplaceOwnershipPins); err != nil {
			return snapshot, fmt.Errorf("rollback: target Marketplace defaults do not match the verified target release: %w", err)
		}
	}
	if err := marketplace.ValidateReleaseDefaultOwnership(preserved, LocalizeMarketplaceNpmPins(ownershipPins, active.Plan.MarketplaceNpmURL)); err != nil {
		return snapshot, fmt.Errorf("rollback: validate target Marketplace default ownership: %w", err)
	}
	if len(active.Plan.MarketplaceDefaults) != 0 || len(preserved) != 0 {
		if deps.MarketplaceBootstrap == nil {
			return snapshot, fmt.Errorf("rollback: Marketplace bootstrap executor is unavailable for target lock restoration")
		}
		rollbackPlan := active.Plan
		rollbackPlan.Request.PlatformRoot = platformRoot
		marketplaceRecords, bootstrapErr := bootstrapMarketplaceDefaults(ctx, rollbackPlan, deps.MarketplaceBootstrap, preserved)
		if bootstrapErr != nil {
			return snapshot, fmt.Errorf("rollback: rematerialize target Marketplace entries: %w", bootstrapErr)
		}
		if len(marketplaceRecords) > 0 {
			if err := installed.RepairRelinkedProjections(platformRoot, active.Plan.Artifacts); err != nil {
				return snapshot, fmt.Errorf("rollback: repair relinked manifest projections: %w", err)
			}
		}
		active.MarketplaceInstalls = marketplaceRecords
		if err := receipt.Write(platformRoot, active); err != nil {
			return snapshot, fmt.Errorf("rollback: write restored Marketplace receipt provenance: %w", err)
		}
	}
	if _, err := verify.RunWithConfigRoot(active.Plan, now(deps.Clock), platformRoot); err != nil {
		return snapshot, fmt.Errorf("rollback: verify restored installation: %w", err)
	}
	if deps.MarketplaceLockSourceRoot != "" {
		if err := marketplace.WriteLock(platformRoot, deps.MarketplaceLockSourceRoot, active.Plan.Artifacts, now(deps.Clock)); err != nil {
			return snapshot, fmt.Errorf("rollback: write restored Marketplace lock: %w", err)
		}
	}
	return snapshot, nil
}

// DoctorFix applies only manifest-declared safe defaults under a snapshot, then
// verifies the receipt's installation. Required user input is never guessed:
// callers receive an error before any write occurs. The host reads its config
// at start, so the caller restarts it afterwards.
func DoctorFix(platformRoot string, repair doctor.RepairPlan, deps Dependencies) (contracts.Snapshot, error) {
	if len(repair.RequiredInput) != 0 {
		return contracts.Snapshot{}, fmt.Errorf("doctor fix requires %d explicit input value(s)", len(repair.RequiredInput))
	}
	active, err := receipt.Read(platformRoot)
	if err != nil {
		return contracts.Snapshot{}, fmt.Errorf("doctor fix: read active receipt: %w", err)
	}
	snapshotsDirectory, err := installerSnapshots(platformRoot)
	if err != nil {
		return contracts.Snapshot{}, err
	}
	return lifecycle.Mutate(platformRoot, platformRoot, snapshotsDirectory, now(deps.Clock), func() error {
		return doctor.ApplyDefaults(platformRoot, repair)
	}, func() error {
		_, err := verify.RunWithConfigRoot(active.Plan, now(deps.Clock), platformRoot)
		return err
	}, nil)
}

func restorePlanArtifacts(installer ArtifactInstaller) lifecycle.PackageRestore {
	return installer.Restore
}

type projectionFile struct {
	path    string
	content []byte
	mode    os.FileMode
	present bool
}

type projectionState []projectionFile

func captureProjections(platformRoot string) (projectionState, error) {
	paths := []string{filepath.Join(platformRoot, contracts.GeneratedRuntimeConfigPath()), filepath.Join(platformRoot, ".kb", "marketplace.lock")}
	state := make(projectionState, 0, len(paths))
	for _, path := range paths {
		info, err := os.Stat(path)
		if os.IsNotExist(err) {
			state = append(state, projectionFile{path: path})
			continue
		}
		if err != nil {
			return nil, err
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		state = append(state, projectionFile{path: path, content: content, mode: info.Mode().Perm(), present: true})
	}
	return state, nil
}

func (state projectionState) Restore() error {
	var failures []error
	for _, file := range state {
		if !file.present {
			if err := os.Remove(file.path); err != nil && !os.IsNotExist(err) {
				failures = append(failures, err)
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(file.path), 0o750); err != nil {
			failures = append(failures, err)
			continue
		}
		if err := os.WriteFile(file.path, file.content, file.mode); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

func stopFailedHost(stop func() error, cause error) error {
	if stop == nil {
		return cause
	}
	return errors.Join(cause, stop())
}

func now(clock Clock) time.Time {
	if clock == nil {
		return systemClock{}.Now()
	}
	return clock.Now().UTC()
}

func receiptID(planHash string, createdAt time.Time) string {
	if len(planHash) > 12 {
		planHash = planHash[:12]
	}
	return createdAt.Format("20060102T150405Z") + "-" + planHash
}
