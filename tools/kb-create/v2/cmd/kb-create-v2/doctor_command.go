package v2cli

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/doctor"
	"github.com/kb-labs/create/v2/gateway"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/installed"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/secrets"
	"github.com/kb-labs/create/v2/shim"
	"github.com/kb-labs/create/v2/supervisor"
	"github.com/kb-labs/create/v2/versionroot"
	"github.com/spf13/cobra"
)

type doctorFixResult struct {
	OK            bool              `json:"ok"`
	Operation     string            `json:"operation"`
	Findings      []doctor.Finding  `json:"findings"`
	Repair        doctor.RepairPlan `json:"repair"`
	Snapshot      map[string]any    `json:"snapshot"`
	HostRestarted bool              `json:"hostRestarted"`
}

func (doctorFixResult) doctorOperationResult() {}

type doctorOperationResult interface {
	doctorOperationResult()
}

type doctorCommandInput struct {
	Command      *cobra.Command
	PlatformRoot string
	Executable   string
	InputFile    string
	Fix          bool
	Deep         bool
	Yes          bool
	JSON         bool
	Recover      recoverRequest
	Foreground   bool
}

func executeDoctor(_ context.Context, input doctorCommandInput) (doctorOperationResult, *diag.Diag) {
	in := input
	if in.Recover.Enabled {
		if failure := in.validateRecovery(); failure != nil {
			return nil, failure
		}
	}
	root, resolveDiag := resolvePlatformRoot(in.PlatformRoot, in.Executable)
	if resolveDiag != nil {
		return nil, resolveDiag
	}
	in.PlatformRoot = root
	if _, err := (secrets.Store{PlatformRoot: root}).BootstrapCompleted(); err != nil {
		return nil, asDiag(err)
	}
	if in.Recover.Enabled {
		return executeRecover(in)
	}
	layout, layoutErr := versionroot.ForPlatformPath(root)
	if layoutErr != nil {
		return nil, unsupportedPlatformLayout(root, layoutErr)
	}
	platformRoot := layout.PlatformRoot()
	in.PlatformRoot = root
	if in.InputFile == "" {
		if _, err := receipt.Read(platformRoot); err != nil {
			var cause error
			if !errors.Is(err, os.ErrNotExist) {
				cause = err
			}
			return nil, contracts.NewDiag(contracts.CodeReceiptUnavailable, "No active installation receipt was found.", "Run `kb-create install` to create the platform, then retry `kb-create doctor`.", cause)
		}
	}
	var doctorInput doctor.Input
	var err error
	var manifestFindings []doctor.Finding
	if in.InputFile != "" {
		data, readErr := os.ReadFile(in.InputFile)
		if readErr != nil {
			return nil, contracts.NewDiag("KB_INSTALL_INPUT_REQUIRED", "doctor input could not be read", "supply a readable V2 doctor input JSON file", readErr)
		}
		doctorInput, err = doctor.Decode(data)
	} else {
		active, readErr := receipt.Read(platformRoot)
		if readErr != nil {
			err = fmt.Errorf("read active V2 receipt: %w", readErr)
		} else if active.Plan.ServiceGraph.Profile == "client" {
			doctorInput = doctor.Input{Configured: map[string]bool{}}
		} else {
			issues, inspectErr := installed.InspectProjections(platformRoot, active.Plan.Artifacts)
			if inspectErr != nil {
				err = inspectErr
			} else if len(issues) > 0 {
				manifestFindings = projectionFindings(issues)
			} else {
				doctorInput, err = automaticDoctorInput(platformRoot)
			}
		}
	}
	if err != nil {
		return nil, contracts.NewDiag("KB_INSTALL_DOCTOR_INPUT_INVALID", "installed manifest diagnostics could not be prepared", "install exact V2 artifacts that ship matching V2 manifests", err)
	}
	findings := append(doctor.Diagnose(doctorInput.Manifests, doctorInput.Configured), manifestFindings...)
	response := doctor.Response{Findings: findings, Repair: doctor.PlanRepair(findings)}
	state, stateErr := host.StateForRoot(root)
	if stateErr != nil {
		return nil, asDiag(stateErr)
	}
	home, homeErr := os.UserHomeDir()
	if homeErr != nil {
		return nil, asDiag(homeErr)
	}
	registryPath := gateway.RegistryPath(home)
	registryRoots, registryErr := (gateway.Registry{Path: registryPath, OperationRoot: root}).Read()
	gatewayIndexCorrupt := false
	if registryErr != nil {
		if in.Fix && canQuarantineCorruptGatewayIndex(registryPath, platformRoot, registryErr) {
			gatewayIndexCorrupt = true
		} else {
			return nil, asDiag(registryErr)
		}
	}
	if active, activeErr := receipt.Read(platformRoot); activeErr == nil && active.Plan.Host != nil {
		origin := recordedGatewayURL(active)
		registered := false
		if !gatewayIndexCorrupt {
			for _, row := range registryRoots {
				if row.InstallationID == active.InstallationID && row.URL == origin {
					registered = true
					break
				}
			}
		}
		if origin != "" && !registered {
			response.Findings = append(response.Findings, doctor.Finding{Code: contracts.CodeGatewayIndexUnavailable,
				Severity: doctor.SeverityError, Component: "kb-create", Path: registryPath, SafeFix: true,
				Action: "gateway-registry-row-from-receipt",
				Hint:   "Run `" + contracts.ShellCommand("kb-create", "doctor", "--fix", "--platform-root", root) + "` to restore this row from the validated installation receipt."})
			response.Repair = doctor.PlanRepair(response.Findings)
		}
	}
	staleFindings := doctor.InspectStaleStateFindings(platformRoot, state)
	var staleErrorFindings []doctor.Finding
	for _, finding := range staleFindings {
		if finding.Action == doctor.ActionClearStaleHostPID {
			staleErrorFindings = append(staleErrorFindings, finding)
		}
	}
	if len(staleErrorFindings) > 0 {
		response.Findings = append(response.Findings, staleErrorFindings...)
		response.Repair = doctor.PlanRepair(response.Findings)
	}
	hostPIDCheck, hasHostPIDIssue := doctor.InspectHostPID(platformRoot, state)
	shimClassification := shim.Classification{Kind: shim.ClassificationAbsent}
	if in.Executable != "" {
		shimClassification, err = shim.Classify(in.Executable, platformRoot)
		if err != nil {
			return nil, contracts.NewDiag(contracts.CodeOperationFailed, "the kb command ownership could not be classified", "check the launcher directory and installation layout, then retry `kb-create doctor`", err)
		}
		if shimClassification.Kind == shim.ClassificationForeign {
			response.Findings = append(response.Findings, doctor.Finding{Code: "KB_INSTALL_SHIM_DANGLING", Severity: doctor.SeverityError,
				Component: "kb-create", Path: shim.Path(in.Executable), Hint: foreignShimHint(shimClassification, root)})
		}
	}
	if active, readErr := receipt.Read(platformRoot); readErr == nil {
		response.PlatformChannel, response.PlatformVersion = active.Plan.PlatformChannel, active.Plan.ServiceGraph.PlatformVersion
		response.InstalledVersion = active.Plan.ServiceGraph.PlatformVersion
		response.Profile = active.Plan.ServiceGraph.Profile
		runningRoot := ""
		if !hasHostPIDIssue {
			if runner, runnerErr := host.NewRecordedRunner(root); runnerErr == nil {
				if truth, statusErr := supervisor.Observe(context.Background(), runner, runner.State); statusErr == nil {
					running := truth.Status
					response.RunningVersion = running.PlatformVersion
					response.PendingRestart = pendingRestart(active, running, layout.InstallRoot())
					if running.PID > 0 {
						runningRoot = running.TreeRoot
					}
				}
			}
		}
		var layoutErr error
		if in.Deep {
			layoutErr = layout.Validate()
		} else {
			layoutErr = layout.ValidateFast()
		}
		if layoutErr != nil {
			return nil, unsupportedPlatformLayout(root, layoutErr)
		}
		versions, retentionErr := layout.Retained(runningRoot)
		if retentionErr != nil {
			return nil, contracts.NewDiag(contracts.CodeOperationFailed, "retained platform versions could not be inspected", "check that the installed root and its version directory are readable, then retry `kb-create doctor`", retentionErr)
		}
		snapshots, retentionErr := receipt.ListSnapshots(layout.SnapshotsDir())
		if retentionErr != nil {
			return nil, contracts.NewDiag(contracts.CodeOperationFailed, "recovery snapshots could not be inspected", "check the V2 receipt directory, then retry `kb-create doctor`", retentionErr)
		}
		response.Retention = &doctor.RetentionReport{InstallRoot: root, PlatformRoot: platformRoot,
			VersionsDirectory: layout.VersionsDir(), SharedState: layout.SharedStateDir(), InstallerState: layout.InstallerStateDir(),
			HostState: layout.HostStateDir(),
			Versions:  versions, Snapshots: snapshots}
	}
	marketplaceSources, sourcesErr := marketplaceSourceStatus(platformRoot)
	if sourcesErr != nil {
		return nil, contracts.NewDiag(contracts.CodeApplyFailed, "The installed Marketplace source configuration could not be read.", "Run `kb-create status` to inspect the source configuration, repair the installed configuration, then retry `kb-create doctor`.", sourcesErr)
	}
	cacheRoot, cacheErr := layout.SharedRuntimePath(".kb/v2/cache")
	if cacheErr != nil {
		cacheRoot = ""
	}
	loopbackEntries, loopbackErr := doctor.InspectMarketplaceLockLoopback(platformRoot, cacheRoot)
	if loopbackErr != nil {
		return nil, contracts.NewDiag(contracts.CodeApplyFailed, "The installed Marketplace lock could not be inspected.", "Inspect `.kb/marketplace.lock`, then retry `kb-create doctor`.", loopbackErr)
	}
	response.MarketplaceLoopback = loopbackEntries
	installation := doctor.InspectInstallation(platformRoot, state)
	if in.Executable != "" && shimClassification.Kind != shim.ClassificationOwned {
		hint := "Run `" + contracts.ShellCommand("kb-create", "doctor", "--fix", "--platform-root", root) + "` to repair the command shim."
		switch shimClassification.Kind {
		case shim.ClassificationForeign:
			hint = foreignShimHint(shimClassification, root)
		case shim.ClassificationOtherInstallation:
			hint = otherInstallationShimHint(shimClassification, root)
		}
		installation.Checks = append(installation.Checks, doctor.Check{ID: "kb-command-shim", Detail: "The `kb` command shim is missing, foreign, or points to another installation.", Hint: hint})
		installation.OK = false
	}
	var platform doctor.Section
	if hasHostPIDIssue {
		if strings.Contains(hostPIDCheck.Detail, "is running") {
			platform = doctor.NewSection([]doctor.Check{{
				ID: "host-process", Code: hostPIDCheck.Code, OK: false,
				Detail: hostPIDCheck.Detail, Hint: hostPIDCheck.Hint,
			}})
		} else {
			startHint := "Run `" + contracts.ShellCommand("kb-create", "start", "--platform-root", in.PlatformRoot) + "`."
			platform = doctor.NewSection([]doctor.Check{
				{ID: "host-process", Detail: "The host is not running.", Hint: startHint},
				{ID: "adapters", Detail: "Adapter status cannot be checked while the host is stopped.", Hint: startHint},
			})
		}
	} else {
		platform = in.inspectPlatform()
	}
	response.Installation, response.Platform = &installation, &platform
	loopbackHealthy := true
	for _, entry := range loopbackEntries {
		if entry.Classification == doctor.LoopbackClassificationMissingArchive || entry.Classification == doctor.LoopbackClassificationIntegrityMismatch {
			loopbackHealthy = false
			break
		}
	}
	response.OK = !doctor.HasErrors(response.Findings) && installation.OK && platform.OK && loopbackHealthy
	response.Installed = installation.OK
	for _, check := range platform.Checks {
		if check.ID == "host-process" && check.OK {
			response.Running, response.Reachable = true, true
		}
	}
	response.Next = "kb-create install"
	if response.Installed {
		response.Next = "kb-create start"
		if response.Profile == "client" {
			response.Next = "kb auth login --gateway-url <url> --email <member>"
		}
		if response.Running {
			response.Next = "kb project add <path>"
		}
	}
	if len(manifestFindings) > 0 {
		for _, finding := range manifestFindings {
			if finding.SafeFix {
				response.Next = "kb-create doctor --fix"
				break
			}
		}
	}
	if in.Fix {
		if in.PlatformRoot == "" {
			return nil, contracts.NewDiag(contracts.CodeInputRequired, "--platform-root is required with --fix", "pass the V2 platform root that owns the active receipt", nil)
		}
		if len(staleFindings) > 0 {
			for _, finding := range staleFindings {
				if finding.Action == doctor.ActionClearStaleLock {
					response.Findings = append(response.Findings, finding)
				}
			}
			response.Repair = doctor.PlanRepair(response.Findings)
		}
		return executeDoctorFix(in, response)
	}
	status := "healthy"
	if !response.OK {
		status = "unhealthy"
	}
	return doctorCommandResult{Operation: "doctor", Status: status, MarketplaceSources: marketplaceSources, Response: response}, nil
}

func foreignShimHint(classification shim.Classification, platformRoot string) string {
	remove := contracts.ShellCommand("rm", "--", classification.Link)
	repair := contracts.ShellCommand("kb-create", "doctor", "--fix", "--platform-root", platformRoot)
	if classification.LinkIsSymlink {
		return fmt.Sprintf("The `kb` link %s points to %s. It cannot be mapped to a validated installation, so KB Labs considers it foreign and will not change it. Inspect the target first, then run %s to remove this link and %s to recreate the shim.",
			contracts.ShellCommand(classification.Link), contracts.ShellCommand(classification.Target), remove, repair)
	}
	return fmt.Sprintf("The `kb` launcher path %s is an existing file, not a link to a validated installation, so KB Labs considers it foreign and will not change it. Inspect the file first, then run %s to remove it and %s to recreate the shim.",
		contracts.ShellCommand(classification.Link), remove, repair)
}

func otherInstallationShimHint(classification shim.Classification, platformRoot string) string {
	remove := contracts.ShellCommand("rm", "--", classification.Link)
	repair := contracts.ShellCommand("kb-create", "doctor", "--fix", "--platform-root", platformRoot)
	return fmt.Sprintf("The `kb` link %s points to validated installation %s. KB Labs leaves it with that installation. To switch deliberately, inspect the target, run %s to remove this link, then run %s to recreate it for the requested installation.",
		contracts.ShellCommand(classification.Link), contracts.ShellCommand(classification.Owner), remove, repair)
}

func executeDoctorFix(input doctorCommandInput, response doctor.Response) (doctorFixResult, *diag.Diag) {
	if !input.Yes && !input.JSON && isTerminalReader(command.FromCommand(input.Command).Input()) {
		prompt := formatDoctorFixConfirmation(input.PlatformRoot, response)
		hint := "rerun `" + contracts.ShellCommand("kb-create", "doctor", "--fix", "--platform-root", input.PlatformRoot, "--yes") + "`"
		if failure := confirmDestructive(false, prompt, hint, input.Command); failure != nil {
			return doctorFixResult{}, failure
		}
	}
	if len(response.Findings) > 0 && onlySelfHealActions(response.Findings) {
		needsGateway := false
		needsStaleState := false
		for _, finding := range response.Findings {
			switch finding.Action {
			case "gateway-registry-row-from-receipt":
				needsGateway = true
			case doctor.ActionClearStaleHostPID, doctor.ActionClearStaleLock:
				needsStaleState = true
			}
		}
		if needsStaleState {
			state, err := host.StateForRoot(input.PlatformRoot)
			if err != nil {
				return doctorFixResult{}, asDiag(err)
			}
			if _, err := doctor.CleanStaleState(state); err != nil {
				return doctorFixResult{}, asDiag(err)
			}
		}
		if needsGateway {
			layout, err := versionroot.ForPlatformPath(input.PlatformRoot)
			if err != nil {
				return doctorFixResult{}, unsupportedPlatformLayout(input.PlatformRoot, err)
			}
			activeRoot, err := layout.Active()
			if err != nil {
				return doctorFixResult{}, unsupportedPlatformLayout(input.PlatformRoot, err)
			}
			active, err := receipt.Read(activeRoot)
			if err != nil {
				return doctorFixResult{}, asDiag(err)
			}
			home, err := os.UserHomeDir()
			if err != nil {
				return doctorFixResult{}, asDiag(err)
			}
			registryPath := gateway.RegistryPath(home)
			origin := recordedGatewayURL(active)
			if active.Plan.Host == nil || origin == "" {
				reason := "the validated installation receipt has no Gateway address to restore"
				failure := (gateway.Registry{Path: registryPath, OperationRoot: input.PlatformRoot}).Unavailable(reason, nil,
					"the validated installation receipt has no Gateway address to restore",
					"inspect the active receipt before rebuilding the launcher Gateway index")
				return doctorFixResult{}, failure
			}
			registry := gateway.Registry{Path: registryPath, OperationRoot: input.PlatformRoot}
			if _, readErr := registry.Read(); readErr != nil {
				if canQuarantineCorruptGatewayIndex(registryPath, activeRoot, readErr) {
					if qErr := quarantineCorruptGatewayIndex(registryPath); qErr != nil {
						return doctorFixResult{}, gatewayIndexWriteDiag(registryPath, qErr)
					}
				} else {
					return doctorFixResult{}, asDiag(readErr)
				}
			}
			if err := registry.Writer(gateway.DoctorFix).Register(activeRoot, origin); err != nil {
				return doctorFixResult{}, gatewayIndexWriteDiag(registryPath, err)
			}
		}
		return doctorFixResult{OK: true, Operation: "doctor-fix", Findings: []doctor.Finding{},
			Repair: doctor.PlanRepair(nil), Snapshot: map[string]any{}, HostRestarted: false}, nil
	}
	return input.fixDoctor(response)
}

func onlySelfHealActions(findings []doctor.Finding) bool {
	for _, finding := range findings {
		if !finding.SafeFix {
			return false
		}
		switch finding.Action {
		case "gateway-registry-row-from-receipt", doctor.ActionClearStaleHostPID, doctor.ActionClearStaleLock:
		default:
			return false
		}
	}
	return true
}

func canQuarantineCorruptGatewayIndex(registryPath, platformRoot string, registryErr error) bool {
	var typed *diag.Diag
	if !errors.As(registryErr, &typed) || typed.Code != contracts.CodeGatewayIndexUnavailable {
		return false
	}
	info, err := os.Lstat(registryPath)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	active, err := receipt.Read(platformRoot)
	if err != nil || active.Plan.Host == nil || recordedGatewayURL(active) == "" {
		return false
	}
	return true
}

func quarantineCorruptGatewayIndex(registryPath string) error {
	backup := fmt.Sprintf("%s.corrupt-%d", registryPath, time.Now().UTC().UnixNano())
	return os.Rename(registryPath, backup)
}

func gatewayIndexWriteDiag(registryPath string, err error) *diag.Diag {
	if errors.Is(err, os.ErrPermission) {
		dir := filepath.Dir(registryPath)
		failure := contracts.NewDiag(
			contracts.CodeHostStateDirUnwritable,
			fmt.Sprintf("Cannot write to the Gateway index directory %s.", dir),
			fmt.Sprintf("Fix permissions on %s or set XDG_DATA_HOME to a writable directory, then rerun `%s`.", dir, contracts.ShellCommand("kb-create", "doctor", "--fix")),
			err,
		)
		failure.Meta = map[string]any{"path": dir}
		return failure
	}
	return asDiag(err)
}

func renderDoctorPlatformChecks(checks []doctor.Check) string {
	var lines []string
	for _, check := range checks {
		if check.Slot != "" {
			lines = append(lines, fmt.Sprintf("Adapter %s: mode=%s implementation=%s", check.Slot, check.Mode, check.Implementation))
			if !check.OK {
				if check.Detail != "" {
					lines = append(lines, "Problem: "+check.Detail)
				}
				if check.Hint != "" {
					lines = append(lines, "Next: "+check.Hint)
				}
			}
		} else if check.ID == "adapters" {
			lines = append(lines, "Adapters: "+check.Detail)
			if check.Hint != "" {
				lines = append(lines, "Next: "+check.Hint)
			}
		}
	}
	return strings.Join(lines, "\n")
}

func formatDoctorFixConfirmation(root string, response doctor.Response) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Planned repair actions for %s:\n", root)
	actions := 0
	for _, finding := range response.Findings {
		if !finding.SafeFix || (finding.Severity == doctor.SeverityWarning && finding.Action != doctor.ActionClearStaleLock) {
			continue
		}
		actions++
		fmt.Fprintf(&b, "  - %s\n", describeDoctorFixAction(finding))
	}
	if actions == 0 {
		b.WriteString("  - Verify installation manifest projections and apply safe defaults under a recovery snapshot (restarting the host if running).\n")
	}
	for _, pending := range response.Repair.RequiredInput {
		if pending.SafeFix {
			continue
		}
		fmt.Fprintf(&b, "  - Requires manual input (not auto-fixed): %s", pending.Code)
		if pending.Path != "" {
			fmt.Fprintf(&b, " (%s)", pending.Path)
		}
		b.WriteByte('\n')
	}
	b.WriteString("Apply these repairs? [y/N] ")
	return b.String()
}

func describeDoctorFixAction(finding doctor.Finding) string {
	switch finding.Action {
	case "gateway-registry-row-from-receipt":
		return fmt.Sprintf("Restore Gateway registry entry at %s from the active receipt", finding.Path)
	case doctor.ActionClearStaleHostPID:
		return fmt.Sprintf("Remove stale host PID file at %s", finding.Path)
	case doctor.ActionClearStaleLock:
		return fmt.Sprintf("Clear stale operation lock metadata at %s", finding.Path)
	}
	if finding.Code == "KB_INSTALL_MANIFEST_PROJECTION_INVALID" {
		return fmt.Sprintf("Restore manifest projection for %s at %s", finding.Component, finding.Path)
	}
	if finding.Component != "" && finding.Path != "" {
		return fmt.Sprintf("Apply safe default for %s at %s (%s)", finding.Component, finding.Path, finding.Code)
	}
	if finding.Path != "" {
		return fmt.Sprintf("Apply safe default at %s (%s)", finding.Path, finding.Code)
	}
	return fmt.Sprintf("Apply safe repair (%s)", finding.Code)
}
